// 正式 dist 的进程级验收。通过内存 IPC 提供测试身份，禁用外部网络，临时资料目录只用于测试。
const { app, protocol, session, BrowserWindow, ipcMain } = require("electron");
const { strict: assert } = require("node:assert");
const { join, sep, resolve, extname, basename } = require("node:path");
const { readFileSync, realpathSync, existsSync } = require("node:fs");
const home = process.env.FIXTURE_HOME;
const root = resolve(__dirname, "..", "..");
assert(home && home === process.env.USERPROFILE && home.startsWith(join(root, ".tmp", "fixture-")));
assert.match(basename(home), /^fixture-[a-zA-Z0-9_-]{6}$/);
app.setPath("userData", join(home, "desktop"));
app.setPath("sessionData", join(home, "desktop"));
app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([{ scheme: "t3code", privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true,
} }]);
const types = { ".js": "text/javascript", ".html": "text/html", ".json": "application/json", ".css": "text/css",
  ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".wasm": "application/wasm" };
const csp = "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; connect-src 'self' blob: http: https: ws: wss:; img-src 'self' t3code: blob: data: http: https:; style-src 'self' 'unsafe-inline'; font-src 'self' t3code: data:; worker-src 'self' blob:";
const info = new Promise(resolve => process.once("message", resolve));
const scrub = s => String(s).replace(/(https?:\/\/[^ \n"']+|[a-z0-9_-]{28,})/ig, "(hidden)").slice(0, 440);

async function run() {
  const { port, thread, tags, token } = await info;
  assert(/^\d+$/.test(port));
  assert(typeof thread === "string" && thread.length && !/[/#?\x00-\x1f]/.test(thread));
  assert([4, 6].includes(tags.length) && tags.every(t => /^FIXTURE_[0-9a-f]{32}$/.test(t)));
  const { createAudit } = await import("../../src/audit.mjs");
  const { openBridge } = await import("../../src/bridge.mjs");
  const { verifyBuild } = await import("../../src/release.mjs");
  const dir = realpathSync.native(join(root, "dist"));
  verifyBuild(dir);
  const audit = createAudit({ t3Home: join(home, ".t3"), codexHome: join(home, ".codex") });
  const { environment } = audit;
  assert(/^[-a-z0-9]+$/.test(environment));
  const bridge = await openBridge(audit);
  const base = "127.0.0.1:" + port;
  const target = { id: "primary", label: "Fixture", httpBaseUrl: "http://" + base, wsBaseUrl: "ws://" + base };
  ipcMain.on("fixture-settings", e => { e.returnValue = { target, environment }; });
  ipcMain.handle("fixture-bearer", () => token);
  let calls = 0;
  const attempts = new Set();
  session.defaultSession.setPermissionRequestHandler((_w, _p, callback) => callback(false));
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => {
    const u = new URL(d.url);
    if (d.url === "http://127.0.0.1:" + bridge.config.port + "/history") { calls++; return cb({}); }
    if (d.url.startsWith("t3code://app/") || ["data:", "blob:"].includes(u.protocol) ||
      (["ws:", "http:"].includes(u.protocol) && u.host === base)) return cb({});
    attempts.add(u.hostname);
    cb({ cancel: true });
  });
  protocol.handle("t3code", req => {
    const url = new URL(req.url);
    if (url.host !== "app" || !["HEAD", "GET"].includes(req.method)) return new Response(null, { status: 403 });
    const file = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    const target = resolve(dir, file);
    if (file === "local-history.json") return Response.json(bridge.config);
    if (!target.startsWith(dir + sep) || !existsSync(target) || !realpathSync.native(target).startsWith(dir + sep))
      return new Response(null, { status: 404 });
    return new Response(req.method === "HEAD" ? null : readFileSync(target),
      { headers: { "Content-Type": types[extname(target)] || "application/octet-stream", "Content-Security-Policy": csp } });
  });
  const win = new BrowserWindow({ width: 1320, height: 1110, show: false, useContentSize: true,
    webPreferences: { preload: join(__dirname, "desktop-preload.cjs"), contextIsolation: true, sandbox: true,
      nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const policy = await require("./production-headers.cjs")(win, bridge.config.port);
  let errors = 0;
  win.webContents.on("console-message", e => {
    if (e.level === "error" && errors++ < 6) console.log("测试客户端 " + scrub(e.message));
  });
  try {
    for (let i = 0; i < 2; i++) {
      await win.loadURL("t3code://app/#/" + environment + "/" + encodeURIComponent(thread));
      const status = await win.webContents.executeJavaScript(`(async tags => {
        const root = document.body;
        const state = () => {
          const hosts = [...document.querySelectorAll("[data-local-role]")];
          const raw = root.innerText ?? "";
          return { anchors: tags.map(t => raw.indexOf(t)), roles: hosts.map(h => h.dataset.localRole),
            overlay: hosts.map(h => tags.findIndex(t => h.textContent.includes(t))),
            bar: document.querySelector("[data-local-history-bar]")?.textContent ?? "",
            visible: hosts.every(h => h.getBoundingClientRect().width > 0) };
        };
        const matches = () => {
          const r = state();
          return r.roles.length === 2 && r.anchors.every(n => n >= 0);
        };
        if (!matches()) await new Promise(resolve => {
          const timeout = setTimeout(stop, 18000);
          const observer = new MutationObserver(() => { if (matches()) stop(); });
          function stop() { clearTimeout(timeout); observer.disconnect(); resolve(); }
          observer.observe(root, {childList:true, subtree:true, characterData:true, attributes:true});
        });
        await new Promise(resolve => { requestAnimationFrame(() => requestAnimationFrame(resolve)); setTimeout(resolve, 300); });
        return state();
      })(${JSON.stringify(tags)})`);
      if (!status.anchors.every(v => v >= 0) || status.roles.length !== 2) {
        console.log("界面状态", status, "只读请求", calls, "拦截外部主机数", attempts.size);
        throw new Error("未显示完整测试会话");
      }
      assert.deepEqual(status.roles, ["user", "assistant"]);
      assert.deepEqual(status.overlay, [2, 3]);
      assert(status.visible && status.bar.includes("本机补充 1 轮"));
      assert(status.anchors.every((v, j) => !j || v > status.anchors[j-1]));
    }
    assert(calls >= 2);
    policy.verify();
    console.log("✓ 正式前端两次加载服务端的同一测试对话，" + tags.length + " 条消息按顺序可见，2 条由本机补充");
    console.log("  外部网络已拦截，发起过外部访问的主机数 " + attempts.size);
  } finally {
    policy.detach();
    win.destroy();
    await bridge.close();
  }
}
app.on("window-all-closed", () => {});
app.whenReady().then(run).then(() => app.exit(0), err => { console.error(scrub(err.stack)); app.exit(1); });
