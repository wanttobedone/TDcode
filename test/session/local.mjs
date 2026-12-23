// 独立沙盒。虚构用户目录、空白项目、本地 Responses 测试替身。不继承模型凭据或已登录的 T3 环境。
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve, delimiter } from "node:path";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { temporary } from "../fixture.mjs";

export const model = "gpt-6-luna";
export const marker = () => "FIXTURE_" + randomUUID().replaceAll("-", "");
export const formattedReply = tag => [
  "## " + tag, "", "**模拟检测** · `ready`", "",
  "| 模块 | 状态 |", "| --- | --- |", "| 采集 | 正常 |", "",
  "```text", "A   B", "└───┘", "```", "",
  "```sh", "echo display-only", "```",
].join("\n");
export const bin = name => execFileSync("where.exe", [name], { windowsHide: true, encoding: "utf8" }).trim().split(/\r?\n/)[0];
export async function setup() {
  const codex = bin("codex.exe");
  const git = bin("git.exe");
  const os = process.env.SystemRoot;
  const { dir, remove } = temporary();
  const project = join(dir, "project");
  const codexHome = join(dir, ".codex");
  const t3Home = join(dir, ".t3");
  for (const part of [project, codexHome, join(t3Home, "userdata"), join(dir, "local"), join(dir, "roaming"), join(dir, "temp")])
    mkdirSync(part, { recursive: true });
  const requests = [];
  const results = [];
  const replies = new Map();
  const mock = createServer(async (req, res) => {
    if (req.method !== "POST" || !/^\/v1\/responses(?:\?|$)/.test(req.url)) {
      res.writeHead(404); res.end(); return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let bytes = Buffer.concat(chunks);
    if (req.headers["content-encoding"] === "zstd") {
      bytes = (await import("node:zlib")).zstdDecompressSync(bytes);
    }
    const input = JSON.parse(bytes.toString("utf8"));
    // 不保存请求正文，只有本次测试随机生成的验证标记。
    const hits = JSON.stringify(input.input).match(/FIXTURE_[a-f0-9]{32}/g) ?? [];
    const i = requests.length;
    const answer = replies.get(hits.at(-1)) ?? results[i] ?? "fixture";
    requests.push(hits);
    const response = { id: "resp_" + randomUUID().replaceAll("-", ""), object: "response",
      model, created_at: Math.floor(Date.now() / 1000) };
    const msg = { id: "msg_" + randomUUID().replaceAll("-", ""), type: "message",
      role: "assistant", phase: "final_answer", status: "completed",
      content: [{ type: "output_text", text: answer, annotations: [] }] };
    let seq = 0;
    function emit(type, body) {
      res.write("event: " + type + "\ndata: " + JSON.stringify({ type, sequence_number: seq++, ...body }) + "\n\n");
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store",
      "x-request-id": randomUUID() });
    emit("response.created", { response: { ...response, status: "in_progress", output: [] } });
    emit("response.output_item.added", { output_index: 0, item: { ...msg, content: [], status: "in_progress" } });
    emit("response.content_part.added", { output_index: 0, item_id: msg.id, content_index: 0,
      part: { type: "output_text", text: "", annotations: [] } });
    emit("response.output_text.delta", { output_index: 0, item_id: msg.id, content_index: 0, delta: answer });
    emit("response.output_text.done", { output_index: 0, item_id: msg.id, content_index: 0, text: answer });
    emit("response.content_part.done", { output_index: 0, item_id: msg.id, content_index: 0, part: msg.content[0] });
    emit("response.output_item.done", { output_index: 0, item: msg });
    emit("response.completed", { response: { ...response, status: "completed", output: [msg],
      usage: { input_tokens: 60, output_tokens: 5, total_tokens: 65 } } });
    res.end();
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const base = "http://127.0.0.1:" + mock.address().port + "/v1";
  const env = {
    USERPROFILE: dir, HOME: dir, LOCALAPPDATA: join(dir, "local"), APPDATA: join(dir, "roaming"),
    TEMP: join(dir, "temp"), TMP: join(dir, "temp"), CODEX_HOME: codexHome, T3CODE_HOME: t3Home, SystemRoot: os,
    SystemDrive: process.env.SystemDrive, WINDIR: os, COMSPEC: join(os, "System32", "cmd.exe"),
    PATHEXT: ".EXE;.CMD;.BAT", PATH: [dirname(codex), dirname(git), dirname(process.execPath),
      join(os, "System32"), os, join(os, "System32", "WindowsPowerShell", "v1.0")].join(delimiter),
    CI: "1", T3CODE_TELEMETRY_ENABLED: "false", NO_PROXY: "localhost,127.0.0.1,::1",
    HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1",
    OPENAI_BASE_URL: base, GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file", NODE_COMPILE_CACHE: join(dir, "compile-cache"),
    CODEX_DISABLE_UPDATE_CHECK: "1", DO_NOT_TRACK: "1", T3CODE_CODEX_BINARY_PATH: codex,
  };
  writeFileSync(join(codexHome, "config.toml"), `model_provider = "fixture"
model = "${model}"
cli_auth_credentials_store = "file"
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
check_for_update_on_startup = false
[analytics]
enabled = false
[feedback]
enabled = false
[model_providers.fixture]
name = "Local test"
base_url = "${base}"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
supports_websockets = false
requires_openai_auth = false
[projects.${JSON.stringify(project)}]
trust_level = "trusted"
`);
  writeFileSync(join(t3Home, "userdata", "settings.json"), JSON.stringify({ promptSuggestionsEnabled: false, providerInstances: {
    codex: { driver: "codex", enabled: true, config: { setupMode: "existing", binaryPath: codex, homePath: codexHome } },
  } }));
  const opts = { cwd: project, env, windowsHide: true, encoding: "utf8" };
  execFileSync(git, ["init", "--quiet", "-b", "fixture"], opts);
  assert(!existsSync(join(codexHome, "auth.json")));
  const children = new Set();
  function launch(exe, args, options = {}) {
    const proc = spawn(exe, args, { ...opts, stdio: ["pipe", "pipe", "pipe"], ...options });
    children.add(proc);
    proc.on("close", () => children.delete(proc));
    return proc;
  }
  async function cleanup() {
    for (const child of children) await stop(child);
    mock.closeAllConnections();
    await new Promise(ok => mock.close(ok));
    // Windows 输入法可能在隐藏窗口关闭后仍占用临时用户目录中的日志。
    // 让系统自行释放句柄，只对本次创建的测试目录重试清理。
    const limit = Date.now() + 240000;
    while (existsSync(dir)) {
      try { remove(); return; }
      catch (error) {
        if (process.platform !== "win32" || !["EPERM", "EBUSY", "ENOTEMPTY"].includes(error.code) ||
          !existsSync(join(dir, "AppData", "LocalLow")) || Date.now() >= limit) throw error;
        await delay(5000);
      }
    }
  }
  return { dir, homes: { t3Home, codexHome }, launch, codex, env, project, requests, results, replies, cleanup, opts };
}

export async function stop(child) {
  if (child.exitCode !== null || child.signalCode) return;
  const closed = once(child, "close");
  const timer = setTimeout(() => child.kill(), child.connected ? 8000 : 2500);
  if (child.connected) child.send("stop-fixture");
  child.stdin.end();
  try { await closed; } finally { clearTimeout(timer); }
}

export async function openCodex(s) {
  const child = s.launch(s.codex, ["app-server", "--listen", "stdio://"]);
  let counter = 0;
  let failures = "";
  child.stderr.on("data", b => { failures = (failures + b.toString("utf8")).slice(-1800); });
  const pending = new Map();
  const send = value => child.stdin.write(JSON.stringify(value) + "\n");
  function wait(id) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("Codex fixture timeout " + id + " " + safe(failures)));
      }, 30000);
      pending.set(id, msg => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(safe(msg.error.message)));
        else resolve(msg.result ?? msg.params);
      });
    });
  }
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    const msg = JSON.parse(line);
    if (msg.method && msg.id != null) {
      send({ id: msg.id, error: { code: -32601, message: "Disabled in fixture" } });
      return;
    }
    const id = msg.id ?? msg.method;
    if (pending.has(id)) { pending.get(id)(msg); pending.delete(id); }
  });
  lines.once("close", () => {
    for (const done of pending.values()) done({ error: { message: "Codex fixture closed " + safe(failures) } });
    pending.clear();
  });
  function rpc(method, params) {
    const id = ++counter;
    const reply = wait(id);
    send({ id, method, params });
    return reply;
  }
  const init = await rpc("initialize", { clientInfo: { name: "local_history_fixture", title: "History test", version: "1.0.0" },
    capabilities: { experimentalApi: true } });
  if (init.codexHome) assert.equal(resolve(init.codexHome), resolve(s.homes.codexHome));
  send({ method: "initialized" });
  const { config } = await rpc("config/read", { cwd: s.project, includeLayers: false });
  assert.equal(config.model_provider, "fixture");
  assert(config.model_providers.fixture.base_url.startsWith("http://127.0.0.1:"));
  async function turn(threadId, text) {
    const done = wait("turn/completed");
    await rpc("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] });
    const { turn } = await done;
    if (turn.status !== "completed") throw new Error("Fixture turn failed " + safe(turn.error?.message ?? turn.status));
    return turn;
  }
  return { rpc, turn, close: () => stop(child) };
}

export const safe = text => String(text).replace(/(https?:\/\/[^ \n"']+|[a-z0-9_-]{40,})/ig, "(redacted)").slice(-560);
