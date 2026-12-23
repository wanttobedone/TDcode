import { readFileSync, lstatSync, existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { check } from "./errors.mjs";

export const root = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
export const pinned = JSON.parse(readFileSync(join(root, "frontend", "upstream.json"), "utf8"));
export const digest = file => createHash("sha256").update(readFileSync(file, "utf8").replaceAll("\r\n", "\n")).digest("hex");

// 老启动器仍可能跟随正在工作的窗口。仅允许本项目已校验的启动器重新拉起确认接口。
// 不在此入口执行数据库写入，离线导入仍由下次完整启动负责。
export function verifiedLauncherParent() {
  if (process.platform !== "win32" || !process.env.SystemRoot) return false;
  try {
    const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const details = execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);" +
      "$file=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'T3 Code (Beta).lnk';" +
      "if(!(Test-Path -LiteralPath $file)){exit 1};" +
      "$link=(New-Object -ComObject WScript.Shell).CreateShortcut($file);" +
      "if($link.Arguments){exit 1};(Get-Process -Id " + process.ppid + ").Path;$link.TargetPath"], {
      encoding: "utf8", timeout: 4000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    }).trim().split(/\r?\n/);
    const hex = file => createHash("sha256").update(readFileSync(file)).digest("hex");
    const target = "TDcode-" + hex(join(root, "scripts", "DesktopLauncher.cs")).slice(0, 16) + ".exe";
    const folder = realpathSync.native(join(root, ".tools", "launcher")).toLowerCase();
    return details.length === 2 && basename(details[1]).toLowerCase() === target.toLowerCase() &&
      details.every(path => dirname(realpathSync.native(path)).toLowerCase() === folder &&
        /^TDcode-[a-f0-9]{16}\.exe$/i.test(basename(path)) && lstatSync(path).isFile() &&
        lstatSync(path + ".sha256").isFile() && hex(path) === readFileSync(path + ".sha256", "utf8").trim());
  } catch { return false; }
}

export function buildDescription(index) {
  return [
    "local-thread-history/1", pinned.tag, pinned.commit,
    digest(join(root, "frontend", "LocalHistory.tsx")),
    digest(join(root, "frontend", "timeline.patch")), digest(index), "",
  ].join("\n");
}

export function verifyBuild(folder) {
  const index = join(folder, "index.html");
  const marker = join(folder, "local-build.txt");
  check(existsSync(index) && existsSync(marker) && lstatSync(index).isFile(), "missing-build");
  check(readFileSync(marker, "utf8").replaceAll("\r\n", "\n") === buildDescription(index), "stale-build");
  const assets = [...readFileSync(index, "utf8").matchAll(/\b(?:href|src)="\/(assets\/[a-zA-Z0-9_.-]+)"/g)];
  check(assets.length > 0 && assets.every(([, name]) => existsSync(join(folder, name)) &&
    lstatSync(join(folder, name)).isFile()), "missing-build");
  return assets.length;
}

// 只读取 Windows 安装文件的版本信息，不接触账号、不启动客户端。
export function desktopTag() {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA || !process.env.SystemRoot) return null;
  const program = join(process.env.LOCALAPPDATA, "Programs", "t3code", "T3 Code (Beta).exe");
  if (!existsSync(program)) return null;
  try {
    const powerShell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const version = execFileSync(powerShell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "(Get-Item -LiteralPath $env:LOCAL_HISTORY_DESKTOP).VersionInfo.FileVersion"], {
      windowsHide: true, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
      env: { SystemRoot: process.env.SystemRoot, LOCAL_HISTORY_DESKTOP: program },
    }).trim();
    return /^\d+\.\d+\.\d+(?:\.0)?$/.test(version) ? "v" + version.split(".").slice(0, 3).join(".") : null;
  } catch { return null; }
}
