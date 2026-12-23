// 记录文件被触碰、替换或改写之后的回归测试。无害变化要照常预览，真正的改动要挡住旧确认。
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAudit } from "../src/audit.mjs";
import { safeCode } from "../src/errors.mjs";
import { applyPending } from "../src/native-offline.mjs";
import { authorizedPlan } from "../src/native-plan.mjs";
import { nativeQueue } from "../src/native-queue.mjs";
import { displayPayload } from "../src/report.mjs";
import { agentFixture } from "./agent-fixture.mjs";
import { fixture, meta, thread, turn } from "./fixture.mjs";

// 首行和第三轮各超过 4 KB。只抽查文件首尾的实现看不到第二轮的改动。
const head = meta({ note: "x".repeat(5000) });
const third = turn(3, { answer: "较长的回复".repeat(600) });
const log = answer => head + turn(1) + turn(2, { answer }) + third;
const original = log("第 2 轮完成");
const altered = log("第 2 轮失败");

const stat = s => statSync(s.log, { bigint: true });
const touch = s => { const later = new Date(Date.now() + 60000); utimesSync(s.log, later, later); };

// Windows 的实时扫描可能短暂占用刚写完的文件。只对占用类错误稍等重试，其余照常抛出。
function rename(from, to) {
  for (let left = 40; ; left--) {
    try { return renameSync(from, to); }
    catch (error) {
      if (!left || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

// 先写完临时文件再改名覆盖，文件编号必然不同。
function swap(s, data) {
  const { ino } = stat(s);
  writeFileSync(s.log + ".new", data);
  rename(s.log + ".new", s.log);
  assert.notEqual(stat(s).ino, ino);
}

// 页面内容与写入摘要一起比较。读取字节数属于性能数据，不参与。
function view(audit) {
  const { result, plan } = audit.preview(thread);
  return { ...displayPayload(result), digest: plan?.digest ?? null };
}
const independent = s => view(createAudit(s.homes));

function synced(f) {
  // 起始时间放在过去，之后的每次写入都必然改变修改时间，不受时钟精度影响。
  const past = new Date(Date.UTC(2026, 0, 2));
  utimesSync(f.log, past, past);
  const audit = createAudit(f.homes);
  const directory = join(f.dir, "queue");
  const queue = nativeQueue(directory, audit);
  const shown = view(audit);
  const plan = audit.plan(thread);
  queue.approve(thread, shown.digest);
  return { ...f, audit, directory, queue, shown, plan, ticket: queue.pending(thread) };
}
const codex = t => synced(fixture(t, { head: "", first: original }));

// 自动刷新走 inspect。首次读取报错就会清空页面上的历史，所以不接受“再点一次才恢复”。
function assertIntact(s) {
  const { digest, ...shown } = s.shown;
  assert.deepEqual(displayPayload(s.audit.inspect(thread)), shown);
  for (let i = 0; i < 2; i++) assert.deepEqual(view(s.audit), s.shown);
  const plan = s.audit.plan(thread);
  assert.deepEqual(authorizedPlan(plan, s.ticket).rows, s.plan.rows);
  assert.equal(plan.digest, digest);
  assert.equal(plan.sameSource(), true);
}

// 允许提示一次“已替换”。再次核对同一份文件，必须与没有任何缓存的新进程结果相同。
function recheck(s) {
  const expected = independent(s);
  const first = view(s.audit);
  if (first.blockers.includes("replaced")) assert.deepEqual([first.segments, first.digest], [[], null]);
  else assert.deepEqual(first, expected);
  for (let i = 0; i < 2; i++) assert.deepEqual(view(s.audit), expected);
  return expected;
}

const refused = error => ["approval-changed", "unsafe-history"].includes(error.code);
// 首次核对、提示之后和新进程三种情形下，旧确认都不能通过。
function assertRefused(s) {
  assert.equal(s.plan.sameSource(), false);
  for (const audit of [s.audit, s.audit, s.audit, createAudit(s.homes)])
    assert.throws(() => authorizedPlan(audit.plan(thread), s.ticket), refused);
}

const harmless = {
  "modified time only": touch,
  "renamed away and back": s => { rename(s.log, s.log + ".moved"); rename(s.log + ".moved", s.log); },
  "same bytes rewritten in place": s => writeFileSync(s.log, readFileSync(s.log)),
  "same bytes swapped in atomically": s => swap(s, readFileSync(s.log)),
};
for (const [change, apply] of Object.entries(harmless)) {
  test("unchanged content / " + change + " keeps the preview, digest and approval on the first read", t => {
    const s = codex(t);
    const metadata = () => { const { ino, mtimeNs, ctimeNs } = stat(s); return [ino, mtimeNs, ctimeNs]; };
    for (let i = 0; i < 2; i++) {
      const before = metadata();
      apply(s);
      assert.notDeepEqual(metadata(), before);
      assert.equal(readFileSync(s.log, "utf8"), original);
      assertIntact(s);
    }
    // 重复点击已有的确认，或看过预览后才点确认，中间发生同样的变化时原摘要仍然有效。
    for (const cancel of [false, true]) {
      if (cancel) s.queue.cancel(thread, s.ticket.digest);
      apply(s);
      assert.equal(s.queue.approve(thread, s.ticket.digest).pending, true);
    }
  });
}

const growth = {
  "appended in place": s => s.append(turn(4)),
  "appended after a timestamp-only change": s => { touch(s); s.audit.inspect(thread); s.append(turn(4)); },
  "delivered by an atomic swap": s => swap(s, original + turn(4)),
};
for (const [change, apply] of Object.entries(growth)) {
  test("new tail / a turn " + change + " is shown at once but stays outside the old approval", t => {
    const s = codex(t);
    apply(s);
    const next = view(s.audit);
    assert.deepEqual(next.blockers, []);
    assert.deepEqual(next, independent(s));
    const { turns } = next.segments[0];
    assert.deepEqual(turns.map(r => r.id), ["turn-2", "turn-3", "turn-4"]);
    assert.deepEqual(turns.slice(0, 2), s.shown.segments[0].turns);
    assert.notEqual(next.digest, s.ticket.digest);
    for (const audit of [s.audit, createAudit(s.homes)]) {
      const plan = authorizedPlan(audit.plan(thread), s.ticket);
      assert.deepEqual(plan.rows, s.plan.rows);
      assert.equal(plan.deferred.length, 2);
    }
  });
}

test("new tail / a half-written line never counts as confirmed, even if it is dropped and written again", t => {
  const s = codex(t);
  swap(s, original + turn(4).slice(0, 60));
  const held = view(s.audit);
  assert.deepEqual(held.blockers, ["partial"]);
  assert.equal(held.prefixOnly, true);
  assert.deepEqual(held.segments, s.shown.segments);
  writeFileSync(s.log, original);
  assert.deepEqual(recheck(s), s.shown);
  s.append(turn(4));
  assert.deepEqual(view(s.audit), independent(s));
  assert.equal(view(s.audit).segments[0].turns.length, 3);
});

const writes = { "in place": (s, data) => writeFileSync(s.log, data), atomically: swap };
const changes = {
  "same size, outside the first and last 4 KB": altered,
  "middle rewritten and a new turn added": altered + turn(4),
  "shared turn before the approved ones rewritten": original.replaceAll("第 1 轮完成", "第 1 轮失败"),
  "last approved turn cut off": head + turn(1) + turn(2),
  "all approved turns cut off": head + turn(1),
  "cut inside an approved line": original.slice(0, -40),
  "cut, then regrown past the old size": head + turn(1) + turn(2) + turn(4, { answer: "另一轮的回复".repeat(700) }),
};
for (const [how, write] of Object.entries(writes)) {
  for (const [change, data] of Object.entries(changes)) {
    test("changed " + how + " / " + change + ": old approval refused, recheck recovers", t => {
      // 先刷新页面或先核对旧确认，任何一方都不能替另一方消掉这次改动。
      for (const steps of [[assertRefused, recheck], [recheck, assertRefused]]) {
        const s = codex(t);
        write(s, data);
        assert.notEqual(readFileSync(s.log, "utf8"), original);
        for (const step of steps) step(s);
        assert.notEqual(independent(s).digest, s.ticket.digest);
      }
    });
  }
}

test("changed content needs its own confirmation; the stored one is neither upgraded nor reusable", t => {
  const s = codex(t);
  swap(s, altered);
  const next = recheck(s);
  assert.deepEqual(s.queue.list(), [s.ticket]);
  assert.equal(s.queue.propose(thread).digest, s.ticket.digest);
  for (const digest of [s.ticket.digest, next.digest])
    assert.throws(() => s.queue.approve(thread, digest), { code: "approval-changed" });
  s.queue.cancel(thread, s.ticket.digest);
  assert.throws(() => s.queue.approve(thread, s.ticket.digest), { code: "approval-changed" });
  assert.deepEqual(s.queue.list(), []);
  const proposal = s.queue.propose(thread);
  assert.deepEqual([proposal.digest, proposal.pending], [next.digest, false]);
  s.queue.approve(thread, next.digest);
  const plan = createAudit(s.homes).plan(thread);
  assert(authorizedPlan(plan, s.queue.pending(thread)).rows.some(r => r.text === "第 2 轮失败"));
  assert.throws(() => authorizedPlan(plan, s.ticket), { code: "approval-changed" });

  // 页面还停在旧内容时点确认。不管原来有没有确认单，连续点击都不能因为提示已经消失而通过。
  for (const pending of [true, false]) {
    const late = codex(t);
    if (!pending) late.queue.cancel(thread, late.ticket.digest);
    swap(late, altered);
    for (let i = 0; i < 3; i++) assert.throws(() => late.queue.approve(thread, late.ticket.digest), refused);
    assert.deepEqual(late.queue.list(), pending ? [late.ticket] : []);
  }
});

test("the offline import refuses an outdated approval before taking a backup or writing", async t => {
  const s = codex(t);
  writeFileSync(join(s.homes.t3Home, "userdata", "server-owner.sqlite"), "");
  const options = { homes: s.homes, directory: s.directory, backups: join(s.dir, "backups"),
    writer: () => assert.fail("旧确认不能进入写入步骤") };
  for (const data of [altered, altered + turn(4), head + turn(1)]) {
    swap(s, data);
    await assert.rejects(applyPending(options), refused);
    assert.deepEqual(s.queue.list(), [s.ticket]);
    assert(!existsSync(options.backups));
  }
});

test("a replacement warning clears after one recheck and does not return with later harmless changes", t => {
  const s = codex(t);
  swap(s, altered);
  const next = recheck(s);
  for (const apply of Object.values(harmless)) {
    apply(s);
    assert.deepEqual(view(s.audit), next);
  }
  s.append(turn(4));
  assert.deepEqual(view(s.audit), independent(s));
  swap(s, original);
  assert.deepEqual(recheck(s), s.shown);
});

test("a read that fails during a swap leaves nothing behind once the file is back", t => {
  const s = codex(t);
  const damage = [
    ["unavailable", () => unlinkSync(s.log)],
    ["incomplete", () => writeFileSync(s.log, "")],
    ["bad-record", () => writeFileSync(s.log, original + "not a record\n")],
  ];
  for (const [code, apply] of damage) {
    apply();
    for (let i = 0; i < 2; i++) assert.throws(() => s.audit.inspect(thread), error => safeCode(error) === code);
    writeFileSync(s.log, original);
    assertIntact(s);
  }
  // 出错后缓存已清空，不一定还能提示“已替换”。旧确认仍要由摘要挡住。
  writeFileSync(s.log, "not a record\n");
  assert.throws(() => s.audit.inspect(thread), { code: "bad-record" });
  swap(s, altered);
  assertRefused(s);
  recheck(s);
});

test("turns already saved in T3 survive harmless swaps; a changed source stays in conflict after rechecks", t => {
  const s = codex(t);
  // 按离线写入完成后的形状登记，不加载上游写入器。
  s.plan.rows.forEach((row, i) => {
    s.editT3("INSERT INTO {prefix}messages VALUES(?,?,?,NULL,0,?,?,?,NULL)", thread, row.id, row.role, row.at, row.at,
      JSON.stringify({ text: row.text }));
    s.editT3("INSERT INTO {prefix}turn_items VALUES(?,?,NULL,?,'completed',?)", thread,
      row.runOrdinal * 1000000 + 10 + i, row.role + "_message", JSON.stringify({ messageId: row.id, text: row.text }));
  });
  const saved = view(s.audit);
  assert.deepEqual([saved.blockers, saved.persisted, saved.segments], [[], 2, []]);
  for (const apply of Object.values(harmless)) {
    apply(s);
    assert.deepEqual(view(s.audit), saved);
  }
  swap(s, original + turn(4));
  const grown = view(s.audit);
  assert.equal(grown.persisted, 2);
  assert.deepEqual(grown.segments.flatMap(r => r.turns.map(r => r.id)), ["turn-4"]);
  for (const data of [altered, head + turn(1)]) {
    swap(s, data);
    assert.deepEqual(recheck(s).blockers, ["persisted-conflict"]);
  }
  swap(s, original);
  assert.deepEqual(recheck(s), saved);
});

for (const [name, kind, json] of [["Claude Code", "claude"], ["Gemini CLI", "gemini"], ["Gemini CLI JSON", "gemini", true]]) {
  test(name + " / harmless swaps keep the preview, changed text is refused and later turns still load", t => {
    const f = agentFixture(t, kind, { json });
    f.append(f.turn(2));
    const s = synced({ ...f, log: f.file });
    for (const apply of Object.values(harmless)) {
      apply(s);
      assertIntact(s);
    }
    const text = readFileSync(s.log, "utf8");
    s.append(s.turn(3));
    const longer = readFileSync(s.log, "utf8");
    // 整份重写的 JSON 也按记录前缀核对。正常增长时第一次读取就要看到新增轮次。
    const grown = view(s.audit);
    assert.deepEqual(grown, independent(s));
    assert.deepEqual([grown.blockers, grown.segments[0].turns.length], [[], 2]);
    assert.deepEqual(authorizedPlan(s.audit.plan(thread), s.ticket).rows, s.plan.rows);
    // 旧文改动后，不管同时有没有新增轮次，都不能当成正常追加。
    for (const data of [text, longer]) {
      swap(s, text);
      assert.deepEqual(recheck(s), s.shown);
      swap(s, data.replaceAll("结果 2", "结果 9"));
      assertRefused(s);
      recheck(s);
    }
  });
}
