import assert from "node:assert/strict";
import test from "node:test";
import { CapyAuthPlugin } from "../index.mjs";

process.env.MAGPIE_CAPY_THREAD_PERSIST = "0";

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeJwt() {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ azp: "capy://app", sub: "user_1" })).toString("base64url");
  return `${header}.${payload}.sig`;
}

function authRecord() {
  return {
    type: "oauth",
    access: "capy_test_key",
    refresh: JSON.stringify({
      v: 1,
      clientJwt: "client-jwt",
      sessionId: "sess_1",
      orgId: "org_1",
      userId: "user_1",
      clientId: "0123456789abcdef0123456789abcdef",
    }),
    accountId: "tester",
    uid: "user_1",
    metadata: {
      orgId: "org_1",
      userId: "user_1",
      clientId: "0123456789abcdef0123456789abcdef",
      source: "cookie",
    },
  };
}

function makeFetch({ assistantText = "你好" } = {}) {
  const calls = [];
  const sse = [
    "event: assistant",
    `data: ${JSON.stringify({ callId: "c1", text: assistantText })}`,
    "",
    "event: run",
    `data: ${JSON.stringify({ phase: "end" })}`,
    "",
    "",
  ].join("\n");
  const ndjson = `${JSON.stringify({
    shape: "detail",
    type: "records",
    records: [{ id: "jam_1", status: "running" }],
    missing: [],
  })}\n`;
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    if (url.includes("/v1/client/sessions/") && url.includes("/tokens"))
      return jsonResponse({ jwt: fakeJwt() });
    if (url.includes("/api/v1/models"))
      return jsonResponse({ error: "offline" }, 500);
    if (url.includes("/app/orgs/org_1/jams/by-id"))
      return new Response(ndjson, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    if (url.includes("/app/orgs/org_1/jams") && String(init.method ?? "").toUpperCase() === "POST")
      return jsonResponse({ id: "jam_1", primaryMachine: { kind: "device" }, ask: null });
    if (url.includes("/api/v1/threads/jam_1/stream"))
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    if (url.includes("capy.ai/download"))
      return new Response("", { status: 500 });
    return jsonResponse({ error: "unexpected", url }, 500);
  };
  return { fetchImpl, calls };
}

async function withPlugin(fetchImpl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const plugin = await CapyAuthPlugin({ client: {} }, {
      realtime: false,
      prewarmDevice: false,
      deviceId: "device_1",
      promptVariant: "auto",
      proxy: false,
    });
    const loader = await plugin.auth.loader(async () => authRecord(), { id: "capy" });
    return await fn(loader);
  } finally {
    globalThis.fetch = original;
  }
}

test("/responses：非流式返回 Responses 对象，走 createJam + 公共 SSE", async () => {
  const { fetchImpl, calls } = makeFetch({ assistantText: "你好" });
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "anthropic/claude-fable-5", input: "hi" }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.object, "response");
    assert.equal(body.status, "completed");
    assert.equal(body.model, "anthropic/claude-fable-5");
    assert.equal(body.output.length, 1);
    assert.equal(body.output[0].type, "message");
    assert.equal(body.output[0].content[0].text, "你好");
    assert.ok(body.usage.total_tokens > 0);
  });
  assert.equal(calls.some((call) => call.url.endsWith("/app/orgs/org_1/jams")), true);
  assert.equal(calls.some((call) => call.url.includes("/message")), false);
});

test("/responses：stream=true 返回 Responses SSE 事件", async () => {
  const { fetchImpl } = makeFetch({ assistantText: "流式" });
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "anthropic/claude-fable-5", input: "hi", stream: true }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/u);
    const text = await response.text();
    assert.match(text, /event: response\.created/u);
    assert.match(text, /event: response\.output_text\.delta/u);
    assert.match(text, /event: response\.completed/u);
    assert.match(text, /流式/u);
  });
});

test("/responses：工具调用返回 function_call 输出项", async () => {
  const toolText = JSON.stringify({ tool_calls: [{ name: "weather", arguments: { city: "x" } }] });
  const { fetchImpl } = makeFetch({ assistantText: toolText });
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "anthropic/claude-fable-5",
        input: "weather?",
        tools: [{ type: "function", name: "weather", parameters: { type: "object" } }],
      }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.output.length, 2);
    assert.equal(body.output[0].type, "message");
    assert.equal(body.output[1].type, "function_call");
    assert.equal(body.output[1].name, "weather");
    assert.equal(body.output[1].arguments, "{\"city\":\"x\"}");
  });
});

test("/responses：未知 previous_response_id 返回 400 invalid_request", async () => {
  const { fetchImpl } = makeFetch();
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "anthropic/claude-fable-5",
        input: "hi",
        previous_response_id: "resp_missing",
      }),
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.code, "invalid_request");
    assert.match(body.error.message, /previous_response_id/u);
  });
});
