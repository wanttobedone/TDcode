import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { check, isId, parseRecord } from "./errors.mjs";

const prefix = "orchestration_v2_projection_";

// ACP Registry 也承载其他智能体。这里只选择可能的读取器，随后还须核对 Gemini 完整会话编号和消息。
const sources = new Map([["codex", "codex"], ["claudeAgent", "claude"], ["acpRegistry", "gemini"]]);

// 交给 SQLite 处理 WAL。在一个短读事务中读取一份一致快照，不复制或 checkpoint 活库。
export function readSnapshot(path, read) {
  const db = new DatabaseSync(path, {
    readOnly: true, allowExtension: false, enableDoubleQuotedStringLiterals: false, timeout: 800,
  });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; BEGIN");
    return read(db);
  } finally {
    db.close();
  }
}

export function readEnvironment(t3Home) {
  const id = readFileSync(join(t3Home, "userdata", "environment-id"), "utf8").trim();
  check(isId(id), "environment");
  return id;
}

export function resolveBinding(thread, candidates) {
  check(thread && !thread.deleted_at, "no-thread");
  const info = parseRecord(thread.payload_json);
  check(info.id === thread.thread_id && !info.deletedAt &&
    (!info.activeProviderThreadId || info.activeProviderThreadId === thread.active_provider_thread_id), "bad-thread");
  check(!info.archivedAt, "archived");
  // rollbackRequestId 也会保留旧提供方已完成的回退。冲突判断只看当前绑定的运行。
  check(!info.forkedFrom && !info.lineage?.parentThreadId && !info.lineage?.sideChat &&
    !info.rollbackFailure && !info.rollbackUnrestored, "branch");
  const active = candidates.filter(b => b.provider_thread_id === thread.active_provider_thread_id);
  check(active.length === 1, "no-binding");
  const b = active[0];
  const entry = parseRecord(b.payload_json);
  const ref = entry.nativeThreadRef;
  check(!entry.forkedFrom, "branch");
  check(!entry.pendingBackgroundTasks?.length, "active");
  check(!["archived", "closed"].includes(b.status), "archived");
  const kind = sources.get(b.driver);
  check(kind, "unsupported-agent");
  check((b.provider === b.driver || b.provider === b.provider_instance_id) && ref?.driver === b.driver &&
    (!entry.driver || entry.driver === b.driver) &&
    entry.appThreadId === thread.thread_id && entry.id === b.provider_thread_id &&
    (!entry.providerInstanceId || entry.providerInstanceId === b.provider_instance_id) &&
    ref.strength === "strong" && isId(ref.nativeId), "weak-binding");
  check(candidates.filter(row => row.driver === b.driver &&
    parseRecord(row.payload_json).nativeThreadRef?.nativeId === ref.nativeId).length === 1,
    "ambiguous-binding");
  return { id: b.provider_thread_id, nativeId: ref.nativeId, instance: b.provider_instance_id, kind, driver: b.driver,
    appThread: thread.thread_id, status: b.status };
}

export function readT3Snapshot(home, threadId) {
  check(isId(threadId), "invalid-id");
  return readSnapshot(join(home, "userdata", "statev2.sqlite"), db => {
    const one = (sql, ...values) => db.prepare(sql).get(...values);
    const all = (sql, ...values) => db.prepare(sql).all(...values);
    const thread = one(`SELECT thread_id, active_provider_thread_id, deleted_at, payload_json
      FROM ${prefix}threads WHERE thread_id=?`, threadId);
    const binding = resolveBinding(thread, all(`SELECT provider_thread_id, provider, driver,
      provider_instance_id, status, payload_json FROM ${prefix}provider_threads
      WHERE thread_id=?`, threadId));
    const owners = one(`SELECT count(*) AS n FROM ${prefix}provider_threads
      WHERE driver=? AND json_extract(payload_json,'$.nativeThreadRef.nativeId')=?`,
      binding.driver, binding.nativeId);
    check(owners.n === 1, "ambiguous-binding");
    const runs = all(`SELECT run_id AS id, ordinal, status, provider_thread_id AS providerThread,
      json_extract(payload_json, '$.userMessageId') AS userId
      FROM ${prefix}runs WHERE thread_id=? ORDER BY ordinal`, threadId);
    const turns = all(`SELECT p.provider_turn_id AS id, p.ordinal, p.status, a.run_id AS run,
      json_extract(p.payload_json, '$.nativeTurnRef.nativeId') AS nativeId,
      json_extract(p.payload_json, '$.nativeThreadRef.nativeId') AS session,
      json_extract(p.payload_json, '$.nativeTurnRef.driver') AS driver,
      json_extract(p.payload_json, '$.startedAt') AS startedAt,
      json_extract(p.payload_json, '$.completedAt') AS completedAt,
      json_extract(p.payload_json, '$.promptDropped') AS dropped,
      json_extract(p.payload_json, '$.nativeTurnRef.strength') AS strength
      FROM ${prefix}provider_turns p LEFT JOIN ${prefix}run_attempts a
        ON p.thread_id=a.thread_id AND p.run_attempt_id=a.attempt_id
      WHERE p.thread_id=? AND p.provider_thread_id=? ORDER BY p.ordinal`, threadId, binding.id);
    const messages = all(`SELECT message_id AS id, role, run_id AS run, streaming,
      created_at AS createdAt, updated_at AS updatedAt,
      json_extract(payload_json, '$.text') AS text,
      json_extract(payload_json, '$.createdBy') AS author, search_text IS NULL AS noSearchText
      FROM ${prefix}messages WHERE thread_id=? ORDER BY created_at, message_id`, threadId);
    const items = all(`SELECT ordinal, run_id AS run, type, status,
      json_extract(payload_json, '$.messageId') AS messageId,
      json_extract(payload_json, '$.nativeItemRef.nativeId') AS nativeId,
      json_extract(payload_json, '$.nativeItemRef.driver') AS driver,
      json_extract(payload_json, '$.nativeItemRef.strength') AS strength,
      json_extract(payload_json, '$.text') AS text
      FROM ${prefix}turn_items WHERE thread_id=?
      AND type IN ('user_message','assistant_message','user_input_request','notification')
      ORDER BY ordinal`, threadId);
    return { binding, runs, turns, messages, items };
  });
}
