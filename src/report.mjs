import { check } from "./errors.mjs";

export const agentName = kind => kind === "claude" ? "Claude Code" :
  kind === "gemini" ? "Gemini CLI" : "Codex";

const last8 = value => typeof value === "string" && /^[\w-]+$/.test(value) ? value.slice(-8) : null;

function countKinds(messages) {
  const counts = { input: 0, reply: 0, question: 0, notice: 0, progress: 0, final: 0, unknown: 0 };
  for (const m of messages) counts[m.phase]++;
  return counts;
}

export function summarize(result) {
  const turns = result.segments.flatMap(s => s.turns);
  const all = turns.flatMap(t => t.messages);
  const last = result.lastCommon;
  return {
    agent: agentName(result.kind),
    state: result.blockers.length ? "hold" : all.length ? "preview" : "no-new-turns",
    ...(result.prefixOnly ? { prefixOnly: true } : {}),
    ...(result.persisted ? { persisted: result.persisted } : {}),
    blockers: result.blockers,
    common: last && { idTail: last8(last.id), role: last.role, at: last.at, characters: last.characters },
    t3: result.t3, source: result.source, review: result.review,
    total: { turns: turns.length, messages: all.length, ...countKinds(all),
      attachments: all.reduce((n, m) => n + m.attachments.length, 0),
      otherItems: turns.reduce((n, t) => n + Object.values(t.excluded).reduce((a, b) => a+b, 0), 0) },
    turns: turns.map(t => {
      const final = t.messages.findLast(m => m.phase === "final");
      return { idTail: last8(t.id), start: t.start, end: t.end, status: t.status,
        messages: t.messages.length, ...countKinds(t.messages),
        finalTail: last8(final?.id), finalCharacters: final ? [...final.text].length : 0 };
    }),
  };
}

function dateTime(iso) {
  return new Date(iso).toLocaleString("sv-SE", { timeZone: "Asia/Singapore" });
}

export function renderPreview(result) {
  const r = summarize(result);
  const lines = [
    "本地对话核查 · 只读 · UTC+8",
    `T3 消息 ${r.t3.allMessages}，当前 ${r.agent} 绑定 ${r.t3.inBinding}。原生会话 ${r.source.turns} 轮。`,
    r.common ? `最后共同消息  ${dateTime(r.common.at)}  …${r.common.idTail}  ${r.common.characters} 字符`
      : "尚未定位共同消息",
    ...(r.persisted ? [`已保存在原 T3 对话中  ${r.persisted} 轮`] : []),
    `待比对补充记录  ${r.total.turns} 轮 / ${r.total.messages} 个消息条目`,
    ...r.turns.map(t => {
      const ending = t.end === null ? "中断后已继续，结束时间未记录"
        : `– ${dateTime(t.end).slice(11)}  ${t.status === "completed" ? "完成" : "中断"}`;
      return `  ${dateTime(t.start)} ${ending}  ${t.messages} 条${t.finalTail ? "  …" + t.finalTail : ""}`;
    }),
    `包括 ${r.total.progress} 条进度、${r.total.question} 个问题卡和 ${r.total.notice} 条通知。另有 ${r.total.attachments} 个附件引用、${r.total.otherItems} 个非消息条目。`,
    `共有轮次中，${r.review.noClientId} 条用户侧记录无共同编号，${r.review.differences} 条同编号正文不同，${r.review.t3Only} 条助手消息仅见于 T3。`,
    r.prefixOnly ? `仅显示前面已核对的轮次，后续暂停  ${r.blockers.join(", ")}`
      : r.blockers.length ? `暂不合并  ${r.blockers.join(", ")}` : "只读预览完成，未改动两端记录。",
  ];
  return lines.join("\n");
}

export function replyText(text) {
  try {
    const list = JSON.parse(text.trim().replace(/^<send_user_message_question_reply[^>]*>/, "")
      .replace(/<\/send_user_message_question_reply>$/, ""));
    if (Array.isArray(list) && list.length && list.every(row => typeof row?.answer === "string" &&
        typeof row?.question === "string")) {
      return list.map(row => row.question + "\n" + row.answer).join("\n\n");
    }
  } catch { /* 旧版包装无法识别时，保留纯文本，绝不解释为 HTML。 */ }
  return text;
}

// 仅经过本机受限通道发送新增问答。无工具参数、附件地址、项目路径元数据或共享历史的副本。
export function displayPayload(result) {
  check(Array.isArray(result.blockers), "bad-record");
  const payload = { kind: result.kind ?? "codex", blockers: result.blockers, segments: [], review: result.review };
  if (result.persisted) payload.persisted = result.persisted;
  if (result.blockers.length && !result.prefixOnly) return payload;
  if (result.previewMarker) payload.previewMarker = result.previewMarker;
  if (result.prefixOnly) payload.prefixOnly = true;
  payload.segments = result.segments.map(s => ({
    after: s.after, before: s.before,
    ...(s.afterPersisted ? { afterPersisted: s.afterPersisted } : {}),
    turns: s.turns.map(t => ({
      id: t.id, start: t.start, end: t.end, status: t.status,
      messages: t.messages.map(m => ({
        id: m.id, at: m.at, phase: m.phase, role: m.role,
        text: m.phase === "reply" ? replyText(m.text) : m.text, attachments: m.attachments.length,
      })),
    })),
  }));
  return payload;
}
