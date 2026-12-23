// 只处理已明确确认的本机对话。不会启动或结束 T3，不运行任何模型或用户命令。
import { join } from "node:path";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createAudit, defaultHomes } from "../src/audit.mjs";
import { check, safeCode } from "../src/errors.mjs";
import { root, pinned, desktopTag } from "../src/release.mjs";
import { applyPending, restoreImport } from "../src/native-offline.mjs";
import { nativeQueue } from "../src/native-queue.mjs";
import { authorizedPlan } from "../src/native-plan.mjs";

let saved = 0;
try {
  const [action, name, ...rest] = process.argv.slice(2);
  check(process.platform === "win32" && process.env.LOCALAPPDATA && !rest.length, "invalid-request");
  const options = {
    homes: defaultHomes(), directory: join(root, ".local", "pending-imports"),
    backups: join(process.env.LOCALAPPDATA, "TDcode", "backups"),
  };
  if (action === "--restore" && name) {
    await restoreImport({ ...options, name });
    console.log("已恢复本次导入前的本机备份。");
  } else {
    check(!name && (action === "--check" ||
      (action === "--pending" && process.env.TDCODE_LAUNCHER === "1")), "invalid-request");
    check(desktopTag() === pinned.tag, "unsupported-version");
    const installedGit = join(process.env.ProgramFiles || "C:/Program Files", "Git", "cmd", "git.exe");
    const git = (...args) => execFileSync(existsSync(installedGit) ? installedGit : "git.exe", args, {
      cwd: join(root, "vendor", "t3code"), stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true, encoding: "utf8", timeout: 12000,
    }).trim();
    try {
      check(git("rev-parse", "HEAD") === pinned.commit, "unsupported-version");
      git("diff", "--quiet", pinned.commit, "--", "apps/server/src", "packages");
    } catch { check(false, "unsupported-version"); }
    if (action === "--check") {
      const audit = createAudit(options.homes);
      const tickets = nativeQueue(options.directory, audit).list();
      for (const t of tickets) {
        const plan = authorizedPlan(audit.plan(t.thread, t.environment), t);
        check(plan.sameSource(), "source-changed");
        console.log("已确认 " + plan.turns + " 轮、" + plan.rows.length + " 条记录。");
      }
      console.log("待处理 " + tickets.length + " 条对话。只读核对完成。");
    } else {
      const skipped = [];
      await applyPending({ ...options,
        onApplied(item) {
          saved++;
          console.log("已写入 " + item.turns + " 轮，本机备份 " + item.backup);
        },
        onSkipped(error) { skipped.push(safeCode(error)); },
      });
      if (skipped.length) {
        console.warn("已保存 " + saved + " 条对话，跳过 " + skipped.length + " 项。");
        if (skipped.includes("approval-inflight")) check(false, "approval-inflight");
        check(false, saved ? "partial-batch" : skipped[0]);
      }
    }
  }
} catch (error) {
  const code = safeCode(error);
  console.error("本机历史操作未完成（" + code + "）。");
  process.exitCode = code === "verify-after-commit" ? 4 : code === "approval-inflight" ? 8 :
    saved ? 7 : code === "server-running" ? 3 : code === "runtime-uncertain" ? 9 :
    code === "approval-changed" || code === "unsafe-history" ? 5 :
    code === "unsupported-version" ? 6 : 1;
}
