import { DatabaseSync, backup } from "node:sqlite";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync,
  statfsSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createAudit } from "./audit.mjs";
import { readEnvironment, readSnapshot, readT3Snapshot } from "./t3-read.mjs";
import { check } from "./errors.mjs";
import { importedPrefix } from "./native-plan.mjs";

export const databaseOf = home => join(home, "userdata", "statev2.sqlite");
const highWater = db => db.prepare("SELECT MAX(sequence) AS n FROM orchestration_events").get().n;
export const sequenceOf = file => readSnapshot(file, highWater);

export function verifyDatabase(file) {
  return readSnapshot(file, db => {
    const result = db.prepare("PRAGMA quick_check(1)").get();
    check(result?.quick_check === "ok", "integrity");
    return highWater(db);
  });
}

export function privateFolder(directory) {
  const path = resolve(directory);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  check(lstatSync(path).isDirectory() && realpathSync.native(path) === path, "bad-path");
  return path;
}

export function newFolder(directory) {
  return mkdtempSync(join(privateFolder(directory), "snapshot-"));
}

// 只清理本次 mkdtemp 创建的演练目录，不接收会话传来的路径。
export function discardTrial(directory, trial) {
  check(dirname(trial) === realpathSync.native(directory) && /^snapshot-[a-zA-Z0-9_-]{6}$/.test(basename(trial)) &&
    lstatSync(trial).isDirectory() && realpathSync.native(trial) === trial, "bad-path");
  rmSync(trial, { recursive: true, maxRetries: 4, retryDelay: 120 });
}

// SQLite 备份 API 读取包含已提交 WAL 的同一事务。新目录只放环境编号及数据库，不复制运行时连接、配置文件或凭据文件。
export async function snapshotHome(home, target) {
  const from = databaseOf(home);
  const to = databaseOf(target);
  check(!existsSync(to) && lstatSync(from).isFile() && realpathSync.native(from) === resolve(from), "bad-path");
  const volume = statfsSync(privateFolder(dirname(to)));
  check(volume.bavail * volume.bsize > 2 * lstatSync(from).size + 128 * 1024 * 1024, "disk-space");
  const environment = readEnvironment(home);
  const db = new DatabaseSync(from, { readOnly: true, timeout: 1000, allowExtension: false });
  let sequence;
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    sequence = highWater(db);
    await backup(db, to, { rate: 1024 });
  } finally { db.close(); }
  check(verifyDatabase(to) === sequence && readEnvironment(home) === environment, "invalid-backup");
  writeFileSync(join(dirname(to), "environment-id"), environment, { flag: "wx", mode: 0o600 });
  return sequence;
}

export function verifyImport(homes, before, plan, stats) {
  const after = readT3Snapshot(homes.t3Home, plan.thread);
  const added = new Set(plan.rows.map(m => m.id));
  const remaining = {
    ...after,
    messages: after.messages.filter(m => !added.has(m.id)),
    items: after.items.filter(i => !added.has(i.messageId)),
  };
  check(isDeepStrictEqual(before, remaining) &&
    after.messages.length === before.messages.length + added.size &&
    after.items.length === before.items.length + added.size, "invalid-projection");
  const observed = after.items.filter(i => added.has(i.messageId)).map(i => i.messageId);
  check(isDeepStrictEqual(observed, [...added]) && observed.every(id => id.startsWith(importedPrefix)),
    "invalid-order");
  const audit = createAudit(homes);
  const again = audit.inspect(plan.thread);
  check(!again.blockers.length && again.persisted >= plan.turns &&
    isDeepStrictEqual(audit.plan(plan.thread).rows.map(m => m.id), plan.deferred ?? []), "invalid-projection");
  check(sequenceOf(databaseOf(homes.t3Home)) === stats.sequence, "source-changed");
  return { turns: stats.turns, messages: stats.messages, repeated: 0 };
}
