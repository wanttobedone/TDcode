import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, thread, stamp, userId, assistantId } from "./fixture.mjs";
import { createAudit } from "../src/audit.mjs";

export const session = "agent-id-fixture";
export const lines = records => records.map(row => JSON.stringify(row) + "\n").join("");
export const header = { sessionId: session, projectHash: "local-project", kind: "main", startTime: stamp(0) };
export const question = "再试一次";
export const response = n => "## 结果 " + n + "\n\n**完成**";

export function claudeTurn(n, { previous = n === 1 ? null : "end-" + (n-1), shared = false, rich = false } = {}) {
  const records = [];
  const add = (type, id, content, more = {}, extra = {}) => {
    const uuid = id + "-" + n;
    records.push({ type, sessionId: session, parentUuid: previous, uuid, isSidechain: false,
      timestamp: stamp(n, records.length+1), message: { role: type, content, ...more }, ...extra });
    previous = uuid;
  };
  add("user", "prompt", [{ type: "text", text: question },
    ...(rich ? [{ type: "image", source: { data: "PRIVATE_IMAGE" } }] : [])], {},
    { promptSource: "sdk", entrypoint: shared ? "t3-code" : "sdk-cli" });
  if (rich) {
    add("assistant", "thinking", [{ type: "thinking", thinking: "PRIVATE_THOUGHT" }], { id: "step-" + n });
    add("assistant", "step", [{ type: "text", text: "处理中" }], { id: "step-" + n, stop_reason: "tool_use" });
    add("assistant", "call", [{ type: "tool_use", id: "test", input: "PRIVATE_ARGUMENT" }],
      { id: "step-" + n, stop_reason: "tool_use" });
    add("user", "result", [{ type: "tool_result", tool_use_id: "test", content: "PRIVATE_OUTPUT" }]);
    add("system", "compact", [], {}, { subtype: "compact_boundary", parentUuid: null });
    add("user", "summary", "PRIVATE_SUMMARY", {}, { isCompactSummary: true });
    add("attachment", "context", [], {}, { rendered: "PRIVATE_CONTEXT" });
  }
  add("assistant", "end", [{ type: "text", text: response(n) }], { id: "api-" + n, stop_reason: "end_turn" });
  return records;
}

export function geminiTurn(n, { shared = false, rich = false } = {}) {
  const prefix = "<t3_code_instructions>\nPRIVATE_INSTRUCTIONS\n</t3_code_instructions>\n\n<user_request>\n";
  const records = [{ id: "prompt-" + n, type: "user", timestamp: stamp(n, 1),
    content: [{ text: shared ? prefix + question + "\n</user_request>" : question },
      ...(rich ? [{ inlineData: { data: "PRIVATE_IMAGE" } }] : [])] }];
  if (rich) {
    const tool = { id: "step-" + n, type: "gemini", timestamp: stamp(n, 2),
      content: [{ thought: true, text: "PRIVATE_THOUGHT" }, { text: "处理中" }],
      toolCalls: [{ id: "tool", args: { text: "PRIVATE_ARGUMENT" }, result: "PRIVATE_RESULT" }] };
    records.push(tool, { ...tool, tokens: { total: 2 } },
      { id: "response-" + n, type: "user", timestamp: stamp(n, 3), content: [{ functionResponse: { response: "PRIVATE_OUTPUT" } }] });
  }
  records.push({ id: "end-" + n, type: "gemini", content: response(n),
    timestamp: stamp(n, 6), thoughts: [{ subject: "PRIVATE_THOUGHT" }] });
  return records;
}

export function agentFixture(t, kind, { json = false } = {}) {
  const f = fixture(t);
  const cc = kind === "claude";
  const driver = cc ? "claudeAgent" : "acpRegistry";
  const home = f.homes[kind + "Home"] = join(f.dir, "." + kind);
  const folder = cc ? join(home, "projects", "sample") : join(home, "tmp", "sample", "chats");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, cc ? session + ".jsonl" : "session-2026-01-02T10-00-" +
    session.slice(0, 8) + (json ? ".json" : ".jsonl"));
  const turn = cc ? claudeTurn : geminiTurn;
  const records = turn(1, { shared: true });
  const save = () => writeFileSync(file, json ? JSON.stringify({ ...header, messages: records }) :
    lines(cc ? records : [header, ...records]));
  save();
  const append = more => {
    records.push(...more);
    if (json) save();
    else appendFileSync(file, lines(more));
  };
  f.editT3("UPDATE {prefix}provider_threads SET driver=?,provider=?,payload_json=json_set(payload_json,'$.nativeThreadRef.driver',?,'$.nativeThreadRef.nativeId',?) WHERE driver='codex'",
    driver, "local", driver, session);
  function project(n, ordinal) {
    if (n !== 1) f.project(n, ordinal);
    const turnId = cc ? "end-" + n : session + ":turn:" + ordinal;
    const itemId = cc ? "api-" + n + ":text:0" : turnId + ":assistant:0";
    f.editT3("UPDATE {prefix}provider_turns SET payload_json=? WHERE ordinal=?", JSON.stringify({
      startedAt: stamp(n), completedAt: stamp(n, 30), nativeTurnRef: { nativeId: turnId, driver, strength: "weak" },
    }), ordinal);
    for (const [id, text, ref] of [[userId(n), question, null], [assistantId(n), response(n),
      { nativeId: itemId, driver, strength: cc ? "strong" : "weak" }]]) {
      f.editT3("UPDATE {prefix}messages SET payload_json=json_set(payload_json,'$.text',?) WHERE message_id=?", text, id);
      f.editT3("UPDATE {prefix}turn_items SET payload_json=? WHERE json_extract(payload_json,'$.messageId')=?",
        JSON.stringify({ messageId: id, text, nativeItemRef: ref }), id);
    }
  }
  project(1, 1);
  return { ...f, project, turn, append, save, records, home, file, folder, audit: createAudit(f.homes), thread };
}
