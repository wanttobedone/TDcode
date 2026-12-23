import { check, isId } from "./errors.mjs";
import { createLogReader } from "./read-log.mjs";

// Claude Code 在主日志里交错写入会话、工具结果、缓存和内部请求。只取主链可见文本。
const ignored = new Set(["thinking", "redacted_thinking", "tool_use", "server_tool_use",
  "web_search_tool_result", "web_fetch_tool_result", "tool_result", "tool_reference"]);
const control = /^\s*<(?:system-reminder|local-command-(?:caveat|stdout|stderr)|command-(?:name|message|args)|task-notification|teammate-message|hook-context|ide_opened_file|ide_selection)\b/i;
const interrupted = /^\[Request interrupted by user(?: for tool use)?\]$/i;

function initial() {
  return { lines: 0, offset: 0, turns: [], anomalies: new Set(), seen: new Set(),
    previous: null, toolParents: new Map(), blocks: new Map(), active: null };
}

function follow(row, s, toolResults) {
  check(isId(row.uuid) && !s.seen.has(row.uuid), "duplicate-id");
  check(!row.isSidechain && !row.agentId && !row.parent_tool_use_id, "branch");
  const compact = row.type === "system" && row.subtype === "compact_boundary";
  // 并行工具的结果可能指回同一轮中稍早的调用。只允许已知调用，不能放宽普通问答的父子关系。
  const parallel = row.type === "user" && toolResults.length && s.toolParents.has(row.parentUuid) &&
    toolResults.every(id => [...s.toolParents.values()].some(ids => ids.has(id)));
  check(row.parentUuid === s.previous || (compact && row.parentUuid === null) || parallel, "branch");
  if (row.type === "assistant" && Array.isArray(row.message.content)) {
    const ids = row.message.content.filter(c => c.type === "tool_use" && isId(c.id)).map(c => c.id);
    if (ids.length) s.toolParents.set(row.uuid, new Set(ids));
  }
  s.seen.add(row.uuid);
  s.previous = row.uuid;
}

function close(turn, status, at) {
  turn.status = status;
  turn.end = at;
  const last = turn.messages.at(-1);
  if (status === "completed" && last?.role === "assistant") last.phase = "final";
}

function accept(row, s, nativeId) {
  s.lines++;
  if (row.sessionId !== undefined) check(row.sessionId === nativeId, "wrong-session");
  if (!["user", "assistant", "system", "attachment", "progress"].includes(row.type)) {
    check(!/^(?:fork|rewind|rollback|branch)/i.test(row.type), "branch");
    return;
  }
  if (row.type === "progress" && !row.uuid) return;
  check(row.sessionId === nativeId, "wrong-session");
  const user = row.type === "user";
  const msg = row.message;
  const isChat = user || row.type === "assistant";
  const parts = !isChat ? [] : typeof msg?.content === "string"
    ? [{ type: "text", text: msg.content }] : msg?.content;
  check(Array.isArray(parts) && parts.every(p => typeof p?.type === "string"), "bad-record");
  const results = parts.filter(p => p.type === "tool_result").map(p => p.tool_use_id);
  follow(row, s, results);
  if (!isChat) {
    if (row.type === "system" && row.subtype === "turn_duration" && s.active?.status === "open" &&
        s.active.messages.at(-1)?.role === "assistant" && !s.active.waitingTool)
      close(s.active, "completed", row.timestamp);
    return;
  }
  check(msg.role === row.type && typeof row.timestamp === "string" &&
    Number.isFinite(Date.parse(row.timestamp)), "bad-record");
  if (row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly || row.isApiErrorMessage ||
      msg.model === "<synthetic>" || row.isVirtual || row.isToolResult || row.toolUseResult ||
      results.length || row.isQueuedCommand) return;
  const text = parts.filter(p => p.type === "text").map(p => {
    check(typeof p.text === "string", "bad-record");
    return p.text;
  }).join("");
  const attachments = parts.filter(p => ["image", "document", "file", "audio"].includes(p.type)).map(p => p.type);
  const unknown = parts.some(p => p.type !== "text" && !ignored.has(p.type) && !attachments.includes(p.type));
  if (user) {
    if (interrupted.test(text.trim())) {
      if (s.active?.status === "open") close(s.active, "interrupted", row.timestamp);
      return;
    }
    if (control.test(text)) return;
    if (!text.trim() && !attachments.length && !unknown) return;
    if (s.active?.status === "open") s.anomalies.add("overlap");
    s.toolParents.clear();
    s.active = { id: row.uuid, start: row.timestamp, end: null, status: "open",
      messages: [], excluded: {}, unrecognized: unknown, cursor: null, waitingTool: false,
      internal: row.entrypoint === "t3-code" || /^\[T3 Code:/.test(text) ||
        /<t3_code_(?:orchestration_)?instructions>/.test(text) };
    s.turns.push(s.active);
  }
  const turn = s.active;
  check(turn, "missing-turn");
  const aliases = [row.uuid];
  if (!user) {
    if (turn.status !== "open") {
      // 同一个回答分多个文本块写出时，最后一个文本块才是终点。
      check(turn.status === "completed" && turn.modelMessage === msg.id && isId(msg.id), "overlap");
      if (turn.messages.at(-1)?.phase === "final") turn.messages.at(-1).phase = "progress";
      turn.status = "open";
      turn.end = null;
    }
    turn.cursor = row.uuid;
    turn.modelMessage = msg.id;
    turn.waitingTool = msg.stop_reason === "tool_use" || parts.some(p => p.type === "tool_use");
    const count = parts.filter(p => p.type === "text").length;
    if (count && isId(msg.id)) {
      const index = s.blocks.get(msg.id) ?? 0;
      for (let i = 0; i < count; i++) aliases.push(msg.id + ":text:" + (index + i));
      s.blocks.set(msg.id, index + count);
    }
    if (unknown) turn.unrecognized = true;
    for (const p of parts) if (ignored.has(p.type)) turn.excluded.other = (turn.excluded.other ?? 0) + 1;
  }
  if (text.trim() || attachments.length) turn.messages.push({
    id: row.uuid, turnId: turn.id, role: row.type, aliases, clientId: null,
    text, attachments, at: row.timestamp, phase: user ? "input" : "progress",
  });
  if (!user && !turn.waitingTool && ["end_turn", "stop_sequence", "max_tokens"].includes(msg.stop_reason) &&
      text.trim()) close(turn, "completed", row.timestamp);
}

export function createClaudeReader() {
  // API 分块可以在下一次读取中补全同一条消息，不能改动已交付的快照。
  return createLogReader(initial, accept, s => structuredClone(s.turns));
}
