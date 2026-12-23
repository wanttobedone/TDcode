import { strict as assert } from "node:assert";
import { join } from "node:path";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { readSnapshot, readT3Snapshot } from "../../src/t3-read.mjs";
import { locateSession } from "../../src/codex-read.mjs";
import { createAudit } from "../../src/audit.mjs";
import { root } from "../../src/release.mjs";
import { loadHistoryWriter } from "../../src/native-store.mjs";
import { applyPending, restoreImport, withOwner } from "../../src/native-offline.mjs";
import { nativeQueue } from "../../src/native-queue.mjs";
import { openT3 } from "./t3.mjs";
import { marker, openCodex } from "./local.mjs";
import { turn } from "../fixture.mjs";
import { testStartup } from "./startup.mjs";

// 仅在刚创建的虚构会话里生成跨页历史，包含重复问题、进度、附件、中断及恢复。
function longHistory(s, native, last) {
  const file = locateSession(s.homes.codexHome, native);
  assert(realpathSync.native(file).startsWith(join(s.dir, ".codex", "sessions") + "\\"));
  let time = Date.now();
  function append(records) {
    const lines = records.map(record => {
      record.timestamp = new Date(++time).toISOString();
      if (record.payload.thread_id) record.payload.thread_id = native;
      return JSON.stringify(record);
    });
    appendFileSync(file, lines.join("\n") + "\n");
  }
  for (let n=1; n<=12; n++) {
    const records = turn(n, { rich:true, interrupted:n===1, open:n===10, resume:n===11,
      answer:n===12 ? last : "本次阶段性结果 " + n }).trim().split("\n").map(line => JSON.parse(line));
    const index = records.findIndex(r => r.payload.item?.phase === "commentary");
    const progress = Array.from({length:n<=7 ? 19 : 18}, (_,i) => {
      const record = structuredClone(records[index]);
      record.payload.item.id += "_" + i;
      record.payload.item.content[0].text = "正在核对第 " + n + " 轮中的第 " + (i+1) + " 个样本";
      return record;
    });
    records.splice(index, 0, ...progress);
    append(records);
  }
  return () => append(turn(13, { answer:"确认后新增的轮次" }).trim().split("\n").map(line => JSON.parse(line)));
}

