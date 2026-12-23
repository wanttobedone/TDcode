import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { check, isId, parseRecord } from "./errors.mjs";
import { authorizedPlan, fingerprint } from "./native-plan.mjs";
import { privateFolder } from "./native-backup.mjs";

const ticketName = (environment, thread) => fingerprint([environment, thread]) + ".json";
const hashPattern = /^[a-f0-9]{64}$/;

// 不保存正文，也不接受文件路径、消息正文、事件或脚本。所有记录由读取器按绑定重取。
export function nativeQueue(directory, audit) {
  const at = thread => join(directory, ticketName(audit.environment, thread));
  const inflight = thread => at(thread).slice(0, -5) + ".inflight";
  const read = (file, original = file) => {
    const info = lstatSync(file);
    check(info.isFile() && info.size < 8192, "invalid-approval");
    const t = parseRecord(readFileSync(file, "utf8"));
    check(t.v === 1 && t.environment === audit.environment && isId(t.thread) && original === at(t.thread) &&
      typeof t.digest === "string" && hashPattern.test(t.digest) && Number.isSafeInteger(t.turns) && t.turns > 0 &&
      Number.isSafeInteger(t.messages) && t.messages >= t.turns, "invalid-approval");
    return t;
  };
  function pending(thread) {
    check(!existsSync(inflight(thread)), "approval-inflight");
    return existsSync(at(thread)) ? read(at(thread)) : null;
  }
  function propose(thread) {
    const previous = pending(thread);
    if (previous) return { digest: previous.digest, turns: previous.turns, messages: previous.messages, pending: true };
    const plan = audit.plan(thread);
    if (!plan.rows.length) return null;
    return { digest: plan.digest, turns: plan.turns, messages: plan.rows.length, pending: false };
  }
  function approve(thread, digest) {
    const proposal = propose(thread);
    check(proposal && proposal.digest === digest, "approval-changed");
    const plan = audit.plan(thread);
    const ticket = { v: 1, environment: audit.environment, thread, digest,
      turns: proposal.turns, messages: proposal.messages };
    authorizedPlan(plan, ticket);
    check(plan.sameSource(), "source-changed");
    if (proposal.pending) return proposal;
    privateFolder(directory);
    const temporary = join(directory, randomUUID() + ".tmp");
    try {
      writeFileSync(temporary, JSON.stringify(ticket), { flag: "wx", mode: 0o600, flush: true });
      check(!existsSync(at(thread)), "approval-changed");
      renameSync(temporary, at(thread));
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
    return { ...proposal, pending: true };
  }
  function cancel(thread, digest) {
    const old = pending(thread);
    check(old && old.digest === digest, "approval-changed");
    unlinkSync(at(thread));
  }
  // 事务边界前先原子移出待办。崩溃遗留的文件不得自动执行，也不能被新确认覆盖。
  function claim(thread, digest) {
    const old = pending(thread);
    check(old && old.digest === digest, "approval-changed");
    const file = at(thread);
    const held = inflight(thread);
    renameSync(file, held);
    const verify = () => check(!existsSync(file) && read(held, file).digest === digest, "approval-inflight");
    verify();
    return {
      finish() { verify(); unlinkSync(held); },
      rollback() { verify(); renameSync(held, file); },
    };
  }
  function list(onInvalid) {
    if (!existsSync(directory)) return [];
    privateFolder(directory);
    const tickets = [];
    for (const name of readdirSync(directory)) {
      if (!/^[a-f0-9]{64}\.(?:json|inflight)$/.test(name)) continue;
      try {
        check(!name.endsWith(".inflight"), "approval-inflight");
        const item = read(join(directory, name));
        check(!existsSync(inflight(item.thread)), "approval-inflight");
        tickets.push(item);
      } catch (error) {
        if (!onInvalid) throw error;
        onInvalid(error);
      }
    }
    return tickets;
  }
  return { pending, propose, approve, cancel, claim, list };
}
