// tests/capy-codex-claude-ads.test.mjs —— Codex 与 Claude Code 使用 Capy DeepSeek -ads 模型的离线集成测试
//
// 覆盖：
// - 桌面端 /app/models 目录解析 deepseek/deepseek-v4.1-flash-ads 与 deepseek/deepseek-v4.1-flash-1214-ads
// - Codex（OpenAI Responses API /responses、originator=codex_cli_rs、exec_command 工具调用与续轮、>2MB 请求体、广告校验 403）
// - Claude Code（/chat/completions、x-claude-code-session-id / 子代理隔离、Read/Bash 工具桥接、思考块清洗与分段、广告校验 403）
// - 无头设备隧道屏蔽内部 worktree 探测命令，避免 Codex 首轮工具被劫持

import assert from "node:assert/strict"
import test from "node:test"
import { CapyAuthPlugin } from "../index.mjs"
import { isInternalWorktreeProbe } from "../src/capy/adapters/capy/device-tunnel.mjs"
import { buildClientCall, matchClientTool, parseClientTools, shapeClientResult } from "../src/capy/application/tool-bridge.mjs"

process.env.MAGPIE_CAPY_THREAD_PERSIST = "0"

const DEEPSEEK_ADS = "deepseek/deepseek-v4.1-flash-ads"
const DEEPSEEK_1214_ADS = "deepseek/deepseek-v4.1-flash-1214-ads"

const DESKTOP_ADS_MODELS = [
  {
    id: DEEPSEEK_1214_ADS,
    name: "DeepSeek V4.1 Flash 1214",
    efforts: ["none", "low", "high", "max"],
    limits: { context: 1048576, output: 65536 },
    pricing: { input: 0, output: 0 },
    route: { kind: "capy", label: "Capy" },
    ads: true,
  },
  {
    id: DEEPSEEK_ADS,
    name: "DeepSeek V4.1 Flash",
    efforts: ["low", "high", "max"],
    limits: { context: 1048576, output: 65536 },
    pricing: { input: 0, output: 0 },
    route: { kind: "capy", label: "Capy" },
    ads: true,
  },
]

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function fakeJwt() {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify({
    azp: "capy://app",
    sub: "user_1",
    exp: Math.floor(Date.now() / 1000) + 3600,
  })).toString("base64url")
  return `${header}.${payload}.sig`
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
  }
}

function parseResponsesSse(text) {
  const events = []
  for (const block of text.split(/\n\n/u)) {
    const trimmed = block.trim()
    if (!trimmed) continue
    let event = ""
    let data = ""
    for (const line of trimmed.split(/\n/u)) {
      if (line.startsWith("event: ")) event = line.slice(7).trim()
      else if (line.startsWith("data: ")) data += line.slice(6)
    }
    if (data) events.push({ event, data: JSON.parse(data) })
  }
  return events
}

function parseChatSse(text) {
  return text
    .split(/\n\n/u)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => block.replace(/^data:\s*/u, ""))
    .filter((frame) => frame !== "[DONE]")
    .map((frame) => JSON.parse(frame))
}

function createFakeRealtimeWebSocket(onSubscribe) {
  return class FakeRealtimeWebSocket {
    readyState = 0
    binaryType = "arraybuffer"
    listeners = new Map()
    sent = []

    constructor(url) {
      this.url = url
      queueMicrotask(() => {
        if (this.readyState !== 0) return
        this.readyState = 1
        this.emit("open", {})
      })
    }

    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }

    removeEventListener(type, fn) {
      const list = this.listeners.get(type)
      if (!list) return
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    }

    emit(type, event) {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
    }

    send(raw) {
      const frame = JSON.parse(String(raw))
      this.sent.push(frame)
      if (frame.type === "subscribe") {
        const scope = frame.scopes?.[0] ?? ""
        const jamId = scope.startsWith("jam:") ? scope.slice(4) : ""
        queueMicrotask(() => {
          if (this.readyState !== 1) return
          this.emit("message", { data: JSON.stringify({ type: "subscribed", scopes: frame.scopes }) })
          onSubscribe?.({
            jamId,
            ws: this,
            pushDelta: (delta) => {
              if (this.readyState !== 1) return
              this.emit("message", { data: JSON.stringify({ type: "delta", jamId, delta }) })
            },
          })
        })
      }
    }

    close(code = 1000, reason = "") {
      if (this.readyState === 3) return
      this.readyState = 3
      this.emit("close", { code, reason })
    }
  }
}

