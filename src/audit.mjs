import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, isId } from "./errors.mjs";
import { readEnvironment, readT3Snapshot } from "./t3-read.mjs";
import { locateSession, createReader, sameFileVersion } from "./codex-read.mjs";
import { compareHistory } from "./compare.mjs";
import { nativePlan } from "./native-plan.mjs";

export function defaultHomes() {
  return { t3Home: process.env.T3CODE_HOME || join(homedir(), ".t3"),
    codexHome: process.env.CODEX_HOME || join(homedir(), ".codex") };
}

export function createAudit({ t3Home, codexHome } = defaultHomes()) {
  const environment = readEnvironment(t3Home);
  const readTurns = createReader();
  function scan(thread, expected = environment) {
    check(expected === environment && readEnvironment(t3Home) === expected, "environment");
    check(isId(thread), "invalid-id");
    const before = readT3Snapshot(t3Home, thread);
    const nativeId = before.binding.nativeId;
    const file = locateSession(codexHome, nativeId);
    const source = readTurns(file, nativeId);
    // SQLite 与文件没有跨应用事务。两次取样不一致时放弃结果，等下一次刷新。
    const after = readT3Snapshot(t3Home, thread);
    check(isDeepStrictEqual(before, after) && locateSession(codexHome, nativeId) === file &&
      readEnvironment(t3Home) === expected && sameFileVersion(file, source.version), "source-changed");
    return { t3: before, result: compareHistory(before, source),
      sameSource: () => readEnvironment(t3Home) === expected &&
        locateSession(codexHome, nativeId) === file && sameFileVersion(file, source.version) };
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
