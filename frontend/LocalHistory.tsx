import { resolveUserMessageGrouping } from "@t3tools/client-runtime/user-message";
import type { LegendListRef } from "@legendapp/list/react";
import { MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import { type M, msg, useGT } from "gt-react";
import { createContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useStableCallback } from "../../hooks/useStableCallback";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { localEnvironmentIdAtom, readHostEnvironmentId } from "../../state/primaryEnvironment";
import { toastManager } from "../ui/toast";
import { resolveTimelineIsAtEnd, type MessagesTimelineRow } from "./MessagesTimeline.logic";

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
  end: string | null;
  status: "completed" | "interrupted";
  messages: Entry[];
};
type Segment = { after: string; before: string | null; turns: Turn[] };
type Offer = { turns: number; messages: number; digest: string; pending: boolean };
type Snapshot = {
  thread: string;
  environment: string;
  segments: Segment[];
  blockers: string[];
  prefixOnly?: boolean;
  offer?: Offer | null;
  persisted?: number;
};
type Controls = {
  progress: boolean;
  progressCount: number;
  toggle: () => void;
  hide: () => void;
};
type Note = {
  phase: Phase;
  attachments: number;
  startOfGap: boolean;
  interruption: "resumed" | "stopped" | null;
  controls?: Controls;
};
type HistoryRow = Extract<MessagesTimelineRow, { kind: "message" }> & { localRecord: Note };

// 在原生行内部限定可用操作，也覆盖代码块内嵌的 Markdown 预览。
export const LocalHistoryContext = createContext(false);

export function isLocalRecord(row: MessagesTimelineRow): row is HistoryRow {
  return row.kind === "message" && "localRecord" in row;
}

function recordRow(turn: Turn, visible: Entry[], index: number, startOfGap: boolean): HistoryRow {
  const event = visible[index]!;
  const id = MessageId.make("local-codex:" + turn.id + ":" + event.id);
  const footer = event.role === "assistant" && event.phase !== "progress";
  return {
    kind: "message",
    id,
    createdAt: event.at,
    message: {
      id,
      role: event.role,
      // 完整原文交给原生消息行，不能在表格、公式或代码围栏中间截断。
      text: event.text,
      // 本机日志没有 T3 的结构化引用，避免把旧正文升级为可操作的引用。
      ...(event.role === "user" ? { context: { version: 1 as const, records: [] } } : {}),
      runId: null,
      streaming: false,
      createdAt: event.at,
      updatedAt: event.at,
    },
    ...resolveUserMessageGrouping(event, visible[index - 1], visible[index + 1]),
    showAssistantMeta: footer,
    showAssistantCopyButton: footer,
    assistantCopyStreaming: false,
    localRecord: {
      phase: event.phase,
      attachments: event.attachments,
      startOfGap,
      interruption:
        index === 0 && turn.status === "interrupted"
          ? turn.end === null
            ? "resumed"
            : "stopped"
          : null,
    },
  };
}

