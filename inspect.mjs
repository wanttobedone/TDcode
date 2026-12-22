import { createAudit } from "./src/audit.mjs";
import { check, safeCode } from "./src/errors.mjs";
import { summarize, renderPreview } from "./src/report.mjs";
import { createInterface } from "node:readline/promises";

const args = process.argv.slice(2);
const usage = "node inspect.mjs --thread <T3 对话编号或链接> [--json]";
try {
  if (args.length === 1 && args[0] === "--prompt") {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const value = await terminal.question("粘贴 T3 对话链接或编号，再按回车\n> ");
      args.splice(0, 1, "--thread", value.trim());
    } finally { terminal.close(); }
  }
  if (args.includes("--help") || !args.length) {
    console.log(usage);
  } else {
    check(args[0] === "--thread" && args[1] && (args.length === 2 ||
      (args.length === 3 && args[2] === "--json")), "invalid-options");
    const audit = createAudit();
    const link = args[1].match(/^(?:t3-thread:\/\/v2|https:\/\/app\.t3\.codes\/threads)\/([^/?#]+)\/([^/?#]+)\/?(?:[?#].*)?$/);
    const report = audit.inspect(link ? decodeURIComponent(link[2]) : args[1], link ? decodeURIComponent(link[1]) : undefined);
    console.log(args.includes("--json") ? JSON.stringify(summarize(report), null, 2) : renderPreview(report));
    if (report.blockers.length) process.exitCode = 2;
  }
} catch (error) {
  const code = safeCode(error);
  console.error(args.includes("--json") ? JSON.stringify({ state: "failed", code }) :
    `只读核查未完成（${code}）。请检查本机配置与会话编号。${code === "invalid-options" ? "\n" + usage : ""}`);
  process.exitCode = 1;
}
