// 只在离线操作中加载固定版本的 T3。不要启动服务、适配器、命令总线或迁移程序。
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { check } from "./errors.mjs";
import { importedPrefix } from "./native-plan.mjs";

const vendor = createRequire(new URL("../vendor/t3code/apps/server/src/bin.ts", import.meta.url));
const library = name => import(pathToFileURL(vendor.resolve(name)));
const component = name => library("./orchestration-v2/" + name + ".ts");

export async function loadHistoryWriter() {
  const [Effect, Layer, Sql, DateTime, Crypto, Client, Migrations, History, EventSink,
    EventStore, Projection, Positions] = await Promise.all([
    library("effect/Effect"), library("effect/Layer"), library("effect/sql/SqlClient"),
    library("effect/DateTime"), library("@effect/platform-node/NodeCrypto"),
    library("../../../packages/shared/src/nodeSqliteClient.ts"), library("./persistence/Migrations.ts"),
    component("importedHistory"), component("EventSink"), component("EventStore"),
    component("ProjectionStore"), component("TurnItemPositionStore"),
  ]);
  const stores = Layer.mergeAll(EventStore.layer, Positions.layer,
    Projection.layer.pipe(Layer.provide(Crypto.layerDigest)));
  const services = EventSink.layer.pipe(Layer.provideMerge(stores));

  // 沿用上游的无运行历史事件。它们不创建任务、检查点、工具请求或新的提供方绑定。
  function eventPair(threadId, row, index, ordinal, touchedAt) {
    const [message, item] = History.importedMessageEvents({
      prefix: "tdcode", threadId, index,
      message: { role: row.role, text: row.text, createdAt: row.at },
    });
    check(message?.type === "message.updated" && item?.type === "turn-item.updated", "unsupported-version");
    const phase = row.role !== "assistant" ? {} :
      { phase: row.phase === "progress" ? "commentary" : "final_answer" };
    // 事件还会更新侧栏排序时间。补过去的记录不能把线程的更新时间倒退。
    const occurredAt = DateTime.makeUnsafe(touchedAt);
    return [
      { ...message, id: row.id + ":message", occurredAt, payload: { ...message.payload, id: row.id } },
      { ...item, id: row.id + ":item", occurredAt, payload: {
        ...item.payload, ...phase, id: row.id + ":item", messageId: row.id, ordinal,
      } },
    ];
  }

  // 外层事务把位置分配、T3 事件、投影和提交前校验绑定在一起。所有数据来自本次重新核对的计划。
  return async function writeOffline(file, plan, expectedSequence) {
    const { thread, rows } = plan;
    check(rows.length > 0 && rows.every(r => r.id.startsWith(importedPrefix)), "invalid-plan");
    const program = Effect.gen(function* () {
      const sql = yield* Sql.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const positions = yield* Positions.TurnItemPositionStoreV2;
      yield* sql`PRAGMA foreign_keys=ON`;
      yield* sql`PRAGMA synchronous=FULL`;
      return yield* sql.withTransaction(Effect.gen(function* () {
        const migration = yield* Migrations.checkMigrations();
        check(migration.latest === Migrations.BUILD_MIGRATION_HEAD && !migration.preview, "unsupported-version");
        const [cursor] = yield* sql`
          SELECT last_sequence, schema_version,
            (SELECT MAX(sequence) FROM orchestration_events WHERE application_event_version=2
              AND aggregate_kind='thread') AS head,
            (SELECT MAX(sequence) FROM orchestration_events) AS total
          FROM orchestration_v2_projection_metadata WHERE projection_name='thread-projections'`;
        check(cursor && cursor.total === expectedSequence && cursor.last_sequence >= cursor.head &&
          cursor.schema_version === Projection.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION, "source-changed");
        const [shell] = yield* sql`SELECT updated_at FROM orchestration_v2_projection_threads
          WHERE thread_id=${thread} AND deleted_at IS NULL`;
        check(shell && Number.isFinite(Date.parse(shell.updated_at)), "no-thread");
        let touched = Date.parse(shell.updated_at);
        const events = [];
        const expected = new Map();
        for (const [index, row] of rows.entries()) {
          const itemId = row.id + ":item";
          const exists = yield* sql`
            SELECT 1 FROM orchestration_v2_projection_messages WHERE message_id=${row.id}
            UNION ALL SELECT 1 FROM orchestration_v2_projection_turn_items WHERE turn_item_id=${itemId}
            UNION ALL SELECT 1 FROM orchestration_v2_turn_item_positions WHERE thread_id=${thread}
              AND turn_item_id=${itemId} LIMIT 1`;
          check(!exists.length, "persisted-conflict");
          const ordinal = yield* positions.allocate({
            threadId: thread, turnItemId: itemId, runId: null, runOrdinal: row.runOrdinal,
          });
          check(Math.floor(ordinal / 1000000) === row.runOrdinal, "unanchored");
          touched = Math.max(touched, Date.parse(row.at));
          events.push(...eventPair(thread, row, index, ordinal, new Date(touched).toISOString()));
          expected.set(row.id, { row, ordinal });
        }
        const committed = yield* sink.write({ events });
        check(committed.length === rows.length * 2, "incomplete");
        const stored = yield* sql`
          SELECT m.message_id AS id, m.role, m.created_at, i.ordinal, i.type,
            json_extract(m.payload_json,'$.text') AS body, json_extract(i.payload_json,'$.text') AS itemBody
          FROM orchestration_v2_projection_messages m
          JOIN orchestration_v2_projection_turn_items i ON i.thread_id=m.thread_id
            AND json_extract(i.payload_json,'$.messageId')=m.message_id
          WHERE m.thread_id=${thread} AND m.run_id IS NULL AND i.run_id IS NULL
            AND m.message_id LIKE 'tdcode:history:v1:%' AND i.status='completed' AND m.streaming=0`;
        for (const m of stored) {
          const target = expected.get(m.id);
          if (!target) continue;
          const { row, ordinal } = target;
          check(row.role === m.role && m.type === row.role + "_message" && m.ordinal === ordinal &&
            row.text === m.body && row.text === m.itemBody && Date.parse(m.created_at) === Date.parse(row.at),
            "invalid-projection");
          expected.delete(m.id);
        }
        check(expected.size === 0 && plan.sameSource(), "source-changed");
        return { messages: rows.length, turns: plan.turns, sequence: committed.at(-1).sequence };
      }));
    });
    const connection = Client.layer({ filename: file });
    return Effect.runPromise(program.pipe(Effect.provide(services.pipe(Layer.provideMerge(connection)))));
  };
}
