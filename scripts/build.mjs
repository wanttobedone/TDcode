// Windows 本地可重建入口。官方源码在独立 checkout，自己的代码和接入补丁由根仓库维护。
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { buildDescription, digest, pinned as pin, root, verifyBuild } from "../src/release.mjs";
import { strict as assert } from "node:assert";

const local = join(root, ".tools");
const app = join(root, "vendor", "t3code");
const web = join(app, "apps", "web");
const source = join(root, "frontend", "LocalHistory.tsx");
const patch = join(root, "frontend", "timeline.patch");
const dest = join(web, "src", "components", "chat", "LocalHistory.tsx");
const manifest = join(local, "frontend-source.sha256");
const candidate = join(local, "web-candidate");
const preview = process.argv.includes("--candidate");
const activate = process.argv.includes("--activate");
assert(!(activate && preview), "请先构建并验证候选版本，再单独执行 --activate");
const dist = preview ? candidate : join(root, "dist");
const pnpm = join(local, "node_modules", "@pnpm", "exe.win32-x64", "pnpm.exe");
const node = join(local, "node_modules", "node-win-x64", "bin", "node.exe");
const vp = join(app, "node_modules", "vite-plus", "bin", "vp");
const env = { ...process.env, CI: "1", HUSKY: "0", ELECTRON_SKIP_BINARY_DOWNLOAD: "1",
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1", VITE_PLUS_HOME: join(local, "vite-plus"),
  PNPM_HOME: join(local, "pnpm"), T3CODE_WEB_SOURCEMAP: "false", NODE_OPTIONS: "--max-old-space-size=8192" };
for (const key of Object.keys(env)) {
  if (/^(VITE_|T3CODE_|CLERK_|EXPO_PUBLIC_|APP_VERSION$|GITHUB_REPOSITORY$)/i.test(key) &&
      !["VITE_PLUS_HOME", "T3CODE_WEB_SOURCEMAP"].includes(key)) delete env[key];
}
const execute = (program, args, cwd, quiet = false) => execFileSync(program, args, {
  cwd, env, windowsHide: true, stdio: quiet ? "pipe" : "inherit", encoding: "utf8",
});
const git = (...args) => execute("git", args, app, true).trim();
const canApply = reverse => {
  try { git("apply", "--check", ...(reverse ? ["--reverse"] : []), patch); return true; }
  catch { return false; }
};

function toolchain() {
  assert.equal(process.platform + "-" + process.arch, "win32-x64", "本构建脚本适用于 Windows x64");
  const same = existsSync(node) && existsSync(pnpm) &&
    execute(node, ["--version"], root, true).trim() === "v" + pin.node &&
    execute(pnpm, ["--version"], local, true).trim() === pin.pnpm;
  if (!same) {
    const npm = process.env.npm_execpath || join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
    assert(existsSync(npm), "请使用 npm run build");
    execute(process.execPath, [npm, "install", "--prefix", local, "--no-save", "--no-fund",
      "--no-audit", "--ignore-scripts", "node-win-x64@" + pin.node, "pnpm@" + pin.pnpm], root);
  }
  env.PATH = [dirname(node), dirname(pnpm), join(app, "node_modules/.bin"), process.env.PATH].join(delimiter);
  if (Object.hasOwn(env, "Path")) delete env.Path;
}

