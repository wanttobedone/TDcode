import { test } from "node:test";
import { strict as assert } from "node:assert";
import { appendFileSync, existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { join, basename } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fixture, meta, turn, line, thread, nativeId, environment, assistantId, userId } from "./fixture.mjs";
import { createAudit } from "../src/audit.mjs";
import { readSnapshot, readT3Snapshot } from "../src/t3-read.mjs";
import { createReader } from "../src/codex-read.mjs";
import { summarize, renderPreview, displayPayload } from "../src/report.mjs";
import { compareHistory } from "../src/compare.mjs";

const inspect = f => createAudit(f.homes).inspect(thread);
const bytes = f => [f.state, f.index, f.log].map(name => readFileSync(name));
const assertHeld = (result, reason) => {
  assert(result.blockers.includes(reason), reason + " missing in " + result.blockers);
  assert.deepEqual(displayPayload(result).segments, []);
  assert.equal(summarize(result).state, "hold");
};

test("only complete item events count; repeated identical prompts stay distinct", t => {
  const f = fixture(t, { extra: turn(2, { rich: true, interrupted: true }) + turn(3) + turn(4) });
  const original = bytes(f);
  const audit = createAudit(f.homes);
  const first = audit.inspect(thread);
  const summary = summarize(first);
  assert.deepEqual(first.blockers, []);
  assert.equal(first.lastCommon.t3Id, assistantId(1));
  assert.equal(first.lastCommon.id, "msg_1");
  assert.equal(first.segments[0].before, null);
  assert.equal(first.segments[0].after, assistantId(1));
  assert.deepEqual(summary.turns.map(r => [r.status, r.messages]),
    [["interrupted", 5], ["completed", 2], ["completed", 2]]);
  assert.equal(summary.t3.nullSearchText, 2);
  assert.deepEqual(summary.total, { turns: 3, messages: 9, input: 3, reply: 1, question: 1, notice: 1,
    progress: 1, final: 2, attachments: 1, unknown: 0, otherItems: 1 });
  const visible = displayPayload(first);
  const rows = visible.segments[0].turns.flatMap(t => t.messages);
  assert.deepEqual(rows.map(r => r.phase), ["input", "progress", "question", "reply", "notice",
    "input", "final", "input", "final"]);
  assert.equal(rows[3].text, "样本\n第二组");
  assert.equal(rows.filter(r => r.text === "继续上次的实验").length, 3);
  assert.equal(new Set(rows.map(r => r.id)).size, rows.length);
  assert.doesNotMatch(JSON.stringify(visible), /PRIVATE_|NEVER_EXECUTE|invalid\.example|第 1 轮完成|native-fixture/);
  assert.doesNotMatch(renderPreview(first), /样本|继续上次|第 3 轮|PRIVATE_|native-fixture/);
  const again = audit.inspect(thread);
  assert.equal(again.source.parsedBytes, 0);
  assert.deepEqual(displayPayload(again), visible);
  assert.deepEqual(displayPayload(inspect(f)), visible);
  assert.deepEqual(bytes(f), original);
});

test("read transactions see a live WAL and reject writes and creation", t => {
  const f = fixture(t, { wal: true, extra: turn(2) });
  assert(existsSync(f.state + "-wal") && existsSync(f.index + "-wal"));
  const original = [f.state, f.state + "-wal", f.index, f.index + "-wal"].map(p => readFileSync(p));
  assert.equal(summarize(inspect(f)).total.turns, 1);
  assert.throws(() => readSnapshot(f.index, db => db.exec("DELETE FROM threads")), /readonly|read-only/i);
  assert.deepEqual([f.state, f.state + "-wal", f.index, f.index + "-wal"].map(p => readFileSync(p)), original);
  const path = join(f.dir, "unknown.sqlite");
  assert.throws(() => readSnapshot(path, () => null));
  assert(!existsSync(path));
});

test("incremental reader stops at LF even if UTF-8, JSON, or a turn is unfinished", t => {
  const f = fixture(t);
  const audit = createAudit(f.homes);
  const initial = audit.inspect(thread);
  assert.equal(summarize(initial).state, "no-new-turns");
  const data = Buffer.from(turn(2, { answer: "中文试验🌊" }));
  const split = data.indexOf("中") + 1;
  f.append(data.subarray(0, split));
  const fragment = audit.inspect(thread);
  assertHeld(fragment, "partial");
  assertHeld(fragment, "active");
  assert.equal(fragment.source.parsedBytes, split);
  const offset = fragment.source.offset;
  assert(offset > initial.source.offset && offset < initial.source.offset + split);
  f.append(data.subarray(split));
  const complete = audit.inspect(thread);
  assert.equal(complete.source.parsedBytes, data.length - offset + initial.source.offset);
  assert.equal(complete.segments[0].turns[0].messages[1].text, "中文试验🌊");
  assert.deepEqual(complete.blockers, []);
  assert.equal(audit.inspect(thread).source.parsedBytes, 0);
  assert.deepEqual(displayPayload(complete), displayPayload(inspect(f)));
});