export async function checkNative(s, thread, tags) {
  const { t3Home } = s.homes;
  assert.equal(t3Home, join(s.dir, ".t3"));
  assert(s.dir.startsWith(join(root, ".tmp", "fixture-")));
  const db = join(t3Home, "userdata", "statev2.sqlite");
  const read = () => readT3Snapshot(t3Home, thread);
  const audit = () => createAudit(s.homes);
  const inspect = () => audit().inspect(thread);
  const initial = read();
  const sequence = () => readSnapshot(db, d => d.prepare("SELECT MAX(sequence) AS n FROM orchestration_events").get().n);
  const original = sequence();
  const plan = audit().plan(thread);
  assert.equal(plan.rows.length, 2);
  const write = await loadHistoryWriter();
  const settings = { homes: s.homes, directory: join(s.dir, "pending"),
    backups: join(s.dir, "backups"), writer: write };
  const queue = nativeQueue(settings.directory, audit());
  await withOwner(t3Home, () => assert.rejects(write(db, { ...plan, sameSource: () => false }, original),
    /source-changed/));
  assert.equal(sequence(), original);
  assert.deepEqual(read(), initial);
  console.log("✓ 模拟写入中途源记录变化，事务撤销，T3 原记录和事件序号未变");
  assert.throws(() => queue.approve(thread, "0".repeat(64)), /approval-changed/);
  assert.equal(queue.list().length, 0);
  queue.approve(thread, plan.digest);
  assert.equal(queue.propose(thread).pending, true);
  queue.cancel(thread, plan.digest);
  assert.deepEqual(await applyPending(settings), []);
  queue.approve(thread, plan.digest);
  const [first] = await applyPending(settings);
  assert.equal(first.messages, 2);
  assert.deepEqual(await applyPending(settings), []);
  await restoreImport({ ...settings, name: first.backup });
  assert.equal(sequence(), original);
  assert.deepEqual(read(), initial);
  console.log("✓ 校验用户确认范围和撤销操作，验证离线备份确实可恢复");
  queue.approve(thread, plan.digest);
  const [second] = await applyPending(settings);
  assert.equal(sequence(), original + 4);
  assert.deepEqual(read().turns, initial.turns);
  assert.deepEqual(read().runs, initial.runs);
  assert.equal(read().messages.length, 6);
  assert.deepEqual(inspect().blockers, []);
  assert.equal(inspect().persisted, 1);
  assert.equal(audit().plan(thread).rows.length, 0);
  const checkOrder = (rows, expected) => {
    assert.deepEqual(rows.map(m => expected.findIndex(tag => m.text.includes(tag))),
      expected.map((_, i) => i));
  };
  checkOrder(read().items.filter(i => i.messageId), tags);
  const server = await openT3(s);
  await assert.rejects(withOwner(t3Home, () => assert.fail("运行中的服务必须持有锁")), /server-running/);
  checkOrder((await server.command("thread", "show", thread)).messages, tags);
  if (process.argv.includes("--desktop")) await server.render(thread, tags, true);
  assert.equal(s.requests.length, 3);
  await server.close();
  console.log("✓ 中间缺失的第二轮已成为原对话历史，原版 T3 无同步服务重开后按 1、2、3 顺序读取");
  const native = initial.binding.nativeId;
  const more = Array.from({ length: 4 }, marker);
  s.replies.set(more[0], "## 较长的桌面回复\n\n" + "模拟一段很长的工作记录。\n\n".repeat(65) + more[1]);
  s.replies.set(more[2], more[3]);
  const codex = await openCodex(s);
  await codex.rpc("thread/resume", { threadId: native, excludeTurns: true });
  assert.equal((await codex.turn(native, more[0])).status, "completed");
  await codex.close();
  const append = audit().plan(thread);
  assert.equal(append.rows.length, 2);
  queue.approve(thread, append.digest);
  const [last] = await applyPending(settings);
  assert.equal(last.messages, 2);
  await assert.rejects(restoreImport({ ...settings, name: second.backup }), /newer-data/);
  assert.equal(inspect().persisted, 2);
  assert.equal(audit().plan(thread).rows.length, 0);
  assert.equal(s.requests.length, 4);
  const next = await openT3(s);
  checkOrder((await next.command("thread", "show", thread)).messages, tags.concat(more.slice(0, 2)));
  if (process.argv.includes("--desktop")) await next.render(thread, tags.concat(more.slice(0, 2)), true);
  assert.equal((await next.command("thread", "send", thread, more[2], "--wait")).status, "completed");
  assert.equal(read().binding.nativeId, native);
  checkOrder((await next.command("thread", "show", thread)).messages, tags.concat(more));
  assert.deepEqual(s.requests.at(-1), tags.concat(more.slice(0, 3)));
  assert.equal(s.requests.length, 5);
  assert.equal(audit().plan(thread).rows.length, 0);
  const previousRuntime = readFileSync(join(t3Home, "userdata", "server-runtime.json"));
  await next.close();
  console.log("✓ 再补第四轮、重启后在原对话发送第五轮，历史顺序无重复，五次主动发送仅五次本地模型请求");
  const final = marker();
  const later = longHistory(s, native, final);
  const batch = audit().plan(thread);
  assert.equal(batch.turns, 12);
  assert.equal(batch.rows.length, 292);
  let history;
  if (process.argv.includes("--desktop")) {
    history = testStartup(s, directory => nativeQueue(directory, audit()).approve(thread, batch.digest),
      later, previousRuntime);
  } else {
    queue.approve(thread, batch.digest);
    later();
    [history] = await applyPending(settings);
  }
  assert.equal(history.messages, 292);
  assert.equal(inspect().segments[0].afterPersisted, batch.rows.at(-1).id);
  assert.equal(inspect().previewMarker, audit().plan(thread).rows.at(-1).id.slice(-64));
  assert.equal(audit().plan(thread).rows.length, 2);
  const all = read();
  assert.equal(all.messages.filter(m => m.text === final).length, 1);
  assert(!all.messages.some(m => /确认后新增的轮次|PRIVATE_ARGUMENT|NEVER_EXECUTE|PRIVATE_TOOL_OUTPUT/.test(m.text)));
  assert.equal(all.items.at(-1).text, final);
  const large = await openT3(s, process.argv.includes("--desktop") ? previousRuntime : undefined);
  if (process.argv.includes("--desktop")) await large.render(thread, tags.concat([more[0], final]), true);
  await large.close();
  assert.equal(s.requests.length, 5);
  console.log("✓ 跨页 12 轮 292 条记录按确认范围写入，第 13 轮留待确认，无工具参数和执行结果混入");
}
