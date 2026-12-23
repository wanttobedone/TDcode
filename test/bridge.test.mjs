import { strict as assert } from "node:assert";
import { test } from "node:test";
import { request } from "node:http";
import { join } from "node:path";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { createAudit } from "../src/audit.mjs";
import { openBridge, publishConfig } from "../src/bridge.mjs";
import { nativeQueue } from "../src/native-queue.mjs";
import { authorizedPlan } from "../src/native-plan.mjs";
import { fixture, thread, environment, turn, temporary } from "./fixture.mjs";

async function bridgeFixture(t, audit, queue) {
  const server = await openBridge(audit, queue);
  t.after(server.close);
  const { port, token } = server.config;
  const endpoint = "http://127.0.0.1:" + port + "/history";
  const headers = { origin: "t3code://app", "content-type": "application/json", authorization: "Bearer " + token };
  const query = async (body = { thread, environment }, override = {}, method = "POST", url = endpoint) =>
    fetch(url, { headers: { ...headers, ...override }, method,
      body: ["OPTIONS", "GET"].includes(method) ? undefined : JSON.stringify(body) });
  return { query, endpoint, headers, config: server.config };
}

test("only a confirmed manual preview can reserve an exact prefix, without writing either database", async t => {
  const f = fixture(t, { extra: turn(2, { rich: true }) });
  const before = readFileSync(f.state);
  const source = readFileSync(f.log);
  const audit = createAudit(f.homes);
  const directory = join(f.dir, "queue");
  const queue = nativeQueue(directory, audit);
  const { query, endpoint } = await bridgeFixture(t, audit, queue);
  const input = { environment, thread };
  const post = (route, data = input, headers = {}) => query(data, headers, "POST", endpoint.replace("history", route));
  assert.equal((await (await query()).json()).offer, undefined);
  assert.deepEqual(queue.list(), []);
  const { offer, segments } = await (await post("offer")).json();
  assert.deepEqual(segments, (await (await query()).json()).segments);
  assert.equal(offer.turns, 1);
  assert.equal(offer.pending, false);
  const approved = { ...input, digest: offer.digest };
  assert.equal((await post("reserve", approved, { authorization: "" })).status, 403);
  assert.equal((await post("reserve", approved, { origin: "https://example.org" })).status, 403);
  for (const bad of [input, { ...approved, path: "other" }, { ...approved, digest: "0".repeat(64) },
    { ...approved, environment: "other" }, { ...approved, thread: "unrelated" }]) {
    assert.equal((await post("reserve", bad)).status, 409);
  }
  assert.deepEqual(queue.list(), []);
  assert.equal((await (await post("reserve", approved)).json()).pending, true);
  assert.equal((await (await post("reserve", approved)).json()).pending, true);
  const [ticket] = queue.list();
  assert.equal(queue.list().length, 1);
  assert.equal((await (await post("offer")).json()).offer.pending, true);
  const staged = await (await query()).json();
  assert.equal(staged.staged, 1);
  assert.equal(staged.previewMarker, audit.plan(thread).rows.at(-1).id.slice(-64));
  assert.equal(staged.offer, undefined);
  assert.doesNotMatch(JSON.stringify(ticket), /继续上次|第 2 轮|\.sqlite|\.jsonl/);
  assert.deepEqual(readFileSync(f.state), before);
  assert.deepEqual(readFileSync(f.log), source);
  f.append(turn(3));
  const plan = audit.plan(thread);
  const subset = authorizedPlan(plan, ticket);
  const extended = await (await query()).json();
  assert.equal(extended.staged, 1);
  assert.equal(extended.segments[0].turns.length, 2);
  assert.notEqual(extended.previewMarker, staged.previewMarker);
  assert.equal(subset.turns, 1);
  assert.equal(subset.rows.length, offer.messages);
  assert.equal(subset.deferred.length, 2);
  assert(!subset.rows.some(r => r.text.includes("第 3 轮")));
  assert.throws(() => authorizedPlan({...plan, rows:plan.rows.toReversed()}, ticket), /approval-changed/);
  assert.equal((await (await post("cancel", approved)).json()).pending, false);
  assert.equal((await (await query()).json()).staged, undefined);
  assert.equal((await post("reserve", approved)).status, 409);
  assert.deepEqual(queue.list(), []);
  assert.deepEqual(readFileSync(f.state), before);
});

