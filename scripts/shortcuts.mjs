// Only the current user's two T3 links are eligible. PowerShell supplies the
// Windows special folders and COM shortcut metadata. File changes stay here.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { root, verifyBuild, desktopTag, pinned } from "../src/release.mjs";

const slots = ["DesktopDirectory", "Programs"];
const name = "T3 Code (Beta)";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const same = (left, right) => resolve(left).toLowerCase() === resolve(right).toLowerCase();
const regular = path => {
  assert(lstatSync(path).isFile(), "文件被替换或包含重定向，请先检查 " + path);
  return readFileSync(path);
};
const directory = path => {
  if (!existsSync(path)) mkdirSync(path);
  assert(lstatSync(path).isDirectory(), "目录被重定向，请先检查 " + path);
  return path;
};

export function windows(command, vars = {}) {
  const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);" + command], {
    encoding: "utf8", env: { ...process.env, ...vars }, windowsHide: true, timeout: 20000,
  }).trim();
}

export function userPaths() {
  const paths = JSON.parse(windows(`@{
    DesktopDirectory=[Environment]::GetFolderPath('DesktopDirectory')
    Programs=[Environment]::GetFolderPath('Programs')
    } | ConvertTo-Json -Compress`));
  return { project: root, app: join(process.env.LOCALAPPDATA, "Programs", "t3code", name + ".exe"), paths };
}

function readLinks(files, launcher = "", icon = "") {
  return JSON.parse(windows(`
    $w = New-Object -ComObject WScript.Shell
    $items = foreach ($file in ($env:TD_LINKS | ConvertFrom-Json)) {
      $s = $w.CreateShortcut($file)
      if ($env:TD_LAUNCHER) {
        $work = $s.WorkingDirectory
        $s.TargetPath = $env:TD_LAUNCHER
        $s.WorkingDirectory = $work
        $s.IconLocation = $env:TD_ICON + ',0'
        $s.Save()
        $s = $w.CreateShortcut($file)
      }
      @{ target=$s.TargetPath; args=$s.Arguments; icon=$s.IconLocation; work=$s.WorkingDirectory;
         description=$s.Description; hotkey=$s.Hotkey; style=$s.WindowStyle }
    }
    ConvertTo-Json -InputObject @($items) -Compress`,
  { TD_LINKS: JSON.stringify(files), TD_LAUNCHER: launcher, TD_ICON: icon }));
}

function launcherFor(project) {
  const source = join(project, "scripts", "DesktopLauncher.cs");
  const dir = join(project, ".tools", "launcher");
  return { source, dir, file: join(dir, "TDcode-" + hash(regular(source)).slice(0, 16) + ".exe") };
}

export function compileLauncher(project) {
  const { source, dir, file } = launcherFor(project);
  directory(dirname(dir));
  directory(dir);
  const digest = file + ".sha256";
  if (!existsSync(file)) {
    const compiler = join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    execFileSync(compiler, ["/nologo", "/codepage:65001", "/target:winexe", "/optimize+",
      "/reference:System.Windows.Forms.dll", "/out:" + file, source], { windowsHide: true, stdio: "inherit" });
    writeFileSync(digest, hash(regular(file)), { flag: "wx" });
  }
  assert.equal(hash(regular(file)), regular(digest).toString(), "启动器文件有变化，请先检查");
  return file;
}

