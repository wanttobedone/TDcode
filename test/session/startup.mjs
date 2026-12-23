// 只在 test:desktop 创建的空白用户目录里执行真正的启动前脚本。
// 模拟桌面程序只提供版本资源，不运行应用、不接触用户的快捷方式或待写入目录。
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { root, pinned } from "../../src/release.mjs";

export function testStartup(s, approve, append, previousRuntime) {
  const { dir, env, homes } = s;
  assert.equal(dirname(realpathSync.native(dir)), join(realpathSync.native(root), ".tmp"));
  assert.match(basename(dir), /^fixture-[a-zA-Z0-9_-]{6}$/);
  assert.equal(homes.t3Home, join(dir, ".t3"));
  assert.equal(env.T3CODE_HOME, homes.t3Home);
  assert.equal(env.CODEX_HOME, join(dir, ".codex"));
  assert.equal(env.LOCALAPPDATA, join(dir, "local"));
  const project = join(dir, "startup");
  const local = join(project, "test-local");
  const program = join(local, "Programs", "t3code", "T3 Code (Beta).exe");
  const backup = join(local, "TDcode", "backups");
  const directory = join(project, ".local", "pending-imports");
  const script = join(project, "scripts", "import-on-start.mjs");
  const vendor = join(project, "vendor", "t3code");
  const original = join(root, "vendor", "t3code");
  for (const path of [project, program, backup]) assert(!existsSync(path));
  for (const path of [dirname(script), dirname(vendor), dirname(program), join(project, "frontend")])
    mkdirSync(path, { recursive: true });
  cpSync(join(root, "src"), join(project, "src"), { recursive:true });
  for (const name of ["package.json", "frontend/upstream.json", "scripts/import-on-start.mjs"])
    copyFileSync(join(root, name), join(project, name));
  assert.equal(realpathSync.native(script), script);
  assert.match(pinned.tag, /^v\d+\.\d+\.\d+$/);
  const stub = join(project, "version.cs");
  writeFileSync(stub, '[assembly:System.Reflection.AssemblyFileVersion("' + pinned.tag.slice(1) +
    '.0")] class VersionOnly { static void Main() {} }');
  const compiler = join(env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  execFileSync(compiler, ["/nologo", "/target:winexe", "/out:" + program, stub], { windowsHide:true });
  const node = join(root, ".tools", "node_modules", "node-win-x64", "bin", "node.exe");
  const run = flag => execFileSync(node, [script, flag], {
    cwd: project, encoding: "utf8", windowsHide:true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, LOCALAPPDATA: local, TDCODE_LAUNCHER: "1" },
  });
  // 只复用已锁定的上游模块，源码和带写权限的所有路径均在本次测试目录中。
  symlinkSync(original, vendor, "junction");
  try {
    assert.equal(realpathSync.native(vendor), realpathSync.native(original));
    approve(directory);
    append();
    assert.match(run("--check"), /已确认 12 轮、292 条记录/);
    assert(!existsSync(backup));
    const runtime = join(homes.t3Home, "userdata", "server-runtime.json");
    const [name] = readdirSync(directory);
    const approval = readFileSync(join(directory, name));
    const owner = new DatabaseSync(join(dirname(runtime), "server-owner.sqlite"));
    try {
      owner.exec("BEGIN EXCLUSIVE");
      assert.throws(() => run("--pending"), e => e.status === 3 && e.stderr.includes("server-running"));
      assert.deepEqual(readFileSync(join(directory, name)), approval);
      assert(!existsSync(backup));
    } finally { owner.close(); }
    writeFileSync(runtime, "{", { flag: "wx" });
    assert.throws(() => run("--pending"), e => e.status === 9 && e.stderr.includes("runtime-uncertain"));
    assert.deepEqual(readFileSync(join(directory, name)), approval);
    assert(!existsSync(backup));
    // 重现 Windows 上次退出后只剩运行记录的情形。原版 T3 下次启动自行覆盖它。
    writeFileSync(runtime, previousRuntime);
    assert.match(run("--pending"), /已写入 12 轮/);
    assert.deepEqual(readFileSync(runtime), previousRuntime);
    assert.deepEqual(readdirSync(directory), []);
    const [folder] = readdirSync(backup);
    assert.match(folder, /^snapshot-[a-zA-Z0-9_-]{6}$/);
    const applied = JSON.parse(readFileSync(join(backup, folder, "applied.json"), "utf8"));
    assert.equal(applied.turns, 12);
    assert.equal(applied.repeated, 0);
    assert.equal(run("--pending").trim(), "");
    assert.deepEqual(readdirSync(backup), [folder]);
    console.log("✓ 运行记录异常时保留确认，旧进程已退出时保存一批，原记录不变，重复启动不再写入");
    return applied;
  } finally {
    assert(lstatSync(vendor).isSymbolicLink() && dirname(vendor) === join(project, "vendor"));
    unlinkSync(vendor);
  }
}