test("a held snapshot never acquires messages from a later read", t => {
  const f = fixture(t, { extra: turn(2, { open: true }) });
  const read = createReader();
  const before = read(f.log, nativeId);
  f.append(line("event_msg", { type: "turn_aborted", turn_id: "turn-2" }) + turn(3));
  const next = read(f.log, nativeId);
  assert.deepEqual(before.turns.map(r => r.status), ["completed", "open"]);
  assert.deepEqual(next.turns.map(r => r.status), ["completed", "interrupted", "completed"]);
});

test("a large item may cross several buffers; the last line is read only when complete", t => {
  const answer = "甲乙🌐".repeat(150000);
  const data = turn(2, { answer });
  const f = fixture(t, { extra: data.slice(0, -1) });
  const audit = createAudit(f.homes);
  assertHeld(audit.inspect(thread), "partial");
  f.append("\n");
  const complete = audit.inspect(thread);
  assert.equal(complete.segments[0].turns[0].messages.at(-1).text, answer);
  assert.equal(complete.source.parsedBytes, Buffer.byteLength(data.trimEnd().split("\n").at(-1)) + 1);
});

test("an intervening desktop turn gets both anchors; a later native import removes the gap", t => {
  const f = fixture(t, { extra: turn(2) + turn(3) + turn(4) });
  f.project(3, 2);
  const r = inspect(f);
  assert.deepEqual(r.blockers, []);
  assert.deepEqual(r.segments.map(s => [s.after, s.before, s.turns.map(t => t.id)]), [
    [assistantId(1), userId(3), ["turn-2"]], [assistantId(3), null, ["turn-4"]],
  ]);
  f.project(4, 3);
  assert.equal(summarize(inspect(f)).total.turns, 1);
  const f2 = fixture(t, { extra: turn(2) });
  const audit = createAudit(f2.homes);
  assert.equal(audit.inspect(thread).segments.length, 1);
  f2.project(2, 2);
  assert.equal(summarize(audit.inspect(thread)).state, "no-new-turns");
});

test("unmapped user IDs and different text in a shared turn remain review items", t => {
  const f = fixture(t, { first: turn(1, { client: null }), extra: turn(2) });
  const audit = createAudit(f.homes);
  const first = audit.inspect(thread);
  assert.equal(first.review.noClientId, 1);
  assert.equal(first.review.clientIdMatches, 0);
  assert.equal(first.segments[0].turns.length, 1);
  f.editT3("UPDATE {prefix}messages SET payload_json = json_set(payload_json, '$.text', 'different') WHERE role='assistant'");
  const changed = audit.inspect(thread);
  assert.equal(changed.review.differences, 1);
  assert.equal(changed.lastCommon, null);
  assertHeld(changed, "unanchored");
});

test("bad identifiers, different environments and deleted bindings never return another conversation", t => {
  const f = fixture(t, { extra: turn(2) });
  const a = createAudit(f.homes);
  for (const [input, code] of [["", "invalid-id"], ["x' OR 1=1 --", "no-thread"], ["unrelated", "no-binding"]])
    assert.throws(() => a.inspect(input), { code });
  assert.throws(() => a.inspect(thread, "different"), { code: "environment" });
  writeFileSync(f.envFile, "changed");
  assert.throws(() => a.inspect(thread), { code: "environment" });
  writeFileSync(f.envFile, environment);
  f.editT3("UPDATE {prefix}threads SET deleted_at='2026'");
  assert.throws(() => a.inspect(thread), { code: "no-thread" });
});

test("index cannot point to a different project, older history mode or missing page", t => {
  const f = fixture(t);
  const other = join(f.dir, basename(f.log));
  copyFileSync(f.log, other);
  f.editIndex("UPDATE threads SET rollout_path=?", other);
  assert.throws(() => inspect(f), { code: "bad-path" });
  f.editIndex("UPDATE threads SET rollout_path=?, history_mode='legacy'", f.log);
  assert.throws(() => inspect(f), { code: "unsupported-mode" });
  f.editIndex("UPDATE threads SET archived=1");
  assert.throws(() => inspect(f), { code: "archived" });
  f.editIndex("DELETE FROM threads");
  assert.throws(() => inspect(f), { code: "no-session" });
});