function replaceLink(file, before, after) {
  const tmp = join(dirname(file), ".tdcode-" + randomUUID() + ".tmp");
  writeFileSync(tmp, after, { flag: "wx" });
  try {
    assert(regular(file).equals(before), "快捷方式已被其他程序改动，停止替换");
    renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

export function manageShortcuts(action, { project, app, paths }) {
  assert(["install", "restore", "status"].includes(action));
  const { file: launcher, dir } = launcherFor(project);
  const local = join(project, ".local");
  const backup = join(local, "shortcuts-original");
  const items = slots.map(slot => {
    assert(paths[slot] && resolve(paths[slot]) === paths[slot]);
    const file = join(paths[slot], name + ".lnk");
    return { slot, file, original: join(backup, slot + ".lnk"), before: regular(file) };
  });
  const links = readLinks(items.map(item => item.file));
  for (const [i, item] of items.entries()) {
    const { target, args } = links[i];
    assert(target && !args, "快捷方式含有自定义参数或无目标，已保留原件");
    item.official = same(target, app);
    item.current = same(target, launcher);
    assert(item.official || (same(dirname(target), dir) && /^TDcode-[0-9a-f]{16}\.exe$/.test(basename(target))),
      "快捷方式已指向其他程序，未改动 " + item.file);
  }
  if (action === "status") return items.map(item => ({
    slot: item.slot, target: item.official ? "official" : item.current ? "launcher" : "previous",
    backup: existsSync(item.original), hash: hash(item.before),
  }));
  directory(local);
  directory(backup);
  if (action === "install") {
    assert(lstatSync(app).isFile() &&
      lstatSync(join(project, ".tools", "node_modules", "node-win-x64", "bin", "node.exe")).isFile());
    compileLauncher(project);
  }
  // Both originals are backed up and verified before changing either live link.
  for (const item of items) {
    if (action === "install" && item.official && !existsSync(item.original))
      writeFileSync(item.original, item.before, { flag: "wx" });
    item.saved = regular(item.original);
  }
  const originals = readLinks(items.map(item => item.original));
  assert(originals.every(link => same(link.target, app) && !link.args), "备份目标异常");
  const manifest = join(backup, "original.sha256");
  const hashes = items.map(item => hash(item.saved)).join("\n") + "\n";
  if (!existsSync(manifest) && action === "install" && items.every(item => item.official))
    writeFileSync(manifest, hashes, { flag: "wx" });
  assert.equal(regular(manifest).toString(), hashes, "原快捷方式备份校验失败");
  // 桌面更新可能重新创建开始菜单入口。只有可见属性和目标均不变时才接受新原件。
  for (const [i, item] of items.entries()) {
    if (item.official && !item.saved.equals(item.before))
      assert.deepEqual(links[i], originals[i], "官方入口的目标、参数或属性已变化，保留已有备份并停止");
  }

  if (action === "install" && !items.every(item => item.current)) {
    // 更新启动器时也按原样保存当下的两枚入口。初次安装的官方备份保持不变。
    const versions = directory(join(local, "shortcuts-before"));
    const snapshot = directory(join(versions, hash(items.map(i => hash(i.before)).join("/"))));
    for (const item of items) {
      const file = join(snapshot, item.slot + ".lnk");
      if (!existsSync(file)) writeFileSync(file, item.before, { flag:"wx", flush:true });
      assert(regular(file).equals(item.before), "更新前的快捷方式备份有误，未修改入口");
    }
    const staged = [];
    try {
      for (const item of items) {
        const copy = join(backup, "staged-" + randomUUID() + ".lnk");
        writeFileSync(copy, item.official ? item.before : item.saved, { flag: "wx" });
        staged.push(copy);
      }
      const check = readLinks(staged, launcher, app);
      for (const [i, item] of items.entries()) {
        assert.equal(check[i].target.toLowerCase(), launcher.toLowerCase(), "启动目标校验失败");
        assert(!check[i].args, "快捷方式参数不为空");
        assert.equal(check[i].work, originals[i].work, "工作目录校验失败");
        assert.equal(check[i].icon.toLowerCase(), (app + ",0").toLowerCase(), "图标校验失败");
        if (!item.current) item.after = regular(staged[i]);
      }
    } finally { for (const file of staged) unlinkSync(file); }
  }
  const changed = [];
  try {
    for (const item of items) {
      if (action === "restore" && !item.official) item.after = item.saved;
      if (!item.after || item.before.equals(item.after)) continue;
      replaceLink(item.file, item.before, item.after);
      changed.push(item);
      assert(regular(item.file).equals(item.after));
    }
    const check = readLinks(items.map(item => item.file));
    assert(check.every(link => same(link.target, action === "restore" ? app : launcher) && !link.args));
  } catch (error) {
    for (const item of changed.reverse()) replaceLink(item.file, item.after, item.before);
    throw error;
  }
  return { action, changed: changed.length, backup, target: action === "install" ? launcher : app };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.platform, "win32");
  const action = process.argv[2] ?? "status";
  if (action === "install") {
    verifyBuild(join(root, "dist"));
    assert.equal(desktopTag(), pinned.tag, "先核对已安装桌面端的版本");
  }
  console.log(manageShortcuts(action, userPaths()));
}