test("a changed preview cannot inherit approval or prevent cancellation of the old batch", async t => {
  const f = fixture(t, { extra: turn(2) });
  const audit = createAudit(f.homes);
  const queue = nativeQueue(join(f.dir, "pending"), audit);
  const ticket = queue.approve(thread, audit.plan(thread).digest);
  const { query, endpoint } = await bridgeFixture(t, audit, queue);
  const post = (name, params) => query(params, {}, "POST", endpoint.replace("history", name));
  writeFileSync(f.log, readFileSync(f.log, "utf8").replaceAll("第 2 轮完成", "另一份记录"));
  assert.deepEqual((await (await query()).json()).segments, []);
  const changed = await (await post("offer")).json();
  assert.equal(changed.staged, undefined);
  assert.deepEqual(changed.segments, []);
  assert.equal(changed.offer.pending, true);
  assert.equal(changed.offer.hold, "approval-changed");
  const decision = { thread, environment, digest: ticket.digest };
  assert.equal((await post("reserve", decision)).status, 409);
  assert.equal((await post("cancel", decision)).status, 200);
  assert.equal(queue.pending(thread), null);
});

test("read-only launches do not expose any deferred import routes", async t => {
  const f = fixture(t, { extra: turn(2) });
  const { query, endpoint } = await bridgeFixture(t, createAudit(f.homes));
  for (const path of ["offer", "reserve", "cancel", "apply", "restore"]) {
    assert.equal((await query(undefined, {}, "POST", endpoint.replace("history", path))).status, 403);
  }
});

test("explicit origins, token, route, method, environment and parameters are checked", async t => {
  const f = fixture(t, { extra: turn(2) });
  const audit = createAudit(f.homes);
  let count = 0;
  const { query, endpoint, headers } = await bridgeFixture(t, { environment,
    inspect: (...args) => { count++; return audit.inspect(...args); } });
  const pre = await query(undefined, {}, "OPTIONS");
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "t3code://app");
  assert.equal(pre.headers.get("access-control-allow-methods"), "POST");
  assert.equal(pre.headers.get("access-control-allow-credentials"), null);
  const spoof = await new Promise((resolve, reject) => {
    const body = JSON.stringify({ thread, environment });
    const req = request(endpoint, { method: "POST",
      headers: { ...headers, host: "attacker.invalid", "content-length": Buffer.byteLength(body) } },
    res => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end(body);
  });
  assert.equal(spoof, 403);
  for (const origin of ["null", "", "t3code-dev://app", "https://app.t3.codes", "http://localhost:1234"]) {
    const res = await query(undefined, { origin });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  }
  for (const res of [
    await query(undefined, { authorization: "" }),
    await query(undefined, { authorization: "Bearer " + "0".repeat(64) }),
    await query(undefined, {}, "GET"),
    await query(undefined, {}, "POST", endpoint + "?thread=x"),
  ]) assert.equal(res.status, 403);
  for (const res of [
    await query({ environment, thread, path: "other" }),
    await query({ environment: "wrong", thread }),
    await query({ environment, thread: "" }),
    await query({ thread }),
    await query({ thread, environment, unexpected: "x".repeat(9000) }),
    await query(undefined, { "content-type": "text/plain" }),
  ]) {
    assert.equal(res.status, 409);
    assert.doesNotMatch(await res.text(), /继续上次|第 2 轮|thread-fixture/);
  }
  assert.equal(count, 0);
  const first = await query();
  assert.equal(first.status, 200);
  assert.match(first.headers.get("cache-control"), /no-store/);
  const data = await first.json();
  assert.equal(data.segments[0].turns[0].messages.at(-1).text, "第 2 轮完成");
  assert.deepEqual(await (await query()).json(), data);
  assert.equal(count, 2);
  f.append(turn(3, { open: true }));
  const blocked = await (await query()).json();
  assert(blocked.blockers.includes("active"));
  assert.equal(blocked.prefixOnly, true);
  assert.deepEqual(blocked.segments, data.segments);
  assert(!JSON.stringify(blocked.segments).includes("turn-3"));
});

