// 由 run-ui.mjs 只在临时构建中引入。使用上游的消息组件、主题和虚拟列表。
import "./src/i18n/initializeI18n";
import "./src/index.css";
import "@fontsource-variable/inter";
import { createRoot } from "react-dom/client";
import { createRef, useState } from "react";
import { setLocale, GTProvider, mSource } from "gt-react";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { MessagesTimeline } from "./src/components/chat/MessagesTimeline";
import { joinLocalRows, canSyncLocalHistory, syncLocalHistory } from "./src/components/chat/LocalHistory";
import { buildSidebarThreadMenuItems, buildThreadActionMenuItems } from "./src/components/threadActionMenu.logic";
import { appAtomRegistry } from "./src/rpc/atomRegistry";
import { hostEnvironmentIdAtom } from "./src/state/primaryEnvironment";
import { toastManager } from "./src/components/ui/toast";
import { resolveCloudPublicConfig } from "./src/cloud/publicConfig";

const at = "2026-01-02T02:01:00.000Z";
const providerId = "message:provider:codex:native-item:msg_";
const environmentId = "environment-fixture";
const threadId = "thread-fixture";
const row = (id, role, text) => ({
  id: "entry-" + id, kind: "message", createdAt: at,
  message: { id, role, text, runId: null, streaming: false, createdAt: at, updatedAt: at },
});
const history = [
  row("user-1", "user", "继续上次的实验"), row(providerId + 1, "assistant", "第 1 轮完成"),
  row("user-4", "user", "回到原对话，下一步呢？"), row(providerId + 4, "assistant", "第 4 轮完成"),
];
const oldImport = "tdcode:history:v1:final:" + "1".repeat(64);
const saved = [row(oldImport, "assistant", "上次已保存"), ...history.slice(2)];
const listRef = createRef();
const noop = () => undefined;
let formats; // 格式页使用的原生消息。基础流程不设置。
let update;
function Fixture() {
  const [mode, change] = useState("normal");
  update = change;
  const active = mode === "switch" ? "unrelated" : threadId;
  const rows = formats ?? (mode === "switch" ? [row("other", "user", "另一份独立实验")] :
    mode === "page" ? history.slice(2) : mode === "saved" ? saved : history);
  return <div className="flex h-screen min-h-0 flex-col bg-background text-foreground">
    <MessagesTimeline
      listRef={listRef} localHistoryRef={{ environmentId, threadId: active }}
      isWorking={mode === "busy"} latestRun={null} turnDiffSummaries={[]} runs={[]}
      routeThreadKey={environmentId + ":" + active}
      onOpenThread={noop} onForkFromRun={noop} supportsConversationRollback={false}
      onRevertToTurnCount={noop} isRevertingCheckpoint={false} onImageExpand={noop} onRunShellCommand={noop}
      activeThreadEnvironmentId={environmentId} resolvedTheme="light" timestampFormat="locale"
      anchorMessageId={null} onAnchorReady={noop} onAnchorSizeChanged={noop}
      contentInsetEndAdjustment={0} emptyPlaceholderInset={0} liveFollowEnabled={!formats}
      onIsAtEndChange={noop} timelineEntries={rows} />
  </div>;
}