function makeMockFetch({
  models = DESKTOP_ADS_MODELS,
  jamStatusById = {},
  jamEventsById = {},
  onCreateJam,
  onSendMessage,
} = {}) {
  const calls = []
  let jamSeq = 0
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const method = String(init.method ?? "GET").toUpperCase()
    calls.push({ url, method, init })

    if (url.includes("/v1/client/sessions/") && url.includes("/tokens"))
      return jsonResponse({ jwt: fakeJwt() })
    if (url.includes("/app/models"))
      return jsonResponse(models)
    if (url.includes("/api/v1/models"))
      return jsonResponse({ items: [] })
    if (url.includes("/app/orgs/org_1/jams/by-id")) {
      const body = JSON.parse(String(init.body ?? "{}"))
      const jamId = body?.shapes?.detail?.[0] ?? "jam_1"
      const state = jamStatusById[jamId] ?? { status: "idle", runStatus: "idle" }
      const ndjson = `${JSON.stringify({
        shape: "detail",
        type: "records",
        records: [{ id: jamId, ...state }],
        missing: [],
      })}\n`
      return new Response(ndjson, { status: 200, headers: { "content-type": "application/x-ndjson" } })
    }
    if (url.includes("/app/orgs/org_1/jams/") && url.endsWith("/events?limit=500")) {
      const match = /\/jams\/([^/]+)\/events/u.exec(url)
      const jamId = match ? decodeURIComponent(match[1]) : ""
      return jsonResponse({ items: jamEventsById[jamId] ?? [] })
    }
    if (url.includes("/app/orgs/org_1/jams/") && url.endsWith("/message") && method === "POST") {
      const payload = JSON.parse(String(init.body ?? "{}"))
      const match = /\/jams\/([^/]+)\/message/u.exec(url)
      const jamId = match ? decodeURIComponent(match[1]) : ""
      onSendMessage?.(jamId, payload)
      return jsonResponse({ id: `msg_${calls.length}`, deduped: false })
    }
    if (url.includes("/app/orgs/org_1/jams/") && url.endsWith("/interrupt"))
      return jsonResponse({})
    if (url.includes("/app/orgs/org_1/jams") && method === "POST") {
      const payload = JSON.parse(String(init.body ?? "{}"))
      jamSeq += 1
      const id = payload.jamId || `jam_${jamSeq}`
      onCreateJam?.(id, payload)
      return jsonResponse({ id, primaryMachine: { kind: "device" }, ask: null })
    }
    if (url.includes("capy.ai/download"))
      return new Response("", { status: 500 })
    return jsonResponse({ error: "unexpected", url }, 500)
  }
  return { fetchImpl, calls }
}

async function withMockPlugin({ fetchImpl, WebSocketImpl, realtime = true, pluginOptions = {} }, fn) {
  const originalFetch = globalThis.fetch
  const originalWebSocket = globalThis.WebSocket
  globalThis.fetch = fetchImpl
  if (WebSocketImpl) globalThis.WebSocket = WebSocketImpl
  let plugin
  try {
    plugin = await CapyAuthPlugin({ client: {} }, {
      realtime,
      prewarmDevice: false,
      deviceId: "device_1",
      promptVariant: "auto",
      proxy: false,
      ...pluginOptions,
    })
    const loader = await plugin.auth.loader(async () => authRecord(), { id: "capy" })
    return await fn(loader, plugin)
  } finally {
    plugin?.dispose?.()
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWebSocket
  }
}

