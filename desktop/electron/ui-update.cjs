// 桌面壳的 UI 热更新（无第三方依赖，只用 Node 内置）。
//
// 机制：启动后后台取 manifest → 比对版本 → 下载 tar.gz → 校验 sha256 → 解到
// userData/ui/<版本>/ → 记为 pending；下次启动优先加载 pending，等渲染进程
// 真正常加载完才转正(applied)，加载失败则标坏并回退旧版。
// 也就是说：一次更新要"再起一次"才落地，这是故意的——坏掉的包不会把应用变成白屏砖。
// 这一次现在由壳自己按：每一步经 onProgress 推给主进程画进度(见 main.cjs)，
// 暂存完起 5 秒倒计时后自动 relaunch；用户点"稍后"就留到下次自然启动。
"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const { spawnSync } = require("node:child_process");

const DEFAULT_MANIFEST =
  "https://github.com/zitont/zitt-releases/releases/latest/download/ui-manifest.json";
// 下载源锁在 GitHub 自己那两块域内，且**每一跳都重查**：manifest 被换也带不出域外。
// 刻意不写死主机名清单——GitHub 换过 release 资产主机（objects.* → release-assets.*），
// 写死的清单会在某一天静默失效，而失效的表现是"从来不提示更新"，没人会发现。
// 后缀匹配必须带那个点：只写 endsWith(d) 会放过 evil-github.com。
const ALLOWED_DOMAINS = ["github.com", "githubusercontent.com"];
function hostAllowed(host) {
  const h = String(host || "").toLowerCase();
  return ALLOWED_DOMAINS.some((d) => h === d || h.endsWith("." + d));
}
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre = ""] = String(v).replace(/^v/, "").split("-", 2);
    return { nums: core.split(".").map((n) => parseInt(n, 10) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((x.nums[i] || 0) !== (y.nums[i] || 0)) return (x.nums[i] || 0) - (y.nums[i] || 0);
  }
  // 同主版本时：无预发布标签 > 有标签（0.1.0 > 0.1.0-rc1）
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

const MAX_HOPS = 5;
const MAX_BYTES = 64 * 1024 * 1024;
const PROGRESS_GRAIN = 32768;

// createFetcher 把"能不能取、跟几跳、最多取多少"这套守卫和传输层解耦。
// 传输函数契约：get(url, {timeoutMs, onProgress}) → {status, location?, body?}
// 守卫必须在**每一跳**重跑：Electron 的 net.fetch 会自己跟重定向，直接把栈换过去
// 等于把"下载来源白名单"弄丢——所以 net 版强制 redirect:'manual'，跳数交回这里。
function createFetcher(get) {
  return function fetchBuffer(url, { timeoutMs = 10000, onProgress } = {}) {
    const step = (u, hops) => {
      const parsed = new URL(u);
      if (parsed.protocol !== "https:" || !hostAllowed(parsed.hostname)) {
        return Promise.reject(new Error("非白名单主机: " + parsed.hostname));
      }
      return Promise.resolve(get(u, { timeoutMs, onProgress })).then((res) => {
        const status = res && res.status;
        if (status >= 300 && status < 400) {
          if (!res.location) return Promise.reject(new Error("HTTP " + status));
          if (hops <= 0) return Promise.reject(new Error("重定向次数过多"));
          return step(new URL(res.location, u).toString(), hops - 1);
        }
        if (status !== 200) return Promise.reject(new Error("HTTP " + status));
        const body = res.body;
        if (!body || body.length > MAX_BYTES) return Promise.reject(new Error("响应过大或为空"));
        return body;
      });
    };
    return Promise.resolve().then(() => step(url, MAX_HOPS));
  };
}

function nodeGet(url, { timeoutMs = 10000, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (e) => { if (!settled) { settled = true; reject(e); } };
    const req = https.get(
      url,
      { headers: { "user-agent": "zitt-admin-shell", accept: "*/*" } },
      (res) => {
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400) {
          res.resume();
          settled = true;
          resolve({ status: code, location: res.headers.location });
          return;
        }
        if (code !== 200) {
          res.resume();
          settled = true;
          resolve({ status: code });
          return;
        }
        const total = Number(res.headers["content-length"]) || 0;
        const chunks = [];
        let size = 0;
        let reported = 0;
        res.on("data", (c) => {
          size += c.length;
          // 字节进度只在"跨过一个粒度"或"收完"时报，免得几十 KB 的包刷出上百个事件。
          if (onProgress && (size === total || size - reported >= PROGRESS_GRAIN)) {
            reported = size;
            onProgress({ done: size, total });
          }
          if (size > MAX_BYTES) { req.destroy(new Error("响应过大")); return; }
          chunks.push(c);
        });
        res.on("end", () => { if (!settled) { settled = true; resolve({ status: 200, body: Buffer.concat(chunks) }); } });
      }
    );
    req.on("error", fail);
    req.setTimeout(timeoutMs, () => req.destroy(new Error("超时")));
  });
}

const defaultFetch = createFetcher(nodeGet);

