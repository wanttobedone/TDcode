import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, thread, environment, turn } from "./fixture.mjs";
import { createAudit } from "../src/audit.mjs";
import { applyPending } from "../src/native-offline.mjs";
import { nativeQueue } from "../src/native-queue.mjs";
import { fingerprint } from "../src/native-plan.mjs";
import { AuditError } from "../src/errors.mjs";

function prepared(t) {
  const f = fixture(t, { extra: turn(2) });
  const audit = createAudit(f.homes);
  const directory = join(f.dir, "pending");
  const backups = join(f.dir, "backups");
  writeFileSync(join(f.homes.t3Home, "userdata", "server-owner.sqlite"), "");
  f.editT3("CREATE TABLE orchestration_events(sequence INTEGER)");
  f.editT3("INSERT INTO orchestration_events VALUES(1)");
  const queue = nativeQueue(directory, audit);
  queue.approve(thread, audit.plan(thread).digest);
  const ticket = queue.pending(thread);
  return { ...f, queue, ticket, options: { homes: f.homes, backups, directory } };
}

test("a verified rollback returns the same approval, without recording conversation text", async t => {
  const { queue, ticket, options, state } = prepared(t);
  const old = readFileSync(state);
  const writer = () => {
    assert.throws(() => queue.pending(thread), /approval-inflight/);
    throw new AuditError("source-changed");
  };
  await assert.rejects(applyPending({ ...options, writer }), /source-changed/);
  assert.deepEqual(queue.list(), [ticket]);
  assert.deepEqual(readFileSync(state), old);
  assert.equal(readdirSync(options.directory).length, 1);
  assert.doesNotMatch(readFileSync(join(options.directory, readdirSync(options.directory)[0]), "utf8"),
    /继续上次|第 2 轮完成/);
});

test("a crash or lost commit acknowledgement never initiates a second write", async t => {
  for (const lost of [false, true]) {
    const { queue, ticket, options, editT3 } = prepared(t);
    if (lost) {
      await assert.rejects(applyPending({ ...options, writer() {
        editT3("INSERT INTO orchestration_events VALUES (2)");
        throw new AuditError("busy");
      } }), /approval-inflight/);
    } else queue.claim(thread, ticket.digest);
    assert.throws(() => queue.list(), /approval-inflight/);
    assert.throws(() => queue.approve(thread, ticket.digest), /approval-inflight/);
    assert.throws(() => queue.cancel(thread, ticket.digest), /approval-inflight/);
    const skipped = [];
    assert.deepEqual(await applyPending({ ...options, onSkipped: error => skipped.push(error.code),
      writer: () => assert.fail("提交状态不明时不应自动写入") }), []);
    assert.deepEqual(skipped, ["approval-inflight"]);
    assert(readdirSync(options.directory)[0].endsWith(".inflight"));
  }
});

test("an invalid or missing source in another thread does not consume a valid approval", async t => {
  const { queue, ticket, options } = prepared(t);
  const absent = { ...ticket, thread: "unrelated" };
  writeFileSync(join(options.directory, fingerprint([environment, absent.thread]) + ".json"), JSON.stringify(absent));
  writeFileSync(join(options.directory, "0".repeat(64) + ".json"), "{}");
  const skipped = [];
  const attempted = [];
  const applied = await applyPending({ ...options, onSkipped: error => skipped.push(error.code),
    writer(_file, plan) { attempted.push(plan.digest); throw new AuditError("source-changed"); } });
  assert.deepEqual(applied, []);
  assert.deepEqual(attempted, [ticket.digest]);
  assert.deepEqual(skipped.sort(), ["invalid-approval", "no-binding", "source-changed"]);
  assert.deepEqual(queue.pending(thread), ticket);
  assert.deepEqual(queue.pending(absent.thread), absent);
});
