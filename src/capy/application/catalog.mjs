import { accountKey } from "../domain/account.mjs";
import { describeModel } from "../domain/model.mjs";
import { CapyError, isAuthError } from "../domain/errors.mjs";
import { keyHash } from "./key-hash.mjs";
import { SharedInflight } from "./shared-inflight.mjs";
const DEFAULT_TTL_MS = 10 * 60000;
const DEGRADED_TTL_MS = 15_000;
const DESKTOP_RETRY_DELAY_MS = 400;
const MAX_DESKTOP_CACHE_ENTRIES = 128;

function sleep(ms, signal) {
  if (ms <= 0)
    return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export class CatalogUseCase {
  options;
  lastDesktopByKey = new Map;
  inflight = new SharedInflight();
  constructor(options) {
    this.options = options;
  }
  rememberDesktop(cacheKey, snapshot) {
    if (!cacheKey)
      return;
    this.lastDesktopByKey.delete(cacheKey);
    while (this.lastDesktopByKey.size >= MAX_DESKTOP_CACHE_ENTRIES) {
      const oldest = this.lastDesktopByKey.keys().next().value;
      if (oldest === undefined)
        break;
      this.lastDesktopByKey.delete(oldest);
    }
    this.lastDesktopByKey.set(cacheKey, snapshot);
  }
  async load(apiKey, signal, session, options = {}) {
    const scope = session?.orgId ? `${accountKey(session)}:${session.orgId}` : "";
    const cacheKey = `catalog:${await keyHash(scope ? `${apiKey}:${scope}` : apiKey)}`;
    const forceRefresh = options?.forceRefresh === true;
    if (!forceRefresh) {
      const hit = this.options.cache?.get(cacheKey);
      if (hit)
        return hit;
    }
    const flightKey = forceRefresh ? `${cacheKey}:force` : cacheKey;
    return await this.inflight.run(flightKey, async (sharedSignal) => {
      if (!forceRefresh) {
        const hit = this.options.cache?.get(cacheKey);
        if (hit)
          return hit;
      }
      const { snapshot, degraded } = await this.loadSnapshot(apiKey, sharedSignal, session, cacheKey);
      const ttlMs = degraded
        ? this.options.degradedCacheTtlMs ?? DEGRADED_TTL_MS
        : this.options.cacheTtlMs ?? DEFAULT_TTL_MS;
      this.options.cache?.set(cacheKey, snapshot, ttlMs);
      return snapshot;
    }, signal);
  }
  async loadDesktopItems(session, signal) {
    if (!session?.clerk || !session?.orgId || typeof this.options.appPort?.listModels !== "function")
      return null;
    const retryDelayMs = this.options.desktopRetryDelayMs ?? DESKTOP_RETRY_DELAY_MS;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal?.aborted)
        return null;
      try {
        const jwt = typeof this.options.getJwt === "function"
          ? await this.options.getJwt(session, signal)
          : await this.options.appPort.sessionJwt(session.clerk, signal);
        const desktop = await this.options.appPort.listModels(jwt, session.orgId, signal, session.clientId);
        if (Array.isArray(desktop?.items) && desktop.items.length > 0)
          return desktop.items;
        return null;
      } catch (error) {
        if (isAuthError(error))
          throw error;
        lastError = error;
        if (signal?.aborted)
          break;
        if (attempt === 0)
          await sleep(retryDelayMs, signal);
      }
    }
    if (lastError) {
      this.options.logger?.warn?.("capy desktop models probe failed", {
        message: lastError instanceof Error ? lastError.message : String(lastError),
      });
    }
    return null;
  }
  async loadSnapshot(apiKey, signal, session, cacheKey) {
    const expectsDesktop = Boolean(session?.clerk && session?.orgId && typeof this.options.appPort?.listModels === "function");
    const desktopItems = await this.loadDesktopItems(session, signal);
    if (desktopItems) {
      const snapshot = {
        models: this.describe(desktopItems),
        source: "desktop",
      };
      this.rememberDesktop(cacheKey, snapshot);
      return { snapshot, degraded: false };
    }
    if (expectsDesktop && cacheKey && this.lastDesktopByKey.has(cacheKey)) {
      return { snapshot: this.lastDesktopByKey.get(cacheKey), degraded: true };
    }
    try {
      const live = await this.options.publicPort.listModels(apiKey, signal);
      return {
        snapshot: {
          models: this.describe(live.items),
          source: "public",
          ...live.default ? { default: live.default } : {}
        },
        degraded: expectsDesktop,
      };
    } catch (error) {
      if (isAuthError(error))
        throw error;
      if (this.options.fallback.length === 0) {
        throw new CapyError("upstream_unavailable", "Capy 模型目录不可用", { cause: error });
      }
      return {
        snapshot: {
          models: this.describe(this.options.fallback),
          source: "fallback",
        },
        degraded: true,
      };
    }
  }
  describe(raw) {
    return raw.map((item) => describeModel(item, { toolsEnabled: this.options.toolsEnabled }));
  }
}
