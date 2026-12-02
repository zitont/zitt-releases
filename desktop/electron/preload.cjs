// 预加载: 通过 contextBridge 暴露最小、只读的平台标记供前端识别桌面壳。
// 不暴露任何 Node/fs 能力, 保持 sandbox + contextIsolation 的安全边界。
const { contextBridge, ipcRenderer } = require("electron");

// 主进程用 additionalArguments 传值(sandbox 下预加载读不到完整 process.env / fs)。
const arg = (name) => {
  const a = process.argv.find((x) => x.startsWith(name + "="));
  return a ? a.slice(name.length + 1) : "";
};
const apiBase = arg("--zitt-api-base");
// 当前真正被加载的那份 UI 的版本与来源，主进程按 resolveUiDir() 传进来。
// 老主进程不带这两个参数 → 空串，渲染端整行不显示（不能把 undefined 拼进界面）。
const uiVersion = arg("--zitt-ui-version");
const uiSource = arg("--zitt-ui-source");

contextBridge.exposeInMainWorld("__ZITT_SHELL__", {
  type: "electron",
  platform: process.platform,
  // 打包/启动时按 ZITT_ADMIN_URL 注入的默认基址。渲染端只用它做"用户还没填过"时的预填，
  // 用户填过的值(存 localStorage)优先——见 src/lib/shell.ts。
  defaultApiBase: apiBase,
  uiVersion,
  uiSource,
});

// 渲染端读取以决定 /api 打到哪(见 src/api/client.ts 的 resolveBase)：
// 桌面壳本地加载 UI，但要连远程控制面。
contextBridge.exposeInMainWorld("__ZITT_API_BASE__", apiBase);

// UI 热更新的进度通道：只有"订阅事件"和"重启/稍后"两个动作，
// 不接受渲染端传入任何路径/URL，维持 sandbox + contextIsolation 的边界。
contextBridge.exposeInMainWorld("__ZITT_UPDATE__", {
  on: (cb) => {
    if (typeof cb !== "function") return () => {};
    const h = (_e, st) => cb(st);
    ipcRenderer.on("zitt-ui-update", h);
    return () => ipcRenderer.removeListener("zitt-ui-update", h);
  },
  // 动作走白名单：这是渲染端唯一能反向驱动主进程的口，未列出的（包括被注入进来的
  // 奇怪字符串）一律降级成无害的 defer。check = 手动查一次更新。
  control: (action) => {
    const a = action === "now" || action === "check" ? action : "defer";
    ipcRenderer.send("zitt-ui-update:control", a);
  },
});
