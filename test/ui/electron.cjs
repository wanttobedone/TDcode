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
// 以下全部为虚构材料。同一份提问和周报在第 2 轮只存在于本机，在第 5 轮两端都有，页面据此与原生消息逐项对照。
const fence = "```";
const ask = "请用一页汇总本周进展\n重点看 `seed=7` 的**异常读数**";
const weekly = [
  "# 样本对照周报", "",
  "本周完成**两组对照**，异常只出现在 `seed=7`。", "",
  "## 主要结论", "",
  "- 第一组稳定",
  "- 第二组需要*复测*，依次核对",
  "  1. 采样间隔",
  "  2. 传感器编号", "",
  "### 读数", "",
  "| 样本 | 偏差 | 状态 |",
  "| :--- | ---: | :---: |",
  "| 第一组 | 0.2 | **通过** |",
  "| 第二组 | 1.7 | 复测 |", "",
  fence + "text",
  "┌──────────┐     ┌──────────┐",
  "│ 采集数据 │ ──▶ │ 核对偏差 │",
  "└──────────┘     └────┬─────┘",
  "                      │  大于 1",
  "                      ▼",
  "                 ┌──────────┐",
  "                 │ 重新采样 │",
  "                 └──────────┘",
  fence, "",
  fence + "sh",
  "npm run report -- --seed 7",
  fence, "",
  "下周继续核对第二组。",
].join("\n");
// example.com 是保留域名。页面一旦尝试加载，请求会被拦截器取消并记录，不会真的发出。
const assets = [
  "素材核对记录", "",
  "![现场照片](https://media.example.com/site.png)", "",
  '<img src="https://media.example.com/raw.png" onerror="window.unsafe = 1">',
  '<picture><source srcset="https://media.example.com/wide.webp"><img src="https://media.example.com/wide.png"></picture>',
  '<video src="https://media.example.com/clip.mp4" autoplay></video>',
  '<iframe src="https://media.example.com/frame"></iframe>',
  '<form action="https://media.example.com/send"><input type="password" name="token"></form>',
  "<script>window.unsafe = 1</script>", "",
  "- [ ] 待补拍", "",
  "[公开说明](https://docs.example.com/guide) 与 [失效链接](javascript:window.unsafe=1)", "",
  "[异机会话](t3-thread://v2/remote-fixture/old-thread)", "",
  "素材核对完毕",
].join("\n");
// 超过旧版 3200 字的折叠界限，第 1800 字落在代码块中间。按字数截断会留下半截围栏。
const archive = ["完整采样记录", "", fence + "text", ...Array.from({ length: 56 }, (_, i) => {
  const n = String(i + 1).padStart(2, "0");
  return `${n}   10:${n}   样本 A    偏差 0.${i % 10}    传感器 T-${n}    ${"█".repeat(i % 8 + 1).padEnd(8, "░")}    数据已归档`;
}), fence, "", "以上 56 条均已核对"].join("\n");
assert(archive.length > 3200);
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
  const resumed = fixture(null, { extra: turn(2, { user:"昨天的实验", rich:true, open:true }) +
    turn(3, { resume:true, answer:"恢复后的完整答复" }) +
    turn(4, { user:"回到原对话，下一步呢？" }) +
    turn(5, { user:"未结束的提问", open:true }) + turn(6, { answer:"边界未确认的回复" }) });
  resumed.project(4, 2, { user:"回到原对话，下一步呢？" });
  const formats = fixture(null, { extra: turn(2, { user: ask, answer: weekly }) +
    turn(3, { user: "核对引用的素材", answer: assets }) + turn(4, { user: "附上完整采样记录", answer: archive }) +
    turn(5, { user: ask, answer: weekly }) });
  formats.project(5, 2, { user: ask, answer: weekly });
  const hash = data => [data.log, data.state, data.index].map(path => createHash("sha256").update(readFileSync(path)).digest("hex"));
  const image = process.env.FIXTURE_OUTPUT;
  // 基础流程每轮含首次读取、手动刷新和返回窗口，至少读取 3 次。格式页只需读取一次。
  const rounds = [
    { name: "保留 Origin", data: f, minimum: 3, shot: image },
    { name: "正式主窗口请求头", data: f, minimum: 3, production: true },
    { name: "中断后续聊、重开和保留前段", data: resumed, minimum: 3, production:true, query:"?recovery" },
    { name: "原生格式、安全和长文本", data: formats, minimum: 1, query: "?formats", shot: image.replace(/\.png$/, "-formats.png") },
  ].map(round => ({ ...round, original: hash(round.data) }));
  const runtime = join(home, "test-build");
  mkdirSync(runtime);
  writeFileSync(join(runtime, "index.html"), "fixture");
  writeFileSync(join(runtime, "local-build.txt"), "local-thread-history/1\n");
  let bridge, cleanup;
  let reads = 0;
  const blocked = [];
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    if (details.url.startsWith("t3code://app/") || details.url.startsWith("data:") ||
        details.url.startsWith("blob:") || details.url === "http://127.0.0.1:" + bridge?.config.port + "/history")
      return callback({});
    blocked.push(details.url.slice(0, 120));
    callback({ cancel: true });
  });
  protocol.handle("t3code", req => {
    const loc = new URL(req.url);
    if (loc.host !== "app" || req.method !== "GET") return new Response(null, { status: 403 });
    if (loc.pathname === "/prefs.html")
      return new Response("<!doctype html><title>Prefs</title>", { headers: { "Content-Type": types[".html"] } });
    // 原生对照行与虚构日志共用一份正文，避免两处样例各自改动后失去可比性。
    if (loc.pathname === "/formats.json")
      return new Response(JSON.stringify({ ask, weekly, assets, archive }), { headers: { "Content-Type": types[".json"] } });
    const file = loc.pathname === "/" ? "index.html" : decodeURIComponent(loc.pathname.slice(1));
    const root = file === "local-history.json" ? runtime : output;
    const target = resolve(root, file);
    if (!target.startsWith(root + sep) || !existsSync(target) || !realpathSync.native(target).startsWith(root + sep))
      return new Response(null, { status: 404 });
    return new Response(readFileSync(target), { headers: { "Content-Type": types[extname(target)] || "application/octet-stream",
      "Content-Security-Policy": csp } });
  });
  try {
    for (const { name, data, minimum, production, query = "", shot, original } of rounds) {
      const before = reads;
      const audit = createAudit(data.homes);
      bridge = await openBridge({ environment: audit.environment, inspect: (...args) => { reads++; return audit.inspect(...args); } });
      cleanup = publishConfig(runtime, bridge.config);
      const win = new BrowserWindow({ width: 890, height: 1170, show: false, useContentSize: true,
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
      const policy = production ? await require("./production-headers.cjs")(win, bridge.config.port) : null;
      try {
        const finished = new Promise((ok, fail) => {
          const timeout = setTimeout(() => fail(new Error("没有收到渲染结果")), 35000);
          win.webContents.on("console-message", details => {
            if (["warning", "error"].includes(details.level)) report(String(details.message).slice(0, 800));
          });
          win.webContents.on("render-process-gone", () => fail(new Error("渲染进程提前退出")));
          win.on("page-title-updated", async (_event, title) => {
            if (title === "pause-other") {
              const other = new BrowserWindow({ show:false, webPreferences:{ sandbox:true, nodeIntegration:false } });
              try {
                await other.loadURL("t3code://app/prefs.html");
                const removed = await other.webContents.executeJavaScript(`(() => {
                  const keys = Object.keys(localStorage).filter(k => k.startsWith("local-history.v1."));
                  if (keys.length !== 1 || !/^local-history[.]v1[.][0-9a-f]{64}$/.test(keys[0]) ||
                    !/^(?:1|[0-9a-f]{64})$/.test(localStorage.getItem(keys[0]))) return false;
                  localStorage.removeItem(keys[0]);
                  return true;
                })()`);
                assert(removed, "本机开关应只含摘要或启用标记");
                await win.webContents.executeJavaScript('document.title="paused-other"');
              } catch (error) { fail(error); }
              finally { other.destroy(); }
            }
            if (title === "capture") {
              try {
                if (shot) {
                  // 隐藏窗口可能仍保留上一屏像素。等两次真实绘制，避免截到滚动前的对照行。
                  win.webContents.invalidate();
                  await win.webContents.executeJavaScript(
                    "new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))");
                  const png = await win.webContents.capturePage();
                  writeFileSync(shot, png.toPNG());
                }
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
        await win.loadURL("t3code://app/" + query);
        await finished;
        policy?.verify();
        assert.deepEqual(hash(data), original);
        assert(reads - before >= minimum, name + " 没有重新读取记录");
        report(name + " 测试通过，数据库和日志逐字节不变");
      } finally {
        policy?.detach();
        win.destroy();
        cleanup();
        await bridge.close();
        cleanup = bridge = null;
      }
    }
    assert.equal(blocked.length, 0, "存在对外部资源的意外访问 " + blocked.join(" "));
    report("实际消息列表、原生格式、分页、刷新、重启、切换成功。只读请求 " + reads + " 次，外部请求 0 次");
  } finally {
    cleanup?.();
    if (bridge) await bridge.close();
    f.dispose();
    resumed.dispose();
    formats.dispose();
  }
}
app.on("window-all-closed", () => {});
app.whenReady().then(run).then(() => app.exit(0), e => { console.error(e); app.exit(1); });
