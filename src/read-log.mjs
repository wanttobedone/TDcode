import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { check, parseRecord } from "./errors.mjs";

const bytesPerRead = 512 * 1024;
const maxLineBytes = 64 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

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
function consume(fd, end, state, nativeId, accept) {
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
      state.hash.update(line).update("\n");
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
// 元数据变化不等于原文变化。重读并核对上次已解析的全部字节，不把尚未换行的尾巴算作已确认内容。
function matchesPrefix(fd, state) {
  const hash = createHash("sha256");
  for (let at = 0; at < state.offset; at += bytesPerRead) {
    hash.update(windowAt(fd, at, Math.min(state.offset - at, bytesPerRead)));
  }
  return hash.digest().equals(state.hash.copy().digest());
}

export function createLogReader(initial, accept, snapshot, unchangedPrefix) {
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
      const json = file.endsWith(".json");
      if (state && state.path === file && state.nativeId === nativeId) {
        if (version(before) !== state.version &&
            (size < state.offset || (json && size !== state.offset) || !matchesPrefix(fd, state))) {
          state = undefined;
          replaced = true;
        }
      } else state = undefined;
      state ??= initial();
      state.hash ??= createHash("sha256");
      let parsedBytes = 0;
      if (json && !state.offset) {
        check(size <= maxLineBytes, "oversized-history");
        const data = windowAt(fd, 0, size);
        state.hash.update(data);
        let document;
        try { document = decoder.decode(data); } catch { check(false, "bad-record"); }
        accept(parseRecord(document), state, nativeId, true);
        parsedBytes = state.offset = size;
        if (replaced && unchangedPrefix?.(cached, state)) replaced = false;
      } else if (!json) parsedBytes = consume(fd, size, state, nativeId, accept);
      check(state.lines > 0, "incomplete");
      const after = fstatSync(fd, { bigint: true });
      check(version(after) === version(before) &&
        version(statSync(file, { bigint: true })) === version(after), "source-changed");
      // 若确实换了原文，本次阻止合并。不要把这个瞬时判断写进会话的永久异常集合。
      // 下次从头独立核查。确认摘要和已写入的每一行仍须逐一匹配。
      state.version = version(after);
      // 开放轮次会在下次读取时原地补齐。对外返回其独立快照，已关闭轮次不会再被追加。
      const warnings = new Set(state.anomalies);
      const turns = snapshot ? snapshot(state, warnings) :
        state.turns.map(turn => turn.status === "open" ? structuredClone(turn) : turn);
      if (replaced) warnings.add("replaced");
      cached = replaced ? undefined : Object.assign(state, { path: file, nativeId });
      return { nativeId, turns, warnings: [...warnings],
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
