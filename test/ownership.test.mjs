import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withOwner } from "../src/native-offline.mjs";
import { temporary } from "./fixture.mjs";

const exitedPid = () => Number(execFileSync(process.execPath, ["-p", "process.pid"], { windowsHide: true }));

function setup(t) {
  const { dir, remove } = temporary();
  t.after(remove);
  const data = join(dir, "userdata");
  const file = join(data, "statev2.sqlite");
  const lock = join(data, "server-owner.sqlite");
  const runtime = join(data, "server-runtime.json");
  mkdirSync(data);
  for (const path of [file, lock]) writeFileSync(path, "");
  const record = { version: 1, ownerId: randomUUID(), pid: process.pid, origin: "http://127.0.0.1:3773",
    port: 3773, startedAt: new Date().toISOString() };
  const save = state => writeFileSync(runtime, JSON.stringify(state));
  const refuse = code => assert.rejects(withOwner(dir, () => assert.fail("must not write")), { code });
  return { dir, file, lock, runtime, record, save, refuse };
}

test("an exited owner can leave runtime metadata without blocking the next offline operation", async t => {
  const { dir, runtime, record, lock, save } = setup(t);
  const pid = exitedPid();
  for (const ownerId of [record.ownerId, undefined]) {
    save({ ...record, pid, ownerId });
    const original = readFileSync(runtime);
    await withOwner(dir, ({ owned }) => {
      assert(owned());
      const other = new DatabaseSync(lock, { timeout: 0 });
      try { assert.throws(() => other.exec("BEGIN EXCLUSIVE"), { errcode: 5 }); }
      finally { other.close(); }
    });
    assert.deepEqual(readFileSync(runtime), original);
  }
});

test("a real ownership lock wins even without a runtime record", async t => {
  const { lock, refuse } = setup(t);
  const holder = new DatabaseSync(lock);
  try {
    holder.exec("BEGIN EXCLUSIVE");
    await refuse("server-running");
  } finally { holder.close(); }
});

test("a live recorded PID without the expected lock is inconclusive, never cleared", async t => {
  const { runtime, record, save, refuse } = setup(t);
  for (const ownerId of [record.ownerId, undefined]) {
    const current = { ...record, ownerId };
    save(current);
    await refuse("runtime-uncertain");
    assert.equal(readFileSync(runtime, "utf8"), JSON.stringify(current));
  }
});

test("Windows distinguishes a reused PID by process start time", { skip: process.platform !== "win32" }, async t => {
  const { dir, record, save } = setup(t);
  save({ ...record, startedAt: new Date(0).toISOString() });
  await withOwner(dir, ({ owned }) => assert(owned()));
});

test("a denied PID query is not evidence of exit and never sends a termination signal", async t => {
  const { record, save, refuse } = setup(t);
  save(record);
  const probe = t.mock.method(process, "kill", () => { throw Object.assign(new Error(), { code: "EPERM" }); });
  await refuse("runtime-uncertain");
  assert.deepEqual(probe.mock.calls.map(call => call.arguments), [[record.pid, 0]]);
});

test("malformed or redirected runtime data cannot authorize offline work", async t => {
  const { dir, runtime, record, save, refuse } = setup(t);
  const stale = { ...record, pid: exitedPid() };
  for (const raw of ["", "{", "[]", "{}", Buffer.alloc(65537), Buffer.of(0xff)]) {
    writeFileSync(runtime, raw);
    await refuse("runtime-uncertain");
  }
  for (const fields of [{ pid: 0 }, { pid: -1 }, { pid: 2 ** 32 }, { pid: "5" },
    { version: 2 }, { startedAt: "invalid" }, { ownerId: null }, { port: -1 }, { origin: "" }]) {
    save({ ...stale, ...fields });
    await refuse("runtime-uncertain");
  }
  save(stale);
  linkSync(runtime, join(dir, "other-file"));
  await refuse("runtime-uncertain");
});

test("appearance, replacement, rewrite or disappearance invalidates an offline operation", async t => {
  const { dir, runtime, record, save, lock, file } = setup(t);
  const stale = { ...record, pid: exitedPid() };
  const changed = async change => withOwner(dir, ({ owned }) => {
    assert(owned());
    change();
    assert(!owned());
  });
  await changed(() => save(stale));
  await changed(() => {
    renameSync(runtime, runtime + ".old");
    save(stale);
  });
  await changed(() => save({ ...stale, ownerId: randomUUID() }));
  await changed(() => unlinkSync(runtime));
  for (const path of [file, lock]) {
    if (path === lock && process.platform === "win32") {
      await withOwner(dir, ({ owned }) => {
        assert.throws(() => renameSync(path, path + ".old"), { code: "EBUSY" });
        assert(owned());
      });
      continue;
    }
    await changed(() => {
      renameSync(path, path + ".old");
      writeFileSync(path, "");
    });
  }
});
