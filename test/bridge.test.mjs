import { strict as assert } from "node:assert";
import { test } from "node:test";
import { request } from "node:http";
import { join } from "node:path";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { createAudit } from "../src/audit.mjs";
import { openBridge, publishConfig } from "../src/bridge.mjs";
import { fixture, thread, environment, turn, temporary } from "./fixture.mjs";

async function bridgeFixture(t, audit) {
  const server = await openBridge(audit);
  t.after(server.close);
  const { port, token } = server.config;
  const endpoint = "http://127.0.0.1:" + port + "/history";
  const headers = { origin: "t3code://app", "content-type": "application/json", authorization: "Bearer " + token };
  const query = async (body = { thread, environment }, override = {}, method = "POST", url = endpoint) =>
    fetch(url, { headers: { ...headers, ...override }, method,
      body: ["OPTIONS", "GET"].includes(method) ? undefined : JSON.stringify(body) });
  return { query, endpoint, headers, config: server.config };
}

test("desktop origin, token, route, method, environment and parameters are all required", async t => {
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
  assert.deepEqual(blocked.segments, []);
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