// createNetFetcher 用 Electron 的 net.request：Chromium 网络栈——跟随系统代理，
// 并且用操作系统证书库验证链。Node 的 https 只认自带那份 CA，在装了 TLS 拦截代理的
// 企业内网里永远验不过，表现不是报错而是「更新从来不提示」。
// 选 net.request 而不是 net.fetch：后者会自动跟重定向（redirect:manual 下又直接报
// Redirect was cancelled，拿不到 302），逐跳复查白名单就无从落地；前者不自动跟，
// 而是发 redirect(statusCode, method, location) 事件，正好是要的落点。
// 换栈不放宽任何校验：白名单、跳数、状态码、体积上限都还在 createFetcher 里。
function createNetFetcher(net) {
  return createFetcher((url, { timeoutMs = 10000, onProgress } = {}) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; try { req.abort(); } catch { /* 已结束 */ } reject(new Error("超时")); }
      }, timeoutMs);
      const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
      const fail = (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } };
      const req = net.request({ method: "GET", url });
      req.setHeader("user-agent", "zitt-admin-shell");
      req.setHeader("accept", "*/*");
      req.on("response", (res) => {
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400) { done({ status: code, location: res.headers.location }); return; }
        if (code !== 200) { done({ status: code }); return; }
        const total = Number(res.headers["content-length"]) || 0;
        const chunks = [];
        let size = 0;
        let reported = 0;
        res.on("data", (c) => {
          const b = Buffer.from(c);
          size += b.length;
          if (onProgress && (size === total || size - reported >= PROGRESS_GRAIN)) {
            reported = size;
            onProgress({ done: size, total });
          }
          if (size > MAX_BYTES) { fail(new Error("响应过大")); return; }
          chunks.push(b);
        });
        res.on("end", () => done({ status: 200, body: Buffer.concat(chunks) }));
        if (typeof res.on === "function") res.on("error", fail);
      });
      req.on("redirect", (code, _method, location) => done({ status: code, location }));
      req.on("error", fail);
      req.on("abort", () => fail(new Error("请求中止")));
      req.end();
    }));
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const s = fs.createReadStream(file);
    s.on("data", (d) => h.update(d));
    s.on("error", reject);
    s.on("end", () => resolve(h.digest("hex")));
  });
}

