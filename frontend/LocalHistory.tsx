import { MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

type Phase = "input" | "reply" | "notice" | "question" | "progress" | "final";
type Entry = {
  id: string;
  at: string;
  text: string;
  attachments: number;
  role: "user" | "assistant";
  phase: Phase;
};
type Turn = {
  id: string;
  start: string;
  end: string;
  status: "completed" | "interrupted";
  messages: Entry[];
};
type Segment = { after: string; before: string | null; turns: Turn[] };
type Snapshot = { thread: string; environment: string; segments: Segment[]; blockers: string[] };
type Note = { event: Entry; turn: Turn; first: boolean };
type HistoryRow = Extract<MessagesTimelineRow, { kind: "message" }> & { localRecord: Note };

export function isLocalRecord(row: MessagesTimelineRow): row is HistoryRow {
  return row.kind === "message" && "localRecord" in row;
}

const description: Record<Phase, string> = {
  input: msg("你"),
  final: msg("Codex"),
  progress: msg("进度"),
  question: msg("提问"),
  reply: msg("你的选择"),
  notice: msg("通知"),
};

function recordRow(event: Entry, turn: Turn, first: boolean): HistoryRow {
  const id = MessageId.make("local-codex:" + turn.id + ":" + event.id);
  return {
    kind: "message",
    id,
    createdAt: event.at,
    message: {
      id,
      role: event.role,
      // 虚拟列表只需角色和位置。正文单独交给只读行，避免进入原生朗读、引用或缩略预览。
      text: "",
      runId: null,
      streaming: false,
      createdAt: event.at,
      updatedAt: event.at,
    },
    showAssistantMeta: false,
    showAssistantCopyButton: false,
    assistantCopyStreaming: false,
    localRecord: { event, turn, first },
  };
}

// 只改最终虚拟列表的输入。原始消息、提示历史、撤回计数、事件和搜索索引均不接收外部记录。
export function joinLocalRows(
  rows: MessagesTimelineRow[],
  segments: Segment[],
  progress: boolean,
): { rows: MessagesTimelineRow[]; missing: boolean; count: number } {
  if (!segments.length) return { rows, missing: false, count: 0 };
  const original = rows.filter((row) => !isLocalRecord(row));
  const anchors = new Map<string, number>();
  original.forEach((row, i) => {
    if (row.kind === "message" || row.kind === "assistant-meta") anchors.set(row.message.id, i);
  });
  const insertions = new Map<number, HistoryRow[]>();
  const seen = new Set<string>();
  let missing = false;
  let count = 0;
  for (const segment of segments) {
    const after = anchors.get(segment.after);
    const before = segment.before === null ? original.length : anchors.get(segment.before);
    // 分页尚未加载到两端的边界时不要猜位置。回到该页后再按真实编号插入。
    if (after === undefined || before === undefined || after >= before) {
      missing = true;
      continue;
    }
    const group = insertions.get(before) ?? [];
    for (const turn of segment.turns) {
      let first = true;
      for (const entry of turn.messages) {
        if (!progress && entry.phase === "progress") continue;
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        group.push(recordRow(entry, turn, first));
        first = false;
        count++;
      }
    }
    insertions.set(before, group);
  }
  if (!count) return { rows: original, missing, count };
  const result: MessagesTimelineRow[] = [];
  for (let i = 0; i <= original.length; i++) {
    for (const row of insertions.get(i) ?? []) result.push(row);
    if (i < original.length) result.push(original[i]!);
  }
  return { rows: result, missing, count };
}

const errorText: Record<string, string> = {
  active: msg("有一端正在生成，结束后刷新"),
  partial: msg("末条记录尚未写完，稍后刷新"),
  busy: msg("本地记录正忙，稍后刷新"),
  offline: msg("启动本地 Start.cmd 后刷新"),
  "source-changed": msg("读取期间记录有变化，请刷新"),
  "no-session": msg("没有找到绑定的 Codex 会话"),
  archived: msg("原生会话已归档"),
  "unsupported-mode": msg("这份历史格式尚未支持"),
  unanchored: msg("找不到可靠的共同消息，已暂停合并"),
  alignment: msg("轮次顺序有差异，已暂停合并"),
  branch: msg("检测到分支或回退，已暂停合并"),
  "ambiguous-binding": msg("同一会话有多条绑定，已暂停合并"),
  "weak-binding": msg("无法确认会话绑定，已暂停合并"),
  "oversized-history": msg("记录过大，请先用命令行核查"),
  replaced: msg("记录文件已被替换，请重新核查"),
  "unknown-item": msg("有未识别的消息类型，已暂停合并"),
  "identity-conflict": msg("同一编号指向不同记录，已暂停合并"),
  "turn-status": msg("两端的轮次状态不一致，已暂停合并"),
  "duplicate-id": msg("检测到重复编号，已暂停合并"),
  incomplete: msg("会话历史不完整，已暂停合并"),
  "missing-turn": msg("部分轮次缺少起止记录，已暂停合并"),
  "bad-record": msg("无法解析本地记录，已暂停合并"),
  overlap: msg("检测到同时写入的轮次，已暂停合并"),
  database: msg("本地数据库不可用或格式已变化"),
};

type State = { key: string; data?: Snapshot; error?: string; busy?: boolean };

async function loadRecord(ref: ScopedThreadRef, signal: AbortSignal): Promise<Partial<State>> {
  const conf = await fetch("/local-history.json", {
    signal,
    cache: "no-store",
    credentials: "omit",
  });
  if (!conf.ok) return { error: "offline" };
  const cfg = await conf.json();
  if (cfg.environment !== ref.environmentId) return {};
  if (
    cfg.protocol !== 1 ||
    !Number.isInteger(cfg.port) ||
    cfg.port <= 0 ||
    cfg.port > 65535 ||
    typeof cfg.token !== "string" ||
    !/^[0-9a-f]{64}$/.test(cfg.token)
  )
    return { error: "offline" };
  const res = await fetch("http://127.0.0.1:" + cfg.port + "/history", {
    method: "POST",
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal,
    referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.token },
    body: JSON.stringify({ environment: ref.environmentId, thread: ref.threadId }),
  });
  const body = await res.json();
  if (!res.ok) {
    if (["no-binding", "no-thread", "environment"].includes(body.error)) return {};
    return { error: body.error ?? "database" };
  }
  if (
    body.environment !== ref.environmentId ||
    body.thread !== ref.threadId ||
    !Array.isArray(body.segments) ||
    !Array.isArray(body.blockers)
  )
    return { error: "database" };
  if (body.blockers.length) return { error: body.blockers[0] };
  return { data: body as Snapshot };
}

