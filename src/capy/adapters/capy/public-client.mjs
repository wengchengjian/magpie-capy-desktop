import { CapyError, mapUpstream } from "../../domain/errors.mjs";
import { decodeSseStream } from "../../protocol/sse.mjs";
import { createGuardedFetch } from "../platform/guarded-fetch.mjs";
import { fetchWith429Retry, MAX_429_RETRIES, requestJson } from "../platform/http.mjs";
import { UA } from "./client-version.mjs";
import { CAPY_PUBLIC, publicHeaders } from "./endpoints.mjs";
import { modelContext } from "./static-catalog.mjs";

function rawModels(items) {
  if (!Array.isArray(items))
    return [];
  return items.flatMap((item) => {
    if (!item || typeof item !== "object")
      return [];
    const record = item;
    const id = typeof record.id === "string" ? record.id : "";
    if (!id)
      return [];
    const modes = Array.isArray(record.reasoningModes) ? record.reasoningModes.filter((mode) => typeof mode === "string") : undefined;
    return [{
      id,
      context: modelContext(record),
      ...typeof record.name === "string" ? { name: record.name } : {},
      ...modes ? { reasoningModes: modes } : {}
    }];
  });
}
function modelDefault(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return;
  const record = value;
  const modelId = typeof record.modelId === "string" ? record.modelId : "";
  if (!modelId)
    return;
  const skipped = Array.isArray(record.skipped) ? record.skipped.flatMap((item) => {
    if (!item || typeof item !== "object")
      return [];
    const s = item;
    return [{
      modelId: String(s.modelId ?? ""),
      source: String(s.source ?? ""),
      reason: String(s.reason ?? "")
    }];
  }) : [];
  return {
    modelId,
    source: typeof record.source === "string" ? record.source : "",
    ...skipped.length > 0 ? { skipped } : {}
  };
}
export const DEFAULT_SSE_IDLE_MS = 120000;

