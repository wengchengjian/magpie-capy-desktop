// tests/capy-ads-resume.test.mjs —— 后台打开线程页 + SSE 保活等待 + 长程任务自动续跑测试

import assert from "node:assert/strict"
import test from "node:test"
import { fakeChromium } from "./fake-chromium.mjs"
import { CapyAuthPlugin } from "../index.mjs"
import { ChatUseCase } from "../src/capy/application/chat.mjs"
import { ConversationRegistry } from "../src/capy/application/conversation.mjs"
import { sanitizeMessageUserStream, sniffToolStream } from "../src/capy/application/tool-sniff.mjs"
import { PromptToolBridge } from "../src/capy/application/tools.mjs"
import { CapyError } from "../src/capy/domain/errors.mjs"
import { encodeChatStream } from "../src/capy/protocol/openai.mjs"
import { encodeResponsesStream } from "../src/capy/protocol/responses.mjs"

const SESSION = {
  accountId: "ads-tester@example.com",
  uid: "user_ads_resume",
  orgId: "org_ads_resume",
  clientId: "0123456789abcdef0123456789abcdef",
  accessToken: "capy_ads_resume_key",
  clerk: { clientJwt: "client-jwt", sessionId: "sess_ads_resume" },
  source: "cookie",
}

function makeFakeJwt(sub = "user_ads_resume") {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify({ azp: "capy://app", sub, sid: "sess_ads_resume" })).toString("base64url")
  return `${header}.${payload}.sig`
}

test("长程任务遇到 ads_required：打开真实线程页 + SSE 保活 + 广告加载完成后自动续跑（Chat Completions & Responses）", async () => {
  let adLoaded = false
  let jwtCalls = 0
  let sendMessageCalls = 0
  const openedUrls = []
  const logs = []
  const conversations = new ConversationRegistry({ ttlMs: 60_000, now: () => Date.now() })

  const app = {
    async sessionJwt() {
      jwtCalls += 1
      return `jwt_${jwtCalls}`
    },
    async createJam(_jwt, _orgId, input) {
      return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null }
    },
    async sendMessage(_jwt, _orgId, jamId, input) {
      sendMessageCalls += 1
      return { id: `msg_${sendMessageCalls}`, jamId, text: input.text }
    },
    async getJam(_jwt, _orgId, jamId) {
      return { id: jamId, status: "idle", runStatus: "idle" }
    },
    async interruptJam() {},
  }

  let turn = 0
  const realtime = {
    async* stream({ jamId }) {
      if (turn === 1) {
        yield { type: "delta", text: "Step 1 done" }
        yield { type: "done" }
        return
      }
      if (turn === 2) {
        if (!adLoaded) {
          yield {
            type: "error",
            error: new CapyError("upstream_error", "Ads pay for this free model. Your client has not loaded them for your recent messages.", {
              status: 403,
              detail: "ads_required",
            }),
          }
          return
        }
        yield { type: "delta", text: '{"tool_calls":[{"name":"read_file","arguments":{"path":"package.json"}}]}' }
        yield { type: "done" }
        return
      }
      yield { type: "delta", text: `Step 3 final on ${jamId}` }
      yield { type: "done" }
    },
  }

  const chat = new ChatUseCase({
    app,
    publicApi: {},
    device: { async ensure() { return { id: "dev_1" } } },
    ids: { ulid: () => "01ADSRESUME000000000000001", uuid: () => `uuid_${Math.random().toString(16).slice(2, 8)}` },
    clock: { now: () => Date.now() },
    logger: { event: (name, data) => logs.push({ name, data }), warn: () => {} },
    onAdsRequired: ({ jamId, url }) => {
      openedUrls.push({ jamId, url })
      // 模拟线程页在 45ms 后完成加载
      setTimeout(() => { adLoaded = true }, 45)
      return true
    },
    isWaitOnAdsEnabled: () => true,
    adsWaitTimeoutMs: 2000,
    adsRetryIntervalMs: 25,
    adsKeepaliveMs: 15,
    tools: new PromptToolBridge(),
    toolsEnabled: true,
    realtime,
    conversations,
    reuseEnabled: true,
  })

  const conv = { clientFingerprint: "test", sessionId: "longrun-1", subagentId: "", parentSubagentId: "", declared: true }
  const toolDef = [{
    type: "function",
    function: { name: "read_file", description: "Read file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  }]

  // Turn 1: 建立长程线程
  turn = 1
  const turn1Res = encodeChatStream(
    sanitizeMessageUserStream(chat.stream(SESSION, {
      model: "deepseek/deepseek-v4.1-flash-ads",
      stream: true,
      tools: toolDef,
      messages: [{ role: "user", content: "Step 1" }],
    }, { modelId: "deepseek/deepseek-v4.1-flash-ads", conversation: conv })),
    { id: "chatcmpl-1", model: "deepseek/deepseek-v4.1-flash-ads", created: 1 },
  )
  const turn1Text = await turn1Res.text()
  assert.match(turn1Text, /Step 1 done/)

  // Turn 2: 复用线程命中 ads_required -> 打开真实网页 -> SSE 发 : keepalive -> 广告播完后自动续跑产出工具调用
  turn = 2
  const jwtBeforeAds = jwtCalls
  const turn2Events = sniffToolStream(
    sanitizeMessageUserStream(chat.stream(SESSION, {
      model: "deepseek/deepseek-v4.1-flash-ads",
      stream: true,
      tools: toolDef,
      messages: [
        { role: "user", content: "Step 1" },
        { role: "assistant", content: "Step 1 done" },
        { role: "user", content: "Step 2: read package.json" },
      ],
    }, { modelId: "deepseek/deepseek-v4.1-flash-ads", conversation: conv })),
    ["read_file"],
  )
  const turn2Res = encodeChatStream(turn2Events, { id: "chatcmpl-2", model: "deepseek/deepseek-v4.1-flash-ads", created: 2 })
  const turn2Sse = await turn2Res.text()

  assert.equal(openedUrls.length, 1, "广告拦截期间只打开一次浏览器")
  assert.equal(openedUrls[0].url, "https://capy.ai/thread/jam_01ADSRESUME000000000000001")
  assert.ok(turn2Sse.includes(": keepalive\n\n"), "等待广告加载期间必须输出 SSE keepalive 保活帧")
  assert.match(turn2Sse, /"name":"read_file"/, "续跑后正常输出工具调用")
  assert.match(turn2Sse, /"finish_reason":"tool_calls"/)
  assert.ok(jwtCalls > jwtBeforeAds, "重试前应强制刷新 JWT")
  assert.ok(logs.some((l) => l.name === "ads_wait_start"))
  assert.ok(logs.some((l) => l.name === "ads_wait_resumed"))

  // Turn 3: 回传工具结果，通过 Responses API 流在同一个 jam 上继续完成任务
  turn = 3
  const turn3Res = encodeResponsesStream(
    sanitizeMessageUserStream(chat.stream(SESSION, {
      model: "deepseek/deepseek-v4.1-flash-ads",
      stream: true,
      tools: toolDef,
      messages: [
        { role: "user", content: "Step 1" },
        { role: "assistant", content: "Step 1 done" },
        { role: "user", content: "Step 2: read package.json" },
        { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "read_file", arguments: '{"path":"package.json"}' }] },
        { role: "tool", toolCallId: "call_1", name: "read_file", content: '{"version":"0.3.26"}' },
      ],
    }, { modelId: "deepseek/deepseek-v4.1-flash-ads", conversation: conv })),
    { id: "resp_3", model: "deepseek/deepseek-v4.1-flash-ads", created: 3 },
  )
  const turn3Sse = await turn3Res.text()
  assert.match(turn3Sse, /Step 3 final on jam_01ADSRESUME000000000000001/)
  assert.match(turn3Sse, /event: response\.completed/)
})

