import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { check, isId, parseRecord } from "./errors.mjs";
import { readSnapshot } from "./t3-read.mjs";

const bytesPerRead = 512 * 1024;
const maxLineBytes = 64 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
const phases = new Map([
  ["request_user_input_async", "question"],
  ["send_message_to_user_async", "notice"],
]);

// SQLite 只定位指定会话，不按标题或最近打开时间猜测。索引中的路径也须通过边界检查。
export function locateSession(home, nativeId) {
  check(isId(nativeId) && /^[a-z0-9_-]+$/i.test(nativeId), "invalid-id");
  const row = readSnapshot(join(home, "state_5.sqlite"), db => db.prepare(
    "SELECT rollout_path, archived, history_mode FROM threads WHERE id=?",
  ).get(nativeId));
  check(row, "no-session");
  check(row.archived === 0, "archived");
  check(row.history_mode === "paginated", "unsupported-mode");
  check(typeof row.rollout_path === "string" && isAbsolute(row.rollout_path), "bad-path");
  // Windows 索引会带扩展路径前缀。两边都由系统解析最终文件名，再检查目录范围。
  const sessionDir = resolve(home, "sessions");
  const candidate = process.platform === "win32" ? row.rollout_path.replace(/^\\\\\?\\(?=[a-z]:\\)/i, "") : row.rollout_path;
  const lexical = relative(sessionDir, candidate);
  check(!isAbsolute(lexical) && !lexical.split(sep).includes("..") &&
    (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(candidate)), "bad-path");
  const root = realpathSync.native(sessionDir);
  const file = realpathSync.native(row.rollout_path);
  const rel = relative(root, file);
  check(!isAbsolute(rel) && !rel.split(sep).includes("..") &&
    basename(file).endsWith("-" + nativeId + ".jsonl"), "bad-path");
  return file;
}

function initial() {
  return {
    lines: 0, offset: 0, turns: [], index: new Map(), itemIds: new Set(), calls: new Map(),
    anomalies: new Set(), active: null,
  };
}

function parseItem(record, payload, turn, state) {
  const item = payload.item;
  check(item && typeof item.type === "string", "bad-record");
  if (item.type !== "UserMessage" && item.type !== "AgentMessage") {
    turn.excluded[item.type] = (turn.excluded[item.type] ?? 0) + 1;
    return;
  }
  check(isId(item.id) && Array.isArray(item.content), "bad-record");
  if (state.itemIds.has(item.id)) {
    // 源日志内部的重复编号与再次读取相同文件是两件不同的事。
    state.anomalies.add("duplicate-id");
    return;
  }
  state.itemIds.add(item.id);
  const role = item.type === "UserMessage" ? "user" : "assistant";
  const attachments = [];
  let text = "";
  for (const part of item.content) {
    const kind = part?.type?.toLowerCase();
    if (kind === "text" && typeof part.text === "string") text += part.text;
    else if (kind === "image" || kind === "local_image" || kind === "audio" || kind === "file")
      attachments.push(kind);
    else turn.unrecognized = true;
  }
  const phase = role === "user"
    ? (/^\s*<send_user_message_question_reply[>\s]/u.test(text) ? "reply" : "input")
    : item.id.startsWith("call_") ? (state.calls.get(item.id) ?? "unknown")
    : item.phase === "commentary" ? "progress"
    : item.phase === "final_answer" ? "final" : "unknown";
  if (phase === "unknown" || (!text && !attachments.length)) turn.unrecognized = true;
  turn.messages.push({
    id: item.id, clientId: isId(item.client_id) ? item.client_id : null, turnId: turn.id,
    role, phase, text, attachments, at: record.timestamp, line: state.lines,
  });
}

// Codex 恢复中断的任务时可能直接开启新轮次，旧轮次没有 turn_aborted。
// 只认新轮次自身的明确恢复标记。时间差、下一条消息和普通 task_started 都不能替代它。
function resumesInterruptedTask(p, nativeId) {
  const attribution = p.turn_attribution;
  return attribution?.turn_trigger === "resume_interrupted_task" &&
    attribution.turn_id === p.turn_id && attribution.root_turn_id === p.turn_id &&
    p.root_turn_id === p.turn_id && attribution.parent_turn_id === null &&
    (p.thread_id === undefined || p.thread_id === nativeId);
}

