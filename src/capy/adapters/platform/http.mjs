import { CapyError } from "../../domain/errors.mjs";
export const MAX_429_RETRIES = 2;
export const MAX_RETRY_AFTER_MS = 30000;
export function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value === null)
    return null;
  const trimmed = value.trim();
  if (!trimmed)
    return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds))
      return null;
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  if (!/^[A-Za-z]{3},\s\d{1,2}\s[A-Za-z]{3}\s\d{4}\s\d{2}:\d{2}:\d{2}\sGMT$/.test(trimmed))
    return null;
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs))
    return null;
  return Math.max(0, Math.min(dateMs - nowMs, MAX_RETRY_AFTER_MS));
}
export function retryDelayMs(headers, attempt, nowMs = Date.now()) {
  const after = parseRetryAfterMs(headers.get("retry-after"), nowMs);
  if (after !== null)
    return after;
  return Math.min(1000 * Math.max(1, attempt), MAX_RETRY_AFTER_MS);
}
export async function defaultSleep(ms, signal) {
  if (ms <= 0)
    return;
  if (signal?.aborted)
    throw new DOMException("Aborted", "AbortError");
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function attemptSignal(outerSignal, timeoutMs) {
  const controller = new AbortController;
  let timer;
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    timer.unref?.();
  }
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted)
      controller.abort(outerSignal.reason);
    else
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== undefined)
        clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    }
  };
}
export async function fetchWith429Retry(fetchImpl, url, init, options = {}) {
  const maxRetries = options.maxRetries ?? MAX_429_RETRIES;
  const sleep = options.sleep ?? defaultSleep;
  const outerSignal = init.signal ?? undefined;
  let attempt = 0;
  for (;; ) {
    const { signal, cleanup } = attemptSignal(outerSignal, options.attemptTimeoutMs);
    let response;
    try {
      response = await fetchImpl(url, { ...init, signal });
    } finally {
      cleanup();
    }
    if (response.status !== 429 || attempt >= maxRetries)
      return response;
    const delay = retryDelayMs(response.headers, attempt + 1);
    attempt += 1;
    await response.body?.cancel().catch(() => {});
    await sleep(delay, outerSignal);
  }
}
function isAbortError(error) {
  return error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError");
}
async function readTextWithTimeout(response, timeoutMs, outerSignal) {
  let timer;
  let rejectAbort;
  const abortPromise = new Promise((_resolve, reject) => {
    rejectAbort = reject;
    timer = setTimeout(() => reject(new DOMException("Aborted", "AbortError")), Math.max(1, timeoutMs));
    timer.unref?.();
  });
  const onOuterAbort = () => rejectAbort?.(new DOMException("Aborted", "AbortError"));
  if (outerSignal) {
    if (outerSignal.aborted)
      rejectAbort?.(new DOMException("Aborted", "AbortError"));
    else
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const textPromise = response.text();
  textPromise.catch(() => {});
  try {
    return await Promise.race([textPromise, abortPromise]);
  } catch (error) {
    void response.body?.cancel?.().catch(() => {});
    throw error;
  } finally {
    if (timer !== undefined)
      clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}
export async function requestJson(fetchImpl, url, init = {}, timeoutMs = 30000, retry) {
  const outerSignal = init.signal ?? undefined;
  try {
    let response;
    if (retry) {
      response = await fetchWith429Retry(fetchImpl, url, init, {
        ...retry,
        attemptTimeoutMs: timeoutMs
      });
    } else {
      const { signal, cleanup } = attemptSignal(outerSignal, timeoutMs);
      try {
        response = await fetchImpl(url, { ...init, signal });
      } finally {
        cleanup();
      }
    }
    const text = await readTextWithTimeout(response, timeoutMs, outerSignal);
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { response, body, text };
  } catch (error) {
    if (isAbortError(error)) {
      if (outerSignal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      throw new CapyError("upstream_timeout", "连接 Capy 超时，请检查网络/代理后重试", { cause: error });
    }
    throw new CapyError("upstream_unavailable", `连接 Capy 失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