// 只改最终虚拟列表的输入。原始消息、提示历史、撤回计数、事件和搜索索引均不接收外部记录。
export function joinLocalRows(
  rows: MessagesTimelineRow[],
  segments: Segment[],
  progress: boolean,
  controls?: Controls,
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
      const visible = turn.messages.filter((entry) => {
        if ((!progress && entry.phase === "progress") || seen.has(entry.id)) return false;
        seen.add(entry.id);
        return true;
      });
      for (const index of visible.keys()) {
        const row = recordRow(turn, visible, index, group.length === 0);
        if (row.localRecord.startOfGap && controls) row.localRecord.controls = controls;
        group.push(row);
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
  active: msg("有一端正在生成，结束后再同步"),
  partial: msg("末条记录尚未写完，稍后再同步"),
  busy: msg("本地记录正忙，稍后再同步"),
  offline: msg("未连接到同步工具，请点桌面或开始菜单的 T3 快捷方式后重试"),
  "source-changed": msg("读取期间记录有变化，请再同步一次"),
  "no-thread": msg("未找到这条本机对话"),
  "no-binding": msg("这条对话没有绑定本机 Codex 会话"),
  environment: msg("只能同步这台电脑上的对话"),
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
  "approval-changed": msg("确认期间对话已变化，请重新同步"),
  "persisted-conflict": msg("已保存的历史与 Codex 记录有差异，已暂停导入"),
  overlap: msg("部分轮次的起止记录无法对应，已暂停合并"),
  database: msg("本地数据库不可用或格式已变化"),
};

type Result = { data: Snapshot; error?: never } | { data?: never; error: string };

// 当前窗口短暂断线时保留同一对话先前显示的结果。绑定变化或内容冲突必须清空。
function shouldReplace(result: Result) {
  return !!result.data || !["offline", "busy", "source-changed"].includes(result.error);
}

async function localRequest(
  ref: ScopedThreadRef,
  signal: AbortSignal,
  manual: boolean,
  decision?: Offer,
) {
  const conf = await fetch("/local-history.json", {
    signal,
    cache: "no-store",
    credentials: "omit",
  });
  if (!conf.ok) return { error: "offline" };
  const cfg = await conf.json();
  if (cfg.environment !== ref.environmentId) return { error: "environment" };
  if (
    cfg.protocol !== 1 ||
    !Number.isInteger(cfg.port) ||
    cfg.port <= 0 ||
    cfg.port > 65535 ||
    typeof cfg.token !== "string" ||
    !/^[0-9a-f]{64}$/.test(cfg.token)
  )
    return { error: "offline" };
  const route = decision
    ? decision.pending
      ? "/cancel"
      : "/reserve"
    : manual && cfg.nativeHistory === true
      ? "/offer"
      : "/history";
  const res = await fetch("http://127.0.0.1:" + cfg.port + route, {
    method: "POST",
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal,
    referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.token },
    body: JSON.stringify({
      environment: ref.environmentId,
      thread: ref.threadId,
      ...(decision ? { digest: decision.digest } : {}),
    }),
  });
  const body = await res.json();
  if (!res.ok) {
    return { error: body.error ?? "database" };
  }
  if (body.environment !== ref.environmentId || body.thread !== ref.threadId)
    return { error: "database" };
  return body;
}

async function loadRecord(
  ref: ScopedThreadRef,
  signal: AbortSignal,
  manual: boolean,
): Promise<Result> {
  const body = await localRequest(ref, signal, manual);
  if (body.error) return { error: body.error };
  if (!Array.isArray(body.segments) || !Array.isArray(body.blockers)) return { error: "database" };
  if (
    body.offer &&
    (!manual ||
      !Number.isSafeInteger(body.offer.turns) ||
      body.offer.turns < 1 ||
      !Number.isSafeInteger(body.offer.messages) ||
      body.offer.messages < body.offer.turns ||
      typeof body.offer.pending !== "boolean" ||
      !/^[0-9a-f]{64}$/.test(body.offer.digest))
  )
    return { error: "database" };
  if (
    body.blockers.length &&
    !(
      body.prefixOnly === true &&
      body.segments.length > 0 &&
      body.blockers.every((code: string) =>
        ["active", "partial", "overlap", "unknown-item", "empty-turn"].includes(code),
      )
    )
  ) {
    if (body.offer?.pending) return { data: { ...body, segments: [] } };
    return { error: body.blockers[0] };
  }
  return { data: body as Snapshot };
}

// 只在本机桌面端的正式会话提供入口。读取前还会再次核对服务端环境编号。
export function canSyncLocalHistory(ref: ScopedThreadRef) {
  return (
    typeof window !== "undefined" &&
    window.location.protocol === "t3code:" &&
    window.location.host === "app" &&
    (readHostEnvironmentId() ?? appAtomRegistry.get(localEnvironmentIdAtom)) === ref.environmentId
  );
}

const keyOf = (ref: ScopedThreadRef) => JSON.stringify([ref.environmentId, ref.threadId]);
const memoryOnly = new Set<string>();
const syncing = new Set<string>();

// 只记住这条对话是否启用了补充。没有可用的持久存储时仍可在当前窗口使用。
async function preferenceKey(key: string) {
  try {
    const hash = await window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    return (
      "local-history.v1." +
      Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("")
    );
  } catch {
    return null;
  }
}

