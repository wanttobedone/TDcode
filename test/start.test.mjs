import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { root, buildDescription, verifyBuild } from "../src/release.mjs";
import { fixture, thread, turn, environment } from "./fixture.mjs";

function prepare(t) {
  const f = fixture(t, { extra: turn(2) });
  const cwd = join(f.dir, "本机 测试");
  const folder = join(cwd, "dist");
  mkdirSync(join(folder, "assets"), { recursive: true });
  for (const dir of ["src", "frontend"]) cpSync(join(root, dir), join(cwd, dir), { recursive: true });
  for (const name of ["package.json", "Inspect.cmd", "Start.cmd", "start.mjs", "inspect.mjs"])
    copyFileSync(join(root, name), join(cwd, name));
  const index = join(folder, "index.html");
  writeFileSync(index, '<script type="module" src="/assets/test.js"></script>');
  writeFileSync(join(folder, "assets", "test.js"), "/* fixture */");
  writeFileSync(join(folder, "local-build.txt"), buildDescription(index));
  const env = { T3CODE_HOME: f.homes.t3Home, CODEX_HOME: f.homes.codexHome, SystemRoot: process.env.SystemRoot,
    USERPROFILE: f.dir, HOME: f.dir, LOCALAPPDATA: f.dir, PATH: process.env.PATH, ComSpec: process.env.ComSpec };
  return { ...f, cwd, folder, index, opts: { env, cwd, windowsHide: true, encoding: "utf8", timeout: 12000 } };
}

test("launch, authenticated preview and Ctrl+C cleanup run in a sandbox with a Unicode path", t => {
  const f = prepare(t);
  const source = `
    import {readFileSync} from 'node:fs';
    import {strict as assert} from 'node:assert';
    import {spawnSync} from 'node:child_process';
    await import('./start.mjs');
    const config=JSON.parse(readFileSync('./dist/local-history.json','utf8'));
    try {
      const response=await fetch("http://127.0.0.1:"+config.port+"/history", {
        method:"POST",headers: { origin:"t3code://app","content-type":"application/json",
          authorization:"Bearer "+config.token },
        body:JSON.stringify({thread:"${thread}",environment:"${environment}"}) });
      assert.equal(response.status,200);
      const body=await response.json();
      assert.equal(body.segments[0].turns[0].messages.length,2);
      if(process.platform==="win32") {
        const duplicate=spawnSync(process.env.ComSpec,["/d","/c","Start.cmd"],
          {windowsHide:true,encoding:"utf8",timeout:5000,input:"\\n"});
        assert.equal(duplicate.status,0);
        assert.match(duplicate.stdout,/服务已在运行/);
      }
    } finally {process.emit("SIGINT")}
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], f.opts);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /本机只读历史已启动/);
  assert.doesNotMatch(result.stdout, /第 2 轮完成|继续上次|[0-9a-f]{64}/);
  assert(!existsSync(join(f.folder, "local-history.json")));
});

test("Inspect.cmd accepts a full T3 link without shell interpolation", { skip: process.platform !== "win32" }, t => {
  const f = prepare(t);
  const result = spawnSync(process.env.ComSpec, ["/d", "/c", "Inspect.cmd"], { ...f.opts,
    input: `https://app.t3.codes/threads/${environment}/${thread}?a=1&b=2\r\n\r\n` });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 轮 \/ 2 个消息条目/);
  assert.doesNotMatch(result.stdout, /第 2 轮完成/);
});

test("stale source, missing assets and unrelated directories are rejected before opening a port", t => {
  const f = prepare(t);
  assert.equal(verifyBuild(f.folder), 1);
  const original = readFileSync(f.index, "utf8");
  writeFileSync(f.index, "unrelated");
  assert.throws(() => verifyBuild(f.folder), { code: "stale-build" });
  const launch = spawnSync(process.execPath, ["start.mjs"], f.opts);
  assert.equal(launch.status, 1);
  assert.match(launch.stderr, /重新|更新/);
  assert(!existsSync(join(f.folder, "local-history.json")));
  writeFileSync(f.index, original.replace("test.js", "missing.js"));
  writeFileSync(join(f.folder, "local-build.txt"), buildDescription(f.index));
  assert.throws(() => verifyBuild(f.folder), { code: "missing-build" });
  assert.throws(() => verifyBuild(f.dir), { code: "missing-build" });
});

test("activating a verified frontend preserves the bridge and rejects stale or runtime-bearing candidates", t => {
  const f = prepare(t);
  mkdirSync(join(f.cwd, "scripts"));
  copyFileSync(join(root, "scripts", "build.mjs"), join(f.cwd, "scripts", "build.mjs"));
  const candidate = join(f.cwd, ".tools", "web-candidate");
  const entry = join(candidate, "index.html");
  const runtime = join(f.folder, "local-history.json");
  const original = readFileSync(f.index, "utf8");
  const replacement = original.replace("test.js", "ready.js");
  const run = () => spawnSync(process.execPath, ["scripts/build.mjs", "--activate"], f.opts);
  mkdirSync(join(candidate, "assets"), { recursive: true });
  writeFileSync(runtime, "current-bridge");
  writeFileSync(entry, replacement);
  writeFileSync(join(candidate, "assets", "ready.js"), "/* new layout */");
  writeFileSync(join(candidate, "local-build.txt"), buildDescription(entry));

  writeFileSync(entry, replacement + "stale");
  assert.notEqual(run().status, 0);
  assert.equal(readFileSync(f.index, "utf8"), original);
  writeFileSync(entry, replacement);
  const published = run();
  assert.equal(published.status, 0, published.stderr);
  assert.equal(verifyBuild(f.folder), 1);
  assert.equal(readFileSync(f.index, "utf8"), replacement);
  assert.equal(readFileSync(runtime, "utf8"), "current-bridge");
  assert(existsSync(join(f.folder, "assets", "test.js")), "旧页面加载期间仍能读取旧资源");

  writeFileSync(join(candidate, "local-history.json"), "other-bridge");
  assert.notEqual(run().status, 0);
  assert.equal(readFileSync(runtime, "utf8"), "current-bridge");
});
