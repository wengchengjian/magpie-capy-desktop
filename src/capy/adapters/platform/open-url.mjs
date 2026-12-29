import { spawn } from "node:child_process";
import { mkdtempSync, rm } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpConnection, findBrowser } from "../capy/browser-login.mjs";
import { CAPY_FAPI, threadUrl } from "../capy/endpoints.mjs";

const SAFE_JAM_ID = /^[A-Za-z0-9_-]+$/u;
const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_TRACKED_JAMS = 64;

function launchBrowser(spawnImpl, logger, onExit) {
  const exe = findBrowser();
  if (!exe)
    throw new Error("没有找到 Chromium 浏览器，请设置 MAGPIE_CAPY_BROWSER");
  const profile = mkdtempSync(join(tmpdir(), "magpie-capy-threads-"));
  const cleanup = () => rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }, (error) => {
    if (error) logger?.warn?.("清理后台浏览器临时目录失败", { code: error.code });
  });
  let child;
  try {
    child = spawnImpl(exe, [
      "--headless=new", "--mute-audio", "--disable-notifications", "--disable-extensions",
      "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
      "--remote-debugging-pipe", "--user-data-dir=" + profile, "about:blank",
    ], { windowsHide: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    if (!child.stdio?.[3] || !child.stdio[4]) {
      // Bun 在启动失败时先返回空管道，随后才发出 error。
      child.once("error", () => {});
      child.kill();
      throw new Error("无法建立 Chromium 调试管道，请检查 MAGPIE_CAPY_BROWSER");
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  // Chromium 用 fd 3/4 收发以 NUL 分隔的 CDP 消息，无需监听本机端口。
  const input = child.stdio[3];
  const output = child.stdio[4];
  let killTimer;
  const cdp = new CdpConnection((data) => input.write(data + "\0"), () => {
    if (killTimer || cdp.error) return;
    child.ref?.();
    killTimer = setTimeout(() => child.kill(), 2000);
    void cdp.send("Browser.close").catch(() => child.kill());
  });
  const finish = (error) => {
    if (cdp.error) return;
    clearTimeout(killTimer);
    process.off("beforeExit", cdp.close);
    cdp.onClose(error);
    onExit();
    cleanup();
  };
  child.once("exit", () => finish());
  child.once("error", finish);
  input.on("error", () => child.kill());
  output.on("error", () => child.kill());
  let buffer = "";
  output.setEncoding("utf8").on("data", (chunk) => {
    const frames = (buffer + chunk).split("\0");
    buffer = frames.pop();
    for (const frame of frames) cdp.onMessage(frame);
  });
  child.unref();
  input.unref?.();
  output.unref?.();
  process.once("beforeExit", cdp.close);
  return {
    close: cdp.close,
    send(method, params) {
      // 只限制管道命令的响应时间，网页加载和 SSE 等待各自计时。
      const timer = setTimeout(() => child.kill(), 15_000);
      timer.unref?.();
      return cdp.send(method, params).finally(() => clearTimeout(timer));
    },
  };
}

export function createThreadOpener({ isEnabled, clock, logger, spawnImpl = spawn, cooldownMs = DEFAULT_COOLDOWN_MS } = {}) {
  let browser;
  let disposed = false;
  const pages = new Map();
  const reset = () => {
    browser = undefined;
    for (const page of pages.values()) page.close();
  };
  const open = ({ jamId, url, account = "", signal, timeoutMs = cooldownMs } = {}, clientJwt) => {
    if (disposed || signal?.aborted || !isEnabled?.() || !jamId || !SAFE_JAM_ID.test(jamId))
      return false;
    const official = url === threadUrl(jamId);
    if (!official && !/^http:\/\/127\.0\.0\.1:\d+\/thread\/[A-Za-z0-9_-]+$/u.test(url))
      return false;
    const key = account + ":" + jamId;
    const now = clock?.now?.() ?? Date.now();
    const previous = pages.get(key);
    if (previous && now - previous.at < cooldownMs)
      return false;
    const warn = (error) => logger?.warn?.("后台打开 Capy 线程页失败", { jamId, message: error.message });
    try {
      browser ??= launchBrowser(spawnImpl, logger, reset);
    } catch (error) {
      warn(error);
      return false;
    }
    previous?.close();
    if (pages.size >= MAX_TRACKED_JAMS)
      pages.values().next().value.close();
    const cdp = browser;
    let browserContextId;
    const close = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", close);
      if (pages.get(key) === page) pages.delete(key);
      if (browserContextId && browser === cdp) {
        void cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(warn);
        browserContextId = undefined;
      }
    };
    const timer = setTimeout(close, timeoutMs);
    timer.unref?.();
    const page = { at: now, close };
    pages.set(key, page);
    signal?.addEventListener("abort", close, { once: true });
    // 同步返回，让 SSE 保活和取消从启动浏览器的第一刻就能生效。
    async function navigate() {
      const context = await cdp.send("Target.createBrowserContext", { disposeOnDetach: true });
      browserContextId = context.browserContextId;
      if (!browserContextId) throw new Error("无法创建独立的浏览器上下文");
      if (pages.get(key) !== page) return close();
      if (official && clientJwt) {
        await cdp.send("Storage.setCookies", {
          browserContextId,
          cookies: [{ name: "__client", value: clientJwt, url: CAPY_FAPI, secure: true, httpOnly: true }],
        });
      }
      if (pages.get(key) !== page) return;
      await cdp.send("Target.createTarget", { browserContextId, url });
      if (pages.get(key) === page) logger?.event?.("ads_thread_opened", { jamId, url });
    }
    void navigate().catch((error) => {
      close();
      warn(error);
    });
    return true;
  };
  open.dispose = () => {
    disposed = true;
    browser?.close();
    reset();
  };
  return open;
}