test("Capy 目录：正确识别 deepseek-v4.1-flash-ads 与 deepseek-v4.1-flash-1214-ads 的免费标记、上下文与推理档位", async () => {
  const { fetchImpl } = makeMockFetch()
  await withMockPlugin({ fetchImpl, realtime: false }, async (_loader, plugin) => {
    const models = await plugin.provider.models({}, { auth: authRecord() })
    assert.equal(models[DEEPSEEK_ADS].free, true)
    assert.equal(models[DEEPSEEK_ADS].limit.context, 1048576)
    assert.deepEqual(Object.keys(models[DEEPSEEK_ADS].variants), ["low", "high", "max"])
    assert.equal(models[DEEPSEEK_1214_ADS].free, true)
    assert.equal(models[DEEPSEEK_1214_ADS].limit.context, 1048576)
    assert.deepEqual(Object.keys(models[DEEPSEEK_1214_ADS].variants), ["none", "low", "high", "max"])
  })
})

test("DeepSeek ADS：静态目录和缺少窗口的同名条目使用实测值，显式窗口优先", async () => {
  for (const context of [undefined, 524288]) {
    const { fetchImpl } = makeMockFetch({ models: [{ id: DEEPSEEK_ADS, ads: true, limits: { context } }] })
    await withMockPlugin({ fetchImpl, realtime: false }, async (_loader, plugin) => {
      const initial = await plugin.provider.models({})
      assert.equal(initial[DEEPSEEK_ADS].limit.context, 1048576)
      const live = await plugin.provider.models({}, { auth: authRecord() })
      assert.equal(live[DEEPSEEK_ADS].limit.context, context ?? 1048576)
    })
  }
})

