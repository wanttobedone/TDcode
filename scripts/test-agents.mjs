// 使用实际的 T3 服务端和两个 CLI，所有会话和模型请求留在新建的本机临时环境。
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture } from "../test/session/agents.mjs";
import { formattedReply, marker, setup } from "../test/session/local.mjs";
import { openT3 } from "../test/session/t3.mjs";
import { createAudit } from "../src/audit.mjs";
import { locateAgentFile } from "../src/agent-files.mjs";
import { readT3Snapshot } from "../src/t3-read.mjs";
import { nativeQueue } from "../src/native-queue.mjs";
import { applyPending, restoreImport } from "../src/native-offline.mjs";
import { agentName, displayPayload } from "../src/report.mjs";

const desktop = process.argv.includes("--desktop");
const agents = ["claude", "gemini"];
const selected = agents.filter(agent => process.argv.includes("--" + agent));
for (const kind of selected.length ? selected : agents) {
  const s = await setup();
  let t3, mock;
  try {
    const tags = Array.from({ length: 10 }, marker);
    for (let i = 0; i < tags.length; i += 2) s.replies.set(tags[i], tags[i+1]);
    s.replies.set(tags[2], formattedReply(tags[3]));
    mock = await agentFixture(s, kind, tags);
    console.log("隔离测试 · " + agentName(kind));
    t3 = await openT3(s);
    const first = await t3.command("thread", "start", "--provider", mock.instance, "--model", mock.model,
      "--wait", "--title", "Handoff fixture", ".", tags[0]);
    assert.equal(first.status, "completed");
    assert.equal(first.reply, tags[1]);
    const thread = first.threadId;
    const snapshot = () => readT3Snapshot(s.homes.t3Home, thread);
    const { nativeId } = snapshot().binding;
    assert.equal(snapshot().binding.kind, kind);
    const file = locateAgentFile(s.homes[kind + "Home"], kind, nativeId);
    const hash = () => createHash("sha256").update(readFileSync(file)).digest("hex");
    const audit = createAudit(s.homes);
    const scan = () => audit.inspect(thread);
    assert.deepEqual(scan().blockers, []);
    assert.equal(audit.plan(thread).rows.length, 0);
    await t3.detach(thread, mock.driver);
    await mock.external(nativeId, tags[2], tags[3]);
    const source = hash();
    const shown = displayPayload(scan());
    assert.deepEqual(shown.blockers, []);
    assert.equal(shown.kind, kind);
    assert.equal(shown.segments.length, 1);
    assert.deepEqual(shown.segments[0].turns.flatMap(t => t.messages.map(m => m.text)),
      [tags[2], s.replies.get(tags[2])]);
    assert.equal(scan().source.parsedBytes, 0);
    if (desktop) await t3.render(thread, tags.slice(0, 4));
    assert.equal(hash(), source);
    assert.equal(snapshot().messages.length, 2);
    const third = await t3.command("thread", "send", thread, tags[4], "--wait");
    assert.equal(third.status, "completed");
    assert.equal(third.reply, tags[5]);
    assert.equal(snapshot().binding.nativeId, nativeId);
    assert.equal(snapshot().messages.length, 4);
    assert.deepEqual(scan().blockers, []);
    assert(scan().segments[0].before);
    assert.deepEqual(mock.requests, [[0], [0, 1, 2], [0, 1, 2, 3, 4]]);
    console.log("✓ T3 → 外部 CLI → T3，原生会话和上下文接续，准确定位第二轮");
    if (desktop) await t3.render(thread, tags.slice(0, 6));
    await t3.close();
    const options = { homes: s.homes, directory: join(s.dir, "pending"), backups: join(s.dir, "backups") };
    const queue = nativeQueue(options.directory, audit);
    const save = async () => {
      const original = hash();
      const plan = audit.plan(thread);
      assert.equal(plan.turns, 1);
      assert.equal(plan.rows.length, 2);
      queue.approve(thread, plan.digest);
      const [receipt] = await applyPending(options);
      assert.equal(receipt.messages, 2);
      assert.equal(hash(), original);
      assert.equal(audit.plan(thread).rows.length, 0);
      assert.deepEqual(await applyPending(options), []);
      return receipt;
    };
    const before = snapshot();
    await restoreImport({ ...options, name: (await save()).backup });
    assert.deepEqual(snapshot(), before);
    await save();
    assert.deepEqual(snapshot().runs, before.runs);
    assert.deepEqual(snapshot().turns, before.turns);
    assert.equal(scan().persisted, 1);
    t3 = await openT3(s);
    const order = async n => {
      const result = await t3.command("thread", "show", thread);
      assert.deepEqual(result.messages.map(message => tags.findIndex(t => message.text.includes(t))),
        tags.slice(0, n).map((_, i) => i));
    };
    await order(6);
    if (desktop) await t3.render(thread, tags.slice(0, 6), true);
    await t3.close();
    assert.equal(mock.requests.length, 3);
    console.log("✓ 恢复备份、重新写入和原生重开均通过，重复导入 0 条，原始文件不变");
    await mock.external(nativeId, tags[6], tags[7]);
    await save();
    assert.equal(scan().persisted, 2);
    t3 = await openT3(s);
    await order(8);
    const fifth = await t3.command("thread", "send", thread, tags[8], "--wait");
    assert.equal(fifth.status, "completed");
    assert.equal(fifth.reply, tags[9]);
    assert.equal(snapshot().binding.nativeId, nativeId);
    assert.equal(audit.plan(thread).rows.length, 0);
    await order(10);
    assert.deepEqual(mock.requests, [1,3,5,7,9].map(n => tags.slice(0, n).map((_, i) => i)));
    console.log("✓ 第二次同步只补第四轮，原对话可继续第五轮，5 次主动发送恰好产生 5 次本地模拟请求");
  } finally {
    await t3?.close();
    mock?.close();
    await s.cleanup();
  }
}
