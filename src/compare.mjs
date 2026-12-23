import { check, isId } from "./errors.mjs";
import { excludePersisted, previewMarker } from "./native-plan.mjs";
import { pairAgentTurns } from "./agent-alignment.mjs";

const assistantPrefix = "message:provider:codex:native-item:";
const running = new Set(["active", "pending", "preparing", "queued", "running", "starting", "waiting", "streaming"]);

// 操作对象始终是内存中的一份结果。两端原始编号与原始正文均保留，绝不据标题或正文归并。
export function normalizeMessage(message) {
  const key = message.role === "assistant"
    ? assistantPrefix + message.id : message.clientId;
  return { ...message, key };
}

// 只允许截断尚未确认的日志尾部。回滚、身份冲突、文件替换等全局问题仍然阻止显示。
const tailIssues = new Set(["active", "partial", "overlap", "unknown-item", "empty-turn"]);

export function compareHistory(t3, native) {
  const kind = t3.binding.kind ?? "codex";
  const pairs = kind === "codex" ? null : pairAgentTurns(t3, native);
  const compared = compareWithTail(t3, native, pairs);
  const result = excludePersisted(t3, { ...compared, kind });
  if (result.segments.length && (!result.blockers.length || result.prefixOnly))
    result.previewMarker = previewMarker(t3.binding, result);
  return result;
}

function compareWithTail(t3, native, pairs) {
  const full = compareAll(t3, native, pairs);
  if (!full.blockers.length || !full.blockers.every(code => tailIssues.has(code))) return full;

  const shared = new Set(t3.turns.map(t => pairs ? pairs.get(t.id)?.candidate.id : t.nativeId));
  let pending = native.turns.findIndex(t => t.status === "open" ||
    (!shared.has(t.id) && (t.unrecognized || !t.messages.length)));
  if (pending < 0 && !native.partial) return full;
  // 缺失结束标记的轮次和它的恢复轮次一起确认，避免提前显示半段任务。
  while (pending > 0 && native.turns[pending - 1].status === "interrupted" &&
         native.turns[pending - 1].end === null) pending--;
  // 用同一份完整 T3 快照重新核对。若 T3 也在运行，或需要尾部的边界，仍然不能展示。
  const earlier = compareAll(t3, {
    ...native,
    turns: pending < 0 ? native.turns : native.turns.slice(0, pending),
    partial: false,
    warnings: native.warnings.filter(code => code !== "overlap" || pending < 0),
  }, pairs);
  if (earlier.blockers.length || !earlier.segments.length) return full;
  return { ...full, segments: earlier.segments, prefixOnly: true };
}