test("Codex + deepseek-v4.1-flash-ads：/responses 流式工具调用（exec_command）→ 回传 function_call_output 复用同一 jam 并清洗思考信封", async () => {
  const createdJams = []
  const sentMessages = []
  let round = 0
  const FakeWS = createFakeRealtimeWebSocket(({ pushDelta }) => {
    round += 1
    if (round === 1) {
      pushDelta({ type: "llm-event", event: { type: "reasoning-delta", text: "Checking package.json " } })
      pushDelta({ type: "llm-event", event: { type: "reasoning-delta", text: '{"tool_calls":[{"name":"exec_command","arguments":{"cmd":"cat package.json"}}]}' } })
      pushDelta({ type: "llm-event", event: { type: "text-delta", text: '{"tool_calls":[{"name":"exec_command","arguments":{"cmd":"cat package.json"}}]}' } })
      pushDelta({ type: "run-end", status: "done" })
      return
    }
    pushDelta({ type: "llm-event", event: { type: "reasoning-delta", text: "Turn A reasoning." } })
    pushDelta({ type: "turn-start" })
    pushDelta({ type: "llm-event", event: { type: "reasoning-delta", text: "Turn B reasoning." } })
    pushDelta({ type: "llm-event", event: { type: "text-delta", text: "0.3.22" } })
    pushDelta({ type: "run-end", status: "done" })
  })
  const { fetchImpl } = makeMockFetch({
    onCreateJam: (id, payload) => createdJams.push({ id, payload }),
    onSendMessage: (id, payload) => sentMessages.push({ id, payload }),
  })

  const codexHeaders = {
    "content-type": "application/json",
    originator: "codex_cli_rs",
    "user-agent": "codex_cli_rs/0.180.0",
    session_id: "codex-sess-ads-1",
  }
  const codexTools = [
    {
      type: "function",
      name: "exec_command",
      description: "Runs a command in a PTY",
      parameters: {
        type: "object",
        properties: {
          cmd: { type: "string" },
          workdir: { type: "string" },
        },
        required: ["cmd"],
      },
    },
  ]

  await withMockPlugin({ fetchImpl, WebSocketImpl: FakeWS }, async (loader) => {
    const turn1 = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: codexHeaders,
      body: JSON.stringify({
        model: `capy/${DEEPSEEK_ADS}`,
        instructions: "You are Codex.",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Read package.json version" }] }],
        reasoning: { effort: "low" },
        tools: codexTools,
        stream: true,
      }),
    })
    assert.equal(turn1.status, 200)
    const sse1 = parseResponsesSse(await turn1.text())
    const completed1 = sse1.at(-1).data.response
    assert.equal(completed1.status, "completed")
    assert.equal(completed1.model, DEEPSEEK_ADS)
    const reasoningItem1 = completed1.output.find((item) => item.type === "reasoning")
    assert.ok(reasoningItem1)
    assert.equal(reasoningItem1.summary[0].text, "Checking package.json ")
    assert.doesNotMatch(reasoningItem1.summary[0].text, /tool_calls/u)
    const fnCall = completed1.output.find((item) => item.type === "function_call")
    assert.ok(fnCall)
    assert.equal(fnCall.name, "exec_command")
    assert.deepEqual(JSON.parse(fnCall.arguments), { cmd: "cat package.json" })

    const turn2 = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: codexHeaders,
      body: JSON.stringify({
        model: `capy/${DEEPSEEK_ADS}`,
        instructions: "You are Codex.",
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "Read package.json version" }] },
          { type: "function_call", call_id: fnCall.call_id, name: "exec_command", arguments: fnCall.arguments },
          { type: "function_call_output", call_id: fnCall.call_id, output: '{"version":"0.3.22"}' },
        ],
        reasoning: { effort: "low" },
        tools: codexTools,
        stream: true,
      }),
    })
    assert.equal(turn2.status, 200)
    const sse2 = parseResponsesSse(await turn2.text())
    const completed2 = sse2.at(-1).data.response
    assert.equal(completed2.status, "completed")
    const reasoningItem2 = completed2.output.find((item) => item.type === "reasoning")
    assert.equal(reasoningItem2.summary[0].text, "Turn A reasoning.\n\nTurn B reasoning.")
    const msgItem2 = completed2.output.find((item) => item.type === "message")
    assert.equal(msgItem2.content[0].text, "0.3.22")
  })

  assert.equal(createdJams.length, 1)
  assert.equal(createdJams[0].payload.model.modelId, DEEPSEEK_ADS)
  assert.equal(createdJams[0].payload.model.reasoningMode, "low")
  assert.equal(sentMessages.length, 1)
  assert.equal(sentMessages[0].id, createdJams[0].id)
  assert.match(sentMessages[0].payload.text, /0\.3\.22/u)
})

test("Codex Responses：shell 信封转换遵守客户端 schema 和 tool_choice 限制", async () => {
  const FakeWS = createFakeRealtimeWebSocket(({ pushDelta }) => {
    const text = JSON.stringify({ tool_calls: [{ name: "shell", arguments: { command: "Get-ChildItem", cwd: "repo" } }] })
    pushDelta({ type: "llm-event", event: { type: "text-delta", text } })
    pushDelta({ type: "run-end", status: "done" })
  })
  const { fetchImpl } = makeMockFetch()
  await withMockPlugin({ fetchImpl, WebSocketImpl: FakeWS }, async (loader) => {
    const tools = [
      { type: "function", name: "view_image", parameters: { properties: { path: {} } } },
      { type: "function", name: "exec_command", parameters: { properties: { cmd: {}, workdir: {} }, required: ["cmd"] } },
    ]
    for (const stream of [true, false]) {
      const onlyImage = { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "view_image" }] }
      for (const choice of ["auto", "none", { type: "function", name: "view_image" }, onlyImage]) {
        const res = await loader.fetch("https://api.capy.ai/api/v1/responses", {
          method: "POST",
          body: JSON.stringify({ model: DEEPSEEK_ADS, input: "List files", tools, tool_choice: choice, stream }),
        })
        const raw = await res.text()
        assert.doesNotMatch(raw, /tool_calls/u)
        const response = stream ? parseResponsesSse(raw).at(-1).data.response : JSON.parse(raw)
        if (choice === "auto") {
          const call = response.output.find((item) => item.type === "function_call")
          assert.equal(call?.name, "exec_command")
          assert.deepEqual(JSON.parse(call.arguments), { cmd: "Get-ChildItem", workdir: "repo" })
        } else {
          assert.equal(response.error?.code, "upstream_error")
          assert.doesNotMatch(raw, /Get-ChildItem/u)
        }
      }
    }
  })
})