const none: Segment[] = [];
const action =
  "shrink-0 rounded px-1.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60";

export function useLocalHistory(
  source: ScopedThreadRef | null | undefined,
  rows: MessagesTimelineRow[],
  busy: boolean,
  runId: string | null,
) {
  const desktop =
    typeof window !== "undefined" &&
    window.location.protocol === "t3code:" &&
    window.location.host === "app";
  const environment = desktop ? source?.environmentId : null;
  const thread = desktop ? source?.threadId : null;
  const gt = useGT();
  const m = useMessages();
  const [state, setState] = useState<State>({ key: "" });
  const [revision, refresh] = useState(0);
  const key = environment && thread ? JSON.stringify([environment, thread, runId]) : "";
  const requestId = key && !busy ? JSON.stringify([key, revision]) : "";
  const [progress, setProgress] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [help, setHelp] = useState(false);
  // 切换对话或重新开始生成时，旧快照不能在恢复空闲后的第一帧重新出现。
  if (state.key && (state.key !== key || busy)) setState({ key: "" });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The external reader is outside T3's own socket; cancel requests on navigation and reload only on explicit activity.
  useEffect(() => {
    if (!requestId || !environment || !thread) return;
    let controller: AbortController | undefined;
    const reload = () => {
      controller?.abort();
      const next = new AbortController();
      controller = next;
      const timer = window.setTimeout(() => next.abort("timeout"), 15000);
      setState((old) => (old.key === key ? { ...old, busy: true } : { key, busy: true }));
      void loadRecord({ environmentId: environment, threadId: thread }, next.signal)
        .then((data) => {
          if (!next.signal.aborted) setState({ key, ...data });
        })
        .catch(() => {
          if (!next.signal.aborted || next.signal.reason === "timeout")
            setState({ key, error: "offline" });
        })
        .finally(() => window.clearTimeout(timer));
    };
    reload();
    window.addEventListener("focus", reload);
    return () => {
      controller?.abort();
      window.removeEventListener("focus", reload);
    };
  }, [key, environment, thread, requestId]);

  const current = key && key === state.key && !busy ? state : null;
  const segments = current?.data?.segments ?? none;
  const joined = joinLocalRows(rows, hidden ? none : segments, progress);
  if (!current || (!current.data && !current.error)) return { rows, bar: null };

  const turns = segments.flatMap((group) => group.turns);
  const progressCount = turns.reduce(
    (n, t) => n + t.messages.filter((m) => m.phase === "progress").length,
    0,
  );
  const text = current.error
    ? m(errorText[current.error] ?? msg("读取失败，已保留原对话"))
    : !segments.length
      ? gt`未发现需要补充的整轮对话`
      : hidden
        ? gt`补充记录已隐藏`
        : joined.missing
          ? gt`共同消息尚未加载，请向上查看早期记录`
          : gt`本机补充 ${{ count: turns.length }} 轮 · 只读`;
  const bar = (
    <div data-local-history-bar="" className="shrink-0 border-b border-border/60 bg-background">
      <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-x-1 px-3 py-1 text-xs text-muted-foreground">
        <span role="status" className="me-auto py-1">
          {text}
        </span>
        <button
          type="button"
          className={action}
          aria-expanded={help}
          onClick={() => setHelp(!help)}
        >
          {help ? gt`收起说明` : gt`切换说明`}
        </button>
        {segments.length > 0 && !hidden && progressCount > 0 ? (
          <button
            type="button"
            className={action}
            aria-pressed={progress}
            onClick={() => setProgress(!progress)}
          >
            {progress ? gt`收起进度` : gt`显示 ${{ progressCount }} 条进度`}
          </button>
        ) : null}
        {segments.length > 0 ? (
          <button type="button" className={action} onClick={() => setHidden(!hidden)}>
            {hidden ? gt`显示记录` : gt`隐藏记录`}
          </button>
        ) : null}
        <button
          type="button"
          className={action}
          disabled={current.busy}
          onClick={() => refresh((n) => n + 1)}
        >
          {current.busy ? gt`正在读取…` : gt`刷新`}
        </button>
      </div>
      {help ? (
        <div className="mx-auto max-w-4xl space-y-1 px-3 pb-3 text-xs leading-relaxed text-muted-foreground">
          <p>{gt`去 Codex 前，等任务结束。在 T3 按 Ctrl+K，选择「重启智能体会话」，再到 Codex 打开同一对话`}</p>
          <p>{gt`回 T3 前，先让 Codex 结束生成并释放会话，再点「刷新」。如果仍提示占用，确认没有其他任务后退出 Codex 桌面端`}</p>
          <p>{gt`这里只补充本机可核对的整轮消息。回退原对话可能同时移除 Codex 里的后续轮次`}</p>
        </div>
      ) : null}
    </div>
  );
  return { rows: joined.rows, bar };
}

