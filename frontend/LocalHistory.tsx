import { resolveUserMessageGrouping } from "@t3tools/client-runtime/user-message";
import type { LegendListRef } from "@legendapp/list/react";
import { MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import { type M, msg, useGT, useMessages } from "gt-react";
import { createContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useStableCallback } from "../../hooks/useStableCallback";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { localEnvironmentIdAtom, readHostEnvironmentId } from "../../state/primaryEnvironment";
import { toastManager } from "../ui/toast";
import { resolveTimelineIsAtEnd, type MessagesTimelineRow } from "./MessagesTimeline.logic";

type Phase = "input" | "reply" | "notice" | "question" | "progress" | "final";
const sources = { codex: "Codex", claude: "Claude Code", gemini: "Gemini CLI" } as const;
type Source = keyof typeof sources;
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
type Segment = { after: string; afterPersisted?: string; before: string | null; turns: Turn[] };
type Offer = { turns: number; messages: number; digest: string; pending: boolean; hold?: string };
type Snapshot = {
  kind?: Source;
  thread: string;
  environment: string;
  segments: Segment[];
  blockers: string[];
  prefixOnly?: boolean;
  offer?: Offer | null;
  persisted?: number;
  staged?: number;
  previewMarker?: string;
};
type Controls = {
  progress: boolean;
  progressCount: number;
  toggle: () => void;
  hide: () => void;
};
type Note = {
  source: Source;
  phase: Phase;
  attachments: number;
  startOfGap: boolean;
  staged: boolean;
  interruption: "resumed" | "stopped" | null;
  controls?: Controls;
};
type HistoryRow = Extract<MessagesTimelineRow, { kind: "message" }> & { localRecord: Note };

// 在原生行内部限定可用操作，也覆盖代码块内嵌的 Markdown 预览。
export const LocalHistoryContext = createContext(false);

export function isLocalRecord(row: MessagesTimelineRow): row is HistoryRow {
  return row.kind === "message" && "localRecord" in row;
}

function recordRow(
  turn: Turn,
  visible: Entry[],
  index: number,
  startOfGap: boolean,
  source: Source,
  staged: boolean,
): HistoryRow {
  const event = visible[index]!;
  const id = MessageId.make("local-" + source + ":" + turn.id + ":" + event.id);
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
      source,
      phase: event.phase,
      attachments: event.attachments,
      startOfGap,
      staged,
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
  source: Source = "codex",
  staged = 0,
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
  let ordinal = 0;
  for (const segment of segments) {
    const after =
      (segment.afterPersisted ? anchors.get(segment.afterPersisted) : undefined) ??
      anchors.get(segment.after);
    const before = segment.before === null ? original.length : anchors.get(segment.before);
    // 分页尚未加载到两端的边界时不要猜位置。回到该页后再按真实编号插入。
    if (after === undefined || before === undefined || after >= before) {
      missing = true;
      ordinal += segment.turns.length;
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
        const atBoundary = group.length === 0 || (index === 0 && staged > 0 && ordinal === staged);
        const row = recordRow(turn, visible, index, atBoundary, source, ordinal < staged);
        if (row.localRecord.startOfGap && controls) row.localRecord.controls = controls;
        group.push(row);
        count++;
      }
      ordinal++;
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
  unavailable: msg("暂时无法读取本机记录，请稍后再同步"),
  offline: msg("未连接到同步工具，请点桌面或开始菜单的 T3 快捷方式后重试"),
  "old-service": msg("同步服务仍是旧版。等任务结束后完全退出 T3，再从桌面快捷方式打开"),
  "source-changed": msg("读取期间记录有变化，请再同步一次"),
  "no-thread": msg("未找到这条本机对话"),
  "no-binding": msg("这条对话没有可核对的本机会话绑定"),
  "unsupported-agent": msg("暂时仅支持 Codex、Claude Code 和 Gemini CLI"),
  "no-claude-session": msg("没有找到绑定的 Claude Code 主会话，请检查本机记录"),
  "no-gemini-session": msg("这条 ACP 对话没有匹配的本机 Gemini CLI 记录"),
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
  "approval-inflight": msg("上次写入状态待核对，已停止重试。请保留备份并核对原对话"),
  "persisted-conflict": msg("已保存的历史与原始记录有差异，已暂停导入"),
  overlap: msg("部分轮次的起止记录无法对应，已暂停合并"),
  database: msg("本地数据库不可用或格式已变化"),
};

type Result = { data: Snapshot; error?: never } | { data?: never; error: string };

// 当前窗口短暂断线时保留同一对话先前显示的结果。绑定变化或内容冲突必须清空。
function shouldReplace(result: Result) {
  const transient = ["offline", "busy", "source-changed", "unavailable", "old-service"];
  if (!result.data) return !transient.includes(result.error);
  return (
    result.data.segments.length > 0 ||
    !result.data.blockers.length ||
    !result.data.blockers.every((code) => transient.includes(code))
  );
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
  if (
    !Array.isArray(cfg.agents) &&
    (body.error === "no-binding" || body.blockers?.includes("replaced"))
  )
    return { error: "old-service" };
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
  if (body.kind !== undefined && !Object.hasOwn(sources, body.kind)) return { error: "database" };
  if (body.previewMarker !== undefined && !/^[0-9a-f]{64}$/.test(body.previewMarker))
    return { error: "database" };
  if (
    body.staged !== undefined &&
    (!Number.isSafeInteger(body.staged) ||
      body.staged < 1 ||
      body.staged > body.segments.reduce((n: number, s: Segment) => n + s.turns.length, 0))
  )
    return { error: "database" };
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
const memoryOnly = new Map<string, string>();
const syncing = new Set<string>();
const markerPattern = /^[0-9a-f]{64}$/;

// 只记开关或预览末条的摘要，不保存原生编号、正文或附件。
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

function preference(key: string, pref: string | null) {
  if (memoryOnly.has(key)) return memoryOnly.get(key);
  try {
    return pref === null ? null : localStorage.getItem(pref);
  } catch {
    return null;
  }
}

function remember(key: string, pref: string | null, value: string | null) {
  memoryOnly.delete(key);
  if (pref !== null) {
    try {
      if (value) localStorage.setItem(pref, value);
      else localStorage.removeItem(pref);
      return;
    } catch {
      /* 本机禁止存储时只保留窗口内的开关。 */
    }
  }
  memoryOnly.set(key, value ?? "");
}

async function requestHistory(
  ref: ScopedThreadRef,
  signal: AbortSignal,
  manual = false,
): Promise<Result> {
  const timeout = AbortSignal.timeout(15000);
  const combined = AbortSignal.any([signal, timeout]);
  // 只读请求可短暂重试，兼容服务刚启动或文件暂时被占用。确认和撤销不走这条路径。
  let last: Result = { error: "offline" };
  for (const delay of [0, 250, 750]) {
    if (delay) await new Promise((resolve) => window.setTimeout(resolve, delay));
    if (combined.aborted) break;
    try {
      const result = await loadRecord(ref, combined, manual);
      if (
        !result.error ||
        !["offline", "unavailable", "busy", "source-changed"].includes(result.error)
      )
        return result;
      last = result;
    } catch {
      last = { error: "offline" };
    }
  }
  return last;
}

type View = {
  key: string;
  cancel: () => void;
  apply: (data: Snapshot | undefined) => boolean;
  markStaged: (turns: number) => void;
};
const views = new Set<View>();

async function confirmHistory(ref: ScopedThreadRef, offer: Offer, m: M, kind: Source = "codex") {
  const { turns, messages, pending } = offer;
  const agent = sources[kind];
  const question = pending
    ? m(msg`要取消这次写入吗？已确认的 ${{ turns }} 轮将不再保存到 T3。两端已有记录都会保留。`)
    : m(
        msg`将 ${{ agent }} 的这 ${{ turns }} 轮共 ${{ messages }} 条记录永久保存到原 T3 对话吗？完全退出 T3，再从桌面快捷方式打开时，启动器会先备份再写入。已有访问权限的设备也能读取。附件仅保留提示，取消则只在本机预览。`,
      );
  const confirmed = await readLocalApi()?.dialogs.confirm(question, {
    initialFocus: "cancel",
    variant: pending ? "destructive" : "default",
  });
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
      : m(msg`已确认 ${{ turns }} 轮，完全退出再从桌面快捷方式打开时写入`),
    ...(!pending ? { description: m(msg("再次点击「同步会话」可查看写入安排")) } : {}),
    timeout: 4800,
  });
  const key = keyOf(ref);
  for (const view of views) if (view.key === key) view.markStaged(pending ? 0 : turns);
}

// 用户经常再次同步来检查进度。只有明确选择撤销才打开撤销对话框。
function showPending(ref: ScopedThreadRef, offer: Offer, m: M) {
  const { turns, messages, hold } = offer;
  const id = toastManager.add({
    type: hold ? "warning" : "info",
    title: hold
      ? m(msg`已确认的 ${{ turns }} 轮暂时无法复核`)
      : m(msg`${{ turns }} 轮、${{ messages }} 条待写入 T3`),
    description: hold
      ? m(errorText[hold] ?? msg("请稍后再核对"))
      : m(msg("完全退出 T3，再从桌面快捷方式打开时会先备份再写入。")),
    timeout: 8000,
    actionProps: {
      children: m(msg("撤销安排")),
      onClick: () => {
        toastManager.close(id);
        const key = keyOf(ref);
        if (syncing.has(key)) return;
        syncing.add(key);
        void confirmHistory(ref, offer, m).finally(() => syncing.delete(key));
      },
    },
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
    const data = result.data;
    if (data && (data.segments.length || !data.blockers.length)) {
      const mode = data.segments.length
        ? (data.previewMarker ?? (data.persisted ? "more" : "1"))
        : data.persisted
          ? null
          : "1";
      remember(key, pref, mode);
    }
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
    if (result.data.offer?.pending) {
      showPending(ref, result.data.offer, m);
      return;
    }
    if (result.data.offer && !result.data.blockers.length) {
      await confirmHistory(ref, result.data.offer, m, result.data.kind);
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
          : m(msg`仅在本机预览 ${{ count }} 轮，尚未写入 T3`);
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
  const m = useMessages();
  const auto = rows.length > 0;
  const hasSaved = useStableCallback((mark: string) =>
    rows.some(
      (row) =>
        (row.kind === "message" || row.kind === "assistant-meta") &&
        row.message.id.startsWith("tdcode:history:v1:") &&
        (mark === "1" || row.message.id.endsWith(":" + mark)),
    ),
  );
  const reportBlocked = useStableCallback((code: string) => {
    if (!snapshot?.data.segments.length) return;
    toastManager.add({
      type: "warning",
      title: m(errorText[code] ?? msg("补充记录暂时无法核对，原对话未改动")),
    });
  });
  if (snapshot && snapshot.version !== version) {
    setSnapshot(null);
    setProgress(false);
  }
  const markStaged = useStableCallback((staged: number) => {
    setSnapshot((prev) =>
      prev?.version === version ? { version, data: { ...prev.data, staged } } : prev,
    );
  });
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
    return joinLocalRows(rows, data.segments, false, undefined, data.kind).missing;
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
    const view: View = { key, apply, cancel, markStaged };
    views.add(view);
    const pref = preferenceKey(key);
    const reload = async () => {
      // 只在本次预览末条已入库时跳过读取。早期批次的原生行不应挡住后续预览。
      if (syncing.has(key) || !auto) return;
      cancel();
      const next = new AbortController();
      controller = next;
      const name = await pref;
      if (next.signal.aborted) return;
      const mark = preference(key, name);
      if (!mark || (mark !== "1" && mark !== "more" && !markerPattern.test(mark))) return;
      if (hasSaved(mark)) {
        remember(key, name, null);
        return;
      }
      const result = await requestHistory(ref, next.signal);
      if (next.signal.aborted || !shouldReplace(result)) return;
      if (result.data?.persisted && !result.data.segments.length && !result.data.blockers.length)
        remember(key, name, null);
      if (!result.data) reportBlocked(result.error);
      apply(result.data);
    };
    const changed = async (event: StorageEvent) => {
      if (event.key !== (await pref) || !views.has(view)) return;
      memoryOnly.delete(key);
      if (event.newValue) void reload();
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
  }, [key, version, environment, thread, apply, auto, hasSaved, reportBlocked, markStaged]);

  if (!snapshot || snapshot.version !== version) return rows;
  const segments = snapshot.data.segments;
  const progressCount = segments
    .flatMap((s) => s.turns)
    .reduce((n, turn) => n + turn.messages.filter((entry) => entry.phase === "progress").length, 0);
  return joinLocalRows(
    rows,
    segments,
    progress,
    {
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
        void preferenceKey(key).then((pref) => remember(key, pref, null));
      },
    },
    snapshot.data.kind,
    snapshot.data.staged,
  ).rows;
}

// 每段补充只标明一次来源。正文、气泡、复制按钮和时间都由 T3 生成。
export function LocalRecordNote({ note }: { note: Note }) {
  const gt = useGT();
  const { phase, attachments, startOfGap, interruption, controls } = note;
  const agent = sources[note.source];
  const state = note.staged ? gt`待写入` : gt`预览`;
  const label =
    interruption === "resumed"
      ? gt`${{ agent }} 本地 · ${{ state }} · 中断后已继续`
      : interruption === "stopped"
        ? gt`${{ agent }} 本地 · ${{ state }} · 已中断`
        : gt`${{ agent }} 本地 · ${{ state }}`;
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
                    title: gt`在 T3 和 ${{ agent }} 之间切换`,
                    description: gt`等生成结束。在 T3 按 Ctrl+K 选择「重启智能体会话」，再到 ${{ agent }} 恢复同一会话。返回前先结束外部会话，右键原对话选「同步会话」。回退原对话可能移除后续记录。`,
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
          {gt`${{ count: attachments }} 个附件请在 ${{ agent }} 查看`}
        </p>
      ) : null}
    </>
  );
}