test("Codex + deepseek-v4.1-flash-1214-ads：超过 2MB 的长会话请求体不再报 413，且识别广告校验 403 并附带线程链接", async () => {
  const FakeWS = createFakeRealtimeWebSocket(({ pushDelta }) => {
    pushDelta({
      type: "llm-event",
      event: {
        type: "provider-error",
        code: "ads_required",
        message: "Ads pay for this free model, and your app has not loaded them for your recent messages.",
      },
    })
  })
  const { fetchImpl } = makeMockFetch()
  const largeContext = "x".repeat(2.2 * 1024 * 1024)

  await withMockPlugin({ fetchImpl, WebSocketImpl: FakeWS }, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        originator: "codex_cli_rs",
        session_id: "codex-sess-large",
      },
      body: JSON.stringify({
        model: `capy/${DEEPSEEK_1214_ADS}`,
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "short prompt" }] },
        ],
        metadata: { pad: largeContext },
        stream: true,
      }),
    })
    assert.equal(response.status, 200)
    const sse = parseResponsesSse(await response.text())
    const errEvent = sse.find((item) => item.event === "error")
    const failedEvent = sse.find((item) => item.event === "response.failed")
    assert.ok(errEvent)
    assert.ok(failedEvent)
    assert.equal(errEvent.data.code, "upstream_error")
    assert.match(errEvent.data.message, /线程链接: https:\/\/capy\.ai\/thread\/jam_/u)
    assert.doesNotMatch(errEvent.data.message, /\b(?:pay|payment|credit|quota)\b/iu)
  })
})