function enabled(key: string, pref: string | null) {
  try {
    return memoryOnly.has(key) || (pref !== null && localStorage.getItem(pref) === "1");
  } catch {
    return memoryOnly.has(key);
  }
}

function remember(key: string, pref: string | null, on: boolean) {
  memoryOnly.delete(key);
  if (pref !== null) {
    try {
      if (on) localStorage.setItem(pref, "1");
      else localStorage.removeItem(pref);
      return;
    } catch {
      /* 本机禁止存储时只保留窗口内的开关。 */
    }
  }
  if (on) memoryOnly.add(key);
}

async function requestHistory(
  ref: ScopedThreadRef,
  signal: AbortSignal,
  manual = false,
): Promise<Result> {
  const timeout = AbortSignal.timeout(15000);
  const combined = AbortSignal.any([signal, timeout]);
  // T3 和后台入口可能刚刚同时启动。仅连接失败时短暂重试，不重试已核查的会话错误。
  for (const delay of [0, 250, 750]) {
    if (delay) await new Promise((resolve) => window.setTimeout(resolve, delay));
    if (combined.aborted) break;
    try {
      const result = await loadRecord(ref, combined, manual);
      if (result.error !== "offline") return result;
    } catch {
      /* 连接暂时不可用。 */
    }
  }
  return { error: "offline" };
}

type View = {
  key: string;
  cancel: () => void;
  apply: (data: Snapshot | undefined) => boolean;
};
const views = new Set<View>();

async function confirmHistory(ref: ScopedThreadRef, offer: Offer, m: M) {
  const { turns, messages, pending } = offer;
  const question = pending
    ? m(msg`这条对话已有 ${{ turns }} 轮待写入 T3。要取消这次写入吗？`)
    : m(
        msg`将这 ${{ turns }} 轮共 ${{ messages }} 条记录永久保存到原 T3 对话吗？下次从桌面或开始菜单打开 T3 时，启动器会先备份再写入。已有访问权限的设备也能读取。附件仅保留提示，取消则只在本机预览。`,
      );
  const confirmed = await readLocalApi()?.dialogs.confirm(question, { initialFocus: "cancel" });
  if (!confirmed) {
    toastManager.add({
      type: "info",
      title: pending ? m(msg("已保留原写入安排")) : m(msg("仅在本机预览，未安排写入")),
    });
    return;
  }
  const response = await localRequest(ref, AbortSignal.timeout(15000), true, offer).catch(() => ({
    error: "offline",
  }));
  if (response.error || response.pending !== !pending) {
    toastManager.add({
      type: "warning",
      title: m(errorText[response.error] ?? msg("操作未确认，请重新查看同步状态")),
    });
    return;
  }
  toastManager.add({
    type: "success",
    title: pending
      ? m(msg("已取消写入，T3 原记录未改动"))
      : m(msg`已确认 ${{ turns }} 轮，下次从快捷方式启动 T3 时写入`),
    ...(!pending ? { description: m(msg("再次点击「同步会话」可取消本次写入")) } : {}),
    timeout: 4800,
  });
}