// 解包前先列目录：绝对路径、.. 上跳、盘符一律拒绝（zip-slip）。
// cwd 由调用方给相对路径使用：GNU tar 会把 "C:\..." 当成 host:path 去连远程，
// 传相对路径 + cwd 是唯一在 bsdtar 和 GNU tar 上都不踩雷的写法。
function assertArchiveSafe(tarBin, archive, cwd) {
  const listed = spawnSync(tarBin, ["-tzf", archive], { encoding: "utf8", cwd });
  if (listed.status !== 0) throw new Error("无法列出归档: " + (listed.stderr || "").trim());
  for (const raw of listed.stdout.split("\n").filter(Boolean)) {
    const e = raw.replace(/^\.\//, "");
    const norm = path.posix.normalize(e);
    if (!norm || norm.startsWith("/") || norm === ".." || norm.startsWith("../") || /^[A-Za-z]:/.test(norm)) {
      throw new Error("归档含不安全路径: " + raw);
    }
  }
}

function createUiUpdater({
  userDataDir,
  bundledDir,
  currentVersion,
  manifestUrl = DEFAULT_MANIFEST,
  fetchImpl = defaultFetch,
  log = () => {},
  tarBin = process.platform === "win32" ? "tar.exe" : "tar",
  onProgress = () => {},
  now = () => new Date(),
} = {}) {
  const root = path.join(userDataDir, "ui-updates");
  const stateFile = path.join(root, "state.json");
  const staging = path.join(root, "staging");

  const readState = () => {
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return { applied: s.applied || null, pending: s.pending || null, bad: new Set(s.bad || []) };
    } catch {
      return { applied: null, pending: null, bad: new Set() };
    }
  };
  const writeState = (s) => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ ...s, bad: [...s.bad], updatedAt: now().toISOString() }, null, 2));
  };
  const dirOf = (version) => path.join(root, "ui", version);

  // 该加载哪份 UI：pending(试用) > applied(已确认) > 包内。目录残缺就逐级降级。
  const usable = (dir) => dir && fs.existsSync(path.join(dir, "index.html"));
  function resolveUiDir() {
    const s = readState();
    if (s.pending && !s.bad.has(s.pending.version) && usable(dirOf(s.pending.version))) {
      return { dir: dirOf(s.pending.version), version: s.pending.version, kind: "pending" };
    }
    if (s.applied && usable(dirOf(s.applied.version))) {
      return { dir: dirOf(s.applied.version), version: s.applied.version, kind: "applied" };
    }
    return { dir: bundledDir, version: currentVersion, kind: "bundled" };
  }

  async function checkAndUpdate() {
    const s = readState();
    const localBest = [currentVersion, s.applied && s.applied.version, s.pending && s.pending.version]
      .filter(Boolean)
      .sort(compareVersions)
      .pop();
    let man;
    try {
      const buf = await fetchImpl(manifestUrl, { timeoutMs: 10000 });
      man = JSON.parse(buf.toString("utf8"));
    } catch (e) {
      log("取 manifest 失败，本轮跳过: " + e.message);
      return { status: "unreachable", detail: String(e.message) };
    }
    if (!man || !SAFE_NAME.test(String(man.version || "")) || !SAFE_NAME.test(String(man.file || "")) ||
        !SHA256_HEX.test(String(man.sha256 || ""))) {
      log("manifest 字段不合法，忽略");
      return { status: "bad-manifest" };
    }
    const target = man.url || manifestUrl.replace(/\/[^/]*$/, "/" + man.file);
    if (s.pending && s.pending.version === man.version) return { status: "staged", version: man.version };
    if (s.applied && s.applied.version === man.version) return { status: "up-to-date", version: man.version };
    if (s.bad.has(man.version)) { log(man.version + " 之前加载失败过，不再尝试"); return { status: "skipped-bad", version: man.version }; }
    if (compareVersions(man.version, localBest) <= 0) return { status: "up-to-date", version: localBest };

    fs.mkdirSync(staging, { recursive: true });
    const archive = path.join(staging, man.file);
    // 进度事件从"确定要下载了"才开始发：六小时一次的静默检查没有活干时不该让横幅闪一下。
    onProgress({ phase: "download", version: man.version });
    try {
      const blob = await fetchImpl(target, {
        timeoutMs: 60000,
        onProgress: (p) =>
          onProgress(
            p.total
              ? { phase: "download", version: man.version, done: p.done, total: p.total }
              : { phase: "download", version: man.version, done: p.done }
          ),
      });
      fs.writeFileSync(archive, blob);
      onProgress({ phase: "verify", version: man.version });
      const got = await sha256File(archive);
      if (got !== man.sha256) {
        fs.rmSync(archive, { force: true });
        log("sha256 不匹配，丢弃（期望 " + man.sha256.slice(0, 8) + "… 实得 " + got.slice(0, 8) + "…）");
        onProgress({ phase: "failed", reason: "checksum-mismatch", version: man.version });
        return { status: "checksum-mismatch" };
      }
      const dest = dirOf(man.version);
      onProgress({ phase: "extract", version: man.version });
      fs.rmSync(dest, { recursive: true, force: true });
      fs.mkdirSync(dest, { recursive: true });
      // 一律相对路径 + cwd：见 assertArchiveSafe 上方注释里的 GNU tar 坑。
      // 且必须转成斜杠——Git Bash 的 GNU tar 不认 "ui\0.2.0" 这种反斜杠路径，
      // 会把解包结果丢到别处，表现为"解成功但找不到 index.html"。
      const rel = (p) => path.relative(root, p).split(path.sep).join("/");
      const relArchive = rel(archive);
      assertArchiveSafe(tarBin, relArchive, root);
      const x = spawnSync(tarBin, ["-xzf", relArchive, "-C", rel(dest)], {
        encoding: "utf8",
        cwd: root,
      });
      if (x.status !== 0) throw new Error("解包失败: " + (x.stderr || "").trim());
      if (!usable(dest)) throw new Error("解出来的包里没有 index.html");
      s.pending = { version: man.version, at: now().toISOString() };
      writeState(s);
      log("已暂存 " + man.version + "，下次启动试用");
      onProgress({ phase: "staged", version: man.version });
      return { status: "staged", version: man.version };
    } catch (e) {
      fs.rmSync(archive, { force: true });
      log("更新失败: " + e.message);
      // 收尾必须给事件，否则横幅会一直停在流动状态假装还在干活。
      onProgress({ phase: "failed", reason: "error", detail: String(e.message), version: man.version });
      return { status: "failed", detail: String(e.message) };
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  // 渲染进程真加载完了才转正；转正后保留上一版目录，坏包能立刻退回。
  function confirmLoaded() {
    const s = readState();
    if (!s.pending) return null;
    const v = s.pending.version;
    s.applied = { version: v, at: now().toISOString() };
    s.pending = null;
    writeState(s);
    prune(s);
    log("UI " + v + " 加载成功，已转正");
    return v;
  }

  function markBadAndRollback() {
    const s = readState();
    if (!s.pending) return null;
    const v = s.pending.version;
    if (!s.bad.has(v)) s.bad.add(v);
    s.pending = null;
    writeState(s);
    fs.rmSync(dirOf(v), { recursive: true, force: true });
    log("UI " + v + " 未能加载，已回退到 " + (s.applied ? s.applied.version : "包内版本"));
    return v;
  }

  function prune(s) {
    const keep = new Set([s.applied && s.applied.version, s.pending && s.pending.version, currentVersion]);
    const base = path.join(root, "ui");
    let names = [];
    try { names = fs.readdirSync(base); } catch { return; }
    for (const n of names) if (!keep.has(n)) fs.rmSync(path.join(base, n), { recursive: true, force: true });
  }

  return { checkAndUpdate, confirmLoaded, markBadAndRollback, resolveUiDir, readState, root };
}

module.exports = { createUiUpdater, compareVersions, defaultFetch, createFetcher, createNetFetcher, assertArchiveSafe, DEFAULT_MANIFEST, hostAllowed, ALLOWED_DOMAINS };
