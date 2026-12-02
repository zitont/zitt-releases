// Electron 桌面壳主进程(CJS, 独立于被 tsconfig 覆盖的 src)。
// 管理端 UI 随包本地加载(dist/index.html)，不再从控制面服务器取页面；
// 只有 /api 请求打到远程控制面——其基址由环境变量 ZITT_ADMIN_URL 指定，
// 默认本地 http://127.0.0.1:8081。基址经 preload 注入渲染进程 window.__ZITT_API_BASE__。
// UI 本体可经 GitHub Releases 热更新，见 electron/ui-update.cjs；更新进度与自动重启见本文件下半段。
const { app, BrowserWindow, shell, Menu, ipcMain, net, Notification } = require("electron");
const path = require("path");
const { createUiUpdater, defaultFetch, createNetFetcher } = require("./ui-update.cjs");

// 归一化后端基址(去掉结尾斜杠)：渲染端拼 base + "/api/..."。
const API_BASE = (process.env.ZITT_ADMIN_URL || "http://127.0.0.1:8081").replace(/\/+$/, "");
// 清单地址可换：默认 GitHub Releases，自架或本地验证时指到自己的 fixture。
const UI_MANIFEST = process.env.ZITT_UI_MANIFEST || undefined;
// 暂存完成后到自动重启的缓冲：留一次点"稍后"的机会，免得正在填的表单被无声掐掉。
const RESTART_COUNTDOWN_SEC = 5;

let updater = null;

/* ------------------------------------------------------------------ 更新进度 */
// 主进程是唯一知道下载状态的人：事件转给渲染端画横幅，同时写窗口标题兜底——
// 壳里装的那份旧 UI 可能压根没有监听者(热更新的第一次就是这个时刻)。
let lastState = null;
let savedTitle = null;
let countdown = null; // { timer, version }
const autoRestarted = new Set(); // 每个版本号最多自动重启一次，防止重启循环

function titleOf(st) {
  switch (st.phase) {
    case "download":
      return st.total ? `界面更新中 ${Math.floor((st.done / st.total) * 100)}%` : "界面更新中…";
    case "verify": return "校验更新包…";
    case "extract": return "解包更新…";
    case "restart-countdown": return `${st.secondsLeft} 秒后重启应用`;
    case "restarting": return "正在重启…";
    default: return null; // 其余状态不占用标题
  }
}

function applyTitle(st) {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win || win.isDestroyed()) return;
  const t = titleOf(st);
  if (t) {
    if (savedTitle === null) savedTitle = win.getTitle();
    win.setTitle(t);
  } else if (savedTitle !== null) {
    win.setTitle(savedTitle);
    savedTitle = null;
  }
}

function pushState(st) {
  lastState = st;
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send("zitt-ui-update", st);
  }
  applyTitle(st);
}

function stopCountdown() {
  if (countdown) clearInterval(countdown.timer);
  countdown = null;
}

function doRestart(version) {
  stopCountdown();
  autoRestarted.add(version);
  pushState({ phase: "restarting", version });
  app.relaunch();
  app.quit();
}

function scheduleRestart(version) {
  if (autoRestarted.has(version)) {
    pushState({ phase: "deferred", version }); // 已经为它重启过，不再自动重启第二次
    return;
  }
  stopCountdown();
  let left = RESTART_COUNTDOWN_SEC;
  countdown = { version };
  pushState({ phase: "restart-countdown", version, secondsLeft: left });
  countdown.timer = setInterval(() => {
    left -= 1;
    if (left > 0) return pushState({ phase: "restart-countdown", version, secondsLeft: left });
    doRestart(version);
  }, 1000);
}

// 渲染端的两个控制动作：defer = 本会话内不再为这个版本自动重启(包已暂存，下次启动自然生效)；
// now = 立刻重启，不等倒计时走完。
// 渲染端手动"检查更新"的落点。updater 建好前是 null，此时点击静默忽略即可
// （窗口都还没起来，不存在这个时机）。
let runCheck = null;
ipcMain.on("zitt-ui-update:control", (_e, action) => {
  if (action === "check") { if (runCheck) runCheck(true); return; }
  if (action === "now" && countdown) return doRestart(countdown.version);
  if (action !== "defer" || !countdown) return;
  const v = countdown.version;
  stopCountdown();
  autoRestarted.add(v);
  pushState({ phase: "deferred", version: v });
});