test("two owners or weak/branched references are never auto-merged", t => {
  const f = fixture(t);
  f.editT3("UPDATE {prefix}provider_threads SET payload_json=json_set(payload_json,'$.nativeThreadRef.strength','weak') WHERE driver='codex'");
  assert.throws(() => inspect(f), { code: "weak-binding" });
  f.editT3("UPDATE {prefix}provider_threads SET payload_json=json_set(payload_json,'$.nativeThreadRef.strength','strong') WHERE driver='codex'");
  f.editT3("INSERT INTO {prefix}provider_threads SELECT 'unrelated','other',provider,driver,provider_instance_id,status,payload_json FROM {prefix}provider_threads WHERE driver='codex'");
  assert.throws(() => inspect(f), { code: "ambiguous-binding" });
  f.editT3("UPDATE {prefix}threads SET payload_json=json_set(payload_json,'$.lineage.parentThreadId','parent')");
  assert.throws(() => inspect(f), { code: "branch" });
});

test("source errors fail closed and partial reads do not poison future scans", t => {
  for (const [head, code] of [[meta({ id: "wrong" }), "wrong-session"], [meta({ forked_from_id: "x" }), "branch"],
    [meta({ history_base: "elsewhere" }), "incomplete"], [meta({ history_mode: "legacy" }), "unsupported-mode"]])
    assert.throws(() => inspect(fixture(t, { head })), { code });
  const f = fixture(t);
  const audit = createAudit(f.homes);
  audit.inspect(thread);
  f.append("broken record\n");
  assert.throws(() => audit.inspect(thread), { code: "bad-record" });
  writeFileSync(f.log, meta() + turn(1) + turn(2));
  assert.equal(summarize(audit.inspect(thread)).total.messages, 2);
  writeFileSync(f.log, meta() + turn(1));
  assertHeld(audit.inspect(thread), "replaced");
});

test("on source conflicts the bridge never gets a partial display", t => {
  for (const [extra, code] of [
    [turn(2, { open: true }), "active"],
    [turn(2, { unknown: true }), "unknown-item"],
    [turn(2, { messageId: "msg_1" }), "duplicate-id"],
    [turn(2, { client: "user-1" }), "duplicate-client"],
    [turn(2) + line("event_msg", { type: "thread_rolled_back", num_turns: 1 }), "branch"],
    [turn(2) + line("history_base", {}), "incomplete"],
    [turn(2, { open: true }) + turn(3), "overlap"],
  ]) assertHeld(inspect(fixture(t, { extra })), code);
});

test("concurrent runs, orphan runs, missing items and rewinds stop the overlay", t => {
  const f = fixture(t, { extra: turn(2) });
  const cached = createReader()(f.log, nativeId);
  for (const [mutate, reason] of [
    [r => { r.runs[0].status = "waiting"; }, "active"],
    [r => { r.binding.status = "active"; }, "active"],
    [r => { r.runs[0].status = "rolled_back"; }, "branch"],
    [r => { r.turns[0].nativeId = "gone"; }, "alignment"],
    [r => { r.turns[0].session = "other"; }, "alignment"],
    [r => { r.items = []; }, "unanchored"],
    [r => { r.messages[0].streaming = 1; }, "active"],
    [r => { r.turns[0].status = "interrupted"; }, "turn-status"],
    [r => { r.messages[1].role = "user"; }, "identity-conflict"],
    [r => { r.runs.push({ id: "later", ordinal: 2, status: "completed", providerThread: "unrelated" }); }, "unanchored"],
  ]) {
    const snapshot = readT3Snapshot(f.homes.t3Home, thread);
    mutate(snapshot);
    assertHeld(compareHistory(snapshot, cached), reason);
  }
});

test("CLI emits a redacted preview only and distinguishes pending from failure", t => {
  const f = fixture(t, { extra: turn(2, { answer: "DO_NOT_OUTPUT_CONTENT" }) });
  const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("../inspect.mjs", import.meta.url)),
    "--thread", ...args, "--json"], { encoding: "utf8", windowsHide: true, env: {
      SystemRoot: process.env.SystemRoot, T3CODE_HOME: f.homes.t3Home, CODEX_HOME: f.homes.codexHome } });
  const ok = cli("https://app.t3.codes/threads/" + environment + "/" + thread);
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).total.turns, 1);
  assert.doesNotMatch(ok.stdout + ok.stderr, /DO_NOT_OUTPUT|native-fixture|environment-fixture|rollout-|fixture-[a-z0-9]+/i);
  appendFileSync(f.log, "{");
  const pending = cli(thread);
  assert.equal(pending.status, 2);
  assert.equal(JSON.parse(pending.stdout).state, "hold");
  const failed = cli("absent");
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stderr).code, "no-thread");
});
