const { app, protocol, BrowserWindow, session } = require("electron");
const { strict: assert } = require("node:assert");
const { readFileSync, writeFileSync, existsSync, realpathSync, mkdirSync } = require("node:fs");
const { join, sep, extname, resolve } = require("node:path");
const home = process.env.FIXTURE_HOME;
assert(home && home === process.env.USERPROFILE && home === process.env.APPDATA && home === process.env.TEMP);
app.setPath("userData", home);
app.setPath("sessionData", home);
app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([{ scheme: "t3code", privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true,
} }]);
const report = msg => console.log("[渲染测试] " + msg);
const types = { ".js": "text/javascript", ".html": "text/html", ".json": "application/json", ".css": "text/css",
  ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".wasm": "application/wasm" };
const csp = "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; connect-src 'self' blob: http: https: ws: wss:; img-src 'self' t3code: blob: data: http: https:; style-src 'self' 'unsafe-inline'; font-src 'self' t3code: data:; worker-src 'self' blob:";
async function run() {
  const { fixture, turn } = await import("../fixture.mjs");
  const { createAudit } = await import("../../src/audit.mjs");
  const { openBridge, publishConfig } = await import("../../src/bridge.mjs");
  const { createHash } = await import("node:crypto");
  const output = realpathSync.native(process.env.FIXTURE_HTML);
  const f = fixture(null, { extra: turn(2, { rich: true, interrupted: true, user: "先比较两组样本" }) +
    turn(3, { user: "从桌面继续", answer: "黄色便签上记录了第二组的结果。<img src=x>" }) +
    turn(4, { user: "回到原对话，下一步呢？" }) });
  f.project(4, 2, { user: "回到原对话，下一步呢？" });
  const hash = () => [f.log, f.state, f.index].map(path => createHash("sha256").update(readFileSync(path)).digest("hex"));
  const original = hash();
  const runtime = join(home, "test-build");
  mkdirSync(runtime);
  writeFileSync(join(runtime, "index.html"), "fixture");
  writeFileSync(join(runtime, "local-build.txt"), "local-thread-history/1\n");
  let bridge, cleanup;
  let blocked = 0, reads = 0;
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    if (details.url.startsWith("t3code://app/") || details.url.startsWith("data:") ||
        details.url.startsWith("blob:") || details.url === "http://127.0.0.1:" + bridge?.config.port + "/history")
      return callback({});
    blocked++;
    callback({ cancel: true });
  });
  protocol.handle("t3code", req => {
    const loc = new URL(req.url);
    if (loc.host !== "app" || req.method !== "GET") return new Response(null, { status: 403 });
    const file = loc.pathname === "/" ? "index.html" : decodeURIComponent(loc.pathname.slice(1));
    const root = file === "local-history.json" ? runtime : output;
    const target = resolve(root, file);
    if (!target.startsWith(root + sep) || !existsSync(target) || !realpathSync.native(target).startsWith(root + sep))
      return new Response(null, { status: 404 });
    return new Response(readFileSync(target), { headers: { "Content-Type": types[extname(target)] || "application/octet-stream",
      "Content-Security-Policy": csp } });
  });
  try {
    for (let round = 1; round <= 2; round++) {
      const audit = createAudit(f.homes);
      bridge = await openBridge({ environment: audit.environment, inspect: (...args) => { reads++; return audit.inspect(...args); } });
      cleanup = publishConfig(runtime, bridge.config);
      const win = new BrowserWindow({ width: 890, height: 1170, show: false, useContentSize: true,
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
      const policy = round === 2 ? await require("./production-headers.cjs")(win, bridge.config.port) : null;
      try {
        const finished = new Promise((ok, fail) => {
          const timeout = setTimeout(() => fail(new Error("没有收到渲染结果")), 35000);
          win.webContents.on("console-message", details => {
            if (["warning", "error"].includes(details.level)) report(String(details.message).slice(0, 800));
          });
          win.webContents.on("render-process-gone", () => fail(new Error("渲染进程提前退出")));
          win.on("page-title-updated", async (_event, title) => {
            if (title === "capture") {
              try {
                const png = await win.webContents.capturePage();
                if (round === 1) writeFileSync(process.env.FIXTURE_OUTPUT, png.toPNG());
                await win.webContents.executeJavaScript('document.title = "captured"');
              } catch (error) { fail(error); }
            }
            if (title === "failed" || title === "passed") {
              clearTimeout(timeout);
              if (title === "passed") ok();
              else fail(new Error("消息列表断言未通过"));
            }
          });
        });
        await win.loadURL("t3code://app/");
        await finished;
        policy?.verify();
        assert.deepEqual(hash(), original);
        report((policy ? "正式主窗口请求头" : "保留 Origin") + " 测试通过，数据库和日志逐字节不变");
      } finally {
        policy?.detach();
        win.destroy();
        cleanup();
        await bridge.close();
        cleanup = bridge = null;
      }
    }
    assert(reads >= 6);
    assert.equal(blocked, 0, "存在对外部资源的意外访问");
    report("实际消息列表、分页、刷新、重启、切换成功。只读请求 " + reads + " 次，外部请求 0 次");
  } finally {
    cleanup?.();
    if (bridge) await bridge.close();
    f.dispose();
  }
}
app.on("window-all-closed", () => {});
app.whenReady().then(run).then(() => app.exit(0), e => { console.error(e); app.exit(1); });