// 历史内容只作为文本节点呈现。没有外部图片、HTML、模型操作、引用、编辑或回退按钮。
export function LocalRecordRow({ row }: { row: HistoryRow }) {
  const gt = useGT();
  const m = useMessages();
  const { event, turn, first } = row.localRecord;
  const user = event.role === "user";
  const interrupted = turn.status === "interrupted";
  const date = new Date(turn.start);
  const time = new Date(event.at);
  const two = (value: number) => String(value).padStart(2, "0");
  const [expanded, setExpanded] = useState(false);
  const long = event.text.length > 3200;
  const body =
    long && !expanded
      ? event.text.slice(0, 1800).replace(/[\uD800-\uDBFF]$/, "") + "…"
      : event.text;
  const when = gt`${{ month: date.getMonth() + 1 }} 月 ${{ day: date.getDate() }} 日 ${{ hh: two(date.getHours()) }}:${{ mm: two(date.getMinutes()) }}`;
  return (
    <div
      data-timeline-row-id={row.id}
      data-timeline-row-kind="local-codex"
      data-local-role={event.role}
      className="pb-4"
    >
      {first ? (
        <div className="mb-4 mt-1 flex items-center gap-3 text-xs text-muted-foreground">
          <span className="h-px grow bg-border" />
          <span>
            {interrupted ? gt`Codex 本地 · ${{ when }} · 已中断` : gt`Codex 本地 · ${{ when }}`}
          </span>
          <span className="h-px grow bg-border" />
        </div>
      ) : null}
      <div className={user ? "flex flex-col items-end" : "flex flex-col items-start"}>
        <div className="mb-1 text-xs text-muted-foreground">
          {m(description[event.phase])}　
          <time dateTime={event.at}>
            {two(time.getHours())}:{two(time.getMinutes())}:{two(time.getSeconds())}
          </time>
        </div>
        <div
          className={
            user
              ? "min-w-0 max-w-[85%] rounded-2xl bg-message px-3.5 py-2 text-message-foreground"
              : event.phase === "progress"
                ? "w-full text-sm text-muted-foreground"
                : "w-full text-foreground"
          }
        >
          <div dir="auto" className="select-text whitespace-pre-wrap wrap-anywhere leading-relaxed">
            {body}
          </div>
          {event.attachments ? (
            <p className="mt-1 text-xs text-muted-foreground">
              {gt`${{ count: event.attachments }} 个附件请在 Codex 查看`}
            </p>
          ) : null}
          {long ? (
            <button
              type="button"
              aria-expanded={expanded}
              className={action}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? gt`收起` : gt`展开全文`}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
