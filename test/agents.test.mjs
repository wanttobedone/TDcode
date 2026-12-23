import { test } from "node:test";
import { strict as assert } from "node:assert";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { agentFixture, header, lines, question, response, session } from "./agent-fixture.mjs";
import { userId, assistantId, thread, stamp } from "./fixture.mjs";
import { createAudit } from "../src/audit.mjs";
import { nativeQueue } from "../src/native-queue.mjs";
import { authorizedPlan, excludePersisted } from "../src/native-plan.mjs";
import { readT3Snapshot } from "../src/t3-read.mjs";
import { displayPayload, summarize, renderPreview, agentName } from "../src/report.mjs";

for (const kind of ["claude", "gemini"]) {
  test(kind + " / match exact run boundaries and retain repeated prompts without tool or private context", t => {
    const f = agentFixture(t, kind);
    assert.equal(f.audit.plan(thread).rows.length, 0);
    f.append(f.turn(2, { rich: true }));
    f.append(f.turn(3, { shared: true }));
    f.project(3, 2);
    f.append(f.turn(4));
    const original = [f.file, f.state].map(path => readFileSync(path));
    const r = f.audit.inspect(thread);
    assert.deepEqual(r.blockers, []);
    assert.deepEqual(r.segments.map(s => [s.after, s.before]), [[assistantId(1), userId(3)], [assistantId(3), null]]);
    const summary = summarize(r);
    assert.equal(summary.agent, agentName(kind));
    assert.equal(summary.total.turns, 2);
    assert.equal(summary.total.messages, 5);
    assert.equal(summary.total.attachments, 1);
    const shown = displayPayload(r);
    assert.equal(shown.kind, kind);
    assert.deepEqual(shown.segments.flatMap(s => s.turns.flatMap(t => t.messages.map(m => m.text))),
      [question, "处理中", response(2), question, response(4)]);
    assert.doesNotMatch(JSON.stringify(shown), /PRIVATE|t3_code_instructions/);
    assert.doesNotMatch(renderPreview(r), /PRIVATE|再试一次|结果 2/);
    assert.equal(f.audit.inspect(thread).source.parsedBytes, 0);
    const plan = f.audit.plan(thread);
    assert.equal(plan.rows.length, 5);
    assert.equal(new Set(plan.rows.map(m => m.id)).size, 5);
    assert(plan.rows[0].text.includes(agentName(kind)));
    assert.doesNotMatch(JSON.stringify(plan), /PRIVATE/);
    assert.equal(createAudit(f.homes).plan(thread).digest, plan.digest);
    assert.deepEqual([f.file, f.state].map(path => readFileSync(path)), original);
  });

  test(kind + " / approvals only protect the reconciled prefix, source changes and rebinding invalidate it", t => {
    const f = agentFixture(t, kind);
    f.append(f.turn(2));
    const q = nativeQueue(join(f.dir, "queue"), f.audit);
    const plan = f.audit.plan(thread);
    q.approve(thread, plan.digest);
    const ticket = q.pending(thread);
    f.append(f.turn(3));
    assert(!plan.sameSource());
    const updated = f.audit.plan(thread);
    assert.equal(authorizedPlan(updated, ticket).rows.length, 2);
    assert.equal(authorizedPlan(updated, ticket).deferred.length, 2);
    f.editT3("UPDATE {prefix}provider_threads SET provider_instance_id='changed',provider='changed' WHERE provider_instance_id='local'");
    assert.throws(() => authorizedPlan(f.audit.plan(thread), ticket), /approval-changed/);
    assert.doesNotMatch(JSON.stringify(ticket), /再试一次|结果|\\.jsonl/);
  });

  test(kind + " / interrupted source, ambiguous owner and missing anchor never authorize an import", t => {
    const f = agentFixture(t, kind);
    f.append(f.turn(2).slice(0, 1));
    assert(f.audit.inspect(thread).blockers.includes("active"));
    assert.throws(() => f.audit.plan(thread), /unsafe-history/);
    f.append(f.turn(2).slice(1));
    assert.equal(f.audit.plan(thread).rows.length, 2);
    const old = f.audit.inspect(thread);
    f.editT3("UPDATE {prefix}turn_items SET payload_json=json_set(payload_json,'$.nativeItemRef.nativeId','other') WHERE type='assistant_message'");
    assert(f.audit.inspect(thread).blockers.includes("alignment"));
    assert.throws(() => f.audit.plan(thread), /unsafe-history/);
    assert.equal(old.blockers.length, 0);
    const dir = kind === "gemini" ? join(f.home, "tmp", "other", "chats") : join(f.home, "projects", "other");
    mkdirSync(dir, { recursive: true });
    copyFileSync(f.file, join(dir, basename(f.file)));
    assert.throws(() => f.audit.inspect(thread), /ambiguous-binding/);
  });

  test(kind + " / no cross-provider collisions or stale approvals after a provider switch", t => {
    const f = agentFixture(t, kind);
    f.append(f.turn(2));
    const snapshot = readT3Snapshot(f.homes.t3Home, thread);
    const r = f.audit.inspect(thread);
    const plan = f.audit.plan(thread);
    const previous = ["tdcode:history:v1:final:old", "tdcode:history:v1:" +
      (kind === "gemini" ? "claude" : "gemini") + ":other:final:old"];
    for (const id of previous) {
      snapshot.messages.push({ id, run: null });
      snapshot.items.push({ messageId: id, run: null });
    }
    assert.deepEqual(excludePersisted(snapshot, r), r);
    snapshot.messages.push({ id: plan.rows[0].id, run: null });
    assert.deepEqual(excludePersisted(snapshot, r).blockers, ["persisted-conflict"]);
    f.editT3("UPDATE {prefix}provider_threads SET driver='antigravity' WHERE provider_instance_id='local'");
    assert.throws(() => f.audit.inspect(thread), /unsupported-agent/);
  });
}

