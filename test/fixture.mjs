// 纯虚构记录。每次创建独立目录，永远不读取默认的用户配置。
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { strict as assert } from "node:assert";

const root = fileURLToPath(new URL("../", import.meta.url));
export const schemaPrefix = "orchestration_v2_projection_";
export const environment = "environment-fixture";
export const thread = "thread-fixture";
export const nativeId = "native-fixture";
export const provider = "provider-fixture";
export const assistantId = n => "message:provider:codex:native-item:msg_" + n;
export const userId = n => "user-" + n;
export const stamp = (n, seconds = 0) => new Date(Date.UTC(2026, 0, 2, 2, n, seconds)).toISOString();

export function temporary() {
  const parent = resolve(root, ".tmp");
  mkdirSync(parent, { recursive: true });
  assert.equal(realpathSync.native(parent), join(realpathSync.native(root), ".tmp"));
  const dir = mkdtempSync(join(parent, "fixture-"));
  function remove() {
    const target = realpathSync.native(dir);
    assert.equal(dirname(target), realpathSync.native(parent));
    assert.equal(target, join(realpathSync.native(root), ".tmp", basename(dir)));
    assert.match(basename(target), /^fixture-[A-Za-z0-9_-]{6}$/);
    rmSync(target, { recursive: true, maxRetries: 4, retryDelay: 100 });
  }
  return { dir, remove };
}

export const line = (type, payload, at = stamp(0)) =>
  JSON.stringify({ timestamp: at, type, payload }) + "\n";
export const meta = (opts = {}) => line("session_meta", { id: nativeId, history_mode: "paginated", ...opts });
export function turn(n, options = {}) {
  const { user = "继续上次的实验", answer = "第 " + n + " 轮完成", interrupted = false,
    rich = false, open = false, resume = false, unknown = false, client = userId(n), messageId = "msg_" + n } = options;
  const lines = [];
  const id = "turn-" + n;
  const add = (type, payload) => lines.push(line(type, payload, stamp(n, lines.length)));
  const event = (type, rest = {}) => add("event_msg", { type, turn_id: id, ...rest });
  const item = data => event("item_completed", { thread_id: nativeId, item: data });
  const text = value => [{ type: "Text", text: value }];
  event("task_started", resume ? { root_turn_id: id, turn_attribution: {
    turn_trigger: "resume_interrupted_task", turn_id: id, root_turn_id: id, parent_turn_id: null,
  } } : {});
  if (!resume) item({ type: "UserMessage", id: "input_" + n, client_id: client, content: [
    ...text(user), ...(rich ? [{ type: "image", url: "https://invalid.example/never-load" }] : []),
  ] });
  if (rich) {
    item({ type: "AgentMessage", id: "msg_progress_" + n, phase: "commentary", content: text("正在对照两次实验") });
    item({ type: "CommandExecution", id: "tool_" + n, command: "NEVER_EXECUTE", output: "PRIVATE_TOOL_OUTPUT" });
    add("response_item", { type: "function_call", name: "request_user_input_async",
      call_id: "call_q_" + n, arguments: "PRIVATE_ARGUMENT" });
    item({ type: "AgentMessage", id: "call_q_" + n, phase: "commentary", content: text("选用哪组样本？") });
    item({ type: "UserMessage", id: "reply_" + n, content: text(
      '<send_user_message_question_reply>[{"question":"样本","answer":"第二组"}]</send_user_message_question_reply>',
    ) });
    add("response_item", { type: "function_call", name: "send_message_to_user_async", call_id: "call_n_" + n });
    item({ type: "AgentMessage", id: "call_n_" + n, phase: "commentary", content: text("已记录选择") });
  }
  if (unknown) item({ type: "AgentMessage", id: "msg_unknown_" + n, phase: "future", content: text("未知结构") });
  if (!interrupted && !open) {
    add("response_item", { type: "message", role: "assistant", id: messageId, content: text(answer) });
    item({ type: "AgentMessage", id: messageId, phase: "final_answer", content: text(answer) });
    event("task_complete", { last_agent_message: answer });
  } else if (!open) event("turn_aborted", { reason: "interrupted" });
  return lines.join("");
}

