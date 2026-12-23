import { fileURLToPath } from "node:url";
import { createAudit } from "./src/audit.mjs";
import { nativeQueue } from "./src/native-queue.mjs";
import { openBridge, publishConfig } from "./src/bridge.mjs";
import { safeCode } from "./src/errors.mjs";
import { verifyBuild, pinned, desktopTag, verifiedLauncherParent } from "./src/release.mjs";

const folder = fileURLToPath(new URL("./dist", import.meta.url));
const desktop = process.argv[2] === "--desktop";
let bridge;
try {
  verifyBuild(folder);
  const installed = desktop ? null : desktopTag();
  if (installed && installed !== pinned.tag) {
    console.warn("已安装 " + installed + "，本地前端基于 " + pinned.tag + "。请先切回内置前端并检查更新。");
  }
  const audit = createAudit();
  const queue = desktop && (process.env.TDCODE_LAUNCHER === "1" || verifiedLauncherParent())
    ? nativeQueue(fileURLToPath(new URL("./.local/pending-imports", import.meta.url)), audit) : null;
  bridge = await openBridge(audit, queue);
  const cleanup = publishConfig(folder, bridge.config);
  process.once("exit", cleanup);
  let closing = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    if (desktop) process.stdin.destroy();
    cleanup();
    void bridge.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.once("SIGHUP", stop);
  if (process.platform === "win32") process.once("SIGBREAK", stop);
  if (desktop) {
    process.stdin.once("end", stop);
    process.stdin.once("error", stop);
    process.stdin.resume();
  } else {
    console.log("本机只读历史已启动。此窗口关闭后不再读取记录。");
    console.log("首次使用，在 T3 桌面端按 Alt → 查看 → 使用自定义前端…（View → Use Custom Frontend…），选择");
    console.log(folder);
    console.log("仅在确认信任这份本地构建后启用。右键原对话选择「同步会话」。按 Ctrl+C 停止。");
  }
} catch (error) {
  if (bridge) await bridge.close();
  const code = safeCode(error);
  if (code === "already-running") console.log("本机历史服务已在运行，请使用原窗口。");
  else if (["missing-build", "stale-build"].includes(code)) {
    console.error("前端构建缺失或源码已更新。请在工具目录运行 npm.cmd run build。");
    process.exitCode = 1;
  } else {
    console.error("启动失败（" + code + "）。请检查构建目录、Node 版本和本机 T3 配置。");
    process.exitCode = 1;
  }
}
