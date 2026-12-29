import { CapyError, isAdsGateMatch, mapUpstream } from "../../domain/errors.mjs";
import { CAPY_APP_ORIGIN, CAPY_REALTIME } from "./endpoints.mjs";
import { UA } from "./client-version.mjs";

const UTF8_DECODER = new TextDecoder();

const JAM_ONLY_TABLES = ["ledger", "machine", "machine_backing", "mobile_session"];
const CONNECT_TIMEOUT_MS = 5000;
const PING_INTERVAL_MS = 15000;
const PONG_TIMEOUT_MS = 10000;
const SETTLE_MS = 1500;
const DEFAULT_NATIVE_TOOL_SETTLE_MS = 90000;
const AUTH_RENEW_FALLBACK_MS = 45000;
const DEFAULT_MAX_MISSED_PONGS = 2;
const UNAVAILABLE_BACKOFF_MS = 60000;
export const DEFAULT_REALTIME_IDLE_MS = 90000;

export class RealtimeUnavailableError extends Error {
  constructor(message, options = {}) {
    super(message, { cause: options.cause });
    this.name = "RealtimeUnavailableError";
    this.code = options.code ?? "realtime_unavailable";
  }
}

function jwtExpMs(token) {
  const parts = String(token ?? "").split(".");
  if (parts.length < 2)
    return 0;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const exp = Number(payload?.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function mapProviderError(event) {
  const code = typeof event.code === "string" ? event.code : "";
  const message = typeof event.message === "string" && event.message.trim()
    ? event.message.trim()
    : "Capy 实时流返回错误";
  const status = Number(event.status);
  const body = { _tag: code, code, message };
  let mapped;
  if (Number.isFinite(status) && status >= 400 && status <= 599)
    mapped = mapUpstream(status, body, message);
  else if (/rate/iu.test(code))
    mapped = mapUpstream(429, body, message);
  else if (/auth|unauthor/iu.test(code))
    mapped = mapUpstream(401, body, message);
  else if (/forbidden/iu.test(code))
    mapped = mapUpstream(403, body, message);
  else if (isAdsGateMatch(code, message))
    mapped = new CapyError("upstream_error", message, { status: 403, detail: code || "ads_required" });
  else if (/quota|credit/iu.test(code))
    mapped = mapUpstream(402, body, message);
  else if (/model/iu.test(code))
    mapped = mapUpstream(404, body, message);
  else
    mapped = new CapyError("upstream_error", message, { status: 502, detail: code });
  if (event.retryable === true && !mapped.retryable)
    return new CapyError(mapped.kind, mapped.message, { status: mapped.status, retryable: true, detail: mapped.detail });
  return mapped;
}

function decodeMessage(data) {
  if (typeof data === "string")
    return data;
  if (data instanceof ArrayBuffer)
    return UTF8_DECODER.decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data))
    return UTF8_DECODER.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  return "";
}