function prepare() {
  mkdirSync(local, { recursive: true });
  mkdirSync(join(root, "vendor"), { recursive: true });
  if (!existsSync(app)) {
    execute("git", ["clone", "-c", "core.longpaths=true", "--depth", "1", "--single-branch",
      "--branch", pin.tag, "--origin", "upstream", pin.repository, app], root);
    git("switch", "-c", "local/history");
  }
  assert(lstatSync(app).isDirectory() && realpathSync(app) === realpathSync.native(app), "请使用独立的本地源码目录");
  assert.equal(git("rev-parse", pin.tag + "^{commit}"), pin.commit, "版本标签与锁定提交不同");
  git("merge-base", "--is-ancestor", pin.commit, "HEAD");
  assert(![".env", ".env.local", ".env.production", ".env.production.local"]
    .some(name => [app, web].some(d => existsSync(join(d, name)))), "请在不含自定义登录配置的 checkout 中构建");
  if (!canApply(true)) {
    assert(canApply(false), "官方接入位置已经变化，原文件保持不变，请复核补丁");
    git("apply", patch);
  }
  if (existsSync(dest) && digest(dest) !== digest(source)) {
    assert(existsSync(manifest) && readFileSync(manifest, "utf8").trim() === digest(dest),
      "上游工作区的 LocalHistory.tsx 有独立修改，请保留后再构建");
  }
  copyFileSync(source, dest);
  writeFileSync(manifest, digest(dest));
  const full = process.argv.includes("--test-deps");
  if (!existsSync(vp) || !existsSync(join(app, "apps", "server", "node_modules", "effect")) ||
      process.argv.includes("--install") || full) {
    const packages = ["@t3tools/web...", "@t3tools/monorepo", "t3..."];
    if (full) packages.push("@t3tools/marketing...", "@t3tools/desktop...", "@t3tools/oxlint-plugin-t3code...");
    execute(pnpm, [...packages.flatMap(p => ["--filter", p]),
      "install", "--frozen-lockfile", "--ignore-scripts", "--reporter=append-only"], app);
  }
}

function build() {
  mkdirSync(local, { recursive: true });
  if (activate) {
    assert.equal(realpathSync.native(candidate), join(realpathSync.native(root), ".tools", "web-candidate"));
    verifyBuild(candidate);
    publish(candidate);
    return;
  }
  toolchain();
  prepare();
  const staging = mkdtempSync(join(local, "web-"));
  try {
    execute(node, [vp, "build", "--outDir", staging], web);
    publish(staging);
  } finally {
    const target = realpathSync.native(staging);
    assert.equal(dirname(target), join(realpathSync.native(root), ".tools"));
    assert.equal(basename(target), basename(staging));
    assert.match(basename(target), /^web-[A-Za-z0-9_-]{6}$/);
    rmSync(target, { recursive: true, maxRetries: 3 });
  }
}

function publish(staging) {
  const index = join(staging, "index.html");
  assert(lstatSync(index).isFile(), "前端构建不完整");
  assert(!existsSync(join(staging, "local-history.json")), "构建中不允许携带运行时文件");
  mkdirSync(dist, { recursive: true });
  const folder = preview ? join(realpathSync.native(root), ".tools", "web-candidate") : join(realpathSync.native(root), "dist");
  assert(lstatSync(dist).isDirectory() && realpathSync.native(dist) === folder);
  const marker = join(dist, "local-build.txt");
  if (existsSync(join(dist, "index.html"))) {
    assert(existsSync(marker) && lstatSync(marker).isFile() &&
      readFileSync(marker, "utf8").startsWith("local-thread-history/1\n"), "目标目录中已有其他项目，未覆盖");
  }
  if (preview) assert(!existsSync(join(dist, "local-history.json")), "候选版本中已有运行时文件，未覆盖");
  // 桌面端监看 index.html。先同步带内容指纹的资源，最后一次替换入口，避免半成品重载。
  cpSync(staging, dist, { recursive: true, filter: file => {
    assert(!lstatSync(file).isSymbolicLink(), "构建目录中不能有链接");
    return file !== index && file !== join(staging, "local-build.txt") && !file.endsWith(".map");
  } });
  writeFileSync(marker, buildDescription(index));
  const nextIndex = join(dist, "index.next." + process.pid + ".html");
  copyFileSync(index, nextIndex);
  renameSync(nextIndex, join(dist, "index.html"));
  verifyBuild(dist);
  console.log("本地构建已就绪  " + dist);
}

build();
