// 检查本地可用性与 Git 候选文件边界，不打开正式聊天库，也不连接远端。
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { desktopTag, digest, pinned, root, verifyBuild } from "../src/release.mjs";

const app = join(root, "vendor", "t3code");
const dist = process.argv.includes("--candidate") ? join(root, ".tools", "web-candidate") : join(root, "dist");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"], maxBuffer: 12 * 1024 * 1024 });
const check = text => console.log("✓ " + text);
const candidates = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter(Boolean);
assert(candidates.includes("package.json") && candidates.includes("src/audit.mjs"), "请在完整的本地仓库运行检查");
const allowed = /^(?:\.git(?:ignore|attributes)|[^/]+\.(?:cmd|mjs|md)|package\.json|frontend\/(?:upstream\.json|LocalHistory\.tsx|timeline\.patch)|docs\/[^/]+\.(?:md|txt)|(?:src|scripts|test)\/(?:[^/]+\/)*[^/]+\.(?:mjs|cjs|tsx))$/;
const secret = /(?:["'](?:access_token|refresh_token|api_key|token|authorization)["']\s*:\s*["'][^"']{20,}|BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY|(?:^|\s)sk-[a-zA-Z0-9_-]{25,}|(?:ghp_|github_pat_)[a-zA-Z0-9_]{20,}|msg_[0-9a-f]{32,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Z]:[\\/]Users[\\/](?!<))/im;
for (const file of candidates) {
  assert(allowed.test(file) || file === "scripts/DesktopLauncher.cs", "发现未列入交付清单的文件，请先核查 " + file);
  const path = join(root, file);
  if (existsSync(path)) {
    const info = lstatSync(path);
    assert(info.isFile() && info.size < 512 * 1024);
    assert(!secret.test(readFileSync(path, "utf8")), "请检查文件是否含真实会话信息或密钥 " + file);
  }
}
const staged = git(root, "diff", "--cached", "--no-ext-diff", "--no-color", "--no-renames", "--unified=0")
  .split("\n").filter(x => x.startsWith("+") && !x.startsWith("+++")).map(x => x.slice(1)).join("\n");
assert(!secret.test(staged), "暂存区有疑似敏感内容");
for (const file of ["vendor/t3code", ".tools/foo", "dist/index.html", "dist/local-history.json",
  "auth.json", "sample.jsonl", ".t3/userdata/statev2.sqlite-wal", ".codex/config.toml", ".tmp/fixture-a/info"]) {
  assert(git(root, "check-ignore", "--no-index", file).trim(), "未覆盖忽略规则 " + file);
}
check("核查 " + candidates.length + " 个 Git 候选文件、暂存差异和本地数据忽略规则");
const count = verifyBuild(dist);
const installed = desktopTag();
assert.equal(git(app, "rev-parse", pinned.tag + "^{commit}").trim(), pinned.commit);
git(app, "merge-base", "--is-ancestor", pinned.commit, "HEAD");
git(app, "apply", "--check", "--reverse", join(root, "frontend", "timeline.patch"));
assert.equal(digest(join(root, "frontend", "LocalHistory.tsx")),
  digest(join(app, "apps", "web", "src", "components", "chat", "LocalHistory.tsx")));
assert.equal(digest(join(root, "docs", "UPSTREAM-LICENSE.txt")), digest(join(app, "LICENSE")));
assert(!existsSync(join(dist, "local-history.json")), "显示服务仍在运行或有残留连接文件。请先停止服务再做交付检查");
check("官方 " + pinned.tag + "、补丁、组件、许可与构建标记一致，入口引用的 " + count + " 个资源存在");
if (installed) {
  assert.equal(installed, pinned.tag, "已安装桌面版与本地前端基础版本不同，请检查更新");
  check("检测到的 Windows 桌面端 " + installed + " 与本地版本相同");
} else console.warn("未在默认位置找到桌面端版本信息，请在应用的“关于”中核对 " + pinned.tag);
console.log("本次检查不替代提交前的人工审阅或功能测试。");
