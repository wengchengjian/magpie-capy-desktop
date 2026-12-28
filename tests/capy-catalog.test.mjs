import test from "node:test";
import assert from "node:assert/strict";
import { CatalogUseCase } from "../src/capy/application/catalog.mjs";

function makeCache() {
  const store = new Map();
  return {
    get(key) {
      const entry = store.get(key);
      if (!entry)
        return undefined;
      if (entry.expiresAt <= Date.now()) {
        store.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value, ttlMs) {
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
  };
}

const SESSION = {
  accountId: "tester@example.com",
  uid: "user_1",
  orgId: "org_1",
  clientId: "0123456789abcdef0123456789abcdef",
  accessToken: "capy_test",
  clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  source: "cookie",
};

test("CatalogUseCase：桌面端 /app/models 瞬时失败时自动重试一次并拿到免费广告模型", async () => {
  let attempts = 0;
  let publicCalls = 0;
  const catalog = new CatalogUseCase({
    appPort: {
      async sessionJwt() { return "jwt"; },
      async listModels() {
        attempts += 1;
        if (attempts === 1)
          throw new Error("ECONNRESET");
        return {
          items: [{ id: "deepseek/deepseek-v4.1-flash-1214-ads", name: "DeepSeek V4.1 Flash 1214", free: true }],
        };
      },
    },
    publicPort: {
      async listModels() {
        publicCalls += 1;
        return { items: [{ id: "anthropic/claude-sonnet-5-6", name: "Claude Sonnet 5.6" }] };
      },
    },
    fallback: [],
    toolsEnabled: true,
    cache: makeCache(),
    desktopRetryDelayMs: 0,
  });

  const snapshot = await catalog.load(SESSION.accessToken, undefined, SESSION);
  assert.equal(attempts, 2);
  assert.equal(publicCalls, 0);
  assert.deepEqual(snapshot.models.map((m) => m.id), ["deepseek/deepseek-v4.1-flash-1214-ads"]);
});

test("CatalogUseCase：桌面端降级到 public 目录时使用短 TTL，且 forceRefresh 可立刻恢复", async () => {
  let failDesktop = true;
  const ttls = [];
  const inner = makeCache();
  const cache = {
    get: (k) => inner.get(k),
    set: (k, v, ttl) => {
      ttls.push(ttl);
      inner.set(k, v, ttl);
    },
  };
  const catalog = new CatalogUseCase({
    appPort: {
      async sessionJwt() { return "jwt"; },
      async listModels() {
        if (failDesktop)
          throw new Error("ECONNRESET");
        return {
          items: [{ id: "deepseek/deepseek-v4.1-flash-1214-ads", name: "DeepSeek V4.1 Flash 1214", free: true }],
        };
      },
    },
    publicPort: {
      async listModels() {
        return { items: [{ id: "anthropic/claude-sonnet-5-6", name: "Claude Sonnet 5.6" }] };
      },
    },
    fallback: [],
    toolsEnabled: true,
    cache,
    cacheTtlMs: 600_000,
    degradedCacheTtlMs: 15_000,
    desktopRetryDelayMs: 0,
  });

  const degraded = await catalog.load(SESSION.accessToken, undefined, SESSION);
  assert.deepEqual(degraded.models.map((m) => m.id), ["anthropic/claude-sonnet-5-6"]);
  assert.equal(ttls[0], 15_000);

  failDesktop = false;
  const recovered = await catalog.load(SESSION.accessToken, undefined, SESSION, { forceRefresh: true });
  assert.deepEqual(recovered.models.map((m) => m.id), ["deepseek/deepseek-v4.1-flash-1214-ads"]);
  assert.equal(ttls[1], 600_000);
});

test("CatalogUseCase：曾成功拉到桌面端目录后，后续瞬时失败保留上次桌面目录不丢失免费模型", async () => {
  let failDesktop = false;
  const catalog = new CatalogUseCase({
    appPort: {
      async sessionJwt() { return "jwt"; },
      async listModels() {
        if (failDesktop)
          throw new Error("Timed out");
        return {
          items: [{ id: "deepseek/deepseek-v4.1-flash-1214-ads", name: "DeepSeek V4.1 Flash 1214", free: true }],
        };
      },
    },
    publicPort: {
      async listModels() {
        return { items: [{ id: "anthropic/claude-sonnet-5-6", name: "Claude Sonnet 5.6" }] };
      },
    },
    fallback: [],
    toolsEnabled: true,
    cache: makeCache(),
    desktopRetryDelayMs: 0,
  });

  const first = await catalog.load(SESSION.accessToken, undefined, SESSION);
  assert.deepEqual(first.models.map((m) => m.id), ["deepseek/deepseek-v4.1-flash-1214-ads"]);

  failDesktop = true;
  const kept = await catalog.load(SESSION.accessToken, undefined, SESSION, { forceRefresh: true });
  assert.deepEqual(kept.models.map((m) => m.id), ["deepseek/deepseek-v4.1-flash-1214-ads"]);
});
