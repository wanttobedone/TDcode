import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { openSync, closeSync, writeFileSync, readFileSync, renameSync, unlinkSync,
  existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { check, isId, safeCode, parseRecord } from "./errors.mjs";
import { displayPayload } from "./report.mjs";
import { authorizedPlan } from "./native-plan.mjs";

const desktopOrigin = "t3code://app";
const maxRequest = 8192;
const maxPayload = 16 * 1024 * 1024;

function sameSecret(left, right) {
  const a = Buffer.from(String(left ?? ""));
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

// T3 正式主窗口的 RemoteRequestHeaders 会一起移除 Origin 和 Sec-Fetch-*。
// 缺少来源不作为身份凭证。浏览器仍只对固定桌面来源开放，读取始终验证本次随机口令。
function desktopRequest(req) {
  const headers = req.headers;
  if (headers.origin !== undefined) return headers.origin === desktopOrigin;
  if (Object.keys(headers).some(name => name.startsWith("sec-fetch-"))) return false;
  if (req.method !== "OPTIONS") return req.method === "POST";
  const names = (headers["access-control-request-headers"] ?? "").toLowerCase()
    .split(",").map(name => name.trim()).sort();
  return headers["access-control-request-method"] === "POST" &&
    names.join(",") === "authorization,content-type";
}

async function readParams(request, decision) {
  check(request.headers["content-type"] === "application/json", "invalid-request");
  check(!request.headers["transfer-encoding"] && Number(request.headers["content-length"]) <= maxRequest,
    "invalid-request");
  let raw = "";
  request.setEncoding("utf8");
  for await (const chunk of request) {
    raw += chunk;
    check(raw.length <= maxRequest, "invalid-request");
  }
  const body = parseRecord(raw);
  check(isId(body.thread) && isId(body.environment) && Object.keys(body).length === (decision ? 3 : 2) &&
    (!decision || (typeof body.digest === "string" && /^[0-9a-f]{64}$/.test(body.digest))),
    "invalid-request");
  return body;
}

function send(res, code, data) {
  const body = JSON.stringify(data);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (Buffer.byteLength(body) > maxPayload) {
    res.writeHead(413);
    res.end('{"error":"oversized-history"}');
    return;
  }
  res.writeHead(code);
  res.end(body);
}

// 只为本机桌面构建服务。无文件读取接口，无命令入口，无跨机器服务，客户端不能指定路径。
export async function openBridge(audit, queue = null) {
  const token = randomBytes(32).toString("hex");
  const server = createServer({ requestTimeout: 8000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store, private");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Vary", "Origin");
    const decision = req.url === "/reserve" || req.url === "/cancel";
    if (req.headers.host !== "127.0.0.1:" + server.address()?.port ||
        !(req.url === "/history" || (queue && (decision || req.url === "/offer"))) ||
        !desktopRequest(req)) {
      return send(res, 403, { error: "denied" });
    }
    res.setHeader("Access-Control-Allow-Origin", desktopOrigin);
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "POST");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Access-Control-Max-Age", "300");
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "POST" || !sameSecret(req.headers.authorization, "Bearer " + token))
      return send(res, 403, { error: "denied" });
    try {
      const { thread, environment, digest } = await readParams(req, decision);
      check(environment === audit.environment, "environment");
      // 这里只允许保存或撤销一次性确认，永远不在运行中的 T3 上执行导入。
      if (decision) {
        if (req.url === "/reserve") queue.approve(thread, digest);
        else queue.cancel(thread, digest);
        return send(res, 200, { thread, environment, pending: req.url === "/reserve" });
      }
      const prior = queue?.pending(thread);
      if (prior) {
        // 只有重新核准的前缀可以标成待写入。即使来源已变，手动同步仍能撤销原安排。
        const offer = { digest: prior.digest, turns: prior.turns, messages: prior.messages, pending: true };
        let payload;
        try {
          const { result, plan } = audit.preview(thread, environment);
          payload = displayPayload(result);
          if (plan) payload.staged = authorizedPlan(plan, prior).turns;
          else offer.hold = result.blockers[0] ?? "approval-changed";
        } catch (error) {
          offer.hold = safeCode(error);
          payload = { segments: [], blockers: [offer.hold] };
        }
        return send(res, 200, { thread, environment, ...payload, ...(req.url === "/offer" ? { offer } : {}) });
      }
      if (req.url === "/offer") {
        const { result, plan } = audit.preview(thread, environment);
        const offer = plan ? { digest: plan.digest, turns: plan.turns, messages: plan.rows.length, pending: false } : null;
        return send(res, 200, { thread, environment, ...displayPayload(result), offer });
      }
      const payload = displayPayload(audit.inspect(thread, environment));
      send(res, 200, { thread, environment, ...payload });
    } catch (error) {
      send(res, 409, { error: safeCode(error) });
    }
  });
  server.maxConnections = 12;
  server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
  await once(server, "listening");
  const config = { protocol: 1, agents: ["codex", "claude", "gemini"], environment: audit.environment, token, port: server.address().port,
    ...(queue ? { nativeHistory: true } : {}) };
  return { config, close: () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }) };
}

// 仅在本机自定义构建中保留短期连接信息，永不写入会话正文。不修改 T3 安装目录。
export function publishConfig(folder, config) {
  check(lstatSync(folder).isDirectory() &&
    lstatSync(join(folder, "index.html")).isFile() &&
    readFileSync(join(folder, "local-build.txt"), "utf8").startsWith("local-thread-history/1\n"),
    "missing-build");
  const target = join(folder, "local-history.json");
  if (existsSync(target)) {
    check(lstatSync(target).isFile(), "invalid-runtime");
    const old = parseRecord(readFileSync(target, "utf8"));
    check(old.protocol === 1 && typeof old.token === "string" && Number.isSafeInteger(old.pid) &&
      old.pid > 0, "invalid-runtime");
    try {
      process.kill(old.pid, 0);
      check(false, "already-running");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  const tmp = join(folder, "local-history." + process.pid + ".tmp");
  const fd = openSync(tmp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify({ ...config, pid: process.pid })); }
  finally { closeSync(fd); }
  renameSync(tmp, target);
  return () => {
    try {
      if (parseRecord(readFileSync(target, "utf8")).token === config.token) unlinkSync(target);
    } catch { /* 退出时不影响另一个进程已经更新的构建。 */ }
  };
}
