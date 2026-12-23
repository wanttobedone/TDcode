// 真实客户端只使用隔离目录、一次性虚构提示与回环地址。响应中没有工具调用。
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { bin } from "./local.mjs";
import { root } from "../../src/release.mjs";

function anthropic(res, model, answer, stream) {
  const message = { id: "msg_" + randomUUID().replaceAll("-", ""), type: "message", model,
    role: "assistant", content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 42, output_tokens: 0 } };
  if (!stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ...message, content: [{ type: "text", text: answer }], stop_reason: "end_turn" }));
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (type, payload) => res.write("event: " + type + "\ndata: " +
    JSON.stringify({ type, ...payload }) + "\n\n");
  send("message_start", { message });
  send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  send("content_block_delta", { index: 0, delta: { type: "text_delta", text: answer } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { input_tokens: 42, output_tokens: 10 } });
  send("message_stop", {});
  res.end();
}

function google(res, model, answer, stream) {
  const response = JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: answer }] },
    index: 0, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 48, candidatesTokenCount: 8,
    totalTokenCount: 56 }, modelVersion: model });
  res.writeHead(200, { "Content-Type": stream ? "text/event-stream" : "application/json" });
  res.end(stream ? "data: " + response + "\n\n" : response);
}

export async function agentFixture(s, kind, tags) {
  assert(["claude", "gemini"].includes(kind));
  const cc = kind === "claude";
  const driver = cc ? "claudeAgent" : "acpRegistry";
  const instance = cc ? driver : "testGemini";
  const model = cc ? "claude-opus-5-5" : "gemini-2.5-flash";
  const cli = cc ? bin("claude.exe") : resolve(process.env.TDCODE_TEST_GEMINI ??
    join(root, ".tools", "test-gemini", "node_modules", "@google", "gemini-cli", "bundle", "gemini.js"));
  const binary = cc ? cli : join(root, ".tools", "node_modules", "node-win-x64", "bin", "node.exe");
  assert(existsSync(cli), "未找到测试用 CLI，请查看实现与验收文档");
  const home = join(s.dir, "." + kind);
  s.homes[kind + "Home"] = home;
  mkdirSync(home);
  const requests = [];
  const server = createServer(async (req, res) => {
    const path = req.url.split("?")[0];
    if (path === "/v1/messages/count_tokens") return res.end('{"input_tokens":45}');
    if (req.method !== "POST" || !(cc ? path === "/v1/messages" : /:(?:streamG|g)enerateContent$/.test(path))) {
      res.writeHead(404);
      return res.end("{}");
    }
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const text = Buffer.concat(chunks).toString("utf8");
    const hits = text.match(/FIXTURE_[a-f0-9]{32}/g) ?? [];
    requests.push(hits.map(tag => tags.indexOf(tag)));
    const answer = s.replies.get(hits.at(-1)) ?? "fixture";
    if (cc) {
      const input = JSON.parse(text);
      anthropic(res, input.model, answer, input.stream);
    } else google(res, model, answer, path.endsWith(":streamGenerateContent"));
  });
  const config = cc ? { binaryPath: cli, homePath: home } : { source: "local",
    commandPath: binary, commandArgs: [cli, "--acp", "--model", model], customModels: [model] };
  writeFileSync(join(s.homes.t3Home, "userdata", "settings.json"),
    JSON.stringify({ promptSuggestionsEnabled: false, providerInstances: {
      [instance]: { driver, enabled: true, config },
    } }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    if (cc) {
      Object.assign(s.env, { ANTHROPIC_API_KEY: "fixture-only", ANTHROPIC_BASE_URL: base,
        CLAUDE_CONFIG_DIR: home, DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_GIT_BASH_PATH: join(dirname(bin("git.exe")), "..", "bin", "bash.exe"),
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" });
      writeFileSync(join(home, "settings.json"), JSON.stringify({ env: {
        ANTHROPIC_BASE_URL: base, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      } }));
    } else {
      Object.assign(s.env, { GEMINI_API_KEY: "fixture-only", GOOGLE_GEMINI_BASE_URL: base,
        GEMINI_CLI_HOME: s.dir, GEMINI_CLI_NO_RELAUNCH: "1", GEMINI_CLI_TRUST_WORKSPACE: "true",
        GEMINI_CLI_TELEMETRY_ENABLED: "false", GEMINI_CLI_DISABLE_AUTO_UPDATE: "true" });
      writeFileSync(join(home, "settings.json"), JSON.stringify({ security: { auth: { selectedType: "gemini-api-key" } },
        privacy: { usageStatisticsEnabled: false }, telemetry: { enabled: false },
        general: { enableAutoUpdate: false, enableAutoUpdateNotification: false }, model: { name: model } }));
    }
  } catch (error) { server.close(); throw error; }
  async function external(session, text, answer) {
    const args = ["--resume", session, "--model", model, cc ? "--print" : "--prompt", text];
    const proc = s.launch(binary, cc ? args : [cli, ...args]);
    proc.stdin.end();
    let output = "";
    proc.stdout.on("data", b => output += b.toString("utf8"));
    proc.stderr.resume();
    const timeout = setTimeout(() => proc.kill(), 60000);
    try {
      const [exit] = await once(proc, "close");
      assert.equal(exit, 0, kind + " 外部测试会话未正常结束");
      assert(output.includes(answer), kind + " 外部测试会话未显示标记");
    } finally { clearTimeout(timeout); }
  }
  return { driver, instance, model, external, requests, close() { server.closeAllConnections(); server.close(); } };
}
