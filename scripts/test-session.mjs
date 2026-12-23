// 跨进程验收。只对本脚本刚创建的项目和对话发消息，全部推理请求由本机测试替身响应。
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { marker, model, openCodex, setup } from "../test/session/local.mjs";
import { openT3 } from "../test/session/t3.mjs";
import { readT3Snapshot } from "../src/t3-read.mjs";
import { createAudit } from "../src/audit.mjs";
import { locateSession } from "../src/codex-read.mjs";
import { summarize, displayPayload } from "../src/report.mjs";

const s = await setup();
const tags = Array.from({ length: 6 }, marker);
// 第三方桌面新增的回复带格式。只核对随机标记会漏掉「源码全在、没有渲染」。
const secondReply = [
  "## " + tags[3], "", "**模拟检测** · `ready`", "",
  "| 模块 | 状态 |", "| --- | --- |", "| 采集 | 正常 |", "",
  "```text", "A   B", "└───┘", "```", "",
  "```sh", "echo display-only", "```",
].join("\n");
const includes = (record, expected) => assert.deepEqual(tags.map(tag => JSON.stringify(record).includes(tag)),
  tags.map((_, i) => expected.includes(i)));
const checkRequests = n => assert.deepEqual(s.requests.map(row => row.map(tag => tags.indexOf(tag))),
  [[0], [0, 1, 2], [0, 1, 2, 3, 4]].slice(0, n));
const explain = text => console.log("✓ " + text);

async function list(client, threadId) {
  const all = [];
  const seen = new Set();
  let cursor = null;
  do {
    assert(!seen.has(cursor));
    seen.add(cursor);
    const page = await client.rpc("thread/turns/list", { threadId, limit: 1, cursor, sortDirection: "asc" });
    assert(page.data.length <= 1);
    all.push(...page.data);
    cursor = page.nextCursor ?? null;
  } while (cursor !== null);
  return all;
}

try {
  console.log("隔离测试 · " + execFileSync(s.codex, ["--version"], s.opts).trim());
  for (let i = 0; i < 6; i += 2) s.replies.set(tags[i], tags[i + 1]);
  s.replies.set(tags[2], secondReply);
  const t3 = await openT3(s);
  const first = await t3.command("thread", "start", "--provider", "codex", "--model", model,
    "--wait", "--title", "Handoff fixture", ".", tags[0]);
  assert.equal(first.status, "completed");
  includes(first.reply, [1]);
  const thread = first.threadId;
  const readT3 = () => readT3Snapshot(s.homes.t3Home, thread);
  const native = readT3().binding.nativeId;
  const audit = createAudit(s.homes);
  const scan = () => audit.inspect(thread);
  assert.equal(summarize(scan()).state, "no-new-turns");
  checkRequests(1);
  explain("T3 服务端启动虚构会话，首轮问答同时出现在 T3 与原生会话");

  let codex = await openCodex(s);
  const resume = () => codex.rpc("thread/resume", { threadId: native, excludeTurns: true });
  await assert.rejects(resume, /already has an active writer/);
  checkRequests(1);
  await t3.detach(thread);
  const result = await resume();
  assert.equal(result.thread.id, native);
  assert.equal(result.thread.turns.length, 0);
  const old = await list(codex, native);
  assert.equal(old.length, 1);
  includes(old, [0, 1]);
  explain("原会话被占用时拒绝第二个写入者，执行 T3 的重启会话操作后可接手");
  explain("恢复响应有 0 轮，随后显式分页拿到首轮完整问答");

  const mid = await codex.turn(native, tags[2]);
  // turn/completed 是状态通知。通过分页接口核对已落盘的双方原文。
  assert.equal(mid.status, "completed");
  const desktopTurns = await list(codex, native);
  assert.equal(desktopTurns.length, 2);
  assert.equal(desktopTurns[1].id, mid.id);
  includes(desktopTurns[1], [2, 3]);
  checkRequests(2);
  await codex.close();
  const before = await t3.command("thread", "show", thread);
  includes(before.messages, [0, 1]);
  assert.equal(before.messages.length, 2);
  const file = locateSession(s.homes.codexHome, native);
  const digest = () => createHash("sha256").update(readFileSync(file)).digest("hex");
  const original = digest();
  const snapshot = readT3();
  const once = scan();
  const repeated = scan();
  assert.equal(summarize(once).state, "preview");
  assert.equal(summarize(once).total.messages, 2);
  assert(once.source.parsedBytes > 0 && once.source.parsedBytes < once.source.offset);
  assert.equal(repeated.source.parsedBytes, 0);
  const data = displayPayload(once);
  includes(data, [2, 3]);
  assert.equal(data.segments[0].turns[0].id, mid.id);
  assert.deepEqual(data, displayPayload(repeated));
  assert.deepEqual(readT3(), snapshot);
  assert.equal(digest(), original);
  checkRequests(2);
  explain("Codex 新增一轮后，T3 原列表只有首轮，补充层只带回第二轮。再次扫描新增 0 字节");
  if (process.argv.includes("--desktop")) {
    await t3.render(thread, tags.slice(0, 4));
    checkRequests(2);
    assert.equal(digest(), original);
    assert.deepEqual(readT3(), snapshot);
  }

  const third = await t3.command("thread", "send", thread, tags[4], "--wait");
  assert.equal(third.status, "completed");
  includes(third.reply, [5]);
  checkRequests(3);
  assert.equal(readT3().binding.nativeId, native);
  const after = await t3.command("thread", "show", thread);
  includes(after.messages, [0, 1, 4, 5]);
  assert.equal(after.messages.length, 4);
  const merged = displayPayload(scan());
  assert.equal(merged.segments.length, 1);
  const segment = merged.segments[0];
  assert(segment.after && segment.before);
  const messages = readT3().messages;
  assert.equal(messages.find(row => row.id === segment.after).text, tags[1]);
  assert.equal(messages.find(row => row.id === segment.before).text, tags[4]);
  assert.deepEqual(segment.turns[0].messages.map(m => m.text), [tags[2], secondReply]);
  assert.deepEqual(segment.turns[0].messages.map(m => m.role), ["user", "assistant"]);
  assert.equal(scan().source.parsedBytes, 0);
  explain("同一个 T3 服务端发起第三轮，发给模型的输入包含前两轮原标记各一次，补充位置在第一、三轮之间");

  if (process.argv.includes("--desktop")) {
    await t3.render(thread, tags);
    checkRequests(3);
  }
  await t3.close();
  codex = await openCodex(s);
  await resume();
  const all = await list(codex, native);
  assert.equal(all.length, 3);
  includes(all, [0, 1, 2, 3, 4, 5]);
  await codex.close();
  const restarted = await openT3(s);
  assert.equal(readT3().binding.nativeId, native);
  assert.deepEqual(displayPayload(createAudit(s.homes).inspect(thread)), merged);
  await restarted.close();
  checkRequests(3);
  explain("Codex 和 T3 重启后仍按原顺序对齐。三次主动发送共 3 个本地模型请求，补全 0 个");
  if (process.argv.includes("--persist")) {
    const { checkNative } = await import("../test/session/native.mjs");
    await checkNative(s, thread, tags);
  }
} finally {
  await s.cleanup();
}
