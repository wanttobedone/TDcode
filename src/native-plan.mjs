import { createHash } from "node:crypto";
import { check } from "./errors.mjs";
import { agentName, replyText } from "./report.mjs";

// 与 T3 自己生成的消息、运行和提供方编号分开。即使两次输入相同，也用原生 ID 区分。
export const importedPrefix = "tdcode:history:v1:";
export const fingerprint = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// 旧版 Codex 的消息编号与确认摘要必须逐字节保留。新来源按智能体与绑定分区，互不占用。
function scope(binding) {
  if (!binding.kind || binding.kind === "codex") return importedPrefix;
  return importedPrefix + binding.kind + ":" +
    fingerprint([binding.driver, binding.instance, binding.id, binding.nativeId]) + ":";
}

function entry(binding, turn, message) {
  const key = fingerprint([binding.appThread, binding.nativeId, turn.id, message.id]);
  const text = message.phase === "reply" ? replyText(message.text) : message.text;
  const attachments = message.attachments.length;
  const note = attachments ? "〔" + attachments + " 个附件，原件请在 " + agentName(binding.kind) + " 查看〕" : "";
  return {
    id: scope(binding) + message.phase + ":" + key,
    at: new Date(message.at).toISOString(), role: message.role, phase: message.phase,
    text: [text, note].filter(Boolean).join("\n\n"),
  };
}

// 客户端只保存最后一条预览的不可逆标记。前一批已经入库时，仍能识别下一批预览。
export function previewMarker(binding, result) {
  const turn = result.segments.at(-1)?.turns.at(-1);
  const message = turn?.messages.at(-1);
  return message ? entry(binding, turn, message).id.slice(-64) : undefined;
}

// 已固化的消息只由 T3 呈现。要求整轮的角色、正文、时间和列表位置都能独立核对。
export function excludePersisted(t3, result) {
  const namespace = scope(t3.binding);
  const own = id => id.startsWith(namespace) && (namespace !== importedPrefix ||
    !/^(?:claude|gemini):/.test(id.slice(importedPrefix.length)));
  const stored = new Map(t3.messages.filter(m => own(m.id)).map(m => [m.id, m]));
  const items = new Map(t3.items.filter(i => i.messageId).map(i => [i.messageId, i]));
  const savedItems = [...items.keys()].filter(own);
  if (!stored.size && !savedItems.length) return result;
  const conflict = () => ({ ...result, segments: [], prefixOnly: false,
    blockers: [...new Set(["persisted-conflict", ...result.blockers])] });
  if (savedItems.length !== stored.size || result.blockers.some(code =>
    !["active", "partial", "overlap", "unknown-item", "empty-turn"].includes(code))) return conflict();
  const segments = [];
  let saved = 0;
  for (const segment of result.segments) {
    let previous = items.get(segment.after)?.ordinal;
    let afterPersisted;
    const next = segment.before === null ? Infinity : items.get(segment.before)?.ordinal;
    const turns = [];
    for (const turn of segment.turns) {
      const entries = turn.messages.map(m => entry(t3.binding, turn, m));
      if (!entries.some(m => stored.has(m.id))) { turns.push(turn); continue; }
      if (turns.length || turn.unrecognized) return conflict();
      for (const m of entries) {
        const message = stored.get(m.id);
        const item = items.get(m.id);
        if (!message || !item || message.role !== m.role || message.streaming || message.run !== null ||
            message.text !== m.text || Date.parse(message.createdAt) !== Date.parse(m.at) ||
            item.type !== m.role + "_message" || item.status !== "completed" || item.run !== null ||
            item.text !== m.text || !(item.ordinal > previous && item.ordinal < next)) return conflict();
        previous = item.ordinal;
        afterPersisted = m.id;
        stored.delete(m.id);
      }
      saved++;
    }
    // 只给分页中的列表提供辅助锚点。离线写入和确认摘要仍使用原 T3 运行的末条消息。
    if (turns.length) segments.push({ ...segment, ...(afterPersisted ? { afterPersisted } : {}), turns });
  }
  if (stored.size) return conflict();
  return { ...result, segments, persisted: saved };
}

// 写入只接受完整、空闲、双端可复核的结果。每一段紧接前一轮的可见条目，绝不重排旧轮次。
export function nativePlan(t3, result) {
  check(!result.blockers.length && !result.prefixOnly, "unsafe-history");
  const { binding } = t3;
  const rows = [];
  const ends = [];
  for (const segment of result.segments) {
    const anchor = t3.items.find(i => i.messageId === segment.after);
    const run = t3.runs.find(r => r.id === anchor?.run);
    check(run && run.providerThread === binding.id && Number.isSafeInteger(run.ordinal) &&
      run.ordinal >= 0 && Math.floor(anchor.ordinal / 1000000) === run.ordinal, "unanchored");
    if (segment.before !== null) {
      const right = t3.items.find(i => i.messageId === segment.before);
      check(right && Math.floor(right.ordinal / 1000000) === run.ordinal + 1, "unanchored");
    }
    for (const turn of segment.turns) {
      check(["completed", "interrupted"].includes(turn.status) && !turn.unrecognized &&
        turn.messages.length, "unsafe-history");
      for (const message of turn.messages) {
        const m = entry(binding, turn, message);
        check(m.text.trim() && !m.text.includes("\0") && ["user", "assistant"].includes(m.role),
          "unknown-item");
        rows.push({ ...m, runOrdinal: run.ordinal, after: segment.after, turnStatus: turn.status });
      }
      ends.push(rows.length);
    }
  }
  check(new Set(rows.map(m => m.id)).size === rows.length, "duplicate-id");
  const identity = [binding.appThread, binding.id, binding.nativeId];
  if (binding.kind && binding.kind !== "codex") identity.push(binding.driver, binding.instance);
  return { thread: binding.appThread, turns: ends.length, ends, rows, identity,
    digest: fingerprint([identity, rows]) };
}

// 确认后若继续聊，只认原来核对过的整轮前缀。来源、文字、顺序或锚点改变一律作废。
export function authorizedPlan(plan, approval) {
  check(plan.thread === approval.thread && Number.isSafeInteger(approval.turns) && approval.turns > 0 &&
    plan.ends[approval.turns - 1] === approval.messages, "approval-changed");
  const rows = plan.rows.slice(0, approval.messages);
  check(fingerprint([plan.identity, rows]) === approval.digest, "approval-changed");
  return { ...plan, turns: approval.turns, ends: plan.ends.slice(0, approval.turns),
    digest: approval.digest, rows, deferred: plan.rows.slice(approval.messages).map(m => m.id) };
}
