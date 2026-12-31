import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CapyError } from "../../domain/errors.mjs";
import { readCapyInstall } from "./local-login.mjs";
import { UA } from "./client-version.mjs";
import { CAPY_SIGN_IN_URL } from "./endpoints.mjs";
const POLL_MS = 500;
const DEFAULT_TIMEOUT_MS = 5 * 60000;
const WIN_BROWSERS = [
  ["Google", "Chrome", "Application", "chrome.exe"],
  ["Microsoft", "Edge", "Application", "msedge.exe"],
  ["Chromium", "Application", "chrome.exe"],
  ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]
];
function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
export function findBrowser({ platform = process.platform, env = process.env, exists = isExecutable } = {}) {
  const explicit = String(env.MAGPIE_CAPY_BROWSER ?? "").trim().replace(/^"|"$/gu, "");
  if (explicit && exists(explicit))
    return explicit;
  const candidates = [];
  if (platform === "win32") {
    const roots = [
      env.PROGRAMFILES || env.ProgramFiles,
      env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"],
      env.LOCALAPPDATA
    ].filter(root => root && path.win32.isAbsolute(root));
    for (const root of roots) {
      for (const parts of WIN_BROWSERS)
        candidates.push(path.win32.join(root, ...parts));
    }
  } else if (platform === "darwin") {
    for (const root of ["/Applications", path.posix.join(env.HOME || os.homedir(), "Applications")]) {
      for (const name of ["Google Chrome", "Microsoft Edge", "Chromium", "Brave Browser"])
        candidates.push(path.posix.join(root, name + ".app", "Contents", "MacOS", name));
    }
  } else {
    const pathDirs = (env.PATH || "/usr/local/bin:/usr/bin:/bin:/snap/bin").split(":").filter(path.posix.isAbsolute);
    for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable", "brave-browser", "brave"]) {
      for (const dir of pathDirs)
        candidates.push(path.posix.join(dir, name));
    }
  }
  return candidates.find(exists) ?? "";
}

export class CdpConnection {
  nextId = 1;
  pending = new Map;
  constructor(write, close) {
    this.write = write;
    this.close = close;
  }
  onClose(error = new Error("CDP 连接已关闭")) {
    this.error = error;
    for (const item of this.pending.values())
      item.reject(error);
    this.pending.clear();
  }
  send(method, params = {}) {
    if (this.error)
      return Promise.reject(this.error);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.write(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
  onMessage(data) {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof message.id !== "number")
      return;
    const item = this.pending.get(message.id);
    if (!item)
      return;
    this.pending.delete(message.id);
    if (message.error)
      item.reject(new Error(message.error.message || "CDP error"));
    else
      item.resolve(message.result);
  }
}
async function cdpJson(port, route) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, { headers: { "user-agent": UA } });
  if (!response.ok)
    return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}