function createProjection(db) {
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE ${schemaPrefix}threads(thread_id TEXT, active_provider_thread_id TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE ${schemaPrefix}provider_threads(thread_id TEXT, provider_thread_id TEXT, provider TEXT, driver TEXT,
      provider_instance_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE ${schemaPrefix}runs(thread_id TEXT, run_id TEXT, ordinal INTEGER, status TEXT,
      provider_thread_id TEXT, payload_json TEXT);
    CREATE TABLE ${schemaPrefix}provider_turns(thread_id TEXT, provider_turn_id TEXT, ordinal INTEGER,
      status TEXT, provider_thread_id TEXT, run_attempt_id TEXT, payload_json TEXT);
    CREATE TABLE ${schemaPrefix}run_attempts(thread_id TEXT, attempt_id TEXT, run_id TEXT);
    CREATE TABLE ${schemaPrefix}messages(thread_id TEXT, message_id TEXT, role TEXT, run_id TEXT,
      streaming INTEGER, created_at TEXT, updated_at TEXT, payload_json TEXT, search_text TEXT);
    CREATE TABLE ${schemaPrefix}turn_items(thread_id TEXT, ordinal INTEGER, run_id TEXT, type TEXT,
      status TEXT, payload_json TEXT);`);
}

export function fixture(test, { extra = "", head = meta(), first = turn(1), wal = false } = {}) {
  const { dir, remove } = temporary();
  const homes = { t3Home: join(dir, "t3"), codexHome: join(dir, "codex") };
  const t3 = join(homes.t3Home, "userdata");
  const sessions = join(homes.codexHome, "sessions", "2026", "01", "02");
  mkdirSync(t3, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  const envFile = join(t3, "environment-id");
  writeFileSync(envFile, environment + "\n");
  const log = join(sessions, "rollout-2026-01-02-" + nativeId + ".jsonl");
  writeFileSync(log, head + first + extra);
  const state = join(t3, "statev2.sqlite");
  const index = join(homes.codexHome, "state_5.sqlite");
  const t = new DatabaseSync(state);
  const c = new DatabaseSync(index);
  const close = () => { if (t.isOpen) t.close(); if (c.isOpen) c.close(); };
  function dispose() { close(); remove(); }
  test?.after(dispose);
  createProjection(t);
  c.exec("PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER, history_mode TEXT)");
  c.prepare("INSERT INTO threads VALUES(?,?,0,'paginated')").run(nativeId, log);
  const insertInto = (db, name, ...values) => db.prepare(`INSERT INTO ${schemaPrefix}${name} VALUES (${values.map(() => "?").join(",")})`)
    .run(...values.map(v => typeof v === "object" && v !== null ? JSON.stringify(v) : v));
  insertInto(t, "threads", thread, provider, null, { id: thread });
  insertInto(t, "provider_threads", thread, provider, "codex", "codex", "local", "idle",
    { id: provider, appThreadId: thread, nativeThreadRef: { driver: "codex", strength: "strong", nativeId } });
  insertInto(t, "provider_threads", thread, "prior", "claude", "claude", "old", "idle", {});
  insertInto(t, "threads", "unrelated", "other", null, { id: "unrelated" });
  insertInto(t, "messages", "unrelated", "other-message", "user", "elsewhere", 0, stamp(0), stamp(0),
    { text: "UNRELATED_PRIVATE_TEXT" }, null);

  function project(n, ordinal, { user = "继续上次的实验", answer = "第 " + n + " 轮完成" } = {}) {
    const db = t.isOpen ? t : new DatabaseSync(state);
    const put = (name, ...values) => insertInto(db, name, thread, ...values);
    const run = "run-" + n;
    const attempt = "attempt-" + n;
    try {
      db.exec("BEGIN");
      put("runs", run, ordinal, "completed", provider, { userMessageId: userId(n) });
      put("provider_turns", "native-" + n, ordinal, "completed", provider, attempt,
        { nativeTurnRef: { nativeId: "turn-" + n, strength: "strong" } });
      put("run_attempts", attempt, run);
      for (const [i, role, messageId, text, itemId] of [
        [1, "user", userId(n), user, "input_" + n], [2, "assistant", assistantId(n), answer, "msg_" + n],
      ]) {
        put("messages", messageId, role, run, 0, stamp(n, i), stamp(n, i), { text, createdBy: role }, null);
        put("turn_items", 1000000 * ordinal + i, run, role + "_message", "completed",
          { messageId, text, nativeItemRef: { nativeId: itemId } });
      }
      db.exec("COMMIT");
    } finally { if (db !== t) db.close(); }
  }
  project(1, 1);
  if (!wal) close();
  function edit(path, sql, ...params) {
    const db = new DatabaseSync(path);
    try { db.prepare(sql.replaceAll("{prefix}", schemaPrefix)).run(...params); }
    finally { db.close(); }
  }
  return { dir, homes, envFile, log, state, index, project, close, dispose,
    editT3: (...args) => edit(state, ...args), editIndex: (...args) => edit(index, ...args),
    append: data => appendFileSync(log, data) };
}