function createWindow() {
  // 先定下要加载哪份 UI：版本与来源得一起交给预加载——sandbox 里读不到 fs，只能由主进程报。
  // 试用版(pending)只有渲染进程真 did-finish-load 才转正，失败即标坏回退，所以坏包最多白屏一次。
  const ui = updater
    ? updater.resolveUiDir()
    : { dir: path.join(__dirname, "..", "dist"), kind: "bundled", version: app.getVersion() };
  const win = new BrowserWindow({
    // 固定 1280×800 的界面可用区（useContentSize：标题栏另算），不可缩放/最大化/全屏。
    // 布局按这一个尺寸设计与验收；窄屏适配只服务浏览器 PWA 与移动端。
    width: 1280,
    height: 800,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: "#0c100e",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 主进程 → 预加载的通信通道：以启动参数传后端基址与当前 UI 的版本/来源
      // (sandbox 下 preload 既无完整 env 也无 fs)。
      additionalArguments: [
        "--zitt-api-base=" + API_BASE,
        "--zitt-ui-version=" + (ui.version || ""),
        "--zitt-ui-source=" + ui.kind,
      ],
    },
  });

  // 外链走系统浏览器, 阻止窗口内导航逃逸。仅放行 http(s)，
  // 避免 file://、自定义协议等被 openExternal 交给系统处理器执行。
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const p = new URL(url).protocol;
      if (p === "http:" || p === "https:") shell.openExternal(url);
    } catch {
      // 非法 URL：不打开，直接拒绝
    }
    return { action: "deny" };
  });
  // UI 全程本地加载；任何把窗口导航到 http(s) 远程地址的尝试都改交系统浏览器，
  // 保证渲染进程始终停留在本地文件(origin=null)，/api 只走 fetch(CORS) 而非页面跳转。
  win.webContents.on("will-navigate", (e, url) => {
    try {
      const p = new URL(url).protocol;
      if (p === "http:" || p === "https:") {
        e.preventDefault();
        shell.openExternal(url);
      }
    } catch {
      e.preventDefault();
    }
  });

  win.loadFile(path.join(ui.dir, "index.html"));
  let confirmed = ui.kind !== "pending";
  win.webContents.once("did-finish-load", () => {
    if (!confirmed && updater) { updater.confirmLoaded(); confirmed = true; }
    // 渲染进程刚起来时错过了事件，补发一次当前状态(横幅不能等下一轮检查)。
    if (lastState) win.webContents.send("zitt-ui-update", lastState);
  });
  const bail = () => {
    if (!confirmed && updater) { updater.markBadAndRollback(); confirmed = true; }
  };
  win.webContents.on("did-fail-load", bail);
  win.webContents.on("render-process-gone", bail);

  if (!app.isPackaged) win.webContents.openDevTools({ mode: "detach" });
}

// ------------------------------------------------------ 单实例与 userData 归属
// 开发态壳与安装版在包里同名(都叫 zitt-admin)⇒ 共用 `%APPDATA%\zitt-admin`，而单实例锁是
// **按 userData 目录**算的：开着开发态再双击安装版，后者抢不到锁就自杀——无窗口、无报错、
// 无日志，现场只看见"闪一下就没了"(2026-11-05 实测：持锁的是 web/admin 那个 electron.exe，
// 安装版连一个残留进程都不留)。给开发态另起一份 userData，两条构建的互斥域彻底分开。
// 必须在 requestSingleInstanceLock() **之前**：锁与 userData 在那一行就被解析并占住了，
// 之后再改名等于没改(两边仍抢同一把锁)。
if (!app.isPackaged) app.setName("zitt-admin-dev");

// Windows 的 toast 认 AppUserModelID：装过快捷方式时安装器会带上它(值就是
// electron-builder 的 appId)，但**直接双击 exe 或开发态 `electron .` 起时没有**，
// 通知被系统静默丢掉——"加了提示却看不见"比不加更糟，因为它会让人以为壳没响应。
// 显式设成与安装包同一个值，两条起法都落得下去。
if (process.platform === "win32") app.setAppUserModelId("cn.zitt.admin");