test("复用线程 sendMessage 阶段命中 ads_required：保活等待后重试 sendMessage 并完成响应（Responses SSE）", async () => {
  let adLoaded = false
  let sendAttempts = 0
  const opened = []
  const conversations = new ConversationRegistry({ ttlMs: 60_000, now: () => Date.now() })

  const app = {
    async sessionJwt() { return "jwt_ok" },
    async createJam(_jwt, _orgId, input) {
      return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null }
    },
    async sendMessage() {
      sendAttempts += 1
      if (!adLoaded) {
        throw new CapyError("upstream_error", "Ads pay for this free model", { status: 403, detail: "ads_required" })
      }
      return { id: `msg_${sendAttempts}` }
    },
    async getJam(_jwt, _orgId, jamId) {
      return { id: jamId, status: "idle", runStatus: "idle" }
    },
    async interruptJam() {},
  }
  const realtime = {
    async* stream() {
      yield { type: "delta", text: sendAttempts === 0 ? "Turn 1 ok" : "Resumed after sendMessage ads" }
      yield { type: "done" }
    },
  }
  const chat = new ChatUseCase({
    app,
    publicApi: {},
    device: { async ensure() { return { id: "dev_1" } } },
    ids: { ulid: () => "01SENDMSGADS00000000000001", uuid: () => "u1" },
    clock: { now: () => Date.now() },
    onAdsRequired: ({ jamId, url }) => {
      opened.push({ jamId, url })
      setTimeout(() => { adLoaded = true }, 30)
      return true
    },
    isWaitOnAdsEnabled: () => true,
    adsWaitTimeoutMs: 1500,
    adsRetryIntervalMs: 20,
    adsKeepaliveMs: 15,
    tools: new PromptToolBridge(),
    toolsEnabled: false,
    realtime,
    conversations,
    reuseEnabled: true,
  })
  const conv = { clientFingerprint: "codex", sessionId: "send-ads-1", subagentId: "", parentSubagentId: "", declared: true }

  for await (const _ev of chat.stream(SESSION, {
    model: "deepseek/deepseek-v4.1-flash-ads",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "deepseek/deepseek-v4.1-flash-ads", conversation: conv })) {}

  const res = encodeResponsesStream(
    chat.stream(SESSION, {
      model: "deepseek/deepseek-v4.1-flash-ads",
      stream: true,
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "Turn 1 ok" },
        { role: "user", content: "continue" },
      ],
    }, { modelId: "deepseek/deepseek-v4.1-flash-ads", conversation: conv }),
    { id: "resp_send_ads", model: "deepseek/deepseek-v4.1-flash-ads", created: 10 },
  )
  const sseText = await res.text()
  assert.equal(opened.length, 1)
  assert.ok(sendAttempts >= 2)
  assert.ok(sseText.includes(": keepalive\n\n"))
  assert.match(sseText, /Resumed after sendMessage ads/)
})

