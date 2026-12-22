// 由 run-ui.mjs 只在临时构建中引入。使用上游的消息组件、主题和虚拟列表。
import "./src/i18n/initializeI18n";
import "./src/index.css";
import "@fontsource-variable/inter";
import { createRoot } from "react-dom/client";
import { createRef, useState } from "react";
import { setLocale, GTProvider } from "gt-react";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { MessagesTimeline } from "./src/components/chat/MessagesTimeline";
import { joinLocalRows } from "./src/components/chat/LocalHistory";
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
const listRef = createRef();
const noop = () => undefined;
let update;
function Fixture() {
  const [mode, change] = useState("normal");
  update = change;
  const active = mode === "switch" ? "unrelated" : threadId;
  const rows = mode === "switch" ? [row("other", "user", "另一份独立实验")] :
    mode === "page" ? history.slice(2) : history;
  return <div className="flex h-screen min-h-0 flex-col bg-background text-foreground">
    <MessagesTimeline
      listRef={listRef} localHistoryRef={{ environmentId, threadId: active }}
      isWorking={mode === "busy"} latestRun={null} turnDiffSummaries={[]} runs={[]}
      routeThreadKey={environmentId + ":" + active}
      onOpenThread={noop} onForkFromRun={noop} supportsConversationRollback={false}
      onRevertToTurnCount={noop} isRevertingCheckpoint={false} onImageExpand={noop}
      activeThreadEnvironmentId={environmentId} resolvedTheme="light" timestampFormat="locale"
      anchorMessageId={null} onAnchorReady={noop} onAnchorSizeChanged={noop}
      contentInsetEndAdjustment={0} emptyPlaceholderInset={0} liveFollowEnabled={true}
      onIsAtEndChange={noop} timelineEntries={rows} />
  </div>;
}

const app = document.querySelector("#root");
const text = () => app.textContent;
const entries = () => Array.from(document.querySelectorAll("[data-local-role]"));
const bar = () => document.querySelector("[data-local-history-bar]");
const action = label => [...app.querySelectorAll("button")].find(b => b.textContent === label);
function expect(ok, why) { if (!ok) throw new Error(why); }
async function ready(predicate, name) {
  const deadline = performance.now() + 9000;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error("等待超时 " + name + " ｜ " + text().slice(0, 210));
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}
const nextFrame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const finished = () => bar()?.textContent?.includes("本机补充 2 轮") && entries().length === 6;
const initial = async () => {
  await ready(finished, "补全原消息列表");
  await nextFrame();
  const positions = ["第 1 轮完成", "已中断", "第二组", "从桌面继续", "黄色便签", "第 4 轮完成"].map(x => text().indexOf(x));
  expect(positions.every((n, i) => n >= 0 && (!i || n > positions[i-1])), "新旧条目的顺序");
  expect(entries().map(e => e.dataset.localRole).join() === "user,assistant,user,assistant,user,assistant", "消息角色");
  expect(!entries().some(e => e.querySelector("img,svg,script,a,input,form")), "外部原文必须惰性展示");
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
  await setLocale("en");
  const router = createRouter({ routeTree: createRootRoute({ component: Fixture }),
    history: createMemoryHistory({ initialEntries: ["/"] }), disableGlobalCatchBoundary: true });
  await router.load();
  createRoot(app).render(<GTProvider><RouterProvider router={router}/></GTProvider>);
  await initial();
  document.title = "capture";
  await ready(() => document.title === "captured", "独立渲染测试帧");
  action("切换说明").click();
  await ready(() => text().includes("重启智能体会话") && text().includes("回退原对话"), "切换说明");
  action("收起说明").click();
  await ready(() => !text().includes("重启智能体会话"), "收起切换说明");
  action("显示 1 条进度").click();
  await ready(() => entries().length === 7 && text().includes("正在对照两次实验"), "展开进度");
  action("收起进度").click();
  await ready(finished, "折叠进度");
  action("隐藏记录").click();
  await ready(() => !entries().length && text().includes("第 4 轮完成"), "隐藏");
  action("显示记录").click();
  await initial();
  // Chromium 不保证把自定义协议放进 Resource Timing，计数已完成的真实 HTTP 调用。
  const original = window.fetch;
  let completed = 0;
  window.fetch = async (...args) => {
    const res = await original(...args);
    if (String(args[0]).endsWith("/history") && res.ok) completed++;
    return res;
  };
  action("刷新").click();
  await ready(() => completed > 0 && action("刷新") && finished(), "手动刷新");
  window.dispatchEvent(new Event("focus"));
  await ready(() => completed > 1 && action("刷新") && finished(), "返回窗口时刷新");
  window.fetch = original;
  await initial();
  update("switch");
  await ready(() => !bar() && !entries().length && text().includes("另一份独立实验"), "切换对话");
  update("page");
  await ready(() => bar()?.textContent.includes("向上查看") && entries().length === 0, "分页缺口");
  update("normal");
  await initial();
  update("busy");
  await ready(() => !bar() && !entries().length, "生成期间");
  update("normal");
  await initial();
  document.title = "passed";
}
void verify().catch(e => { console.error(String(e?.stack ?? e).slice(0, 900)); document.title = "failed"; });