// 系统通知与窗口都要等 app ready，而 second-instance 可能在 ready 之前就到：两种时序都得接住。
function whenShellReady(fn) {  if (app.isReady()) fn();
  else app.whenReady().then(fn);
}

function notifyShell(title, body) {
  whenShellReady(() => {
    if (Notification.isSupported()) new Notification({ title, body }).show();
  });
}

// 单实例
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // 抢不到锁不是崩溃，但此前它一个字都不说，于是"被锁挡了"与"起来就崩"在现场无法区分。
  // 提示做在持锁那一侧(见 second-instance)：本实例马上要退出，弹窗只会留下一个挂着的进程。
  console.error("已有一个 zitt 控制台在使用同一份 userData，本实例退出（已把那个实例切到前台）。");
  app.quit();
} else {
  app.on("second-instance", () => {
    whenShellReady(() => {
      const w = BrowserWindow.getAllWindows()[0];
      if (w && !w.isDestroyed()) {
        if (w.isMinimized()) w.restore(); // 最小化时 show()+focus() 唤不回窗口，必须先 restore
        w.show();
        w.focus();
      } else {
        // 持锁者还活着但一个窗口都没有(实测过这种空挂 20 分钟的情形)：这时"聚焦既有窗口"
        // 等于什么都没发生，必须把窗口重建出来。
        createWindow();
      }
    });
    notifyShell("zitt 控制台已在运行", "已把窗口切到前台；再开一个实例不会生效。");
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    // 打包版默认开更新检查，开发态默认关（跑测试不该联网）。ZITT_UI_UPDATE=off|on 可覆盖。
    const wantUpdate = (process.env.ZITT_UI_UPDATE || (app.isPackaged ? "on" : "off")).toLowerCase() !== "off";
    if (wantUpdate) {
      updater = createUiUpdater({
        userDataDir: app.getPath("userData"),
        bundledDir: path.join(__dirname, "..", "dist"),
        currentVersion: app.getVersion(),
        manifestUrl: UI_MANIFEST,
        // 传输层优先用 Electron 的 net.fetch：Chromium 栈跟随系统代理、并用操作系统
        // 证书库验证链。Node 的 https 只认自带 CA，在装了 TLS 拦截代理的内网里永远
        // 验不过——表现不是报错，是"更新从来不提示"。拿不到 net 时退回 Node 实现；
        // 白名单/跳数/体积这套守卫在 createFetcher 里两边共用，换栈不放宽校验。
        fetchImpl: net && typeof net.request === "function" ? createNetFetcher(net) : defaultFetch,
        log: (m) => console.log("[ui-update]", m),
        onProgress: (st) => {
          pushState(st);
          if (st.phase === "staged") scheduleRestart(st.version);
        },
      });
      // 检查失败以前只是 console 一行，界面上与"已是最新"完全无法区分——更新器
      // 曾经因为信任锚与白名单静默失效很久就是这么来的。定时检查要连失两次才提示
      // （一次抖动不该骚扰人），手动检查则无论如何都给结果。
      let fails = 0;
      const report = (detail) => {
        fails += 1;
        if (fails >= 2 || detail.manual) pushState({ phase: "check-failed", detail: detail.reason });
      };
      const tick = (manual) => {
        Promise.resolve()
          .then(() => updater.checkAndUpdate())
          .then((r) => {
            if (r && (r.status === "unreachable" || r.status === "bad-manifest")) {
              report({ manual, reason: r.detail || "清单不合法" });
            } else {
              fails = 0;
              // 把"这是人问出来的"与清单版本号一起带上：渲染端只对问出来的一句回执
              // (见 bannerView 的 checked 分支)，而回执里要说得出是哪一版。
              pushState({ phase: "checked", manual, version: (r && r.version) || "" });
            }
          })
          .catch((e) => report({ manual, reason: String((e && e.message) || e) }));
      };
      runCheck = () => tick(true);
      setTimeout(() => tick(false), 3000);
      setInterval(() => tick(false), 6 * 3600 * 1000).unref?.();
    }
    createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