function compareAll(t3, native, pairs) {
  const { binding, runs, turns, items, messages } = t3;
  check(binding.nativeId === native.nativeId, "wrong-session");
  const blockers = new Set(native.warnings);
  const boundRuns = runs.filter(r => r.providerThread === binding.id);
  const byRun = new Map(boundRuns.map(r => [r.id, r]));
  const byMessage = new Map(messages.map(m => [m.id, m]));
  const byKey = new Map(items.filter(i => i.messageId).map(i => [i.messageId, i]));
  // 不同驱动可能复用原生条目编号，特别是基于序号生成的弱编号。
  const nativeItems = items.filter(i => i.nativeId && (!i.driver || i.driver === (binding.driver ?? "codex")));
  const byNative = new Map(nativeItems.map(i => [i.nativeId, i]));
  const keyOf = t => pairs ? pairs.get(t.id)?.candidate.id : t.nativeId;
  const byTurn = new Map(turns.map(t => [keyOf(t), t]));
  const positions = new Map(native.turns.map((t, i) => [t.id, i]));
  const nativeKeys = new Set();
  const represented = new Set();
  const seenClientIds = new Set();
  const usedRuns = new Set();
  const seenMatched = new Map();
  const review = { noClientId: 0, clientIdMatches: 0, differences: 0, nativeOnlyInShared: 0,
    missingFromTimeline: 0, t3Only: 0, cards: 0, roleDifferences: 0 };
  let lastCommon = null;
  const segments = [];
  let prev = null;
  let pending = [];

  if (native.partial) blockers.add("partial");
  if (native.turns.some(t => t.status === "open") || turns.some(t => running.has(t.status)) ||
      messages.some(m => m.streaming) ||
      runs.some(r => running.has(r.status)) || running.has(binding.status)) blockers.add("active");
  if (!running.has(binding.status) && !["idle", "not_loaded"].includes(binding.status)) blockers.add("turn-status");
  if (byKey.size !== items.filter(i => i.messageId).length ||
      byNative.size !== nativeItems.length ||
      byMessage.size !== messages.length || byRun.size !== boundRuns.length) blockers.add("identity-conflict");
  if (boundRuns.some(r => r.status === "rolled_back")) blockers.add("branch");
  if (!turns.length || byTurn.size !== turns.length) blockers.add("alignment");
  let prior = -1;
  for (const t of turns) {
    const index = positions.get(keyOf(t));
    if ((pairs ? !pairs.has(t.id) : t.strength !== "strong") || !isId(t.nativeId) || !byRun.has(t.run) || t.dropped ||
        (t.driver && t.driver !== (binding.driver ?? "codex")) || (t.session && t.session !== binding.nativeId) ||
        index === undefined || index <= prior || usedRuns.has(t.run)) blockers.add("alignment");
    else prior = index;
    usedRuns.add(t.run);
    if (index !== undefined && !running.has(t.status) &&
        (native.turns[index].status !== t.status || byRun.get(t.run)?.status !== t.status))
      blockers.add("turn-status");
  }
  if (boundRuns.some(r => !usedRuns.has(r.id) && r.status !== "cancelled")) blockers.add("alignment");
  if (native.turns.length !== positions.size) blockers.add("duplicate-turn");

  function closeGap(next) {
    if (!pending.length) return;
    if (!prev || !prev.anchor) blockers.add("unanchored");
    if (next && (!next.first || next.ordinal !== prev?.ordinal + 1)) blockers.add("unanchored");
    if (!next && prev && runs.some(r => r.ordinal > prev.ordinal && r.status !== "cancelled"))
      blockers.add("unanchored");
    // 只补整轮。已有轮次里无法证明来源的单条差异只进审计清单。
    segments.push({ after: prev?.anchor ?? null, before: next?.first ?? null, turns: pending });
    pending = [];
  }

  for (const turn of native.turns) {
    const bound = byTurn.get(turn.id);
    const run = byRun.get(bound?.run);
    let anchor = null;
    const pair = pairs?.get(bound?.id);
    const normalized = pairs ? turn.messages : turn.messages.map(normalizeMessage);
    for (const m of normalized) {
      if (m.clientId) {
        if (seenClientIds.has(m.clientId)) blockers.add("duplicate-client");
        seenClientIds.add(m.clientId);
      }
      if (nativeKeys.has(m.id)) blockers.add("duplicate-id");
      nativeKeys.add(m.id);
      const matched = pair?.final === m ? pair.item : null;
      const row = matched ?? byNative.get(m.id) ?? m.aliases?.map(id => byNative.get(id)).find(Boolean);
      // 用户消息有独立 client_id，不能对用户套用助手消息的前缀。
      const candidate = byMessage.get(m.key) ?? byMessage.get(row?.messageId) ?? byMessage.get(m.id);
      if (!bound) {
        if (row || candidate || byKey.has(m.key)) blockers.add("identity-conflict");
        continue;
      }
      if (m.role === "user" && !m.clientId) {
        review.noClientId++;
        continue;
      }
      if (row?.type === "user_input_request" && m.phase === "question" && row.run === bound.run) {
        review.cards++;
        continue;
      }
      if (!candidate) { review.nativeOnlyInShared++; continue; }
      if (m.role === "user" && candidate.id === m.clientId) review.clientIdMatches++;
      represented.add(candidate.id);
      if (candidate.run !== bound.run || candidate.role !== m.role ||
          (row?.messageId && row.messageId !== candidate.id)) {
        review.roleDifferences++;
        blockers.add("identity-conflict");
        continue;
      }
      if (candidate.text !== m.text) { review.differences++; continue; }
      const item = byKey.get(candidate.id);
      if (!item || item.run !== bound.run || item.status !== "completed" ||
          item.text !== m.text || candidate.streaming ||
          item.type !== (m.role === "user" ? "user_message" : "assistant_message")) {
        if (candidate.author !== "agent" || candidate.role !== "user") review.missingFromTimeline++;
        continue;
      }
      if (m.role === "assistant" && item.nativeId && item.nativeId !== m.id &&
          item !== matched && !m.aliases?.includes(item.nativeId)) {
        blockers.add("identity-conflict");
        continue;
      }
      if (seenMatched.has(candidate.id)) blockers.add("identity-conflict");
      seenMatched.set(candidate.id, m.id);
      anchor = candidate.id;
      lastCommon = { id: m.id, t3Id: candidate.id, turnId: turn.id, at: m.at, role: m.role,
        characters: [...m.text].length };
    }
    if (bound) {
      if (pairs && (!pair || !seenMatched.has(pair.item.messageId))) blockers.add("alignment");
      const firstItem = byKey.get(run?.userId);
      const current = { anchor, ordinal: run?.ordinal,
        first: firstItem?.run === run?.id && firstItem?.type === "user_message" ? run?.userId : null };
      closeGap(current);
      prev = current;
      continue;
    }
    if (turn.internal) blockers.add("alignment");
    if (turn.status === "open") continue;
    if (!["completed", "interrupted"].includes(turn.status)) blockers.add("turn-status");
    if (turn.unrecognized) blockers.add("unknown-item");
    if (turn.messages.length) pending.push({ ...turn, messages: normalized });
    else blockers.add("empty-turn");
  }
  closeGap(null);
  review.t3Only = messages.filter(m => byRun.has(m.run) && m.role === "assistant" &&
    !represented.has(m.id)).length;
  const relevant = messages.filter(m => byRun.has(m.run));
  return { lastCommon, segments, blockers: [...blockers], review,
    t3: { allMessages: messages.length, inBinding: relevant.length, turns: turns.length,
      matchedVisible: seenMatched.size, nullSearchText: messages.filter(m => m.noSearchText).length },
    source: { lines: native.lines, turns: native.turns.length,
      parsedBytes: native.parsedBytes, partial: native.partial, offset: native.offset } };
}