export class CapyPublicClient {
  fetchImpl;
  presignPut;
  sseIdleMs;
  constructor(fetchImpl = fetch, options = {}) {
    this.fetchImpl = fetchImpl;
    this.presignPut = createGuardedFetch(fetchImpl, {
      requireHttps: true,
      allowPorts: [443],
      maxRedirects: 0,
      timeoutMs: 60000,
      skipDnsCheck: true,
      ...options.presignLookup ? { lookup: options.presignLookup } : {}
    });
    this.sseIdleMs = Math.max(1, options.sseIdleMs ?? DEFAULT_SSE_IDLE_MS);
  }
  async listModels(apiKey, signal) {
    const { response, body, text } = await requestJson(this.fetchImpl, `${CAPY_PUBLIC}/models`, { method: "GET", headers: publicHeaders(apiKey), ...signal ? { signal } : {} }, 20000);
    if (!response.ok)
      throw mapUpstream(response.status, body, text.slice(0, 300));
    const record = body;
    const fallback = modelDefault(record.default);
    return {
      items: rawModels(record.items),
      ...fallback ? { default: fallback } : {}
    };
  }
  async* streamThread(apiKey, threadId, signal) {
    const url = `${CAPY_PUBLIC}/threads/${encodeURIComponent(threadId)}/stream?until=run`;
    let response;
    try {
      response = await fetchWith429Retry(this.fetchImpl, url, {
        method: "GET",
        headers: {
          ...publicHeaders(apiKey),
          accept: "text/event-stream"
        },
        ...signal ? { signal } : {}
      }, { maxRetries: MAX_429_RETRIES });
    } catch (error) {
      if (signal?.aborted)
        throw error;
      throw new CapyError("upstream_unavailable", `连接 Capy 流失败：${errorText(error)}`, { cause: error });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let body = null;
      try {
        body = JSON.parse(text);
      } catch {}
      throw mapUpstream(response.status, body, text.slice(0, 300));
    }
    if (!response.body)
      throw new CapyError("upstream_unavailable", "Capy 流没有响应体");
    const body = response.body;
    const idleMs = this.sseIdleMs;
    async function* chunks() {
      const reader = body.getReader();
      try {
        for (;; ) {
          const { done, value } = await readWithIdleDeadline(reader.read(), idleMs, signal);
          if (done)
            return;
          if (value)
            yield value;
        }
      } finally {
        await reader.cancel().catch(() => {
          return;
        });
      }
    }
    for await (const frame of decodeSseStream(chunks())) {
      yield {
        event: frame.event,
        data: frame.data,
        ...frame.id ? { id: frame.id } : {}
      };
    }
  }
  async uploadFiles(apiKey, files, signal) {
    if (files.length === 0)
      return [];
    const { response, body, text } = await requestJson(this.fetchImpl, `${CAPY_PUBLIC}/files`, {
      method: "POST",
      headers: publicHeaders(apiKey, { "content-type": "application/json" }),
      body: JSON.stringify({
        files: files.map((file) => ({
          name: file.name,
          mediaType: file.mediaType,
          sizeBytes: file.bytes.length
        }))
      }),
      ...signal ? { signal } : {}
    }, 30000);
    if (!response.ok)
      throw mapUpstream(response.status, body, text.slice(0, 300));
    const targets = body?.targets;
    if (!Array.isArray(targets) || targets.length !== files.length) {
      throw new CapyError("upstream_error", "Capy 没有返回足够的文件上传目标");
    }
    const jobs = files.map((file, i) => {
      const target = targets[i];
      if (!file || !target || typeof target.fileId !== "string" || typeof target.url !== "string") {
        throw new CapyError("upstream_error", "Capy 文件上传目标缺少 fileId/url");
      }
      return { file, target };
    });
    const out = new Array(jobs.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(3, jobs.length) }, async () => {
      for (;; ) {
        const index = next++;
        if (index >= jobs.length)
          return;
        const job = jobs[index];
        let put;
        try {
          put = await this.presignPut(job.target.url, {
            method: "PUT",
            headers: {
              "content-type": job.file.mediaType,
              "content-length": String(job.file.bytes.length),
              "user-agent": UA
            },
            body: job.file.bytes,
            ...signal ? { signal } : {}
          });
        } catch (error) {
          if (error instanceof DOMException && error.name === "TimeoutError") {
            throw new CapyError("upstream_timeout", "附件上传超时", { cause: error });
          }
          if (signal?.aborted)
            throw error;
          throw new CapyError("upstream_unavailable", `附件上传失败：${errorText(error)}`, { cause: error });
        }
        if (!put.ok) {
          const detail = await put.text().catch(() => "");
          throw new CapyError("upstream_error", `附件上传失败（HTTP ${put.status}）`, {
            detail: detail.slice(0, 200)
          });
        }
        out[index] = {
          fileId: job.target.fileId,
          name: job.file.name,
          mediaType: job.file.mediaType,
          sizeBytes: job.file.bytes.length
        };
      }
    });
    await Promise.all(workers);
    return out;
  }
  async usage(apiKey, signal) {
    const { response, body, text } = await requestJson(this.fetchImpl, `${CAPY_PUBLIC}/usage`, { method: "GET", headers: publicHeaders(apiKey), ...signal ? { signal } : {} }, 20000);
    if (!response.ok)
      throw mapUpstream(response.status, body, text.slice(0, 300));
    return body ?? {};
  }
  async balance(apiKey, signal) {
    const { response, body, text } = await requestJson(this.fetchImpl, `${CAPY_PUBLIC}/usage/balance`, { method: "GET", headers: publicHeaders(apiKey), ...signal ? { signal } : {} }, 20000);
    if (!response.ok)
      throw mapUpstream(response.status, body, text.slice(0, 300));
    return body ?? {};
  }
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
async function readWithIdleDeadline(promise, idleMs, signal) {
  promise.catch(() => {});
  if (signal?.aborted)
    throw new DOMException("Aborted", "AbortError");
  let timer;
  let onAbort;
  try {
    const racers = [
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new CapyError("upstream_timeout", `Capy 流超过 ${Math.round(idleMs / 1000)}s 没有数据，已断开`)), Math.max(1, idleMs));
        timer.unref?.();
      })
    ];
    if (signal) {
      racers.push(new Promise((_resolve, reject) => {
        onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
      }));
    }
    return await Promise.race(racers);
  } finally {
    if (timer !== undefined)
      clearTimeout(timer);
    if (onAbort && signal)
      signal.removeEventListener("abort", onAbort);
  }
}
