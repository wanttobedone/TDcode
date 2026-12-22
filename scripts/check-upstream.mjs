// 检查指定官方标签能否继续使用接入补丁。只在 vendor Git 的临时索引上试贴，不切换源码。
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { desktopTag, pinned, root } from "../src/release.mjs";

const app = join(root, "vendor", "t3code");
const tag = process.argv[2] || desktopTag() || pinned.tag;
const save = process.argv[3] === "--save-pin";
assert(/^v\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/.test(tag), "请提供完整版本标签，例如 v0.1.17");
assert(process.argv.length <= 3 || (process.argv.length === 4 && save), "参数应为 版本号 [--save-pin]");
assert(existsSync(join(app, ".git")), "请先运行 npm run build");
const index = join(root, ".tools", "preview-index-" + randomUUID());
const env = { ...process.env, GIT_INDEX_FILE: index, GIT_TERMINAL_PROMPT: "0" };
const git = (...args) => execFileSync("git", args, { cwd: app, windowsHide: true, env,
  encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
assert.equal(git("remote", "get-url", "upstream"), pinned.repository, "请核查上游地址");
const ref = "refs/tags/" + tag;
console.log("当前版本 " + pinned.tag + "，目标版本 " + tag);
try {
  try { git("show-ref", "--verify", "--quiet", ref); }
  catch {
    console.log("读取官方标签，保留当前分支与工作区");
    git("fetch", "--depth=1", "--no-tags", "upstream", ref + ":" + ref);
  }
  const commit = git("rev-parse", ref + "^{commit}");
  if (tag === pinned.tag) assert.equal(commit, pinned.commit, "标签与原先记录的提交不同");
  const pkg = JSON.parse(git("show", commit + ":package.json"));
  const node = pkg.engines?.node;
  const pnpm = pkg.packageManager?.match(/^pnpm@(\d+\.\d+\.\d+)(?:\+.*)?$/)?.[1];
  assert(/^\d+\.\d+\.\d+$/.test(node) && pnpm, "构建工具版本规则有变，请人工确认");
  git("read-tree", commit);
  git("apply", "--check", "--cached", join(root, "frontend", "timeline.patch"));
  const next = { repository: pinned.repository, tag, commit, node, pnpm };
  console.log("接入补丁可应用。仍需重新构建并验证数据库、续聊与界面。");
  console.log(JSON.stringify(next, null, 2));
  if (save && pinned.tag !== tag) {
    writeFileSync(join(root, "frontend", "upstream.json"), JSON.stringify(next, null, 2) + "\n");
    console.log("只更新了根仓库的版本文件。按维护说明保留旧 checkout 后再构建。");
  }
} catch (error) {
  console.error("检查失败，未切换或重写上游源码。请核对标签、网络与接入位置。");
  if (error.stderr) console.error(String(error.stderr).split("\n").slice(0, 3).join("\n"));
  else console.error(error.message);
  process.exitCode = 1;
} finally {
  if (existsSync(index)) unlinkSync(index);
}