test("Claude Code + deepseek-v4.1-flash-ads：/chat/completions 走 Read/Bash 工具调用、会话头复用、思考信封剥离与广告 403", async () => {
  const createdJams = []
  const sentMessages = []
  let round = 0
  const FakeWS = createFakeRealtimeWebSocket(({ pushDelta }) => {
    round += 1
    if (round === 1) {
      pushDelta({ type: "llm-event", event: { type: "reasoning-delta", text: "Need to read package.json. " } })
      pushDelta({ type: "llm-event", event: { type: "reasoning-delta", text: '{"tool_calls":[{"name":"Read","arguments":{"file_path":"package.json"}}]}' } })
      pushDelta({ type: "llm-event", event: { type: "text-delta", text: '{"tool_calls":[{"name":"Read","arguments":{"file_path":"package.json"}}]}' } })
      pushDelta({ type: "run-end", status: "done" })
      return
    }
    if (round === 2) {
      pushDelta({ type: "llm-event", event: { type: "reasoning-delta", text: "Step 1." } })
      pushDelta({ type: "turn-start" })
      pushDelta({ type: "llm-event", event: { type: "reasoning-delta", text: "Step 2." } })
      pushDelta({ type: "llm-event", event: { type: "text-delta", text: "0.3.22" } })
      pushDelta({
        type: "llm-event",
        event: { type: "text-delta", text: '{"tool_calls":[{"name":"message_user","arguments":{"state":"final","text":"0.3.22"}}]}' },
      })
      pushDelta({ type: "run-end", status: "done" })
      return
    }
    pushDelta({
      type: "llm-event",
      event: {
        type: "provider-error",
        code: "ads_required",
        message: "Ads pay for this free model, and your app has not loaded them for your recent messages.",
      },
    })
  })
  const { fetchImpl } = makeMockFetch({
    onCreateJam: (id, payload) => createdJams.push({ id, payload }),
    onSendMessage: (id, payload) => sentMessages.push({ id, payload }),
  })

  const claudeTools = [
    {
      type: "function",
      function: {
        name: "Read",
        description: "Reads a file from the local filesystem",
        parameters: {
          type: "object",
          properties: {
            file_path: { type: "string" },
            offset: { type: "number" },
            limit: { type: "number" },
          },
          required: ["file_path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "Bash",
        description: "Executes a given bash command",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string" },
            timeout: { type: "number" },
          },
          required: ["command"],
        },
      },
    },
  ]
  const claudeHeaders = {
    "content-type": "application/json",
    "user-agent": "claude-cli/2.1.358",
    "x-claude-code-session-id": "claude-sess-ads-1",
  }

  await withMockPlugin({ fetchImpl, WebSocketImpl: FakeWS }, async (loader) => {
    const turn1 = await loader.fetch("https://api.capy.ai/api/v1/chat/completions", {
      method: "POST",
      headers: claudeHeaders,
      body: JSON.stringify({
        model: `capy/${DEEPSEEK_ADS}`,
        reasoning_effort: "low",
        stream: true,
        tools: claudeTools,
        messages: [
          { role: "system", content: "You are Claude Code." },
          { role: "user", content: "Read package.json and return version only." },
        ],
      }),
    })
    assert.equal(turn1.status, 200)
    const chunks1 = parseChatSse(await turn1.text())
    const reasoning1 = chunks1.map((c) => c.choices?.[0]?.delta?.reasoning_content ?? "").join("")
    assert.equal(reasoning1, "Need to read package.json. ")
    assert.doesNotMatch(reasoning1, /tool_calls/u)
    const toolChunk = chunks1.find((c) => Array.isArray(c.choices?.[0]?.delta?.tool_calls))
    assert.ok(toolChunk)
    const call = toolChunk.choices[0].delta.tool_calls[0]
    assert.equal(call.function.name, "Read")
    assert.deepEqual(JSON.parse(call.function.arguments), { file_path: "package.json" })

    const turn2 = await loader.fetch("https://api.capy.ai/api/v1/chat/completions", {
      method: "POST",
      headers: claudeHeaders,
      body: JSON.stringify({
        model: `capy/${DEEPSEEK_ADS}`,
        reasoning_effort: "low",
        stream: true,
        tools: claudeTools,
        messages: [
          { role: "system", content: "You are Claude Code." },
          { role: "user", content: "Read package.json and return version only." },
          {
            role: "assistant",
            content: "",
            tool_calls: [{ id: call.id, type: "function", function: call.function }],
          },
          { role: "tool", tool_call_id: call.id, name: "Read", content: '{"version":"0.3.22"}' },
        ],
      }),
    })
    assert.equal(turn2.status, 200)
    const chunks2 = parseChatSse(await turn2.text())
    const reasoning2 = chunks2.map((c) => c.choices?.[0]?.delta?.reasoning_content ?? "").join("")
    const content2 = chunks2.map((c) => c.choices?.[0]?.delta?.content ?? "").join("")
    assert.equal(reasoning2, "Step 1.\n\nStep 2.")
    assert.equal(content2, "0.3.22")
    assert.doesNotMatch(content2, /message_user/u)

    // Subagent header isolates into a new jam and surfaces ads_required as 403 upstream_error
    const subagentTurn = await loader.fetch("https://api.capy.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        ...claudeHeaders,
        "x-claude-code-agent-id": "subagent-1",
        "x-claude-code-parent-agent-id": "root",
      },
      body: JSON.stringify({
        model: `capy/${DEEPSEEK_1214_ADS}`,
        stream: true,
        messages: [{ role: "user", content: "ping" }],
      }),
    })
    assert.equal(subagentTurn.status, 200)
    const errChunks = parseChatSse(await subagentTurn.text())
    assert.equal(errChunks[0].error.status, 403)
    assert.equal(errChunks[0].error.code, "upstream_error")
    assert.match(errChunks[0].error.message, /线程链接: https:\/\/capy\.ai\/thread\/jam_/u)
  })

  assert.equal(createdJams.length, 2)
  assert.equal(sentMessages.length, 1)
  assert.equal(sentMessages[0].id, createdJams[0].id)
})