// 菜单可能属于另一条未打开的对话。只通知完全匹配的列表，未打开时不缓存正文。
export async function syncLocalHistory(ref: ScopedThreadRef, m: M) {
  if (!canSyncLocalHistory(ref)) return;
  const key = keyOf(ref);
  if (syncing.has(key)) return;
  syncing.add(key);
  try {
    for (const view of views) if (view.key === key) view.cancel();
    const [result, pref] = await Promise.all([
      requestHistory(ref, new AbortController().signal, true),
      preferenceKey(key),
    ]);
    let visible = false;
    let missing = false;
    if (result.data) remember(key, pref, !!result.data.segments.length || !result.data.persisted);
    for (const view of views) {
      if (view.key !== key) continue;
      visible = true;
      if (shouldReplace(result)) missing = view.apply(result.data) || missing;
    }
    if (!result.data) {
      toastManager.add({
        type: "warning",
        title: m(errorText[result.error] ?? msg("同步失败，已保留原对话")),
        timeout: 4500,
      });
      return;
    }
    const count = result.data.segments.reduce((n, s) => n + s.turns.length, 0);
    if (result.data.offer && (result.data.offer.pending || !result.data.blockers.length)) {
      await confirmHistory(ref, result.data.offer, m);
      return;
    }
    if (result.data.prefixOnly) {
      toastManager.add({
        type: "warning",
        title: m(msg`已核对前 ${{ count }} 轮补充记录，后续暂未显示`),
        description: m(errorText[result.data.blockers[0] ?? ""] ?? msg("后续记录尚未确认")),
        timeout: 4500,
      });
      return;
    }
    const title = !count
      ? result.data.persisted
        ? m(msg("已保存在 T3 中，没有新的记录"))
        : m(msg("未发现需要补充的整轮对话"))
      : !visible
        ? m(msg`已核对 ${{ count }} 轮补充记录，打开该对话查看`)
        : missing
          ? m(msg("请向上滚动，加载早期消息后会显示补充记录"))
          : m(msg`已同步 ${{ count }} 轮本机对话`);
    toastManager.add({ type: "success", title, timeout: 3000 });
  } finally {
    syncing.delete(key);
  }
}

