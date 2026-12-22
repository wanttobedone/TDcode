import { readFileSync, lstatSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { check } from "./errors.mjs";

export const root = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
export const pinned = JSON.parse(readFileSync(join(root, "frontend", "upstream.json"), "utf8"));
export const digest = file => createHash("sha256").update(readFileSync(file, "utf8").replaceAll("\r\n", "\n")).digest("hex");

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