test("工具桥与探针防护：Codex exec_command 与 Claude Read/Bash/Edit/Write 映射及 worktree 探针拦截", () => {
  const codexParsed = parseClientTools([
    {
      type: "function",
      name: "exec_command",
      description: "Runs a command in a PTY",
      parameters: {
        type: "object",
        properties: { cmd: { type: "string" }, workdir: { type: "string" } },
        required: ["cmd"],
      },
    },
  ])
  const codexHit = matchClientTool("bash", { command: "git status", cwd: "/repo" }, codexParsed)
  assert.equal(codexHit?.tool.name, "exec_command")
  const codexCall = buildClientCall("bash", { command: "git status", cwd: "/repo" }, codexHit.tool)
  assert.deepEqual(JSON.parse(codexCall.call.arguments), { cmd: "git status", workdir: "/repo" })
  assert.equal(shapeClientResult("bash", { command: "git status" }, "Exit code: 1\nerror", false).exitCode, 1)

  const claudeParsed = parseClientTools([
    {
      type: "function",
      function: {
        name: "Read",
        description: "Read a file",
        parameters: { type: "object", properties: { file_path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } }, required: ["file_path"] },
      },
    },
    {
      type: "function",
      function: {
        name: "Bash",
        description: "Run bash command",
        parameters: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } }, required: ["command"] },
      },
    },
    {
      type: "function",
      function: {
        name: "Edit",
        description: "Edit file",
        parameters: { type: "object", properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" }, replace_all: { type: "boolean" } }, required: ["file_path", "old_string", "new_string"] },
      },
    },
    {
      type: "function",
      function: {
        name: "Write",
        description: "Write file",
        parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } }, required: ["file_path", "content"] },
      },
    },
  ])
  const readHit = matchClientTool("read", { path: "package.json", offset: 1, limit: 20 }, claudeParsed)
  assert.equal(readHit?.tool.name, "Read")
  assert.deepEqual(
    JSON.parse(buildClientCall("read", { path: "package.json", offset: 1, limit: 20 }, readHit.tool).call.arguments),
    { file_path: "package.json", offset: 1, limit: 20 },
  )
  const bashHit = matchClientTool("bash", { command: "node -v", timeoutSeconds: 5 }, claudeParsed)
  assert.equal(bashHit?.tool.name, "Bash")
  assert.deepEqual(
    JSON.parse(buildClientCall("bash", { command: "node -v", timeoutSeconds: 5 }, bashHit.tool).call.arguments),
    { command: "node -v", timeout: 5000 },
  )
  const editHit = matchClientTool("edit", { path: "a.js", oldString: "x", newString: "y", replaceAll: true }, claudeParsed)
  assert.equal(editHit?.tool.name, "Edit")
  assert.deepEqual(
    JSON.parse(buildClientCall("edit", { path: "a.js", oldString: "x", newString: "y", replaceAll: true }, editHit.tool).call.arguments),
    { file_path: "a.js", old_string: "x", new_string: "y", replace_all: true },
  )
  const writeHit = matchClientTool("write", { path: "a.js", content: "hi" }, claudeParsed)
  assert.equal(writeHit?.tool.name, "Write")
  assert.deepEqual(
    JSON.parse(buildClientCall("write", { path: "a.js", content: "hi" }, writeHit.tool).call.arguments),
    { file_path: "a.js", content: "hi" },
  )

  assert.equal(
    isInternalWorktreeProbe("bash", { command: "ls -1Ap '/tmp/.capy/worktrees/jam_1'" }, "/tmp/.capy/worktrees"),
    true,
  )
  assert.equal(
    isInternalWorktreeProbe("bash", { command: "git -C 'fatal: not a git repository' ls-files -z" }, "/tmp/.capy/worktrees"),
    true,
  )
  assert.equal(
    isInternalWorktreeProbe("bash", { command: "cat package.json" }, "/tmp/.capy/worktrees"),
    false,
  )
})