async function waitPort(port, signal, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const info = await cdpJson(port, "/json/version").catch(() => null);
    if (info && typeof info === "object")
      return true;
    await sleep(150, signal);
  }
  return false;
}
export function isCapyPageUrl(raw) {
  const text = String(raw ?? "").trim();
  if (!text)
    return false;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:")
      return false;
    const host = url.hostname.toLowerCase();
    return host === "capy.ai" || host === "clerk.capy.ai" || host.endsWith(".capy.ai");
  } catch {
    return false;
  }
}
async function connectPage(port, signal, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const list = await cdpJson(port, "/json/list").catch(() => null);
    if (Array.isArray(list)) {
      const page = list.find((item) => {
        if (!item || typeof item !== "object")
          return false;
        const record = item;
        return record.type === "page" && typeof record.webSocketDebuggerUrl === "string" && isCapyPageUrl(record.url);
      });
      if (page && typeof page.webSocketDebuggerUrl === "string") {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await waitOpen(ws, signal);
        const cdp = new CdpConnection((data) => ws.send(data), () => ws.close());
        ws.addEventListener("message", (event) => cdp.onMessage(event.data));
        ws.addEventListener("close", () => cdp.onClose());
        return cdp;
      }
    }
    await sleep(200, signal);
  }
  throw new CapyError("upstream_unavailable", "连不上浏览器调试端口，请确认浏览器没有禁用调试");
}
function waitOpen(ws, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      try {
        ws.close();
      } catch {}
      reject(abortError());
    };
    if (signal.aborted)
      return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    ws.addEventListener("open", () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, { once: true });
    ws.addEventListener("error", () => {
      signal.removeEventListener("abort", onAbort);
      reject(new CapyError("upstream_unavailable", "浏览器 CDP WebSocket 连接失败"));
    }, { once: true });
  });
}
async function evaluate(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  const record = result;
  return record?.result?.value ?? null;
}
const CLERK_STATE = `(() => {
  try {
    const clerk = window.Clerk;
    if (!clerk || !clerk.session || !clerk.user) return null;
    const sessionId = typeof clerk.session.id === "string" ? clerk.session.id : "";
    const userId = typeof clerk.user.id === "string" ? clerk.user.id : "";
    if (!sessionId || !userId) return null;
    return JSON.stringify({ sessionId, userId });
  } catch { return null; }
})()`;
const SELECTED_ORG = `(() => {
  try {
    return localStorage.getItem("capy-web:selected-org")
      || localStorage.getItem("capy-web:last-selected-org")
      || "";
  } catch { return ""; }
})()`;
export function isCapyCookieDomain(raw) {
  const domain = String(raw ?? "").trim().toLowerCase().replace(/^\./u, "");
  if (!domain)
    return false;
  return domain === "capy.ai" || domain === "clerk.capy.ai" || domain.endsWith(".capy.ai");
}
async function readCookie(cdp) {
  for (const method of ["Network.getAllCookies", "Storage.getCookies"]) {
    let result;
    try {
      result = await cdp.send(method);
    } catch {
      continue;
    }
    const record = result;
    const cookies = Array.isArray(record?.cookies) ? record.cookies : [];
    for (const cookie of cookies) {
      if (!cookie || typeof cookie !== "object")
        continue;
      const value = cookie;
      if (value.name !== "__client" || typeof value.value !== "string")
        continue;
      if (!isCapyCookieDomain(value.domain))
        continue;
      return value.value;
    }
  }
  return "";
}
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => port ? resolve(port) : reject(new Error("no free port")));
    });
  });
}
function launchArgs(port, profile) {
  return [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    CAPY_SIGN_IN_URL
  ];
}
function browserExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}
async function waitDevToolsFile(profile, signal, timeoutMs) {
  const file = path.join(profile, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    if (fs.existsSync(file)) {
      const port = Number(fs.readFileSync(file, "utf8").split(/\r?\n/u)[0]?.trim() ?? 0);
      if (Number.isInteger(port) && port > 0)
        return port;
    }
    await sleep(150, signal);
  }
  return 0;
}
async function chromiumLogin(options = {}) {
  const exe = options.browser || findBrowser();
  if (!exe) {
    throw new CapyError("invalid_request", "没有找到 Chromium 浏览器（Chrome / Edge / Chromium / Brave）。请安装，或设置 MAGPIE_CAPY_BROWSER");
  }
  const signal = options.signal ?? new AbortController().signal;
  const timeoutMs = Math.max(1e4, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-capy-desktop-"));
  let child = null;
  try {
    let port = 0;
    for (let attempt = 0;attempt < 3 && !port; attempt += 1) {
      const tryPort = attempt === 0 ? 0 : await freePort();
      try {
        child = spawn(exe, launchArgs(tryPort, profile), { stdio: "ignore", windowsHide: false });
        await once(child, "spawn");
      } catch (cause) {
        throw new CapyError("invalid_request", "无法启动浏览器，请检查 MAGPIE_CAPY_BROWSER 指向的文件和执行权限", { cause });
      }
      if (tryPort === 0) {
        port = await waitDevToolsFile(profile, signal, 15000);
        if (!port) {
          try {
            child.kill("SIGTERM");
          } catch {}
          child = null;
        }
      } else if (await waitPort(tryPort, signal, 15000)) {
        port = tryPort;
      } else {
        try {
          child.kill("SIGTERM");
        } catch {}
        child = null;
      }
    }
    if (!port)
      throw new CapyError("upstream_unavailable", "浏览器没有打开调试端口");
    const deadline = Date.now() + timeoutMs;
    let sawClerk = false;
    let sawCookieProblem = false;
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      if (child && browserExited(child)) {
        throw new CapyError("sign_in_required", "Capy 登录浏览器已关闭，请重新发起登录");
      }
      let cdp = null;
      try {
        cdp = await connectPage(port, signal, 5000);
        const stateRaw = await evaluate(cdp, CLERK_STATE);
        if (stateRaw) {
          sawClerk = true;
          let state = null;
          try {
            state = JSON.parse(stateRaw);
          } catch {}
          const clientJwt = await readCookie(cdp);
          if (!clientJwt) {
            sawCookieProblem = true;
          } else if (state?.sessionId && state.userId) {
            const orgId = await evaluate(cdp, SELECTED_ORG).catch(() => "");
            const credential = {
              clientJwt,
              sessionId: state.sessionId,
              userId: state.userId,
              ...orgId ? { orgId: String(orgId) } : {},
              source: "browser"
            };
            return credential;
          }
        }
      } catch (error) {
        if (signal.aborted)
          throw abortError();
        if (error instanceof CapyError && error.kind === "sign_in_required")
          throw error;
      } finally {
        cdp?.close();
      }
      await sleep(POLL_MS, signal);
    }
    if (sawClerk || sawCookieProblem) {
      throw new CapyError("sign_in_required", "已在 Capy 登录，但读不到 __client Cookie。请让浏览器停留在 capy.ai 页面后重试");
    }
    throw new CapyError("upstream_timeout", "等待 Capy 浏览器登录超时，请重试");
  } finally {
    try {
      child?.kill("SIGTERM");
    } catch {}
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch (error) {
      options.logger?.warn("browser profile cleanup failed", {
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
}

export class CapyLoginSources {
  logger;
  constructor(logger) {
    this.logger = logger;
  }
  async local() {
    return readCapyInstall();
  }
  async browser(signal) {
    return chromiumLogin({
      ...signal ? { signal } : {},
      ...this.logger ? { logger: this.logger } : {}
    });
  }
}
function abortError() {
  return new DOMException("Aborted", "AbortError");
}
function throwIfAborted(signal) {
  if (signal.aborted)
    throw abortError();
}
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted)
      return reject(abortError());
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
