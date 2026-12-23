import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { check, parseRecord } from "./errors.mjs";

function safePath(path, file = false) {
  const stat = lstatSync(path);
  check((file ? stat.isFile() && stat.nlink === 1 : stat.isDirectory()) &&
    realpathSync.native(path) === resolve(path), "bad-path");
  return path;
}

// Gemini 的文件名只有编号前八位。若短号相同，读取文件头中的完整编号，不能挑最近的一份。
function geminiId(file) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const parts = [];
    const json = file.endsWith(".json");
    for (let at = 0; at < size;) {
      check(at < 64 * 1024 * 1024, "oversized-history");
      const bytes = Buffer.alloc(Math.min(size - at, 65536));
      const length = readSync(fd, bytes, 0, bytes.length, at);
      check(length, "source-changed");
      const block = bytes.subarray(0, length);
      const newline = json ? -1 : block.indexOf(10);
      parts.push(newline < 0 ? block : block.subarray(0, newline));
      if (newline >= 0) break;
      if (!at && json) {
        // 文件头的编号仅用于筛选。旧快照的字段顺序可变，必要时按 JSON 读取。
        const first = /^\s*\{\s*"sessionId"\s*:\s*"([a-z0-9_-]+)"/.exec(block.toString("utf8"));
        if (first) return first[1];
      }
      at += length;
    }
    return parseRecord(Buffer.concat(parts).toString("utf8")).sessionId;
  } finally { closeSync(fd); }
}

export function locateAgentFile(home, kind, nativeId) {
  check(["claude", "gemini"].includes(kind), "unsupported-agent");
  check(typeof home === "string" && home.length > 0, "no-session");
  check(/^[a-z0-9_-]{8,128}$/i.test(nativeId), "invalid-id");
  const gemini = kind === "gemini";
  const absent = gemini ? "no-gemini-session" : "no-claude-session";
  const root = resolve(home, gemini ? "tmp" : "projects");
  check(existsSync(root), absent);
  const matches = [];
  for (const entry of readdirSync(safePath(root), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const project = join(root, entry.name);
    if (!gemini) {
      const path = join(project, nativeId + ".jsonl");
      if (existsSync(path)) matches.push(safePath(path, true));
      continue;
    }
    const chats = join(project, "chats");
    if (!existsSync(chats)) continue;
    for (const name of readdirSync(safePath(chats))) {
      if (!/^session-[\w-]+\.jsonl?$/.test(name) ||
          ![nativeId.slice(0, 8), nativeId].some(id => name.endsWith("-" + id + ".jsonl") ||
            name.endsWith("-" + id + ".json"))) continue;
      const file = safePath(join(chats, name), true);
      if (geminiId(file) === nativeId) matches.push(file);
    }
  }
  check(matches.length > 0, absent);
  check(matches.length === 1, "ambiguous-binding");
  return matches[0];
}