const app = document.querySelector("#root");
const text = () => app.textContent;
const entries = () => Array.from(document.querySelectorAll("[data-local-role]"));
const bar = () => document.querySelector("[data-local-history-bar]");
const ref = {environmentId, threadId};
const sync = (target = ref) => syncLocalHistory(target, mSource);
const toasts = [];
toastManager[" subscribe"](event => toasts.push(JSON.stringify(event)));
async function option(id, label) {
  let options;
  window.desktopBridge = { getClientPlatform: () => "win32",
    showContextMenu: async items => { options = items; return id; } };
  try {
    app.querySelector("[data-local-history-options]").click();
    await ready(() => options, "补充记录菜单");
    expect(options.some(item => item.id === id && item.label === label), label);
    await nextFrame();
  } finally { delete window.desktopBridge; }
}
function expect(ok, why) { if (!ok) throw new Error(why); }
async function ready(predicate, name) {
  const deadline = performance.now() + 9000;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error("等待超时 " + name + " ｜ " + text().slice(0, 210));
    await frame();
  }
}
// 隐藏的 Electron 窗口可能降至每秒一帧。定时器只用来轮询条件，断言仍以实际 DOM 为准。
const frame = () => new Promise(resolve => {
  const id = requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
  const timer = setTimeout(() => { cancelAnimationFrame(id); resolve(); }, 48);
});
const nextFrame = async () => { await frame(); await frame(); };
// 原生图标和复制按钮可以出现。原文不能带来外部资源、表单、脚本、事件或危险链接。
function harmless(el) {
  const found = el.querySelector("img,source,video,audio,iframe,object,embed,script,form");
  expect(!found, "补充记录带入了 " + found?.outerHTML.slice(0, 160));
  expect([...el.querySelectorAll("input")].every(box => box.type === "checkbox" && box.disabled), "补充记录带入了可操作的输入框");
  expect([...el.querySelectorAll("a[href]")].every(link => /^(?:https?:|mailto:|#|$)/i.test(link.getAttribute("href"))),
    "补充记录带入了危险链接");
  expect(![...el.querySelectorAll("*")].some(node => [...node.attributes].some(attr => /^on/i.test(attr.name))),
    "补充记录带入了事件属性");
  expect(!("unsafe" in window), "补充记录执行了脚本");
}
async function mount(keepPreference = false) {
  await setLocale("en");
  appAtomRegistry.set(hostEnvironmentIdAtom, environmentId);
  if (!keepPreference) for (const key of Object.keys(localStorage)) if (key.startsWith("local-history.v1.")) localStorage.removeItem(key);
  const router = createRouter({ routeTree: createRootRoute({ component: Fixture }),
    history: createMemoryHistory({ initialEntries: ["/"] }), disableGlobalCatchBoundary: true });
  await router.load();
  createRoot(app).render(<GTProvider><RouterProvider router={router}/></GTProvider>);
}
async function capture() {
  document.title = "capture";
  await ready(() => document.title === "captured", "独立渲染测试帧");
}
const finished = () => !bar() && entries().length === 6;
const initial = async () => {
  await ready(finished, "补全原消息列表");
  await nextFrame();
  const positions = ["第 1 轮完成", "已中断", "第二组", "从桌面继续", "黄色便签", "第 4 轮完成"].map(x => text().indexOf(x));
  expect(positions.every((n, i) => n >= 0 && (!i || n > positions[i-1])), "新旧条目的顺序");
  expect(entries().map(e => e.dataset.localRole).join() === "user,assistant,user,assistant,user,assistant", "消息角色");
  entries().forEach(harmless);
  expect(!text().includes("PRIVATE_") && text().includes("1 个附件请在 Codex 查看"), "工具输出和附件处理");
  expect(entries().every(row => row.getBoundingClientRect().width > 0), "布局宽度");
};
async function verify() {
  window.desktopBridge = { connectConfig: { relayUrl: "https://fixture.example", clerkJwtTemplate: "fixture",
    clerkPublishableKey: "fixture-public" } };
  const cloud = resolveCloudPublicConfig();
  delete window.desktopBridge;
  expect(cloud.relayUrl?.startsWith("https://fixture.example") && cloud.clerkJwtTemplate === "fixture", "沿用桌面端提供的公开配置");
  const turns = [{ id: "a", messages: [{ id: "b", role: "assistant", phase: "final", at, text: "ok", attachments: 0 }] }];
  const groups = [{ after: providerId + 1, before: "user-4", turns }];
  const once = joinLocalRows(history, groups, false);
  const twice = joinLocalRows(once.rows, groups, false);
  expect(once.count === 1 && twice.count === 1 && twice.rows.length === 5 && history.length === 4, "重复应用和原数组");
  expect(joinLocalRows(history.slice(0, 2), groups, false).missing, "缺失下边界");
  expect(joinLocalRows(history.toReversed(), groups, false).missing, "边界顺序颠倒");
  await mount();
  await ready(() => text().includes("第 4 轮完成"), "原生对话加载");
  await nextFrame();
  expect(!bar() && !entries().length && !text().includes("Start.cmd"), "未启用时没有横条或补充消息");
  expect(canSyncLocalHistory(ref) && !canSyncLocalHistory({...ref, environmentId:"other"}), "只允许本机环境");
  for (const menu of [buildSidebarThreadMenuItems, buildThreadActionMenuItems]) {
    const params = {supports:{ titleRegeneration:true }, canOperate:true, canSyncHistory:true, isRunning:false, snoozePresets:[]};
    const items = menu(params);
    const index = items.findIndex(item => item.id === "regenerate-title");
    expect(index >= 0 && items[index+1]?.id === "sync-session" && items[index+1].label === "同步会话", "菜单位置");
    expect(menu({...params,isRunning:true}).find(item => item.id === "sync-session")?.disabled, "运行中禁用");
    expect(!menu({...params,canSyncHistory:false}).some(item=>item.id === "sync-session"), "其他环境无同步菜单");
  }
  const real = window.fetch;
  let attempts = 0;
  window.fetch = async (...args) => args[0] === "/local-history.json" && ++attempts <= 4
    ? new Response(null, {status:404}) : real(...args);
  await sync();
  expect(attempts === 3 && toasts.at(-1).includes("未连接到同步工具") &&
    text().includes("第 4 轮完成") && !bar() && !entries().length, "临时离线不占用对话空间");
  await sync();
  window.fetch = real;
  expect(attempts === 5, "后台刚启动时会重试");
  await initial();
  await capture();
  await option("help","切换说明");
  expect(toasts.at(-1).includes("重启智能体会话") && toasts.at(-1).includes("回退原对话"), "切换说明");
  await option("progress","显示 1 条进度");
  await ready(() => entries().length === 7 && text().includes("正在对照两次实验"), "展开进度");
  await option("progress","收起进度");
  await ready(finished, "折叠进度");
  await option("hide","隐藏记录并停止自动同步");
  await ready(() => !entries().length && text().includes("第 4 轮完成"), "隐藏");
  window.dispatchEvent(new Event("focus"));
  await nextFrame();
  expect(!entries().length && !bar(), "隐藏后不会自动恢复");
  await sync();
  await initial();
  // Chromium 不保证把自定义协议放进 Resource Timing，计数已完成的真实 HTTP 调用。
  const original = window.fetch;
  let completed = 0;
  window.fetch = async (...args) => {
    const res = await original(...args);
    if (String(args[0]).endsWith("/history") && res.ok) completed++;
    return res;
  };
  await Promise.all([sync(), sync()]);
  await ready(() => completed === 1 && finished(), "重复点击只读取一次");
  window.dispatchEvent(new Event("focus"));
  await ready(() => completed === 2 && finished(), "返回窗口时刷新");
  window.fetch = original;
  await initial();
  update("switch");
  await ready(() => !bar() && !entries().length && text().includes("另一份独立实验"), "切换对话");
  document.title = "pause-other";
  await ready(() => document.title === "paused-other", "第二个窗口停用自动同步");
  update("normal");
  await ready(() => text().includes("第 4 轮完成"), "重新打开已停用的对话");
  await nextFrame();
  expect(!entries().length && !bar(), "其他窗口停用后不再读取");
  update("switch");
  await ready(() => text().includes("另一份独立实验"), "打开另一对话");
  await sync();
  expect(!entries().length && toasts.at(-1).includes("打开该对话查看"), "右键非当前对话时不会混入当前列表");
  update("page");
  await ready(() => text().includes("第 4 轮完成") && !text().includes("第 1 轮完成"), "分页");
  await sync();
  expect(toasts.at(-1).includes("向上滚动") && entries().length === 0 && !bar(), "分页缺口");
  update("normal");
  await initial();
  update("busy");
  await ready(() => !bar() && !entries().length, "生成期间");
  update("normal");
  await initial();
  // 第一批已入库，分页仅剩最后一条已保存的消息。预览后切走、返回，第二批仍可见。
  window.fetch = async (...args) => {
    const res = await original(...args);
    if (!String(args[0]).endsWith("/history") || !res.ok) return res;
    const snapshot = await res.json();
    snapshot.persisted = 1;
    snapshot.staged = 1;
    snapshot.previewMarker = "2".repeat(64);
    snapshot.segments[0].afterPersisted = oldImport;
    return Response.json(snapshot);
  };
  update("saved");
  await ready(() => text().includes("上次已保存"), "已保存第一批");
  await sync();
  await ready(() => finished() && text().includes("待写入") && text().includes("预览"), "仅第一轮已确认");
  update("switch");
  await ready(() => !entries().length && text().includes("另一份独立实验"), "切离已保存对话");
  update("saved");
  await ready(() => finished() && text().includes("上次已保存") && text().includes("待写入"),
    "保留新一批预览并使用已保存的末条作为分页边界");
  // 手动再次核对已确认的对话时，瞬时忙碌不能清掉已显示的预览或误撤销。
  window.fetch = async url => url === "/local-history.json"
    ? Response.json({ environment:environmentId, port:12345, protocol:1, token:"a".repeat(64), nativeHistory:true })
    : Response.json({ environment:environmentId, thread:threadId, segments:[], blockers:["busy"],
      offer:{ turns:1, messages:2, hold:"busy", pending:true, digest:"b".repeat(64) } });
  await sync();
  await nextFrame();
  expect(finished() && text().includes("待写入") && toasts.at(-1).includes("本地记录正忙"),
    "瞬时锁冲突不抹除已确认的预览");
  let unavailable = 0;
  window.fetch = async url => {
    if (url === "/local-history.json") return original(url);
    unavailable++;
    return Response.json({ error:"unavailable" }, { status:409 });
  };
  await sync();
  await nextFrame();
  expect(unavailable === 3 && finished() && text().includes("待写入") &&
    toasts.at(-1).includes("暂时无法读取本机记录"), "短暂失去文件时重试后仍保留已显示的对话");
  window.fetch = original;
  document.title = "passed";
}

// 格式页。同一份正文分别来自本机日志和原生消息，逐个元素对照两者的实际显示。
const tags = "h1,h2,h3,p,ul,ol,li,strong,em,code,pre,table,thead,tbody,tr,th,td";
const traits = ["display", "color", "backgroundColor", "fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight",
  "whiteSpace", "textAlign", "listStyleType", "maxWidth", "marginTop", "marginBottom", "paddingTop", "paddingLeft",
  "borderBottomWidth", "borderTopLeftRadius"];
const shown = el => {
  const { width, height } = el.getBoundingClientRect();
  return width > 0 && height > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
};
const sample = (el, words = el.innerText.trim()) => {
  const css = getComputedStyle(el);
  return { tag: el.localName, text: words, shown: shown(el), width: Math.round(el.getBoundingClientRect().width),
    ...Object.fromEntries(traits.map(key => [key, css[key]])) };
};
const look = el => [el, ...el.querySelectorAll(tags)].map(node => sample(node));
// 正文取同时含有首尾文字的最深元素，不依赖类名，也不会混入时间、按钮和来源标记。
const body = (el, ...marks) => {
  const found = [...el.querySelectorAll("*")].findLast(node => marks.every(words => node.textContent.includes(words)));
  expect(found, "正文缺少「" + marks.join("」或「") + "」");
  return found;
};
// 气泡是正文外第一层有底色的元素。
const bubble = el => {
  while (el.parentElement && getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)") el = el.parentElement;
  return sample(el, "气泡");
};
// 虚拟列表会卸载屏外的消息，先按行定位，再等待原生渲染与字体稳定。
async function reveal(matches, name) {
  const find = () => listRef.current?.getState().data.findIndex(matches) ?? -1;
  await ready(() => find() >= 0, name + "进入消息列表");
  const index = find();
  const id = listRef.current.getState().data[index].message.id;
  const element = () => Array.from(document.querySelectorAll("[data-message-id][data-message-role]"))
    .find(el => el.dataset.messageId === id);
  listRef.current.scrollToIndex({ index, animated: false, viewPosition: 0 });
  let last, same = 0;
  await ready(() => {
    const el = element();
    if (!el || !shown(el) || document.fonts.status !== "loaded" || el.querySelector("pre.invisible")) return false;
    const box = el.getBoundingClientRect();
    const now = [box.top, box.height, el.querySelectorAll("pre,table").length].join();
    same = now === last ? same + 1 : 0;
    last = now;
    return same >= 3;
  }, name + "布局稳定");
  return element();
}
const local = async (role, words) => {
  const el = await reveal(r => r.localRecord && r.message.role === role && r.message.text.includes(words),
    "本机补充「" + words + "」");
  expect(el.dataset.localRole === role, "补充消息角色");
  harmless(el);
  return el;
};
const native = async id => {
  const el = await reveal(r => r.kind === "message" && !r.localRecord && r.message.id === id, "原生消息 " + id);
  expect(!el.hasAttribute("data-local-role"), "原生对照行来自 T3");
  return el;
};
// 正文不残留 Markdown 标记。代码逐字相同、保留空格，没有被高度裁掉。
// 上游会把 iframe 和 script 转成普通文字，所以这里不检查尖括号，它们是否生效由 harmless 判断。
function intact(el, markdown, name) {
  const prose = el.cloneNode(true);
  prose.querySelectorAll("pre,style").forEach(node => node.remove());
  const words = prose.textContent;
  const left = /[#*`|]|-{3}|\]\(|\[ \]/.exec(words);
  expect(!left, name + "残留 Markdown 源码 ｜ " + words.slice(Math.max(0, left?.index - 40), left?.index + 80));
  const blocks = [...el.querySelectorAll("pre")];
  const codes = [...markdown.matchAll(/^```\w+\n([\s\S]*?)\n```$/gm)].map(match => match[1]);
  expect(blocks.map(pre => pre.textContent.replace(/\n$/, "")).join("\n\n") === codes.join("\n\n"), name + "的代码与原文不同");
  for (const pre of blocks) {
    expect(shown(pre) && /^(?:pre|pre-wrap|break-spaces)$/.test(getComputedStyle(pre).whiteSpace), name + "的代码不可见或没有保留空格");
    for (let box = pre; box !== el.parentElement; box = box.parentElement)
      expect(getComputedStyle(box).overflowY === "visible" || box.scrollHeight <= box.clientHeight + 1, name + "的代码被高度裁掉");
  }
}
// 逐个元素比较标签、文字、可见性、宽度和计算样式。只报告第一处差异，长文本截取差异附近的内容。
function sameAsNative(actual, expected, name) {
  const near = (value, other) => {
    const [a, b] = [value, other].map(v => JSON.stringify(v) ?? "无");
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return a.slice(Math.max(0, i - 20), i + 80);
  };
  for (const [i, want] of expected.entries()) for (const key of Object.keys(want)) {
    const got = actual[i]?.[key];
    expect(got === want[key], name + "第 " + (i + 1) + " 处 " + want.tag + " " + JSON.stringify(want.text.slice(0, 16)) + " 的 " + key +
      " 与原生不同 ｜ 原生 " + near(want[key], got) + " ｜ 本机 " + near(got, want[key]));
  }
  expect(actual.length === expected.length, name + "比原生多出元素");
}
async function checkLinks(el) {
  expect(!body(el, "异机会话").closest("a,button"), "显示旧链接不应向其他环境查询会话");
  const guide = el.querySelector('a[href="https://docs.example.com/guide"]');
  expect(guide?.textContent === "公开说明", "保留明确的网页链接");
  // 只截获菜单内容，不打开浏览器，也不使用系统剪贴板。
  let menu;
  window.desktopBridge = {
    getClientPlatform: () => "win32",
    showContextMenu: async items => { menu = items.map(item => item.id); return null; },
  };
  try {
    guide.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    await ready(() => menu, "保留链接右键菜单");
    expect(menu.includes("copy-link") && menu.includes("open-external"), "链接应能复制和打开");
    expect(!menu.some(id => id.endsWith("-thread")), "补充消息不能修改会话关联");
  } finally { delete window.desktopBridge; }
}
async function verifyFormats() {
  const { ask, weekly, assets, archive } = await (await fetch("/formats.json")).json();
  formats = [...history.slice(0, 2), row("user-5", "user", ask), row(providerId + 5, "assistant", weekly)];
  await mount();
  await ready(() => text().includes("第 1 轮完成"), "原生格式页");
  await nextFrame();
  await sync();
  await ready(() => !bar() && entries().length > 0, "补全格式样例");
  const question = el => { const words = body(el, "请用一页汇总", "异常读数"); return [bubble(words), ...look(words)]; };
  const reply = el => look(body(el, "样本对照周报", "下周继续核对第二组"));
  const runnable = el => Boolean(el.querySelector('[aria-label="Run in terminal"]'));
  // 离开视口的行会卸载。沿对话向下逐条当场取样，最后再统一比较。
  let el = await local("user", "请用一页汇总");
  expect(el.textContent.includes("Codex 本地"), "补充段落应标明来源");
  const localAsk = question(el);
  el = await local("assistant", "样本对照周报");
  const localReply = reply(el);
  intact(el, weekly, "本机周报");
  expect(!runnable(el), "补充记录里的命令不能直接运行");
  await local("user", "请用一页汇总");
  await capture();
  el = await local("assistant", "素材核对记录");
  intact(el, assets, "本机素材记录");
  await checkLinks(el);
  expect(["现场照片", "待补拍", "公开说明", "失效链接", "素材核对完毕"].every(words => el.innerText.includes(words)), "去掉外部资源后仍应保留文字");
  el = await local("assistant", "完整采样记录");
  intact(el, archive, "本机长记录");
  expect(shown(body(el, "以上 56 条均已核对")), "长记录应直接显示到最后一段");
  const nativeAsk = question(await native("user-5"));
  el = await native(providerId + 5);
  const nativeReply = reply(el);
  // 先确认对照本身有效，避免两边都显示源码时误判为一致。
  expect(runnable(el), "原生对照应有可运行的命令");
  expect([...nativeAsk, ...nativeReply].every(node => node.shown), "原生对照没有完整显示");
  for (const tag of tags.split(",")) expect(nativeReply.some(node => node.tag === tag), "原生对照缺少 " + tag);
  expect(/本周进展\n+重点/.test(nativeAsk[1].text), "原生提问应保留换行");
  sameAsNative(localAsk, nativeAsk, "本机提问");
  sameAsNative(localReply, nativeReply, "本机周报");
  document.title = "passed";
}
async function verifyRecovery() {
  // 读取上一个窗口留下的启用标记。当前窗口和后端都没有先前的内存快照。
  await mount(true);
  const restored = () => entries().length === 5 && text().includes("恢复后的完整答复");
  await ready(restored, "自动恢复上次对话");
  const expected = ["第 1 轮完成","中断后已继续","昨天的实验","恢复后的完整答复","第 4 轮完成"];
  const positions = expected.map(value => text().indexOf(value));
  expect(positions.every((p,i) => p >= 0 && (!i || p > positions[i-1])), "接续记录位置");
  expect(!bar() && !text().includes("未结束的提问") && !text().includes("边界未确认的回复"), "只展示已确认的前段");
  await sync();
  expect(restored() && toasts.at(-1).includes("后续暂未显示"), "部分同步有明确提示");
  const real = window.fetch;
  window.fetch = async () => new Response(null, {status:404});
  await sync();
  await nextFrame();
  expect(restored() && toasts.at(-1).includes("未连接到同步工具"), "临时断线保留当前已显示的记录");
  window.fetch = async url => String(url).endsWith("/history")
    ? Response.json({error:"no-binding"}, {status:409}) : real(url);
  await sync();
  await ready(() => !entries().length, "绑定失效立即清除旧快照");
  window.fetch = real;
  await sync();
  await ready(restored, "重新核对后恢复且无重复");
  document.title = "passed";
}
const mode = new URLSearchParams(location.search);
void (mode.has("formats") ? verifyFormats() : mode.has("recovery") ? verifyRecovery() : verify())
  .catch(e => { console.error(String(e?.stack ?? e).slice(0, 900)); document.title = "failed"; });
