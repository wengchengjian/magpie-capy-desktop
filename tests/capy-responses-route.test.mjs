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
    return await fn(loader, plugin);
  } finally {
    globalThis.fetch = original;
  }
}

test("provider.models：同名模型按计费渠道取窗口，保留账号目录和推理档位", async () => {
  const items = [
    { id: "deepseek/deepseek-v4.1-flash-1214-ads" },
    { id: "openai/gpt-5.6-sol", route: "member_seat", billing: "Codex", reasoningModes: ["low"] },
    { id: "openai/gpt-5.6-terra", route: "member_seat", billing: "GitHub Copilot" },
    { id: "openai/gpt-5.6-luna", route: "capy", billing: "Capy API" },
    { id: "anthropic/claude-opus-4-6", route: "member_seat", billing: "Copilot" },
    { id: "openai/gpt-5.5", route: "member_seat" },
    { id: "new/unknown" },
  ];
  await withPlugin(async () => jsonResponse({ items }), async (_, plugin) => {
    const models = await plugin.provider.models({}, { auth: authRecord() });
    assert.deepEqual(Object.keys(models), items.map(item => item.id));
    assert.equal(models["deepseek/deepseek-v4.1-flash-1214-ads"].free, true);
    assert.deepEqual(Object.keys(models["openai/gpt-5.6-sol"].variants), ["low"]);
    assert.equal(models["openai/gpt-5.6-sol"].limit.context, 400_000);
    assert.equal(models["openai/gpt-5.6-terra"].limit.context, 1_050_000);
    assert.equal(models["openai/gpt-5.6-luna"].limit.context, 1_050_000);
    assert.equal(models["anthropic/claude-opus-4-6"].limit.context, 200_000);
    assert.equal(models["openai/gpt-5.5"].limit.context, 400_000);
    assert.deepEqual(models["new/unknown"].limit, {});
  });
});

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

test("/responses：stream=true 工具调用返回 function_call 事件", async () => {
  const toolText = JSON.stringify({ tool_calls: [{ name: "weather", arguments: { city: "x" } }] });
  const { fetchImpl } = makeFetch({ assistantText: toolText });
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "anthropic/claude-fable-5",
        input: "weather?",
        stream: true,
        tools: [{ type: "function", name: "weather", parameters: { type: "object" } }],
      }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /event: response\.function_call_arguments\.delta/u);
    assert.match(text, /event: response\.completed/u);
    assert.match(text, /"type":"function_call"/u);
    assert.match(text, /"name":"weather"/u);
  });
});

test("/responses：正文后的 message_user 信封不会出现在输出里", async () => {
  const envelope = JSON.stringify({ tool_calls: [{ name: "message_user", arguments: { state: "final", text: "答案" } }] });
  const { fetchImpl } = makeFetch({ assistantText: `答案${envelope}` });
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "anthropic/claude-fable-5", input: "hi", stream: true }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /答案/u);
    assert.doesNotMatch(text, /tool_calls/u);
    assert.doesNotMatch(text, /message_user/u);
  });
});

test("/responses：请求历史里的 message_user 信封在发给 Capy 前被清洗", async () => {
  const envelope = JSON.stringify({ tool_calls: [{ name: "message_user", arguments: { state: "final", text: "旧答案" } }] });
  const { fetchImpl, calls } = makeFetch({ assistantText: "新答案" });
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "anthropic/claude-fable-5",
        input: [
          { role: "assistant", content: `旧答案${envelope}` },
          { role: "user", content: "继续" },
        ],
      }),
    });
    assert.equal(response.status, 200);
    await response.text();
  });
  const create = calls.find((call) => call.url.endsWith("/app/orgs/org_1/jams") && String(call.init.method ?? "").toUpperCase() === "POST");
  assert.ok(create);
  const payload = JSON.parse(create.init.body);
  assert.match(payload.message, /旧答案/u);
  assert.doesNotMatch(payload.message, /message_user/u);
  assert.doesNotMatch(payload.message, /tool_calls/u);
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

test("/chat/completions：流式返回后中止 signal 仍触发 interruptJam", async () => {
  const calls = [];
  let interruptResolve;
  const interrupted = new Promise((resolve) => { interruptResolve = resolve; });
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    if (url.includes("/v1/client/sessions/") && url.includes("/tokens"))
      return jsonResponse({ jwt: fakeJwt() });
    if (url.includes("/api/v1/models"))
      return jsonResponse({ error: "offline" }, 500);
    if (url.includes("/app/orgs/org_1/jams/jam_1/interrupt")) {
      interruptResolve?.();
      return jsonResponse({});
    }
    if (url.includes("/app/orgs/org_1/jams") && String(init.method ?? "").toUpperCase() === "POST")
      return jsonResponse({ id: "jam_1", primaryMachine: { kind: "device" }, ask: null });
    if (url.includes("/api/v1/threads/jam_1/stream")) {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("event: assistant\ndata: {\"callId\":\"c1\",\"text\":\"hi\"}\n\n"));
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (url.includes("capy.ai/download"))
      return new Response("", { status: 500 });
    return jsonResponse({ error: "unexpected", url }, 500);
  };
  await withPlugin(fetchImpl, async (loader) => {
    const controller = new AbortController();
    const response = await loader.fetch("https://api.capy.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({ model: "anthropic/claude-fable-5", messages: [{ role: "user", content: "hi" }], stream: true }),
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    controller.abort();
    await Promise.race([
      interrupted,
      new Promise((_, reject) => setTimeout(() => reject(new Error("interruptJam not called")), 1000)),
    ]);
    await reader.cancel().catch(() => {});
  });
  assert.equal(calls.some((call) => call.url.includes("/jams/jam_1/interrupt")), true);
});
