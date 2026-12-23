import { existsSync, readFileSync, watch } from "node:fs";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { readSnapshot } from "../../src/t3-read.mjs";
import { safe, stop } from "./local.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const program = join(root, ".tools", "node_modules", "node-win-x64", "bin", "node.exe");
const cli = join(root, "vendor", "t3code", "apps", "server", "src", "bin.ts");

// Windows 的非交互进程没有 Ctrl+C。仅在这个子进程里接收父进程的退出通知。
const teardown = "data:text/javascript," + encodeURIComponent(
  'process.on("message", m => { if (m === "stop-fixture") { process.disconnect(); process.emit("SIGINT"); } });'
);
async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise(ok => socket.close(ok));
  return port;
}

export async function openT3(s, previousRuntime) {
  assert(existsSync(join(root, "vendor", "t3code", "apps", "server", "node_modules", "effect")),
    "请先安装隔离测试所需的 T3 服务端依赖");
  const home = s.homes.t3Home;
  const data = join(home, "userdata");
  const ready = join(data, "server-runtime.json");
  assert.equal(s.env.T3CODE_HOME, home);
  assert.equal(s.env.CODEX_HOME, s.homes.codexHome);
  assert.equal(s.env.USERPROFILE, s.dir);
  if (previousRuntime) assert.deepEqual(readFileSync(ready), previousRuntime);
  else assert(!existsSync(ready), "上一个测试进程尚未退出");
  const port = String(await freePort());
  const proc = s.launch(program, ["--import", teardown, cli, "--no-browser", "--auto-bootstrap-project-from-cwd",
    "--host", "127.0.0.1", "--port", port, "--base-dir", home, s.project],
    { stdio: ["pipe", "pipe", "pipe", "ipc"] });
  let errors = "";
  proc.stdout.resume();
  proc.stderr.on("data", chunk => { errors = (errors + chunk.toString("utf8")).slice(-2400); });
  const watcher = watch(data);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("T3 fixture timeout " + safe(errors))), 45000);
      const check = () => {
        if (!existsSync(ready)) return;
        if (previousRuntime && readFileSync(ready).equals(previousRuntime)) return;
        clearTimeout(timer);
        resolve();
      };
      proc.once("exit", () => { clearTimeout(timer); reject(new Error("T3 fixture exited " + safe(errors))); });
      watcher.on("change", check);
      check();
    });
  } finally { watcher.close(); }
  assert.equal(JSON.parse(readFileSync(ready, "utf8")).pid, proc.pid);
  async function command(...args) {
    assert(proc.exitCode === null && existsSync(ready), "只允许使用本轮测试的服务");
    const client = s.launch(program, [cli, ...args, "--base-dir", home, "--json"]);
    let stdout = "", stderr = "";
    client.stdout.on("data", bytes => { stdout += bytes.toString("utf8"); });
    client.stderr.on("data", bytes => { stderr += bytes.toString("utf8"); });
    const timer = setTimeout(() => client.kill(), 60000);
    try {
      const [code] = await once(client, "close");
      if (code !== 0) throw new Error("T3 fixture CLI " + safe(stderr || stdout));
      try { return JSON.parse(stdout); }
      catch { throw new Error("T3 fixture output " + safe(stdout)); }
    } finally { clearTimeout(timer); }
  }
  // 仅在本次临时配置里模拟命令面板的“重启智能体会话”。产品端不包含这个写入入口。
  async function detach(threadId, driver = "codex") {
    assert.equal(home, join(s.dir, ".t3"));
    assert(s.dir.startsWith(join(root, ".tmp", "fixture-")));
    const sessions = readSnapshot(join(data, "statev2.sqlite"), db => db.prepare(
      "SELECT provider_session_id AS id FROM orchestration_v2_projection_provider_sessions WHERE thread_id=? AND driver=?",
    ).all(threadId, driver));
    assert.equal(sessions.length, 1);
    const commandId = randomUUID();
    const { token } = await command("auth", "session", "issue", "--ttl", "2m",
      "--scope", "orchestration:read", "--scope", "orchestration:operate", "--label", "Temporary test");
    assert(typeof token === "string" && token.length > 0);
    const ws = createRequire(import.meta.url)(join(root, "vendor", "t3code", "node_modules", ".pnpm", "node_modules", "ws"));
    const client = new ws("ws://127.0.0.1:" + port + "/ws?orchestrationProtocol=2", {
      headers: { authorization: "Bearer " + token }, handshakeTimeout: 6000,
    });
    try {
      await once(client, "open");
      const result = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("T3 fixture detach timeout")), 12000);
        client.on("message", raw => {
          const event = JSON.parse(raw.toString());
          if (event._tag === "Ping") { client.send(JSON.stringify({ _tag: "Pong" })); return; }
          if (event._tag !== "Exit") return;
          clearTimeout(timer);
          if (event.exit._tag === "Success") resolve(event.exit.value);
          else reject(new Error("T3 fixture detach failed " + safe(JSON.stringify(event.exit.cause))));
        });
      });
      client.send(JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.dispatchCommand", headers: [],
        payload: { type: "provider-session.detach", commandId, threadId,
          providerSessionId: sessions[0].id, reason: "client-requested" } }));
      await result;
    } finally { client.close(); }
    // dispatchCommand 确认接收后，由 EffectWorker 异步释放写入权。只等待本次测试命令，
    // 避免立即恢复时和仍在执行的释放操作竞争。失败时不重发命令，也不清理锁文件。
    const deadline = performance.now() + 12000;
    for (;;) {
      const effect = readSnapshot(join(data, "statev2.sqlite"), db => db.prepare(
        `SELECT status FROM orchestration_v2_effect_outbox
         WHERE thread_id=? AND command_id=? AND effect_type='provider-session.detach'`,
      ).get(threadId, commandId));
      if (effect?.status === "succeeded") break;
      assert(effect && ["pending", "running"].includes(effect.status), "测试会话释放失败或没有找到对应任务");
      assert(performance.now() < deadline, "等待测试会话释放超时");
      await delay(40);
    }
  }
  async function render(thread, tags, persisted = false) {
    assert.equal(home, join(s.dir, ".t3"));
    assert(s.dir.startsWith(join(root, ".tmp", "fixture-")));
    const { token } = await command("auth", "session", "issue", "--ttl", "2m", "--label", "Temporary display");
    const exe = join(root, ".tools", "renderer", "node_modules", "electron", "dist", "electron.exe");
    assert(existsSync(exe), "请先运行 npm run test:ui");
    const window = s.launch(exe, ["--user-data-dir=" + join(s.dir, "desktop"), join(root, "test", "ui", "desktop.cjs")],
      { stdio: ["ignore", "pipe", "pipe", "ipc"], env: { ...s.env, FIXTURE_HOME: s.dir } });
    window.stdout.pipe(process.stdout, { end: false });
    window.stderr.pipe(process.stderr, { end: false });
    const timer = setTimeout(() => window.kill(), 60000);
    try {
      window.send({ token, thread, tags, port, reply: s.replies.get(tags[2]), persisted,
        testApproval: process.argv.includes("--persist") && !persisted && tags.length === 4,
        candidate: process.argv.includes("--candidate") });
      const [code] = await once(window, "close");
      assert.equal(code, 0, "正式前端隔离验收失败");
    } finally { clearTimeout(timer); }
  }
  return { command, detach, render, close: () => stop(proc) };
}
