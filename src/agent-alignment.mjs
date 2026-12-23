import { isId } from "./errors.mjs";

// Claude 的 nativeTurnRef 在结束后是最后一条助手记录的 UUID，T3 将其标记为 weak。
// 还必须在同一运行中找到相同的强消息编号（UUID 或流式文本块编号）和完整最终正文。
function claudePair(p, turns, replies) {
  if (p.nativeId.startsWith("turn:")) return;
  const candidate = turns.find(t => t.cursor === p.nativeId);
  const final = candidate?.messages.at(-1);
  if (!final || final.role !== "assistant" || final.id !== p.nativeId) return;
  const matching = replies.filter(row => row.strength === "strong" &&
    final.aliases.includes(row.nativeId) && row.text === final.text);
  if (matching.length === 1) return { candidate, final, item: matching[0] };
}

// ACP 的 “session:turn:序号” 只在 T3 内有意义，外部追加会使它与磁盘上的轮次下标错开。
// 核对完整会话、同一运行的提示与最终回答、对应的 ACP 消息段及运行时间。歧义时拒绝推断。
function geminiPair(p, turns, replies, question, session, sender) {
  const prefix = session + ":turn:" + p.ordinal;
  if (!question?.text || (p.strength === "weak" && p.nativeId !== prefix)) return;
  const item = replies.at(-1);
  if (!item?.text || !item.nativeId?.startsWith(prefix + ":assistant:")) return;
  const matches = turns.filter(turn => {
    const user = turn.messages[0];
    const last = turn.messages.at(-1);
    const agentText = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n";
    const matchesPrompt = user?.text === question.text ||
      (sender === "agent" && user?.text === agentText + question.text);
    if (user?.role !== "user" || last?.phase !== "final" || !matchesPrompt ||
        item.text !== last.text) return false;
    if (p.strength === "strong") return p.nativeId === turn.id;
    // 同机记录必须落在这次调用中。不使用最接近的时间或相似度择优。
    return Date.parse(turn.start) >= Date.parse(p.startedAt) &&
      Date.parse(turn.end) <= Date.parse(p.completedAt);
  });
  if (matches.length === 1) return { candidate: matches[0], final: matches[0].messages.at(-1), item };
}

export function pairAgentTurns(t3, native) {
  const { binding, runs, turns, items } = t3;
  const runsById = new Map(runs.map(run => [run.id, run]));
  const messages = new Map(t3.messages.map(m => [m.id, m]));
  const byRun = new Map();
  for (const item of items) {
    if (!item.messageId || !item.run) continue;
    if (!byRun.has(item.run)) byRun.set(item.run, []);
    byRun.get(item.run).push(item);
  }
  const pairs = new Map();
  for (const p of turns) {
    if (p.driver !== binding.driver || !["weak", "strong"].includes(p.strength) || !isId(p.nativeId)) continue;
    const rows = byRun.get(p.run) ?? [];
    const replies = rows.filter(row => row.type === "assistant_message" && row.status === "completed" &&
      row.driver === binding.driver && isId(row.nativeId));
    const question = rows.find(row => row.type === "user_message" && row.status === "completed" &&
      row.messageId === runsById.get(p.run)?.userId);
    const current = messages.get(question?.messageId);
    if (binding.kind === "gemini" && (!current || current.role !== "user" || current.streaming ||
      current.run !== p.run || current.text !== question.text)) continue;
    const pair = binding.kind === "claude" ? claudePair(p, native.turns, replies) :
      geminiPair(p, native.turns, replies, question, binding.nativeId, current?.author);
    if (pair) pairs.set(p.id, pair);
  }
  return pairs;
}