test("Claude / parent chain, cursor and repeated block identity are checked independently", t => {
  const f = agentFixture(t, "claude");
  const broken = f.turn(2);
  broken[0].parentUuid = "prompt-1";
  f.append(broken);
  assert.throws(() => f.audit.inspect(thread), /branch/);
  broken[0].parentUuid = "end-1";
  broken[1].isSidechain = true;
  f.save();
  assert.throws(() => f.audit.inspect(thread), /branch/);
  broken[1].isSidechain = false;
  broken[1].sessionId = "other-session";
  f.save();
  assert.throws(() => f.audit.inspect(thread), /wrong-session/);
  broken[1].sessionId = session;
  broken[1].uuid = "end-1";
  f.save();
  assert.throws(() => f.audit.inspect(thread), /duplicate-id/);
  broken[1].uuid = "end-2";
  f.save();
  f.editT3("UPDATE {prefix}provider_turns SET payload_json=json_set(payload_json,'$.nativeTurnRef.nativeId','turn:synthetic')");
  assert(f.audit.inspect(thread).blockers.includes("alignment"));
});

test("Claude / split text, new external CLI inputs and partial lines", t => {
  const f = agentFixture(t, "claude");
  const pair = f.turn(2);
  f.append(pair.slice(0, 1));
  const open = f.audit.inspect(thread);
  assert(open.blockers.includes("active"));
  appendFileSync(f.file, JSON.stringify(pair[1]));
  assert(f.audit.inspect(thread).blockers.includes("partial"));
  appendFileSync(f.file, "\n");
  assert.equal(f.audit.plan(thread).rows.length, 2);
  assert(open.blockers.includes("active"));
  const extra = { ...pair[1], parentUuid: "end-2", uuid: "last", message: {
    ...pair[1].message, content: [{ type: "text", text: "下一段" }],
  }};
  f.append([extra]);
  assert.deepEqual(f.audit.plan(thread).rows.map(row => row.phase), ["input", "progress", "final"]);
});

test("Gemini CLI / short filename collisions, corrected text, metadata and rewind", t => {
  const f = agentFixture(t, "gemini");
  const other = join(f.folder, "session-other-" + session.slice(0, 8) + ".jsonl");
  writeFileSync(other, lines([{ ...header, sessionId: session + "-other" }]));
  f.append([{ $set: { lastUpdated: stamp(1, 4) } }, ...f.turn(2), { $patch: {
    updates: [{ id: "end-2", content: [{ text: "更正" }] }],
  } }]);
  assert.equal(f.audit.plan(thread).rows[1].text, "更正");
  f.append([{ $rewindTo: "prompt-2" }]);
  assert.throws(() => f.audit.inspect(thread), /branch/);
  assert.throws(() => f.audit.plan(thread), /branch/);
});

test("Gemini CLI / legacy snapshot and display text without embedded context", t => {
  const f = agentFixture(t, "gemini", { json: true });
  assert.equal(f.audit.plan(thread).turns, 0);
  const pair = f.turn(2);
  pair[0].displayContent = [{ text: "用户写的原文" }];
  pair[0].content = [{ text: "PRIVATE_EXPANDED_FILE" }];
  f.append(pair);
  assert.deepEqual(f.audit.plan(thread).rows.map(r => r.text), ["用户写的原文", response(2)]);
  assert.equal(f.audit.inspect(thread).source.parsedBytes, 0);
  f.append(f.turn(3));
  assert.equal(f.audit.plan(thread).turns, 2);
  writeFileSync(f.file, JSON.stringify({ ...header, lastUpdated: stamp(3, 12), messages: f.records }, null, 2));
  assert.deepEqual(f.audit.inspect(thread).blockers, []);
  f.records[3].content = "改变已读的回答";
  f.save();
  assert.deepEqual(f.audit.inspect(thread).blockers, ["replaced"]);
  assert.equal(f.audit.plan(thread).rows[1].text, "改变已读的回答");
  writeFileSync(f.file, JSON.stringify({ ...header, messages: [], kind: "subagent" }));
  assert.throws(() => createAudit(f.homes).plan(thread), /branch/);
});

test("Gemini CLI / later patches can complete a previously unfinished turn without a stale hold", t => {
  const f = agentFixture(t, "gemini");
  const second = f.turn(2);
  second[1].content = "";
  f.append([...second, ...f.turn(3)]);
  assert(f.audit.inspect(thread).blockers.includes("overlap"));
  f.append([{ $patch: { id: "end-2", content: response(2) } }]);
  assert.deepEqual(f.audit.inspect(thread).blockers, []);
  assert.equal(f.audit.plan(thread).turns, 2);
});

test("Gemini CLI / ambiguous or timestamp-only association is rejected", t => {
  const f = agentFixture(t, "gemini");
  const pair = f.turn(2);
  pair[1].content = response(1);
  pair[0].timestamp = stamp(1, 9);
  pair[1].timestamp = stamp(1, 10);
  f.append(pair);
  assert(f.audit.inspect(thread).blockers.includes("alignment"));
  assert.throws(() => f.audit.plan(thread), /unsafe-history/);
  const invalid = agentFixture(t, "gemini");
  invalid.editT3("UPDATE {prefix}turn_items SET payload_json=json_set(payload_json,'$.text','unrelated') WHERE type='user_message'");
  assert(invalid.audit.inspect(thread).blockers.includes("alignment"));
  const conflict = agentFixture(t, "gemini");
  conflict.editT3("UPDATE {prefix}messages SET payload_json=json_set(payload_json,'$.text','unrelated') WHERE role='user'");
  assert(conflict.audit.inspect(thread).blockers.includes("alignment"));
});