function messageUserInput(value) {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value;
  if (typeof value !== "string" || !value.trim())
    return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function partialStringField(raw, key) {
  return partialStringFields(raw)[key];
}

function partialStringFields(raw) {
  const text = String(raw ?? "").trimStart();
  const fields = {};
  if (!text.startsWith("{"))
    return fields;
  let pos = 1;
  const skipWs = () => {
    while (pos < text.length && /\s/u.test(text[pos]))
      pos += 1;
  };
  const readString = () => {
    if (text[pos] !== '"')
      return undefined;
    pos += 1;
    let out = "";
    const escapes = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
    while (pos < text.length) {
      const ch = text[pos];
      if (ch === '"') {
        pos += 1;
        return out;
      }
      if (ch === "\\") {
        if (pos + 1 >= text.length)
          return undefined;
        const esc = text[pos + 1];
        if (esc in escapes) {
          out += escapes[esc];
          pos += 2;
          continue;
        }
        if (esc === "u") {
          if (pos + 6 > text.length)
            return undefined;
          const hex = text.slice(pos + 2, pos + 6);
          if (!/^[0-9a-fA-F]{4}$/u.test(hex))
            return undefined;
          out += String.fromCharCode(Number.parseInt(hex, 16));
          pos += 6;
          continue;
        }
        return undefined;
      }
      out += ch;
      pos += 1;
    }
    return undefined;
  };
  for (;; ) {
    skipWs();
    if (pos >= text.length || text[pos] === "}")
      break;
    if (text[pos] !== '"')
      break;
    const key = readString();
    if (key === undefined)
      break;
    skipWs();
    if (text[pos] !== ":")
      break;
    pos += 1;
    skipWs();
    if (text[pos] === '"') {
      const value = readString();
      if (value === undefined)
        break;
      fields[key] = value;
    } else {
      let depth = 0;
      while (pos < text.length) {
        const ch = text[pos];
        if (ch === '"') {
          if (readString() === undefined)
            return fields;
          continue;
        }
        if (ch === "{" || ch === "[")
          depth += 1;
        else if (ch === "}" || ch === "]") {
          if (depth === 0)
            break;
          depth -= 1;
        } else if (ch === "," && depth === 0)
          break;
        pos += 1;
      }
    }
    skipWs();
    if (text[pos] === ",") {
      pos += 1;
      continue;
    }
    break;
  }
  return fields;
}

export class RealtimeClient {
  WebSocketImpl;
  url;
  connectTimeoutMs;
  pingIntervalMs;
  pongTimeoutMs;
  maxMissedPongs;
  settleMs;
  nativeToolSettleMs;
  idleTimeoutMs;
  unavailableUntil = 0;
  unavailableByAccount = new Map();
  constructor(options = {}) {
    this.WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
    this.url = options.url ?? CAPY_REALTIME;
    this.connectTimeoutMs = Math.max(100, options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
    this.pingIntervalMs = Math.max(10, options.pingIntervalMs ?? PING_INTERVAL_MS);
    this.pongTimeoutMs = Math.max(10, options.pongTimeoutMs ?? PONG_TIMEOUT_MS);
    this.maxMissedPongs = Math.max(1, Math.trunc(options.maxMissedPongs ?? DEFAULT_MAX_MISSED_PONGS));
    this.settleMs = Math.max(1, options.settleMs ?? SETTLE_MS);
    this.nativeToolSettleMs = Math.max(1, options.nativeToolSettleMs ?? DEFAULT_NATIVE_TOOL_SETTLE_MS);
    this.idleTimeoutMs = Math.max(1, options.idleTimeoutMs ?? DEFAULT_REALTIME_IDLE_MS);
  }

  isAvailable(accountKey = "") {
    const now = Date.now();
    if (now < this.unavailableUntil)
      return false;
    const key = typeof accountKey === "string" ? accountKey.trim() : "";
    if (!key)
      return true;
    const until = this.unavailableByAccount.get(key) ?? 0;
    if (now >= until) {
      if (until > 0)
        this.unavailableByAccount.delete(key);
      return true;
    }
    return false;
  }

  clearUnavailable(accountKey = "") {
    const key = typeof accountKey === "string" ? accountKey.trim() : "";
    if (key)
      this.unavailableByAccount.delete(key);
    else
      this.unavailableUntil = 0;
  }

  async* stream(options) {
    const { token, refreshToken, jamId, signal, onSubscribed, isIdlePaused } = options;
    const accountKey = typeof options.accountKey === "string" ? options.accountKey.trim() : "";
    const scopes = Array.isArray(options.scopes)
      ? [...new Set(options.scopes.filter((scope) => typeof scope === "string" && scope.trim()).map((scope) => scope.trim()))]
      : [];
    if (scopes.length === 0)
      scopes.push(`jam:${jamId}`);
    if (!this.isAvailable(accountKey))
      throw new RealtimeUnavailableError("Capy 实时连接暂时不可用");
    const Impl = this.WebSocketImpl;
    if (typeof Impl !== "function") {
      this.noteUnavailable("");
      throw new RealtimeUnavailableError("当前运行时没有 WebSocket");
    }
    let ws;
    try {
      ws = new Impl(this.url, {
        headers: {
          origin: CAPY_APP_ORIGIN,
          "user-agent": UA
        }
      });
    } catch (error) {
      this.noteUnavailable(accountKey);
      throw new RealtimeUnavailableError("连接 Capy 实时通道失败", { cause: error });
    }
    ws.binaryType = "arraybuffer";
    const queue = [];
    let pendingResolve = null;
    let pendingReject = null;
    let closed = false;
    let opened = false;
    let subscribed = false;
    let emitted = false;
    let emittedText = "";
    let finalMessageSeen = false;
    let nativeToolPending = false;
    let textEmittedWithoutNativeTool = false;
    let suppressPostTextReasoning = false;
    let reasoningEmittedInTurn = false;
    let needsReasoningSeparator = false;
    const messageInputs = new Map();
    let settled = false;
    let lastToken = token;
    let connectTimer = null;
    let pingTimer = null;
    let pongTimer = null;
    let missedPongs = 0;
    let authTimer = null;
    let settleTimer = null;
    let idleTimer = null;
    let abortListener = null;

    const cleanup = () => {
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (pingTimer !== null) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (pongTimer !== null) {
        clearTimeout(pongTimer);
        pongTimer = null;
      }
      if (authTimer !== null) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (abortListener && signal) {
        signal.removeEventListener("abort", abortListener);
        abortListener = null;
      }
    };
    const closeSocket = () => {
      try {
        ws.close(1000, "realtime done");
      } catch {}
    };
    const push = (value) => {
      if (closed)
        return;
      if (pendingResolve) {
        const resolve = pendingResolve;
        pendingResolve = null;
        pendingReject = null;
        resolve({ value, done: false });
        return;
      }
      queue.push({ value });
    };
    const fail = (error) => {
      if (closed)
        return;
      closed = true;
      cleanup();
      if (pendingReject) {
        const reject = pendingReject;
        pendingResolve = null;
        pendingReject = null;
        reject(error);
        return;
      }
      queue.push({ error });
    };
    const finish = (value) => {
      if (closed)
        return;
      if (value)
        push(value);
      closed = true;
      cleanup();
      closeSocket();
      if (pendingResolve) {
        const resolve = pendingResolve;
        pendingResolve = null;
        pendingReject = null;
        resolve({ value: undefined, done: true });
      }
    };
    const next = () => {
      if (queue.length > 0) {
        const item = queue.shift();
        if (item.error)
          return Promise.reject(item.error);
        return Promise.resolve({ value: item.value, done: false });
      }
      if (closed)
        return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve, reject) => {
        pendingResolve = resolve;
        pendingReject = reject;
      });
    };
    const send = (frame) => {
      if (ws.readyState !== 1)
        return false;
      try {
        ws.send(JSON.stringify(frame));
        return true;
      } catch {
        return false;
      }
    };
    const resetIdleTimer = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (closed)
        return;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (closed)
          return;
        try {
          if (typeof isIdlePaused === "function" && isIdlePaused()) {
            resetIdleTimer();
            return;
          }
        } catch {}
        fail(new CapyError("upstream_timeout", `Capy 实时流超过 ${Math.round(this.idleTimeoutMs / 1000)}s 没有数据，已断开`));
        closeSocket();
      }, this.idleTimeoutMs);
      idleTimer.unref?.();
    };
    const clearSettle = () => {
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
    };
    const scheduleSettle = (delay = this.settleMs) => {
      if (settleTimer !== null || closed)
        return;
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (closed)
          return;
        finish({ type: "done" });
      }, delay);
      settleTimer.unref?.();
    };
    const scheduleAuth = (currentToken, retryFast = false) => {
      if (authTimer !== null) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (closed)
        return;
      const exp = jwtExpMs(currentToken);
      const remaining = exp > 0 ? exp - Date.now() - 5000 : AUTH_RENEW_FALLBACK_MS;
      const delay = retryFast
        ? Math.max(1000, Math.min(3000, remaining > 0 ? remaining : 3000))
        : exp > 0
          ? Math.max(3000, remaining)
          : AUTH_RENEW_FALLBACK_MS;
      authTimer = setTimeout(async () => {
        authTimer = null;
        if (closed)
          return;
        try {
          const nextToken = await refreshToken?.();
          if (closed)
            return;
          if (nextToken && nextToken !== lastToken) {
            lastToken = nextToken;
            send({ type: "auth", token: nextToken });
            scheduleAuth(lastToken, false);
            return;
          }
          const nearExpiry = exp > 0 && exp - Date.now() < 15000;
          scheduleAuth(lastToken, nearExpiry);
        } catch {
          scheduleAuth(lastToken, true);
        }
      }, delay);
      authTimer.unref?.();
    };
    const sendPingWithTimeout = () => {
      if (closed || pongTimer !== null)
        return;
      if (!send({ type: "ping", sentAt: Date.now() })) {
        this.noteUnavailable(accountKey);
        fail(new RealtimeUnavailableError("Capy 实时连接心跳发送失败"));
        closeSocket();
        return;
      }
      pongTimer = setTimeout(() => {
        pongTimer = null;
        if (closed)
          return;
        missedPongs += 1;
        if (missedPongs < this.maxMissedPongs) {
          sendPingWithTimeout();
          return;
        }
        this.noteUnavailable(accountKey);
        fail(new RealtimeUnavailableError("Capy 实时连接心跳超时"));
        closeSocket();
      }, this.pongTimeoutMs);
      pongTimer.unref?.();
    };
    const startHeartbeat = () => {
      if (pingTimer !== null)
        return;
      pingTimer = setInterval(() => {
        sendPingWithTimeout();
      }, this.pingIntervalMs);
      pingTimer.unref?.();
    };
    const emitDelta = (text) => {
      if (!text || finalMessageSeen)
        return;
      emittedText += text;
      emitted = true;
      if (!nativeToolPending)
        textEmittedWithoutNativeTool = true;
      suppressPostTextReasoning = false;
      this.clearUnavailable(accountKey);
      push({ type: "delta", text });
    };
    const emitFinalText = (text) => {
      if (!text || finalMessageSeen)
        return;
      if (emittedText && text === emittedText)
        return;
      if (emittedText && text.startsWith(emittedText)) {
        const suffix = text.slice(emittedText.length);
        if (!suffix)
          return;
        emittedText = text;
        emitted = true;
        this.clearUnavailable(accountKey);
        push({ type: "delta", text: suffix });
        return;
      }
      if (emittedText)
        return;
      emittedText = text;
      emitted = true;
      this.clearUnavailable(accountKey);
      push({ type: "delta", text });
    };
    const emitReasoning = (text) => {
      if (!text || finalMessageSeen || suppressPostTextReasoning)
        return;
      this.clearUnavailable(accountKey);
      const out = needsReasoningSeparator && !text.startsWith("\n") ? `\n\n${text}` : text;
      needsReasoningSeparator = false;
      reasoningEmittedInTurn = true;
      push({ type: "reasoning", text: out });
    };
    const handleDelta = (delta) => {
      if (!delta || typeof delta !== "object" || Array.isArray(delta))
        return;
      const type = typeof delta.type === "string" ? delta.type : "";
      if (type === "llm-event") {
        clearSettle();
        const event = delta.event;
        if (!event || typeof event !== "object" || Array.isArray(event))
          return;
        if (event.type === "text-delta" && typeof event.text === "string" && event.text) {
          resetIdleTimer();
          emitDelta(event.text);
          return;
        }
        if (event.type === "reasoning-delta" && typeof event.text === "string" && event.text) {
          resetIdleTimer();
          emitReasoning(event.text);
          return;
        }
        if (event.type === "tool-input-start") {
          resetIdleTimer();
          if (event.name === "message_user") {
            messageInputs.set(String(event.id ?? ""), "");
            return;
          }
          if (typeof event.name === "string" && event.name) {
            nativeToolPending = true;
            textEmittedWithoutNativeTool = false;
            suppressPostTextReasoning = false;
          }
          return;
        }
        if (event.type === "tool-input-delta" && (event.name === "message_user" || messageInputs.has(String(event.id ?? "")))) {
          resetIdleTimer();
          const id = String(event.id ?? "");
          const next = `${messageInputs.get(id) ?? ""}${typeof event.text === "string" ? event.text : ""}`;
          messageInputs.set(id, next);
          const fields = partialStringFields(next);
          if (fields.state === "final" && typeof fields.text === "string" && fields.text)
            emitFinalText(fields.text);
          return;
        }
        if (event.type === "tool-input-delta") {
          resetIdleTimer();
          return;
        }
        if (event.type === "tool-call") {
          resetIdleTimer();
          if (event.name === "message_user") {
            messageInputs.delete(String(event.id ?? ""));
            const input = messageUserInput(event.input);
            if (input && input.state === "final" && typeof input.text === "string" && input.text) {
              emitFinalText(input.text);
              finalMessageSeen = true;
            }
            return;
          }
          const name = typeof event.name === "string" ? event.name : "";
          if (name) {
            nativeToolPending = true;
            textEmittedWithoutNativeTool = false;
            suppressPostTextReasoning = false;
            push({ type: "native_tool", name, input: event.input });
          }
          return;
        }
        if (event.type === "provider-error") {
          push({ type: "error", error: mapProviderError(event) });
          finish();
          return;
        }
        return;
      }
      if (type === "run-end") {
        clearSettle();
        const status = typeof delta.status === "string" ? delta.status.toLowerCase() : "";
        if (status === "failed" || status === "waiting") {
          push({ type: "failed" });
          finish();
          return;
        }
        if (status === "aborted" || status === "cancelled" || status === "interrupted") {
          push({ type: "error", error: new CapyError("upstream_unavailable", "Capy 线程被中止") });
          finish();
          return;
        }
        if (status === "done" || status === "idle" || status === "") {
          finish({ type: "done" });
          return;
        }
        return;
      }
      if (type === "turn-end") {
        clearSettle();
        if (delta.outcome === "aborted") {
          push({ type: "error", error: new CapyError("upstream_unavailable", "Capy 线程被中止") });
          finish();
          return;
        }
        if (delta.outcome === "settled") {
          if (nativeToolPending) {
            scheduleSettle(this.nativeToolSettleMs);
          } else {
            settled = true;
            scheduleSettle();
          }
        }
        return;
      }
      if (type === "turn-start" || type === "run-start" || type === "compaction-start") {
        resetIdleTimer();
        if (type === "turn-start") {
          if (textEmittedWithoutNativeTool)
            suppressPostTextReasoning = true;
          if (reasoningEmittedInTurn) {
            needsReasoningSeparator = true;
            reasoningEmittedInTurn = false;
          }
        }
        if (type !== "compaction-start")
          nativeToolPending = false;
        clearSettle();
      }
    };
    const handleMessage = (raw) => {
      let frame;
      try {
        frame = JSON.parse(raw);
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object" || Array.isArray(frame))
        return;
      const type = typeof frame.type === "string" ? frame.type : "";
      if (type === "pong") {
        if (pongTimer !== null) {
          clearTimeout(pongTimer);
          pongTimer = null;
        }
        return;
      }
      if (type === "subscribed") {
        subscribed = true;
        this.clearUnavailable(accountKey);
        resetIdleTimer();
        try {
          onSubscribed?.();
        } catch {}
        return;
      }
      if (type === "delta") {
        if (frame.jamId === jamId)
          handleDelta(frame.delta);
        return;
      }
      if (type === "error") {
        push({ type: "error", error: mapProviderError(frame) });
        finish();
      }
    };

    ws.addEventListener("open", () => {
      if (closed)
        return;
      opened = true;
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      send({ type: "auth", token });
      send({
        type: "subscribe",
        scopes,
        jamOnlyTables: JAM_ONLY_TABLES
      });
      startHeartbeat();
      scheduleAuth(token);
      resetIdleTimer();
    });
    ws.addEventListener("message", (event) => {
      if (closed)
        return;
      missedPongs = 0;
      if (pongTimer !== null) {
        clearTimeout(pongTimer);
        pongTimer = null;
      }
      handleMessage(decodeMessage(event.data));
    });
    ws.addEventListener("close", (event) => {
      if (closed)
        return;
      cleanup();
      const code = Number(event?.code ?? 0);
      const reason = String(event?.reason ?? "");
      if (settled) {
        finish({ type: "done" });
        return;
      }
      const authFailure = [4001, 4003, 4401, 4403].includes(code) || /auth|token|unauthor|forbidden/iu.test(reason);
      if (!authFailure)
        this.noteUnavailable(accountKey);
      fail(new RealtimeUnavailableError(
        authFailure ? "Capy 实时连接认证失败" : `Capy 实时连接已关闭（${code}${reason ? `：${reason}` : ""}）`,
        { code: authFailure ? "realtime_auth_failed" : "realtime_closed" }
      ));
    });
    ws.addEventListener("error", () => {
      if (closed)
        return;
      this.noteUnavailable(accountKey);
      fail(new RealtimeUnavailableError("Capy 实时连接失败"));
    });
    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (closed || opened)
        return;
      this.noteUnavailable(accountKey);
      fail(new RealtimeUnavailableError("连接 Capy 实时通道超时"));
      closeSocket();
    }, this.connectTimeoutMs);
    connectTimer.unref?.();
    if (signal) {
      abortListener = () => {
        if (closed)
          return;
        fail(new DOMException("Aborted", "AbortError"));
        closeSocket();
      };
      if (signal.aborted)
        abortListener();
      else
        signal.addEventListener("abort", abortListener, { once: true });
    }
    try {
      for (;; ) {
        const step = await next();
        if (step.done)
          return;
        yield step.value;
        if (step.value.type === "done" || step.value.type === "error" || step.value.type === "failed")
          return;
      }
    } finally {
      if (!closed) {
        closed = true;
        cleanup();
        closeSocket();
      }
    }
  }

  noteUnavailable(accountKey = "") {
    const until = Date.now() + UNAVAILABLE_BACKOFF_MS;
    const key = typeof accountKey === "string" ? accountKey.trim() : "";
    if (key) {
      this.unavailableByAccount.set(key, until);
      if (this.unavailableByAccount.size > 128) {
        const oldest = this.unavailableByAccount.keys().next().value;
        if (oldest !== undefined)
          this.unavailableByAccount.delete(oldest);
      }
    } else {
      this.unavailableUntil = until;
    }
  }
}
