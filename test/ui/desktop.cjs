// 正式 dist 的进程级验收。通过内存 IPC 提供测试身份，禁用外部网络，临时资料目录只用于测试。
const { app, protocol, session, BrowserWindow, ipcMain } = require("electron");
const { strict: assert } = require("node:assert");
const { once } = require("node:events");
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
  const { port, thread, tags, token, candidate, reply, persisted, testApproval } = await info;
  assert(/^\d+$/.test(port));
  assert(typeof thread === "string" && thread.length && !/[/#?\x00-\x1f]/.test(thread));
  assert((persisted ? [6, 8] : [4, 6]).includes(tags.length) && tags.every(t => /^FIXTURE_[0-9a-f]{32}$/.test(t)));
  assert(typeof reply === "string" && reply.includes(tags[3]));
  const { createAudit } = await import("../../src/audit.mjs");
  const { openBridge } = await import("../../src/bridge.mjs");
  const { verifyBuild } = await import("../../src/release.mjs");
  const dir = realpathSync.native(candidate ? join(root, ".tools", "web-candidate") : join(root, "dist"));
  verifyBuild(dir);
  const audit = createAudit({ t3Home: join(home, ".t3"), codexHome: join(home, ".codex"),
    claudeHome: join(home, ".claude"), geminiHome: join(home, ".gemini") });
  const agent = persisted ? null : (await import("../../src/report.mjs")).agentName(audit.inspect(thread).kind);
  const { environment } = audit;
  assert(/^[-a-z0-9]+$/.test(environment));
  const { nativeQueue } = await import("../../src/native-queue.mjs");
  const queue = testApproval ? nativeQueue(join(home, "dialog-queue"), audit) : null;
  const bridge = persisted ? null : await openBridge(audit, queue);
  const base = "127.0.0.1:" + port;
  const target = { id: "primary", label: "Fixture", httpBaseUrl: "http://" + base, wsBaseUrl: "ws://" + base };
  ipcMain.on("fixture-settings", e => { e.returnValue = { target, environment }; });
  ipcMain.handle("fixture-bearer", () => token);
  const menus = [];
  ipcMain.handle("fixture-context-menu", (_event, items) => {
    menus.push(items);
    return items.find(item => item.id === "sync-session" && !item.disabled)?.id ?? null;
  });
  let calls = 0;
  const attempts = new Set();
  session.defaultSession.setPermissionRequestHandler((_w, _p, callback) => callback(false));
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => {
    const u = new URL(d.url);
    if (bridge && u.origin === "http://127.0.0.1:" + bridge.config.port &&
        ["/history", "/offer", "/reserve", "/cancel"].includes(u.pathname)) {
      if (d.method === "POST") calls++;
      return cb({});
    }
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
    if (file === "local-history.json") return bridge ? Response.json(bridge.config) : new Response(null, {status:404});
    if (!target.startsWith(dir + sep) || !existsSync(target) || !realpathSync.native(target).startsWith(dir + sep))
      return new Response(null, { status: 404 });
    return new Response(req.method === "HEAD" ? null : readFileSync(target),
      { headers: { "Content-Type": types[extname(target)] || "application/octet-stream", "Content-Security-Policy": csp } });
  });
  const win = new BrowserWindow({ width: 1320, height: 1110, show: false, useContentSize: true,
    webPreferences: { preload: join(__dirname, "desktop-preload.cjs"), contextIsolation: true, sandbox: true,
      nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const policy = bridge ? await require("./production-headers.cjs")(win, bridge.config.port) : null;
  async function expectPreviewState(state) {
    const result = await win.webContents.executeJavaScript(`(async expected => {
      const until = performance.now() + 12000;
      do {
        const label = document.querySelector("[data-local-history-options]")?.innerText;
        if (label?.includes(expected) && document.querySelectorAll("[data-local-role]").length === 2)
          return true;
        await new Promise(r => setTimeout(r, 40));
      } while (performance.now() < until);
      return false;
    })(${JSON.stringify(state)})`);
    assert(result, "预览状态不正确，应为 " + state);
  }
  async function clickRevoke() {
    const clicked = await win.webContents.executeJavaScript(`(async () => {
      const until = performance.now() + 5000;
      do {
        if (document.querySelector('[role="alertdialog"]')) return false;
        const revoke = [...document.querySelectorAll("button")].find(b => b.innerText === "撤销安排");
        if (revoke && document.body.innerText.includes("待写入 T3")) {
          revoke.click();
          return true;
        }
        await new Promise(r => setTimeout(r, 40));
      } while (performance.now() < until);
      return false;
    })()`);
    assert(clicked, "再次同步应该先显示进度，只有选择撤销才确认取消");
  }
  async function respondToOffer(cancelling) {
    const before = queue.list().length;
    const result = await win.webContents.executeJavaScript(`(async cancel => {
      const until = performance.now() + 5000;
      while (performance.now() < until) {
        const dialog = document.querySelector('[role="alertdialog"]');
        if (dialog?.innerText.includes(cancel ? "取消这次写入" : "永久保存到原 T3 对话")) {
          const buttons = [...dialog.querySelectorAll("button")];
          if (buttons.length !== 2 || !dialog.innerText.includes("1") ||
            (!cancel && (!dialog.innerText.includes("先备份") ||
              !dialog.innerText.includes(${JSON.stringify(agent)})))) return false;
          buttons[1].click();
          return true;
        }
        await new Promise(r=>setTimeout(r,30));
      }
      return false;
    })(${JSON.stringify(cancelling)})`);
    assert(result, "没有显示符合预期的保存/撤销确认框");
    const end = Date.now() + 4000;
    while (queue.list().length === before && Date.now() < end) await new Promise(r=>setTimeout(r,40));
    assert.equal(queue.list().length, cancelling ? 0 : 1);
    if (!cancelling) {
      assert.equal(queue.pending(thread)?.messages, 2);
      assert.equal(queue.pending(thread)?.turns, 1);
    }
  }
  let errors = 0;
  win.webContents.on("console-message", e => {
    if (e.level === "error" && errors++ < 6) console.log("测试客户端 " + scrub(e.message));
  });
  try {
    for (let i = 0; i < 2; i++) {
      const previousCalls = calls;
      if (!i) {
        await win.loadURL("t3code://app/#/" + environment + "/" + encodeURIComponent(thread));
      } else {
        // 再次跳转同一哈希路由可能复用旧文档。强制重载，验证新页面确实重新读取。
        const loaded = once(win.webContents, "did-finish-load");
        win.webContents.reloadIgnoringCache();
        await loaded;
      }
      if (persisted) {
        const native = await win.webContents.executeJavaScript(`(async tags => {
          const until = performance.now() + 15000;
          const read = () => {
            const raw = document.body.innerText;
            const locations = tags.map(t => raw.indexOf(t));
            const markdown = [...document.querySelectorAll(".chat-markdown")];
            const last = markdown.find(el => el.textContent.includes(tags.at(-1)));
            const end = last && [...last.querySelectorAll("p")].find(el => el.textContent.includes(tags.at(-1)));
            const box = end?.getBoundingClientRect();
            const composer = document.querySelector('[contenteditable="true"][role="textbox"]');
            const bottom = composer?.getBoundingClientRect().top ?? innerHeight - 48;
            const visible = box && box.top >= 0 && box.bottom <= bottom + 4;
            const ordered = tags.length === 8 || locations.every((n,j) => n >= 0 && (!j || locations[j-1] < n));
            const formatted = tags.length === 8 || markdown.some(el =>
              el.querySelector("h2")?.textContent.includes(tags[3]) &&
              el.querySelector("table tbody td")?.textContent === "采集");
            return {visible:!!visible, ordered, formatted, lastTop:box?.top, bottom,
              local:document.querySelectorAll("[data-local-role]").length};
          };
          while (!read().visible && performance.now() < until)
            await new Promise(r => setTimeout(r, 60));
          await new Promise(r => setTimeout(r, 600));
          return read();
        })(${JSON.stringify(tags)})`);
        assert(native.visible && native.ordered && native.formatted && native.local === 0,
          "固化后的原生列表或底部位置有误 " + JSON.stringify(native));
        continue;
      }
      // 第二次由全新的 Electron 和读取服务进程打开同一条对话，不点菜单。
      if (!i && tags.length === 4) {
        const ready = await win.webContents.executeJavaScript(`(async thread => {
          const find = () => Array.from(document.querySelectorAll("[data-sidebar-row]"))
            .find(row => row.getAttribute("data-sidebar-row").endsWith(thread));
          const until = performance.now() + 17000;
          while ((!find() || !document.querySelector("[data-thread-title-chevron]") ||
              !document.querySelector("[data-user-message-bubble]")) && performance.now() < until)
            await new Promise(resolve => setTimeout(resolve, 50));
          const row = find();
          if (!row) return false;
          if (document.querySelector("[data-local-role],[data-local-history-bar]"))
            throw new Error("首次同步之前出现了补充记录或横条");
          row.dispatchEvent(new MouseEvent("contextmenu", {bubbles:true,cancelable:true,button:2}));
          return true;
        })(${JSON.stringify(thread)})`);
        assert(ready, "未找到目标会话的侧栏行");
        if (testApproval) {
          await respondToOffer(false);
          await expectPreviewState("待写入");
          const loaded = once(win.webContents, "did-finish-load");
          win.webContents.reloadIgnoringCache();
          await loaded;
          await expectPreviewState("待写入");
          assert.equal(queue.list().length, 1);
          console.log("✓ 完全重载后，已确认的两条消息仍在，待写入状态和原确认均保留");
        }
      }
      const status = await win.webContents.executeJavaScript(`(async tags => {
        const root = document.body;
        const state = () => {
          const hosts = [...document.querySelectorAll("[data-local-role]")];
          const raw = root.innerText ?? "";
          const reply = hosts.find(h => h.dataset.localRole === "assistant");
          const markdown = reply?.querySelector(".chat-markdown");
          const diagram = markdown?.querySelector('[data-language="text"] pre');
          const native = Boolean(hosts[0]?.querySelector("[data-user-message-bubble] .user-message-markdown") &&
            markdown?.querySelector("h2")?.textContent.includes(tags[3]) &&
            markdown.querySelector("strong")?.textContent === "模拟检测" &&
            markdown.querySelector("table tbody tr td")?.textContent === "采集" &&
            diagram?.textContent.includes("A   B") && diagram.getBoundingClientRect().width > 0 &&
            getComputedStyle(diagram).visibility !== "hidden" &&
            markdown.querySelector('[data-language="sh"] [role="toolbar"]') &&
            !reply.querySelector('[aria-label="Run in terminal"],[aria-label="在终端中运行"],.lucide-play'));
          return { anchors: tags.map(t => raw.indexOf(t)), roles: hosts.map(h => h.dataset.localRole),
            native,
            overlay: hosts.map(h => tags.findIndex(t => h.textContent.includes(t))),
            bar: !!document.querySelector("[data-local-history-bar]") || raw.includes("Start.cmd"),
            visible: hosts.every(h => h.getBoundingClientRect().width > 0) };
        };
        const matches = () => {
          const r = state();
          return r.native && r.roles.length === 2 && r.anchors.every(n => n >= 0);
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
      if (!status.native || !status.anchors.every(v => v >= 0) || status.roles.length !== 2) {
        console.log("界面状态", status, "只读请求", calls, "拦截外部主机数", attempts.size);
        throw new Error("未完整显示原生气泡、标题、表格或等宽代码块");
      }
      assert.deepEqual(status.roles, ["user", "assistant"]);
      assert(await win.webContents.executeJavaScript(
        `document.querySelector("[data-local-history-options]")?.innerText.includes(${JSON.stringify(agent + " 本地")})`),
        "补充记录的智能体名称错误");
      assert.deepEqual(status.overlay, [2, 3]);
      assert(status.visible && !status.bar);
      assert(status.anchors.every((v, j) => !j || v > status.anchors[j-1]));
      assert(calls > previousCalls, "本次加载未重新读取历史");
      if (!i && tags.length === 6) {
        assert.equal(menus.length, 0);
        console.log("✓ 桌面进程和读取服务重启后，原对话自动恢复先前补充的问答，无需再次点击");
      }
      if (!i && tags.length === 4) {
        const before = calls;
        await win.webContents.executeJavaScript(`document.querySelector("[data-thread-title-chevron]").closest("button").click()`);
        const deadline = Date.now() + 5000;
        while (calls === before && Date.now() < deadline) await new Promise(r=>setTimeout(r,40));
        assert(calls > before, "标题菜单没有调用同步工具");
        if (testApproval) {
          await clickRevoke();
          await respondToOffer(true);
          await expectPreviewState("预览");
          console.log("✓ 再次同步只显示状态，主动撤销后恢复预览，实际数据库尚未写入");
        }
        assert.equal(menus.length, 2);
        for (const items of menus) {
          const pos = items.findIndex(item => item.id === "regenerate-title");
          assert(pos >= 0 && items[pos+1]?.id === "sync-session" && !items[pos+1]?.disabled,
            "菜单位置或可用状态错误 " + items.map(x => x.id).join(","));
          assert.equal(items[pos+1].label, "同步会话");
        }
        console.log("✓ 侧栏右键、标题菜单均在重新生成标题下方调用同步，未显示顶部横条");
      }
      // 在隔离窗口里截获剪贴板写入。两个复制按钮都应给出原文，标题和来源提示不应混入。
      const copied = await win.webContents.executeJavaScript(`(async () => {
        const result = [];
        Object.defineProperty(navigator, "clipboard", { value: {
          writeText: async text => { result.push(text); },
        } });
        document.execCommand = () => false;
        for (const host of document.querySelectorAll("[data-local-role]")) {
          const button = host.querySelector('[aria-label="Copy message"], [aria-label="复制消息"]');
          if (!button) throw new Error("缺少复制消息按钮");
          button.click();
          await new Promise(resolve => requestAnimationFrame(resolve));
        }
        return result;
      })()`);
      assert.deepEqual(copied, [tags[2], reply]);
    }
    if (persisted) {
      assert.equal(calls, 0);
      assert.equal(menus.length, 0);
      assert.equal(attempts.size, 0);
      console.log("✓ 关闭同步服务，正式桌面重开和强制刷新后直接看到原生消息末行，无临时补充行");
      return;
    }
    assert(calls >= 2);
    session.defaultSession.flushStorageData();
    policy.verify();
    console.log("✓ 正式前端两次加载同一测试对话，" + tags.length + " 条消息按顺序可见，原生气泡、标题、表格、等宽代码和复制原文均通过");
    console.log("  外部网络已拦截，发起过外部访问的主机数 " + attempts.size);
  } finally {
    policy?.detach();
    win.destroy();
    await bridge?.close();
  }
}
app.on("window-all-closed", () => {});
app.whenReady().then(run).then(() => app.exit(0), err => { console.error(scrub(err.stack)); app.exit(1); });
