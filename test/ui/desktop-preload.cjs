// 测试专用的桌面外壳。所有登录状态来自本次新建的虚构环境，文件选择、外链和系统操作均不可用。
const { contextBridge, ipcRenderer } = require("electron");
const settings = ipcRenderer.sendSync("fixture-settings");
const noop = () => () => {};
const empty = async () => null;
const ok = async () => true;
const shell = {
  isCustomFrontend: () => true, connectConfig: null, getAppBranding: () => null,
  getRelayTelemetryEnabled: () => false, getClientPlatform: () => "win32",
  getSystemLocale: () => "zh-CN", getPreferredSystemLanguages: () => ["zh-CN"],
  getPrimaryPasteEnabled: () => false, getLocalEnvironmentEnabled: () => true,
  getLocalEnvironmentBootstraps: () => [settings.target],
  getHostEnvironmentId: async () => settings.environment,
  showContextMenu: items => ipcRenderer.invoke("fixture-context-menu",
    items.map(({id,label,disabled}) => ({id,label,disabled}))),
  getLocalEnvironmentBearerToken: () => ipcRenderer.invoke("fixture-bearer"),
  getClientSettings: empty, setClientSettings: empty, getConnectionCatalog: empty, setConnectionCatalog: ok,
  getWindowZoomFactor: () => 1, getDatabaseMigrationProgress: empty, listPendingSnapShots: async () => [],
  getWindowFullscreenState: async () => false, setNotificationBadge: empty,
  onMenuAction: noop, onQuitShortcut: noop, onSystemResume: noop, onNotificationBadgeClear: noop,
  onTrackpadScrollBegin: noop, onTrackpadScrollEnd: noop, onWindowFullscreenStateChange: noop,
  onWindowZoomFactorChange: noop, onSshPasswordPrompt: noop, onSshPasswordPromptSettled: noop,
  onSnapShotEvent: noop, onUpdateState: noop, setTheme: empty, getAdvertisedEndpoints: async () => [],
  getUpdateState: async () => ({ enabled: false, status: "disabled", channel: "latest",
    currentVersion: "0.1.17", hostArch: "x64", appArch: "x64", runningUnderArm64Translation: false,
    availableVersion: null, downloadedVersion: null, releaseNotes: [], omittedReleaseCount: 0,
    downloadPercent: null, checkedAt: null, message: null, errorContext: null, canRetry: false }),
  getSnapShotState: async () => ({ enabled: false }), setSnapShotShortcutSuppressed: empty,
  toLocalBackendPath: async (p) => p, checkSystemPermission: async () => false, revealWindow: empty,
  onSnapShot: noop, onSnapShotStateChange: noop, onSnapShotShortcut: noop, onConnectionCatalogChange: noop,
  onDesktopSettingsChange: noop, onClientSettingsChange: noop, onOpenUrl: noop, onOpenPath: noop,
  getWslState: async () => ({ enabled: false, installed: false, distros: [], wslOnly: false }),
  getAutoUpdateState: empty, getServerExposureState: empty, discoverSshHosts: async () => [],
};
contextBridge.exposeInMainWorld("desktopBridge", shell);
