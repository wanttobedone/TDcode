// 和正式桌面主窗口使用同一份请求头规则，防止测试绕过生产环境的行为。
const { strict: assert } = require("node:assert");

module.exports = async function installProductionHeaders(win, port) {
  const { installMainWindowRemoteRequestHeaderPolicy } =
    await import("../../vendor/t3code/apps/desktop/src/window/RemoteRequestHeaders.ts");
  const { session, id } = win.webContents;
  const detach = installMainWindowRemoteRequestHeaderPolicy(session, {
    desktopOrigin: "t3code://app", mainWebContentsId: id, isDevelopment: false,
  });
  let stripped = 0;
  session.webRequest.onSendHeaders(details => {
    if (details.url !== "http://127.0.0.1:" + port + "/history" || details.method !== "POST") return;
    if (!Object.keys(details.requestHeaders).some(k => /^(origin$|sec-fetch-)/i.test(k))) stripped++;
  });
  return {
    verify() { assert(stripped > 0, "测试未覆盖正式主窗口移除 Origin 的请求"); },
    detach() { session.webRequest.onSendHeaders(null); detach(); },
  };
};
