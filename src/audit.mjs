import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, isId } from "./errors.mjs";
import { readEnvironment, readT3Snapshot } from "./t3-read.mjs";
import { locateSession, createReader } from "./codex-read.mjs";
import { sameFileVersion } from "./read-log.mjs";
import { createClaudeReader } from "./claude-read.mjs";
import { createGeminiReader } from "./gemini-read.mjs";
import { locateAgentFile } from "./agent-files.mjs";
import { compareHistory } from "./compare.mjs";
import { nativePlan } from "./native-plan.mjs";

export function defaultHomes() {
  return { t3Home: process.env.T3CODE_HOME || join(homedir(), ".t3"),
    codexHome: process.env.CODEX_HOME || join(homedir(), ".codex"),
    claudeHome: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    geminiHome: join(process.env.GEMINI_CLI_HOME || homedir(), ".gemini") };
}

export function createAudit(homes = defaultHomes()) {
  const { t3Home, codexHome } = homes;
  const environment = readEnvironment(t3Home);
  const readers = { codex: createReader(), claude: createClaudeReader(), gemini: createGeminiReader() };
  function scan(thread, expected = environment) {
    check(expected === environment && readEnvironment(t3Home) === expected, "environment");
    check(isId(thread), "invalid-id");
    const before = readT3Snapshot(t3Home, thread);
    const { nativeId, kind } = before.binding;
    const locate = () => kind === "codex" ? locateSession(codexHome, nativeId) :
      locateAgentFile(homes[kind + "Home"], kind, nativeId);
    const file = locate();
    const source = readers[kind](file, nativeId);
    // SQLite 与文件没有跨应用事务。两次取样不一致时放弃结果，等下一次刷新。
    const after = readT3Snapshot(t3Home, thread);
    check(isDeepStrictEqual(before, after) && locate() === file &&
      readEnvironment(t3Home) === expected && sameFileVersion(file, source.version), "source-changed");
    return { t3: before, result: compareHistory(before, source),
      sameSource: () => readEnvironment(t3Home) === expected &&
        locate() === file && sameFileVersion(file, source.version) };
  }
  return {
    environment,
    inspect: (thread, expected) => scan(thread, expected).result,
    preview(thread, expected) {
      const { t3, result } = scan(thread, expected);
      const plan = !result.blockers.length && result.segments.length ? nativePlan(t3, result) : null;
      return { result, plan };
    },
    plan(thread, expected) {
      const { t3, result, sameSource } = scan(thread, expected);
      return { ...nativePlan(t3, result), sameSource };
    },
  };
}