test("广告等待超时与客户端中止：超时返回 403 且不重复弹窗、不带禁用词；客户端 abort 即时退出", async () => {
  let openCalls = 0
  let sendCalls = 0
  const chat = new ChatUseCase({
    app: {
      async sessionJwt() { return "jwt" },
      async createJam(_jwt, _orgId, input) { return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null } },
      async sendMessage() { sendCalls += 1; return { id: `m_${sendCalls}` } },
      async interruptJam() {},
    },
    publicApi: {},
    device: { async ensure() { return { id: "dev_1" } } },
    ids: { ulid: () => "01ADSTIMEOUT00000000000001", uuid: () => "u1" },
    clock: { now: () => Date.now() },
    onAdsRequired: () => { openCalls += 1; return true },
    isWaitOnAdsEnabled: () => true,
    adsWaitTimeoutMs: 85,
    adsRetryIntervalMs: 30,
    adsKeepaliveMs: 20,
    tools: new PromptToolBridge(),
    toolsEnabled: false,
    realtime: {
      async* stream() {
        yield { type: "error", error: new CapyError("upstream_error", "Ads pay for this free model", { status: 403, detail: "ads_required" }) }
      },
    },
  })

  const events = []
  for await (const ev of chat.stream(SESSION, {
    model: "deepseek/deepseek-v4.1-flash-ads",
    messages: [{ role: "user", content: "timeout test" }],
  }, { modelId: "deepseek/deepseek-v4.1-flash-ads" })) {
    events.push(ev)
  }
  const keepalives = events.filter((e) => e.type === "keepalive")
  const errEvent = events.find((e) => e.type === "error")
  assert.ok(keepalives.length >= 1, "超时前应发送至少一个 keepalive")
  assert.equal(openCalls, 1, "超时回落时不应重复弹窗")
  assert.ok(errEvent)
  assert.equal(errEvent.error.status, 403)
  assert.match(errEvent.error.message, /后台.*等待/u)
  assert.match(errEvent.error.message, /\n线程链接: https:\/\/capy\.ai\/thread\/jam_01ADSTIMEOUT00000000000001$/u)
  assert.doesNotMatch(errEvent.error.message, /\b(?:pay|payment|credit|quota)\b/iu)

  // 客户端中止应立即退出
  let pageSignal
  const abortChat = new ChatUseCase({
    app: {
      async sessionJwt() { return "jwt" },
      async createJam(_jwt, _orgId, input) { return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null } },
      async sendMessage() { return { id: "m" } },
      async interruptJam() {},
    },
    publicApi: {},
    device: { async ensure() { return { id: "dev_1" } } },
    ids: { ulid: () => "01ADSABORT0000000000000001", uuid: () => "u1" },
    clock: { now: () => Date.now() },
    onAdsRequired: ({ signal }) => { pageSignal = signal; return true },
    isWaitOnAdsEnabled: () => true,
    adsWaitTimeoutMs: 5000,
    adsRetryIntervalMs: 2000,
    adsKeepaliveMs: 1000,
    tools: new PromptToolBridge(),
    toolsEnabled: false,
    realtime: {
      async* stream() {
        yield { type: "error", error: new CapyError("upstream_error", "Ads pay for this free model", { status: 403, detail: "ads_required" }) }
      },
    },
  })
  const ac = new AbortController()
  const t0 = Date.now()
  await assert.rejects(async () => {
    for await (const _ev of abortChat.stream(SESSION, {
      model: "deepseek/deepseek-v4.1-flash-ads",
      messages: [{ role: "user", content: "abort test" }],
    }, { modelId: "deepseek/deepseek-v4.1-flash-ads", signal: ac.signal })) {
      ac.abort()
      assert.equal(pageSignal.aborted, true, "客户端取消立即释放页面，即使生成器暂停在保活帧")
    }
  }, (err) => err instanceof DOMException && err.name === "AbortError")
  assert.ok(Date.now() - t0 < 200, "abort 后应立刻退出等待")
})

