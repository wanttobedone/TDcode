import { isDeepStrictEqual } from "node:util";
import { check, isId } from "./errors.mjs";
import { createLogReader } from "./read-log.mjs";

function initial() {
  return { lines: 0, offset: 0, anomalies: new Set(), records: new Map() };
}

// Gemini 的 PartListUnion 还可以是单个字符串、单个 Part 或二者的数组。
// 只保留显示用的文本与附件计数。函数响应、推理和内嵌文件不会进入比较或确认。
function visible(content) {
  const result = { text: "", attachments: [], tool: false, result: false, unknown: false };
  for (const part of Array.isArray(content) ? content : [content]) {
    if (typeof part === "string") result.text += part;
    else if (part?.thought) continue;
    else if (part?.functionResponse || part?.codeExecutionResult) result.result = true;
    else if (part?.functionCall || part?.executableCode) result.tool = true;
    else if (part?.inlineData || part?.fileData) result.attachments.push("file");
    else if (typeof part?.text === "string") result.text += part.text;
    else if (!part?.thoughtSignature) result.unknown = true;
  }
  return result;
}

function save(record, state, snapshot) {
  const { type, timestamp, id } = record;
  check(isId(id) && typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp)), "bad-record");
  check(["user", "gemini", "info", "warning", "error"].includes(type), "unknown-item");
  const old = state.records.get(id);
  check(!old || (!snapshot && old.type === type && old.at === timestamp), "duplicate-id");
  const item = { id, type, at: timestamp };
  if (type === "user" || type === "gemini") {
    check(record.toolCalls == null || Array.isArray(record.toolCalls), "bad-record");
    item.calls = record.toolCalls?.length ?? 0;
    item.content = visible(record.content);
    if (record.displayContent != null) item.display = visible(record.displayContent);
    if (old && type === "user") check(old.content.text === item.content.text, "duplicate-id");
  }
  state.records.set(id, item);
}

function accept(record, state, nativeId, json = false) {
  state.lines++;
  if (state.lines === 1) {
    check(record.sessionId === nativeId && isId(record.projectHash), "wrong-session");
    check(!record.kind || record.kind === "main", "branch");
    state.project = record.projectHash;
    if (json || record.messages !== undefined) {
      check(Array.isArray(record.messages), "bad-record");
      for (const message of record.messages) save(message, state, true);
    }
    return;
  }
  if ("$rewindTo" in record) check(false, "branch");
  if (record.$set) {
    const update = record.$set;
    check(!("messages" in update) && (!update.kind || update.kind === "main"), "branch");
    check((update.sessionId === undefined || update.sessionId === nativeId) &&
      (update.projectHash === undefined || update.projectHash === state.project), "wrong-session");
  } else if (record.$patch) {
    const patch = record.$patch;
    check(!patch.removeIds?.length && patch.orderIds === undefined, "branch");
    const edits = patch.updates ?? [];
    check(Array.isArray(edits) && (edits.length || patch.id), "bad-record");
    for (const p of patch.id ? [patch, ...edits] : edits) {
      const old = state.records.get(p.id);
      check(old?.content, "incomplete");
      if (p.content !== undefined) old.content = visible(p.content);
      // toolCalls 的 patch 只更新工具结果，没有要回填的可见消息。
    }
  } else {
    check(record.sessionId === undefined || record.sessionId === nativeId, "wrong-session");
    save(record, state, false);
  }
}

// ACP 把指令和原提问放在同一条消息。带 T3 封装的消息只能当核对边界，不能当外部新问答写回。
function prompt(text) {
  const match = /<t3_code_(?:orchestration_)?instructions>[\s\S]*?<\/t3_code_(?:orchestration_)?instructions>\s*<user_request>\r?\n([\s\S]*?)\r?\n<\/user_request>(?=\s*(?:$|<runtime_info>))/.exec(text);
  if (match) return { text: match[1], internal: true };
  const index = text.indexOf("<runtime_info>In case you're asked: you are running in T3 Code");
  return { text: index < 0 ? text : text.slice(0, index).trimEnd(),
    internal: index >= 0 || /<t3_(?:code|context)/.test(text) };
}

function snapshot(state, warnings) {
  const turns = [];
  let current;
  for (const row of state.records.values()) {
    if (row.type === "info" || row.type === "warning") continue;
    if (row.type === "error") { if (current) current.unrecognized = true; continue; }
    const user = row.type === "user";
    const content = row.display ?? row.content;
    if (row.content.result || content.result) continue;
    if (user && /^\s*<(?:session_context|hook_context|system-reminder)>/.test(content.text)) continue;
    if (user) {
      const input = prompt(content.text);
      if (current?.status === "open") warnings.add("overlap");
      current = { id: row.id, start: row.at, end: null, status: "open", internal: input.internal,
        messages: [], excluded: {}, unrecognized: !input.text.trim() && !content.attachments.length };
      turns.push(current);
      current.messages.push({ id: row.id, turnId: row.id, clientId: null, at: row.at,
        role: "user", phase: "input", text: input.text, attachments: content.attachments });
    } else {
      check(current, "missing-turn");
      const last = current.messages.at(-1);
      if (last.phase === "final") last.phase = "progress";
      const tool = row.calls || row.content.tool || content.tool;
      if (tool) current.excluded.tools = (current.excluded.tools ?? 0) + (row.calls || 1);
      const complete = !tool && (content.text.trim() || content.attachments.length);
      current.status = complete ? "completed" : "open";
      current.end = complete ? row.at : null;
      if (content.text.trim() || content.attachments.length) current.messages.push({
        id: row.id, turnId: current.id, clientId: null, at: row.at, text: content.text,
        role: "assistant", phase: complete ? "final" : "progress", attachments: content.attachments,
      });
    }
    if (content.unknown) current.unrecognized = true;
  }
  return turns;
}

// 旧版 CLI 每次保存都会重新序列化整个 JSON，时间、缩进和结尾会变。
// 逐一比对已读记录的身份、顺序、角色和消息内容，不把正常追加误判成原文替换。
function unchangedPrefix(previous, next) {
  if (previous.project !== next.project || previous.records.size > next.records.size) return false;
  const values = next.records.values();
  for (const row of previous.records.values()) {
    if (!isDeepStrictEqual(row, values.next().value)) return false;
  }
  return true;
}

export function createGeminiReader() {
  return createLogReader(initial, accept, snapshot, unchangedPrefix);
}
