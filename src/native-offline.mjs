import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { closeSync, constants, copyFileSync, existsSync, lstatSync, openSync, readFileSync, readSync,
  realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { check, parseRecord, safeCode } from "./errors.mjs";
import { createAudit } from "./audit.mjs";
import { readEnvironment, readT3Snapshot } from "./t3-read.mjs";
import { authorizedPlan } from "./native-plan.mjs";
import { nativeQueue } from "./native-queue.mjs";
import { loadHistoryWriter } from "./native-store.mjs";
import { databaseOf, newFolder, privateFolder, sequenceOf, snapshotHome, verifyDatabase,
  verifyImport } from "./native-backup.mjs";

// Windows 退出后可能留下 server-runtime.json。只在已拿到独占锁后检查这份记录，
// 不删除它。若进程号已复用，沿用 T3 legacyServerOwner.ts 的一秒时间容差。
function previousProcessExited({ version, pid, port, startedAt, origin, ownerId }) {
  const recorded = typeof startedAt === "string" ? Date.parse(startedAt) : NaN;
  if (version !== 1 || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff ||
      !Number.isInteger(port) || port <= 0 || port > 65535 || !Number.isFinite(recorded) ||
      typeof origin !== "string" || !origin || (ownerId !== undefined &&
        (typeof ownerId !== "string" || !ownerId))) return false;
  // 信号 0 只检查进程是否存在。拒绝访问或未知错误不算退出。
  try { process.kill(pid, 0); }
  catch (error) { return error.code === "ESRCH"; }
  if (process.platform !== "win32" || !process.env.SystemRoot) return false;
  const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command",
    "(Get-Process -Id " + pid + " -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')"], {
    windowsHide: true, timeout: 2000, maxBuffer: 16384, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 && Date.parse(result.stdout.trim()) > recorded + 1000;
}

// 保存本次独占期间的文件标识和原文，备份后、提交前及恢复前都要保持一致。
function runtimeSnapshot(path) {
  try {
    const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!s) return null;
    check(s.isFile() && s.nlink === 1n && s.size <= 65536n &&
      realpathSync.native(path) === resolve(path), "runtime-uncertain");
    return { stamp: [s.dev, s.ino, s.birthtimeNs, s.mtimeNs, s.ctimeNs, s.size].join("/"),
      bytes: readFileSync(path) };
  } catch { check(false, "runtime-uncertain"); }
}

// v0.1.17 的 serverOwnership.ts 用这个独立的 SQLite 文件协调服务归属。
// 不创建、不删除锁文件，也不因进程名相似而停止任何服务。
export async function withOwner(home, work) {
  const file = databaseOf(home);
  const lock = join(dirname(file), "server-owner.sqlite");
  const runtime = join(dirname(file), "server-runtime.json");
  for (const path of [file, lock]) {
    check(lstatSync(path).isFile() && realpathSync.native(path) === resolve(path) &&
      lstatSync(path).nlink === 1, "bad-path");
  }
  const stamp = path => {
    const s = lstatSync(path, { bigint: true });
    return [s.dev, s.ino, s.birthtimeNs].join("/");
  };
  const identity = [stamp(file), stamp(lock)];
  const db = new DatabaseSync(lock, { timeout: 1800, allowExtension: false });
  try {
    try { db.exec("BEGIN EXCLUSIVE"); }
    catch (err) {
      if ([5, 6].includes(err?.errcode)) check(false, "server-running");
      throw err;
    }
    const previous = runtimeSnapshot(runtime);
    if (previous) {
      let state;
      try { state = parseRecord(new TextDecoder("utf-8", { fatal: true }).decode(previous.bytes)); }
      catch { check(false, "runtime-uncertain"); }
      check(previousProcessExited(state), "runtime-uncertain");
    }
    const owned = () => {
      try {
        return stamp(file) === identity[0] && stamp(lock) === identity[1] &&
          isDeepStrictEqual(runtimeSnapshot(runtime), previous);
      } catch { return false; }
    };
    check(owned(), "runtime-uncertain");
    return await work({ file, owned });
  } finally { db.close(); }
}

function fileDigest(file) {
  const h = createHash("sha256");
  const data = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(file, "r");
  try {
    let n;
    while ((n = readSync(fd, data)) > 0) h.update(data.subarray(0, n));
    return h.digest("hex");
  } finally { closeSync(fd); }
}

const noJournal = file => ["-wal", "-journal"].every(suffix =>
  !existsSync(file + suffix) || lstatSync(file + suffix).size === 0);
