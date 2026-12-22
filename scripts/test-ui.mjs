// 构建由真实 T3 消息列表与虚构会话组成的测试应用。不会启动 T3 或切换用户界面。
import { execFileSync } from "node:child_process";
import { mkdirSync, existsSync, writeFileSync, unlinkSync, readFileSync, copyFileSync, realpathSync } from "node:fs";
import { join, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { temporary } from "../test/fixture.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const local = join(root, ".tools");
const vendor = join(root, "vendor", "t3code");
const web = join(vendor, "apps", "web");
const fixture = join(root, "test", "ui", "fixture.tsx");
const testMain = join(root, "test", "ui", "electron.cjs");
const version = "44.12.2";
const pkg = join(local, "renderer", "node_modules", "electron");
const electron = join(pkg, "dist", "electron.exe");
const node = join(local, "node_modules", "node-win-x64", "bin", "node.exe");
const vp = join(vendor, "node_modules", "vite-plus", "bin", "vp");
assert(existsSync(vp) && existsSync(node), "先运行 npm run build");
const env = { ...process.env, CI: "1", T3CODE_WEB_SOURCEMAP: "false", VITE_PLUS_HOME: join(local, "vite-plus"),
  NODE_OPTIONS: "--max-old-space-size=8192" };
for (const key of Object.keys(env)) {
  if (/^(VITE_|T3CODE_|CLERK_|ELECTRON_)/i.test(key) && !["VITE_PLUS_HOME", "T3CODE_WEB_SOURCEMAP"].includes(key)) delete env[key];
}
env.PATH = [dirname(node), join(vendor, "node_modules/.bin"), process.env.PATH].join(delimiter);
delete env.Path;
const exec = (cmd, args, cwd, vars = env) => execFileSync(cmd, args, { cwd, env: vars, windowsHide: true, stdio: "inherit" });
if (!existsSync(electron) || JSON.parse(readFileSync(join(pkg, "package.json"))).version !== version) {
  assert(process.env.npm_execpath, "请使用 npm run test:ui 安装独立的 Electron 测试依赖");
  exec(process.execPath, [process.env.npm_execpath, "install", "--prefix", join(local, "renderer"),
    "--no-fund", "--no-audit", "--no-save", "--ignore-scripts", "electron@" + version], root);
  exec(node, [join(pkg, "install.js")], root);
}
const source = readFileSync(join(root, "frontend", "LocalHistory.tsx"), "utf8");
assert.equal(source, readFileSync(join(web, "src", "components", "chat", "LocalHistory.tsx"), "utf8"),
  "测试组件与根目录不一致，请先重新构建");
const fingerprint = createHash("sha256");
for (const path of [fixture, join(root,"frontend","timeline.patch"), join(web, "src", "components", "ChatMarkdown.tsx"),
  ...["LocalHistory.tsx", "MessagesTimeline.tsx", "ThreadTimeline.tsx", "TimelineAssistantRows.tsx"]
  .map(f => join(web, "src", "components", "chat", f)), join(root, "frontend", "upstream.json")]) {
  fingerprint.update(readFileSync(path));
}
const output = join(local, "test-render-" + fingerprint.digest("hex").slice(0, 12));
const index = join(output, "index.html");
if (!existsSync(index) || process.argv.includes("--rebuild")) {
  const id = "fixture-" + randomUUID();
  const base = join(web, id);
  const created = [];
  const create = (ext, contents) => {
    const name = base + ext;
    writeFileSync(name, contents, { flag: "wx" });
    created.push(name);
  };
  const stage = temporary();
  try {
    create(".tsx", readFileSync(fixture));
    create(".html", `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>fixture</title></head>
      <body><div id="root"></div><script type="module" src="/${id}.tsx"></script></body></html>`);
    create(".ts", `import config from './vite.config.ts'
      export default async env => {
        const result = await config(env);
        result.build.rolldownOptions.input = ["${id}.html"];
        return result;
      };`);
    exec(node, [vp, "build", "--config", base + ".ts", "--outDir", join(stage.dir, "build")], web);
    mkdirSync(output, { recursive: true });
    assert.equal(realpathSync.native(output), join(realpathSync.native(local), output.slice(local.length + 1)));
    const { cpSync } = await import("node:fs");
    cpSync(join(stage.dir, "build"), output, { recursive: true });
    copyFileSync(join(output, id + ".html"), index);
  } finally {
    for (const name of created) unlinkSync(name);
    stage.remove();
  }
}
const profile = temporary();
try {
  const vars = { SystemRoot: process.env.SystemRoot, USERPROFILE: profile.dir, HOME: profile.dir,
    LOCALAPPDATA: profile.dir, APPDATA: profile.dir, TEMP: profile.dir, TMP: profile.dir,
    FIXTURE_HOME: profile.dir, FIXTURE_HTML: output, FIXTURE_OUTPUT: join(local, "test-window.png") };
  exec(electron, ["--user-data-dir=" + profile.dir, testMain], root, vars);
} finally { profile.remove(); }