test("packaged desktop can omit Origin only with stripped fetch metadata and valid authentication", async t => {
  const f = fixture(t, { extra: turn(2) });
  const audit = createAudit(f.homes);
  let reads = 0;
  const { endpoint, headers } = await bridgeFixture(t, { environment,
    inspect: (...args) => { reads++; return audit.inspect(...args); } });
  // 用 http.request 精确控制请求头。Node 的 fetch 会自行加上 Sec-Fetch-Mode。
  const send = (method, fields) => new Promise((resolve, reject) => {
    const body = method === "POST" ? JSON.stringify({ environment, thread }) : "";
    const req = request(endpoint, { method, headers: { "content-length": Buffer.byteLength(body), ...fields } },
      res => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { raw += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, raw }));
        res.on("error", reject);
      });
    req.on("error", reject);
    req.end(body);
  });
  const pre = { "access-control-request-method": "POST",
    "access-control-request-headers": "Content-Type, Authorization" };
  const post = { "content-type": "application/json", authorization: headers.authorization };
  const ok = await send("OPTIONS", pre);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers["access-control-allow-origin"], "t3code://app");
  assert.equal(ok.raw, "");
  for (const overrides of [{ "access-control-request-method": "GET" },
    { "access-control-request-headers": "content-type" }, { "access-control-request-headers": "authorization,x-other" },
    { origin: "null" }, { origin: "https://example.org" }, { "sec-fetch-mode": "cors" }]) {
    const r = await send("OPTIONS", { ...pre, ...overrides });
    assert.equal(r.status, 403);
    assert.equal(r.headers["access-control-allow-origin"], undefined);
  }
  for (const overrides of [{ authorization: "" }, { authorization: "Bearer invalid" },
    { host: "example.org" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-dest": "empty" },
    { origin: "" }, { origin: "null" }, { origin: "https://app.t3.codes" }]) {
    const r = await send("POST", { ...post, ...overrides });
    assert.equal(r.status, 403);
    assert.deepEqual(JSON.parse(r.raw), { error: "denied" });
  }
  assert.equal(reads, 0);
  const response = await send("POST", post);
  assert.equal(response.status, 200);
  assert.equal(response.headers["access-control-allow-origin"], "t3code://app");
  assert.equal(response.headers["access-control-allow-credentials"], undefined);
  assert.equal(JSON.parse(response.raw).segments[0].turns[0].messages.at(-1).text, "第 2 轮完成");
  assert.equal(reads, 1);
});

test("unexpected exceptions never include paths or conversation content in HTTP errors", async t => {
  const { query } = await bridgeFixture(t, { environment,
    inspect: () => { throw new Error("SECRET_BODY /home/test/project"); } });
  const r = await query();
  assert.equal(r.status, 409);
  assert.deepEqual(await r.json(), { error: "unexpected" });
});

test("runtime manifest is private to the build and cleared without deleting other processes' state", async t => {
  const { dir, remove } = temporary();
  t.after(remove);
  const { config } = await bridgeFixture(t, { environment, inspect: () => { throw new Error("unused"); } });
  const target = join(dir, "local-history.json");
  writeFileSync(join(dir, "index.html"), "<html></html>");
  writeFileSync(join(dir, "local-build.txt"), "another-project");
  assert.throws(() => publishConfig(dir, config), { code: "missing-build" });
  writeFileSync(join(dir, "local-build.txt"), "local-thread-history/1\n");
  const stop = publishConfig(dir, config);
  const stored = JSON.parse(readFileSync(target, "utf8"));
  assert.deepEqual(stored, { ...config, pid: process.pid });
  assert.throws(() => publishConfig(dir, config), { code: "already-running" });
  stop();
  assert(!existsSync(target));
  const again = publishConfig(dir, config);
  writeFileSync(target, JSON.stringify({ ...stored, token: "another-owner" }));
  again();
  assert(existsSync(target));
});

test("different service launches use freshly generated local tokens", async t => {
  const audit = { environment, inspect: () => { throw new Error("unused"); } };
  const a = await bridgeFixture(t, audit);
  const b = await bridgeFixture(t, audit);
  assert.notEqual(a.config.token, b.config.token);
  assert.notEqual(a.config.port, b.config.port);
  assert.equal((await b.query(undefined, { authorization: a.headers.authorization })).status, 403);
});