// 一个可见条目只采用 item_completed。response_item 与 task_complete 不是额外消息。
function accept(record, state, nativeId) {
  const p = record.payload;
  state.lines++;
  check(typeof record.type === "string" && typeof record.timestamp === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(record.timestamp) &&
    Number.isFinite(Date.parse(record.timestamp)), "bad-record");
  if (state.lines === 1) {
    check(record.type === "session_meta" && p?.id === nativeId, "wrong-session");
    check(!p.forked_from_id && !p.forked_from_thread_id && !p.parent_thread_id && !p.forked_from, "branch");
    check(!p.history_base, "incomplete");
    check(p.history_mode === "paginated", "unsupported-mode");
    return;
  }
  if (record.type === "session_meta") state.anomalies.add("replaced");
  if (record.type === "history_base") state.anomalies.add("incomplete");
  if (!p) return;
  const prior = state.index.get(p.turn_id);
  // 被接续的旧轮次若又出现写入，撤销推断，整次核查作废。
  check(!(prior?.status === "interrupted" && prior.end === null), "overlap");
  if (record.type === "response_item" && p.type === "function_call" &&
      phases.has(p.name) && isId(p.call_id)) {
    state.calls.set(p.call_id, phases.get(p.name));
    return;
  }
  if (record.type !== "event_msg") return;
  if (/revert|fork|rollback|rolled_back|rewind/i.test(p.type)) state.anomalies.add("branch");
  if (p.type === "task_started") {
    check(isId(p.turn_id) && !state.index.has(p.turn_id), "duplicate-turn");
    if (state.active) {
      if (resumesInterruptedTask(p, nativeId)) {
        // 保留已落盘条目，不用新轮次的开始时间冒充旧轮次的结束时间。
        state.active.status = "interrupted";
      } else state.anomalies.add("overlap");
    }
    const turn = { id: p.turn_id, start: record.timestamp, end: null, status: "open",
      messages: [], excluded: Object.create(null), unrecognized: false };
    state.turns.push(turn);
    state.index.set(turn.id, turn);
    state.active = turn;
  } else if (p.type === "task_complete" || p.type === "turn_aborted") {
    const turn = prior;
    check(turn && state.active === turn, "missing-turn");
    turn.status = p.type === "task_complete" ? "completed" : "interrupted";
    turn.end = record.timestamp;
    const last = turn.messages.findLast(m => m.phase === "final");
    if (turn.status === "completed" && typeof p.last_agent_message === "string" &&
        p.last_agent_message && last?.text !== p.last_agent_message) turn.unrecognized = true;
    state.active = null;
  } else if (p.type === "item_completed") {
    check(p.thread_id === nativeId, "wrong-session");
    const turn = prior;
    check(turn && state.active === turn, "missing-turn");
    parseItem(record, p, turn, state);
  }
}

function windowAt(fd, at, length) {
  const block = Buffer.alloc(length);
  let n = 0;
  while (n < length) {
    const count = readSync(fd, block, n, length - n, at + n);
    check(count > 0, "source-changed");
    n += count;
  }
  return block;
}

// 边界只推进到最后一个换行字节，包括 UTF-8 字符被截断时。失败则放弃本次内存缓存。
function consume(fd, end, state, nativeId) {
  const start = state.offset;
  let pending = [], pendingBytes = 0;
  for (let at = start; at < end;) {
    const block = windowAt(fd, at, Math.min(end - at, bytesPerRead));
    for (let i = 0; i < block.length;) {
      const pos = block.indexOf(10, i);
      const part = block.subarray(i, pos < 0 ? block.length : pos);
      pendingBytes += part.length;
      check(pendingBytes <= maxLineBytes, "oversized-line");
      if (pos < 0) { pending.push(part); break; }
      const line = pending.length ? Buffer.concat([...pending, part], pendingBytes) : part;
      let value;
      try { value = decoder.decode(line); } catch { check(false, "bad-record"); }
      accept(parseRecord(value), state, nativeId);
      state.offset = at + pos + 1;
      pending = [];
      pendingBytes = 0;
      i = pos + 1;
    }
    at += block.length;
  }
  return end - start;
}

const signature = s => [s.dev, s.ino, s.birthtimeNs].join("/");
const version = s => [signature(s), s.size, s.mtimeNs, s.ctimeNs].join("/");
const tail = (fd, offset) => windowAt(fd, Math.max(0, offset - 4096), Math.min(offset, 4096));

export function createReader() {
  // 每个实例只持有一个文件的解析结果。读入异常后不能接着使用半更新的对象。
  let cached;
  return function readTurns(file, nativeId) {
    const fd = openSync(file, "r");
    try {
      const before = fstatSync(fd, { bigint: true });
      const size = Number(before.size);
      check(before.isFile() && Number.isSafeInteger(size), "bad-path");
      let state = cached;
      let replaced = false;
      if (state && state.path === file && state.nativeId === nativeId) {
        if (signature(before) !== state.signature || size < state.size ||
            (size === state.size && version(before) !== state.version) ||
            !tail(fd, state.offset).equals(state.tail) ||
            !windowAt(fd, 0, state.header.length).equals(state.header)) {
          state = undefined;
          replaced = true;
        }
      } else state = undefined;
      state ??= initial();
      if (replaced) state.anomalies.add("replaced");
      const parsedBytes = consume(fd, size, state, nativeId);
      check(state.lines > 0, "incomplete");
      const after = fstatSync(fd, { bigint: true });
      check(version(after) === version(before) &&
        version(statSync(file, { bigint: true })) === version(after), "source-changed");
      cached = Object.assign(state, {
        path: file, nativeId, signature: signature(after), version: version(after),
        size, tail: tail(fd, state.offset), header: windowAt(fd, 0, Math.min(state.offset, 4096)),
      });
      // 开放轮次会在下次读取时原地补齐。对外返回其独立快照，已关闭轮次不会再被追加。
      const turns = state.turns.map(turn => turn.status === "open" ? structuredClone(turn) : turn);
      return { nativeId, turns, warnings: [...state.anomalies],
        bytes: size, offset: state.offset, lines: state.lines, parsedBytes, partial: size > state.offset,
        version: state.version };
    } catch (error) {
      cached = undefined;
      throw error;
    } finally {
      closeSync(fd);
    }
  };
}

export function sameFileVersion(file, expected) {
  return version(statSync(file, { bigint: true })) === expected;
}