const save = (file, data) => writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: "wx", flush: true });

export async function applyPending({ homes, directory, backups, writer, onSkipped, onApplied }) {
  const audit = createAudit(homes);
  const queue = nativeQueue(directory, audit);
  const tickets = queue.list(onSkipped);
  if (!tickets.length) return [];
  const write = writer ?? await loadHistoryWriter();
  return withOwner(homes.t3Home, async ({ file, owned }) => {
    const results = [];
    for (const ticket of tickets) {
      let folder, claim, sequence, before;
      let committed = false;
      try {
        const { thread, digest } = ticket;
        const plan = authorizedPlan(audit.plan(thread, ticket.environment), ticket);
        before = readT3Snapshot(homes.t3Home, thread);
        folder = newFolder(backups);
        sequence = await snapshotHome(homes.t3Home, folder);
        const archived = databaseOf(folder);
        const captured = createAudit({ ...homes, t3Home: folder });
        authorizedPlan(captured.plan(thread, ticket.environment), ticket);
        const backupHash = fileDigest(archived);
        save(join(folder, "before.json"), { ...ticket, sequence, backupHash });
        check(sequenceOf(file) === sequence && owned() && plan.sameSource(), "source-changed");
        claim = queue.claim(thread, digest);
        const stats = await write(file, { ...plan, sameSource: () => owned() && plan.sameSource() }, sequence);
        committed = true;
        const summary = verifyImport(homes, before, plan, stats);
        check(verifyDatabase(file) === stats.sequence, "integrity");
        const afterHash = noJournal(file) ? fileDigest(file) : null;
        const receipt = { ...summary, sequence: stats.sequence, afterHash };
        save(join(folder, "applied.json"), receipt);
        claim.finish();
        results.push({ ...summary, backup: basename(folder) });
        onApplied?.(results.at(-1));
      } catch (error) {
        // 仅能证实整笔事务未落库时归还原确认。状态不明时留下凭据，绝不自动重放。
        let code = committed ? "verify-after-commit" : safeCode(error);
        if (claim && !committed) {
          try {
            check(owned() && verifyDatabase(file) === sequence &&
              isDeepStrictEqual(readT3Snapshot(homes.t3Home, ticket.thread), before), "approval-inflight");
            claim.rollback();
          } catch { code = "approval-inflight"; }
        }
        if (folder) save(join(folder, "error.json"), { code, committed });
        if (committed || code === "approval-inflight") check(false, code);
        // 本条绑定、来源或确认失效，不应阻止另一条独立且已确认的对话。
        if (!onSkipped || !owned() || ["unsupported-version", "integrity", "disk-space",
          "server-running", "invalid-backup", "invalid-projection", "database", "unexpected"].includes(code))
          throw error;
        onSkipped(error);
      }
    }
    return results;
  });
}

// 只可在离线、原环境、完整备份、导入后数据库逐字节未变且无 WAL 时撤回。
// 一旦后续会话已有变化，保留备份供单独恢复，绝不用旧库覆盖。
export async function restoreImport({ homes, backups, name }) {
  check(/^snapshot-[a-zA-Z0-9_-]{6}$/.test(name), "invalid-backup");
  const folder = join(privateFolder(backups), name);
  check(lstatSync(folder).isDirectory() && realpathSync.native(folder) === folder, "invalid-backup");
  const read = filename => parseRecord(readFileSync(join(folder, filename), "utf8"));
  const before = read("before.json");
  const after = read("applied.json");
  const source = databaseOf(folder);
  check(before.environment === readEnvironment(homes.t3Home) &&
    readEnvironment(folder) === before.environment && noJournal(source) &&
    lstatSync(source).isFile() && realpathSync.native(source) === source &&
    fileDigest(source) === before.backupHash && verifyDatabase(source) === before.sequence, "invalid-backup");
  return withOwner(homes.t3Home, async ({ file, owned }) => {
    check(after.afterHash && noJournal(file) && sequenceOf(file) === after.sequence, "newer-data");
    const temp = join(dirname(file), "tdcode-restore-" + randomUUID() + ".tmp");
    try {
      copyFileSync(source, temp, constants.COPYFILE_EXCL);
      check(fileDigest(temp) === before.backupHash, "invalid-backup");
      check(owned() && noJournal(file) && fileDigest(file) === after.afterHash, "newer-data");
      renameSync(temp, file);
      check(verifyDatabase(file) === before.sequence, "integrity");
    } finally { if (existsSync(temp)) unlinkSync(temp); }
  });
}