test("CapyAuthPlugin 选项 wait-on-ads 实时生效：仅开 wait-on-ads 也会在后台加载网页并保活续跑（Public SSE 端到端）", async (t) => {
  const originalFetch = globalThis.fetch
  const jwt = makeFakeJwt()
  let adLoaded = false
  const { spawnImpl, launches, pages, commands } = fakeChromium(t, () => {
    setTimeout(() => { adLoaded = true }, 40)
  })
  let streamCalls = 0
  let sendMessageCalls = 0
  let waitOption = true

  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input.url
    if (url.includes("/v1/client/sessions/") && url.includes("/tokens"))
      return new Response(JSON.stringify({ jwt }), { status: 200, headers: { "content-type": "application/json" } })
    if (url.includes("/app/models")) {
      return new Response(JSON.stringify({
        items: [{ id: "deepseek/deepseek-v4.1-flash-ads", name: "DeepSeek V4.1 Flash", ads: true, pricing: { input: 0, output: 0 } }],
      }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("/app/orgs/") && url.endsWith("/jams")) {
      return new Response(JSON.stringify({
        id: "jam_plugin_ads_e2e",
        primaryMachine: { kind: "device" },
        ask: null,
      }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("/app/orgs/") && url.endsWith("/jams/jam_plugin_ads_e2e/message")) {
      sendMessageCalls += 1
      return new Response(JSON.stringify({ id: `m_${sendMessageCalls}` }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("/app/orgs/") && url.endsWith("/interrupt")) {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("/api/v1/threads/jam_plugin_ads_e2e/stream")) {
      streamCalls += 1
      const sseBody = !adLoaded
        ? `event: error\ndata: ${JSON.stringify({ code: "ads_required", message: "Ads pay for this free model" })}\n\n`
        : `event: assistant\ndata: ${JSON.stringify({ callId: "c1", text: "E2E resumed successfully" })}\n\nevent: done\ndata: {}\n\n`
      return new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    return new Response("{}", { status: 404, headers: { "content-type": "application/json" } })
  }

  try {
    const plugin = await CapyAuthPlugin({
      client: {},
      magpie: {
        option: (_provider, key) => {
          if (key === "wait-on-ads") return waitOption
          if (key === "open-on-ads") return false
          return true
        },
      },
    }, {
      prewarmDevice: false,
      proxy: false,
      realtime: false,
      deviceId: "dev_e2e",
      adsWaitTimeoutMs: 1500,
      adsRetryIntervalMs: 25,
      adsKeepaliveMs: 15,
      spawnImpl,
    })
    t.after(() => plugin.dispose())
    assert.ok(plugin.auth.options.some((o) => o.key === "wait-on-ads" && o.placement === "top"))

    const auth = {
      type: "oauth",
      access: "capy_e2e_key",
      refresh: JSON.stringify({
        v: 1,
        clientJwt: jwt,
        sessionId: "sess_ads_resume",
        orgId: "org_e2e",
        userId: "user_ads_resume",
        clientId: "0123456789abcdef0123456789abcdef",
      }),
      uid: "user_ads_resume",
      accountId: "e2e@example.com",
      metadata: { orgId: "org_e2e", userId: "user_ads_resume", clientId: "0123456789abcdef0123456789abcdef" },
    }
    const loader = await plugin.auth.loader(async () => auth)
    const response = await loader.fetch("https://api.capy.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek/deepseek-v4.1-flash-ads",
        stream: true,
        messages: [{ role: "user", content: "Run long task" }],
      }),
    })
    assert.equal(response.status, 200)
    const body = await response.text()
    assert.equal(launches.length, 1)
    assert.ok(launches[0].args.includes("--headless=new"))
    assert.deepEqual(pages.map((page) => page.url), ["https://capy.ai/thread/jam_plugin_ads_e2e"])
    assert.equal(commands.find((c) => c.method === "Storage.setCookies").params.cookies[0].value, jwt)
    assert.ok(commands.some((c) => c.method === "Target.disposeBrowserContext"), "续跑后释放线程页")
    assert.ok(body.includes(": keepalive\n\n"))
    assert.match(body, /E2E resumed successfully/)
    assert.ok(streamCalls >= 2)
    assert.ok(sendMessageCalls >= 1)
    plugin.dispose()
    assert.ok(commands.some((c) => c.method === "Browser.close"), "插件退出时关闭复用的浏览器")
  } finally {
    globalThis.fetch = originalFetch
  }
})
