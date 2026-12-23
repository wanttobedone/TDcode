import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { manageShortcuts, windows } from "../scripts/shortcuts.mjs";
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

function mockDesktop(f) {
  const paths = { DesktopDirectory: join(f.dir, "桌面"), Programs: join(f.dir, "开始菜单") };
  const app = join(f.dir, "Programs", "t3code", "T3 Code (Beta).exe");
  const project = f.cwd;
  const node = join(project, ".tools", "node_modules", "node-win-x64", "bin", "node.exe");
  for (const folder of [...Object.values(paths), dirname(app), dirname(node), join(project, "scripts")])
    mkdirSync(folder, {recursive:true});
  copyFileSync(process.execPath, node);
  copyFileSync(join(root,"scripts","DesktopLauncher.cs"), join(project,"scripts","DesktopLauncher.cs"));
  const stub = join(f.dir, "stub.cs");
  writeFileSync(stub, `
    using System;
    using System.IO;
    using System.Threading;
    class FakeDesktop {
      [STAThread] static void Main() {
        var dir = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        var done = Path.Combine(dir, "end");
        var limit = DateTime.UtcNow.AddSeconds(35);
        File.AppendAllText(Path.Combine(dir, "opened"), "1");
        while (!File.Exists(done) && DateTime.UtcNow < limit) Thread.Sleep(100);
      }
    }`);
  const compiler = join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  execFileSync(compiler, ["/nologo", "/target:winexe", "/out:" + app, stub],
    { windowsHide:true, stdio:"inherit" });
  windows(`
    $shell=New-Object -ComObject WScript.Shell
    foreach ($dir in @($env:TD_TEST_DESKTOP,$env:TD_TEST_MENU)) {
      $s=$shell.CreateShortcut((Join-Path $dir 'T3 Code (Beta).lnk'))
      $s.TargetPath=$env:TD_TEST_APP
      $s.WorkingDirectory=Split-Path -Parent $env:TD_TEST_APP
      $s.Save()
    }`, {TD_TEST_DESKTOP:paths.DesktopDirectory, TD_TEST_MENU:paths.Programs, TD_TEST_APP:app});
  return { paths, project, app };
}

async function until(condition, label) {
  const deadline = Date.now() + 9500;
  while (!condition()) {
    assert(Date.now() < deadline, label);
    await delay(70);
  }
}

test("Windows shortcuts preserve original bytes, launch one hidden reader and clean up on exit",
  { skip: process.platform !== "win32", timeout: 60000 }, async t => {
  const f = prepare(t);
  const config = mockDesktop(f);
  const status = () => manageShortcuts("status", config);
  const first = status().map(link => link.hash);
  const installation = manageShortcuts("install", config);
  assert.equal(installation.changed, 2);
  const installed = status();
  assert(installed.every(link => link.backup && link.target === "launcher"));
  assert.equal(manageShortcuts("install", config).changed, 0);
  // 官方程序单独重建开始菜单时，保留仍有效的桌面入口。
  copyFileSync(join(installation.backup, "Programs.lnk"), join(config.paths.Programs, "T3 Code (Beta).lnk"));
  assert.equal(manageShortcuts("install", config).changed, 1);
  assert.equal(status()[0].hash, installed[0].hash);
  const entry = installation.target;
  const runtime = join(f.folder, "local-history.json");
  const opened = join(f.dir, "opened");
  const opts = { cwd:f.cwd, env:f.opts.env, windowsHide:true, stdio:"ignore" };
  assert.equal(spawnSync(entry, ["--attach"], {...opts,timeout:3000}).status, 4);
  assert(!existsSync(runtime) && !existsSync(opened));
  const pending = join(f.cwd, ".local", "pending-imports");
  mkdirSync(pending);
  writeFileSync(join(pending,"test.json"), "{}");
  writeFileSync(join(f.cwd,"scripts","import-on-start.mjs"), `
    import { existsSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const dir = process.env.LOCALAPPDATA;
    writeFileSync(join(dir,"beforeOpen"), String(!existsSync(join(dir,"opened")) &&
      process.argv[2]==="--pending" && process.env.TDCODE_LAUNCHER==="1"));
  `);
  const launcher = spawn(entry, [], opts);
  let pid;
  try {
    await until(() => existsSync(runtime) && existsSync(opened), "桌面端或后台接口未就绪");
    const cfg = JSON.parse(readFileSync(runtime,"utf8"));
    pid = cfg.pid;
    assert.equal(cfg.environment, environment);
    assert.equal(cfg.nativeHistory, true);
    assert.deepEqual(cfg.agents, ["codex", "claude", "gemini"]);
    assert.equal(readFileSync(join(f.dir,"beforeOpen"),"utf8"), "true");
    assert.equal(windows("(Get-Process -Id $env:TD_TEST_PID).MainWindowHandle.ToInt64()", {TD_TEST_PID:String(pid)}), "0");
    const response = await fetch("http://127.0.0.1:" + cfg.port + "/history", {
      method:"POST", headers:{origin:"t3code://app", "content-type":"application/json",
        authorization:"Bearer " + cfg.token}, body:JSON.stringify({thread,environment}) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).segments[0].turns.length, 1);
    assert.equal(spawnSync(entry, [], {...opts,timeout:3000}).status, 0);
    assert.equal(JSON.parse(readFileSync(runtime,"utf8")).pid, pid);
    assert.equal(readFileSync(opened,"utf8"), "1", "重新点击不应重复打开桌面窗口");
    assert.equal(readFileSync(join(f.dir,"beforeOpen"),"utf8"), "true", "正在运行时不应再次处理导入");
  } finally {
    writeFileSync(join(f.dir, "end"), "1");
    await until(() => launcher.exitCode !== null, "桌面端结束后启动器未退出");
  }
  assert.equal(launcher.exitCode, 0);
  assert(!existsSync(runtime));
  assert.throws(() => process.kill(pid, 0), {code:"ESRCH"});
  assert.equal(manageShortcuts("restore", config).changed, 2);
  assert.deepEqual(status().map(link => link.hash), first);
  const original = join(installation.backup,"Programs.lnk");
  const program = join(config.paths.Programs, "T3 Code (Beta).lnk");
  const rebuilt = Buffer.concat([readFileSync(original), Buffer.alloc(4)]);
  writeFileSync(program, rebuilt);
  assert.equal(manageShortcuts("install", config).changed, 2);
  const snapshots = join(f.cwd, ".local", "shortcuts-before");
  assert(readdirSync(snapshots).some(dir => readFileSync(join(snapshots,dir,"Programs.lnk")).equals(rebuilt)));
  assert.equal(manageShortcuts("restore", config).changed, 2);
  assert.deepEqual(status().map(link => link.hash), first);
  writeFileSync(original, Buffer.concat([readFileSync(original), Buffer.of(0)]));
  assert.throws(() => manageShortcuts("install", config), /备份/);
  assert.deepEqual(status().map(link => link.hash), first);
});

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