export function useLocalHistory(
  source: ScopedThreadRef | null | undefined,
  rows: MessagesTimelineRow[],
  busy: boolean,
  runId: string | null,
  listRef: RefObject<LegendListRef | null>,
  follow: boolean,
) {
  const local = source && canSyncLocalHistory(source) ? source : null;
  const environment = local?.environmentId;
  const thread = local?.threadId;
  const key = local ? keyOf(local) : "";
  const version = key && !busy ? JSON.stringify([key, runId]) : "";
  const [snapshot, setSnapshot] = useState<{ version: string; data: Snapshot } | null>(null);
  const [progress, setProgress] = useState(false);
  const pin = useRef<Snapshot | null>(null);
  const native = rows.some(
    (row) => row.kind === "message" && row.message.id.startsWith("tdcode:history:v1:"),
  );
  const auto = rows.length > 0 && !native;
  if (snapshot && snapshot.version !== version) {
    setSnapshot(null);
    setProgress(false);
  }
  const apply = useStableCallback((data: Snapshot | undefined) => {
    pin.current = null;
    if (!version || !data || data.thread !== thread || data.environment !== environment) {
      setSnapshot(null);
      return false;
    }
    const last = data.segments.at(-1);
    if (
      follow &&
      last?.before === null &&
      last.turns.at(-1)?.id !== snapshot?.data.segments.at(-1)?.turns.at(-1)?.id &&
      resolveTimelineIsAtEnd(listRef.current?.getState())
    )
      pin.current = data;
    setSnapshot({ version, data });
    return joinLocalRows(rows, data.segments, false).missing;
  });

  // 只跟随到达末尾的新预览。向上翻阅、查找、引用跳转和重读同一轮均不抢位置。
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- LegendList can scroll to the appended row only after React has committed its new data.
  useLayoutEffect(() => {
    if (!snapshot || snapshot.data !== pin.current || !follow) return;
    const list = listRef.current;
    if (!list) return;
    const frame = requestAnimationFrame(() => {
      if (list !== listRef.current || pin.current !== snapshot.data) return;
      pin.current = null;
      void list.scrollToEnd({ animated: false });
    });
    return () => cancelAnimationFrame(frame);
  }, [follow, listRef, snapshot]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The desktop reader is external to T3's socket. Only an opted-in thread may refresh on focus.
  useEffect(() => {
    if (!version || !environment || !thread) return;
    const ref = { environmentId: environment, threadId: thread };
    let controller: AbortController | undefined;
    const cancel = () => controller?.abort();
    const view: View = { key, apply, cancel };
    views.add(view);
    const pref = preferenceKey(key);
    const reload = async () => {
      // 已固化的对话由 T3 直接加载。以后从 Codex 回来再主动同步新增部分。
      if (syncing.has(key) || !auto) return;
      cancel();
      const next = new AbortController();
      controller = next;
      const name = await pref;
      if (next.signal.aborted || !enabled(key, name)) return;
      const result = await requestHistory(ref, next.signal);
      if (!next.signal.aborted && shouldReplace(result)) apply(result.data);
    };
    const changed = async (event: StorageEvent) => {
      if (event.key !== (await pref) || !views.has(view)) return;
      memoryOnly.delete(key);
      if (event.newValue === "1") void reload();
      else {
        cancel();
        apply(undefined);
      }
    };
    void reload();
    window.addEventListener("focus", reload);
    window.addEventListener("storage", changed);
    return () => {
      views.delete(view);
      cancel();
      window.removeEventListener("focus", reload);
      window.removeEventListener("storage", changed);
    };
  }, [key, version, environment, thread, apply, auto]);

  if (!snapshot || snapshot.version !== version) return rows;
  const segments = snapshot.data.segments;
  const progressCount = segments
    .flatMap((s) => s.turns)
    .reduce((n, turn) => n + turn.messages.filter((entry) => entry.phase === "progress").length, 0);
  return joinLocalRows(rows, segments, progress, {
    progress,
    progressCount,
    toggle: () => setProgress((value) => !value),
    hide: () => {
      for (const view of views) {
        if (view.key === key) {
          view.cancel();
          view.apply(undefined);
        }
      }
      setProgress(false);
      void preferenceKey(key).then((pref) => remember(key, pref, false));
    },
  }).rows;
}

// 每段补充只标明一次来源。正文、气泡、复制按钮和时间都由 T3 生成。
export function LocalRecordNote({ note }: { note: Note }) {
  const gt = useGT();
  const { phase, attachments, startOfGap, interruption, controls } = note;
  const label =
    interruption === "resumed"
      ? gt`Codex 本地 · 中断后已继续`
      : interruption === "stopped"
        ? gt`Codex 本地 · 已中断`
        : gt`Codex 本地`;
  return (
    <>
      {startOfGap || interruption ? (
        <div
          className="mb-3 flex items-center gap-2 px-1 text-xs text-muted-foreground"
          data-thread-find-ignore=""
        >
          <span className="h-px grow bg-border/70" />
          {controls ? (
            <button
              type="button"
              data-local-history-options=""
              aria-haspopup="menu"
              className="rounded px-1 hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              aria-label={gt`${{ label }}，补充记录选项`}
              onClick={async (event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                const action = await readLocalApi()?.contextMenu.show(
                  [
                    ...(controls.progressCount
                      ? [
                          {
                            id: "progress",
                            label: controls.progress
                              ? gt`收起进度`
                              : gt`显示 ${{ count: controls.progressCount }} 条进度`,
                          },
                        ]
                      : []),
                    { id: "hide", label: gt`隐藏记录并停止自动同步` },
                    { id: "help", label: gt`切换说明` },
                  ],
                  { x: rect.left, y: rect.bottom + 4 },
                  contextMenuSourceOf(event),
                );
                if (action === "progress") controls.toggle();
                if (action === "hide") controls.hide();
                if (action === "help")
                  toastManager.add({
                    type: "info",
                    title: gt`在 T3 和 Codex 之间切换`,
                    description: gt`等生成结束。在 T3 按 Ctrl+K 选择「重启智能体会话」，再去 Codex。返回前让 Codex 释放会话，右键原对话选「同步会话」。回退原对话可能移除后续记录。`,
                    timeout: 10000,
                  });
              }}
            >
              {label}
              <span aria-hidden="true" className="ms-1">
                ⌄
              </span>
            </button>
          ) : (
            <span>{label}</span>
          )}
          <span className="h-px grow bg-border/70" />
        </div>
      ) : null}
      {phase === "question" || phase === "notice" || phase === "progress" ? (
        <div className="mb-0.5 px-1 text-xs text-muted-foreground" data-thread-find-ignore="">
          {phase === "question" ? gt`提问` : phase === "notice" ? gt`通知` : gt`进度`}
        </div>
      ) : null}
      {attachments > 0 ? (
        <p className="mb-1 pe-1 text-end text-xs text-muted-foreground" data-thread-find-ignore="">
          {gt`${{ count: attachments }} 个附件请在 Codex 查看`}
        </p>
      ) : null}
    </>
  );
}
