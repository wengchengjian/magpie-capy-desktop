// tests/capy-review-fixes.test.mjs —— 代码审查发现的功能与性能 Bug 回归测试

import assert from "node:assert/strict"
import { setImmediate } from "node:timers/promises"
import test from "node:test"
import { fakeChromium } from "./fake-chromium.mjs"
import { CapyAuthPlugin } from "../index.mjs"
import { CapyAppClient } from "../src/capy/adapters/capy/app-client.mjs"
import { FALLBACK_DESKTOP_VERSION } from "../src/capy/adapters/capy/client-version.mjs"
import { RealtimeClient } from "../src/capy/adapters/capy/realtime-client.mjs"
import { createThreadOpener } from "../src/capy/adapters/platform/open-url.mjs"
import { estimateTokens, estimateTokensOfMessages } from "../src/capy/adapters/platform/token-estimate.mjs"
import { CatalogUseCase } from "../src/capy/application/catalog.mjs"
import { ChatUseCase } from "../src/capy/application/chat.mjs"
import { PublicSseNormalizer } from "../src/capy/application/stream.mjs"
import { matchClientTool, parseClientTools } from "../src/capy/application/tool-bridge.mjs"
import { sanitizeMessageUserStream, stripToolCallsEnvelopes } from "../src/capy/application/tool-sniff.mjs"
import { PromptToolBridge } from "../src/capy/application/tools.mjs"
import { WorkspaceResolver } from "../src/capy/application/workspace-target.mjs"
import { CapyError } from "../src/capy/domain/errors.mjs"
import { parseChatRequest } from "../src/capy/protocol/openai.mjs"
import { encodeResponsesStream, parseResponsesRequest } from "../src/capy/protocol/responses.mjs"
import { SseParser } from "../src/capy/protocol/sse.mjs"

process.env.MAGPIE_CAPY_THREAD_PERSIST = "0"

const SESSION = {
  accountId: "tester@example.com",
  uid: "user_1",
  orgId: "org_1",
  clientId: "0123456789abcdef0123456789abcdef",
  accessToken: "capy_test",
  clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  source: "cookie",
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function fakeJwt() {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify({ azp: "capy://app", sub: "user_1" })).toString("base64url")
  return `${header}.${payload}.sig`
}

async function* eventsOf(list) {
  for (const event of list) yield event
}

test("createThreadOpener：静默启动一次，并发线程隔离、同线程冷却、退出后可重启", async (t) => {
  let enabled = false
  let now = 1000
  const { spawnImpl, launches, commands, pages } = fakeChromium(t)
  const opener = createThreadOpener({
    isEnabled: () => enabled,
    clock: { now: () => now },
    spawnImpl,
  })
  t.after(() => opener.dispose())
  const open = (jamId, account = "a", signal) => opener({ jamId, url: `https://capy.ai/thread/${jamId}`, account, signal }, `client-${account}`)
  assert.equal(open("jam_1"), false)
  assert.equal(launches.length, 0)
  enabled = true
  assert.equal(open("jam_1&calc"), false)
  const controller = new AbortController()
  assert.equal(open("jam_1"), true)
  assert.equal(open("jam_1"), false)
  assert.equal(open("jam_2", "a", controller.signal), true)
  assert.equal(open("jam_1", "b"), true)
  await setImmediate()
  assert.equal(launches.length, 1)
  assert.equal(opener({ jamId: "jam_9", url: "https://example.com/thread/jam_9" }), false)
  const { cmd, args, options, child } = launches[0]
  assert.equal(cmd, process.execPath)
  assert.equal(options.windowsHide, true)
  assert.ok(args.includes("--headless=new") && args.includes("--mute-audio"))
  assert.ok(args.includes("--remote-debugging-pipe"))
  assert.ok(args.some((arg) => arg.startsWith("--user-data-dir=")))
  assert.doesNotMatch(args.join(" "), /client-[ab]|https:/u)
  assert.deepEqual(pages.map((p) => p.url), ["https://capy.ai/thread/jam_1", "https://capy.ai/thread/jam_2", "https://capy.ai/thread/jam_1"])
  assert.equal(new Set(pages.map((p) => p.browserContextId)).size, 3)
  const cookies = commands.filter((c) => c.method === "Storage.setCookies").map((c) => c.params)
  assert.deepEqual(cookies.map((c) => c.browserContextId), pages.map((p) => p.browserContextId))
  assert.deepEqual(cookies.map((c) => c.cookies[0].value), ["client-a", "client-a", "client-b"])
  assert.ok(cookies.every((c) => c.cookies[0].url === "https://clerk.capy.ai" && c.cookies[0].httpOnly && c.cookies[0].secure))
  controller.abort()
  assert.ok(commands.some((c) => c.method === "Target.disposeBrowserContext" && c.params.browserContextId === pages[1].browserContextId))
  now += 61_000
  assert.equal(open("jam_1"), true)
  await setImmediate()
  assert.equal(launches.length, 1)
  assert.equal(pages.length, 4)
  child.kill()
  assert.equal(open("jam_1"), true)
  await setImmediate()
  assert.equal(launches.length, 2)
  opener.dispose()
  await setImmediate()
  assert.ok(commands.some((c) => c.method === "Browser.close"))
  assert.equal(open("jam_3"), false)
})

test("createThreadOpener：启动管道缺失和建页期间取消均可立即重试，回环测试页不带账号凭据", async (t) => {
  const { spawnImpl, launches, pages, commands } = fakeChromium(t)
  const warnings = []
  const opener = createThreadOpener({
    isEnabled: () => true,
    logger: { warn: (message, meta) => warnings.push(meta.message) },
    spawnImpl: (...args) => {
      const child = spawnImpl(...args)
      if (launches.length === 1) child.stdio[3] = null
      return child
    },
  })
  t.after(() => opener.dispose())
  const info = { jamId: "jam_local", url: "http://127.0.0.1:12345/thread/jam_local" }
  assert.equal(opener(info), false)
  assert.match(warnings[0], /管道/u)
  const controller = new AbortController()
  assert.equal(opener({ ...info, signal: controller.signal }), true)
  controller.abort()
  assert.equal(opener(info, "client-sensitive"), true)
  await setImmediate()
  assert.equal(launches.length, 2)
  assert.equal(pages.length, 1)
  assert.ok(!commands.some((c) => c.method === "Storage.setCookies"))
  assert.equal(commands.filter((c) => c.method === "Target.disposeBrowserContext").length, 1)
})

test("createThreadOpener：启动失败清除冷却，重试仍静默，日志只含错误信息", async (t) => {
  const { spawnImpl, launches, pages } = fakeChromium(t)
  const warnings = []
  const opener = createThreadOpener({
    isEnabled: () => true,
    logger: { warn: (message, meta) => warnings.push({ message, meta }) },
    spawnImpl: (...args) => {
      const child = spawnImpl(...args)
      if (launches.length === 1) queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")))
      return child
    },
  })
  t.after(() => opener.dispose())
  const info = { jamId: "jam_fail", url: "https://capy.ai/thread/jam_fail" }
  opener(info, "client-sensitive")
  await setImmediate()
  assert.match(JSON.stringify(warnings), /ENOENT/u)
  assert.doesNotMatch(JSON.stringify(warnings), /client-sensitive/u)
  assert.equal(opener(info, "client-sensitive"), true)
  await setImmediate()
  assert.equal(launches.length, 2)
  assert.ok(launches.every(({ args }) => args.includes("--headless=new")))
  assert.equal(pages.length, 1)
})

test("createThreadOpener：浏览器进程卡住时回收，下一次请求可重新启动", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { spawnImpl, launches, pages } = fakeChromium(t)
  const opener = createThreadOpener({
    isEnabled: () => true,
    spawnImpl: (...args) => {
      const child = spawnImpl(...args)
      if (launches.length === 1) child.stdio[4].pause()
      return child
    },
  })
  t.after(() => opener.dispose())
  const info = { jamId: "jam_hung", url: "https://capy.ai/thread/jam_hung" }
  assert.equal(opener(info), true)
  await setImmediate()
  t.mock.timers.tick(20_000)
  await setImmediate()
  assert.equal(opener(info), true)
  await setImmediate()
  assert.equal(launches.length, 2)
  assert.equal(pages.length, 1)
})

test("CapyAuthPlugin：open-on-ads 通过 ctx.magpie.option 实时生效（无需重建插件）", async (t) => {
  let openOnAdsToggle = false
  const { spawnImpl, pages, commands } = fakeChromium(t)
  const originalFetch = globalThis.fetch
  const sse = [
    "event: error",
    `data: ${JSON.stringify({ code: "ads_required", message: "Ads pay for this free model, and your app has not loaded them." })}`,
    "",
    "",
  ].join("\n")
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url
    if (url.includes("/v1/client/sessions/") && url.includes("/tokens"))
      return jsonResponse({ jwt: fakeJwt() })
    if (url.includes("/app/models"))
      return jsonResponse([{ id: "deepseek/deepseek-v4.1-flash-ads", ads: true, pricing: { input: 0, output: 0 } }])
    if (url.includes("/app/orgs/org_1/jams/by-id"))
      return new Response(`${JSON.stringify({ shape: "detail", type: "records", records: [{ id: "jam_live", status: "running" }], missing: [] })}\n`, { status: 200 })
    if (url.includes("/app/orgs/org_1/jams") && String(init.method ?? "").toUpperCase() === "POST") {
      const body = JSON.parse(String(init.body ?? "{}"))
      return jsonResponse({ id: body.jamId, primaryMachine: { kind: "device" }, ask: null })
    }
    if (url.includes("/api/v1/threads/") && url.includes("/stream"))
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    if (url.includes("/interrupt"))
      return jsonResponse({})
    return new Response("", { status: 500 })
  }
  const auth = {
    type: "oauth",
    access: "capy_test_key",
    refresh: JSON.stringify({ v: 1, clientJwt: "client-jwt", sessionId: "sess_1", orgId: "org_1", userId: "user_1", clientId: "0123456789abcdef0123456789abcdef" }),
    accountId: "tester",
    uid: "user_1",
  }
  let plugin
  try {
    plugin = await CapyAuthPlugin({
      magpie: {
        option: (provider, key) => (provider === "capy" && key === "open-on-ads" ? openOnAdsToggle : undefined),
      },
    }, {
      realtime: false,
      prewarmDevice: false,
      deviceId: "device_1",
      proxy: false,
      spawnImpl,
    })
    const loader = await plugin.auth.loader(async () => auth, { id: "capy" })

    const res1 = await loader.fetch("https://api.capy.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek/deepseek-v4.1-flash-ads", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res1.status, 403)
    const body1 = await res1.json()
    assert.equal(body1.error.code, "upstream_error")
    assert.match(body1.error.message, /线程链接: https:\/\/capy\.ai\/thread\/jam_/u)
    assert.equal(pages.length, 0)

    openOnAdsToggle = true
    const res2 = await loader.fetch("https://api.capy.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek/deepseek-v4.1-flash-ads", messages: [{ role: "user", content: "hi again" }] }),
    })
    assert.equal(res2.status, 403)
    await setImmediate()
    assert.equal(pages.length, 1)
    assert.match(pages[0].url, /^https:\/\/capy\.ai\/thread\/jam_/u)
    assert.equal(commands.find((c) => c.method === "Storage.setCookies").params.cookies[0].value, "client-jwt")
    assert.match((await res2.json()).error.message, /后台/u)
  } finally {
    plugin?.dispose?.()
    globalThis.fetch = originalFetch
  }
})

test("PublicSseNormalizer：识别 ads_required 与 Ads pay 文案为 403 upstream_error", () => {
  const normalizer = new PublicSseNormalizer()
  const events = normalizer.push({
    event: "error",
    data: JSON.stringify({ code: "upstream_error", message: "Ads pay for this free model." }),
  })
  assert.equal(events.length, 1)
  assert.equal(events[0].type, "error")
  assert.equal(events[0].error.status, 403)
  assert.equal(events[0].error.kind, "upstream_error")
})

test("CatalogUseCase：认证过期不吞错返回旧快照，且并发 load 走单飞去重", async () => {
  let listCalls = 0
  let expireAuth = false
  const catalog = new CatalogUseCase({
    appPort: {
      async sessionJwt() { return "jwt" },
      async listModels() {
        listCalls += 1
        if (expireAuth)
          throw new CapyError("session_expired", "登录已失效")
        await new Promise((resolve) => setTimeout(resolve, 15))
        return { items: [{ id: "deepseek/deepseek-v4.1-flash-ads", free: true }] }
      },
    },
    publicPort: {
      async listModels() { return { items: [] } },
    },
    fallback: [],
    toolsEnabled: true,
    cache: { get: () => undefined, set: () => {} },
    desktopRetryDelayMs: 0,
  })

  const [a, b] = await Promise.all([
    catalog.load(SESSION.accessToken, undefined, SESSION),
    catalog.load(SESSION.accessToken, undefined, SESSION),
  ])
  assert.equal(listCalls, 1)
  assert.deepEqual(a.models.map((m) => m.id), ["deepseek/deepseek-v4.1-flash-ads"])
  assert.deepEqual(b.models.map((m) => m.id), ["deepseek/deepseek-v4.1-flash-ads"])

  expireAuth = true
  await assert.rejects(
    () => catalog.load(SESSION.accessToken, undefined, SESSION, { forceRefresh: true }),
    (error) => error instanceof CapyError && error.kind === "session_expired",
  )
})

test("CapyAppClient.listModels：pricing.input/output 为 null/空串/false 时不误判为 free", async () => {
  const fetchImpl = async () => jsonResponse([
    { id: "paid/null-price", pricing: { input: null, output: null }, route: { kind: "capy" } },
    { id: "paid/empty-price", pricing: { input: "", output: "" }, route: { kind: "capy" } },
    { id: "paid/bool-price", pricing: { input: false, output: 0 }, route: { kind: "capy" } },
    { id: "free/num-zero", pricing: { input: 0, output: 0 }, route: { kind: "capy" } },
    { id: "free/str-zero", pricing: { input: "0", output: "0.0" }, route: { kind: "capy" } },
  ])
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION })
  const { items } = await app.listModels("jwt", "org_1")
  const byId = Object.fromEntries(items.map((item) => [item.id, item]))
  assert.equal(byId["paid/null-price"].free, undefined)
  assert.equal(byId["paid/empty-price"].free, undefined)
  assert.equal(byId["paid/bool-price"].free, undefined)
  assert.equal(byId["free/num-zero"].free, true)
  assert.equal(byId["free/str-zero"].free, true)
})

test("ChatUseCase.threadState：HTTP 402 / insufficient_quota 立刻透出不重试 10 次", async () => {
  let getJamCalls = 0
  const chat = new ChatUseCase({
    app: {
      async getJam() {
        getJamCalls += 1
        throw new CapyError("insufficient_quota", "余额不足", { status: 402 })
      },
    },
    publicApi: {},
    device: {},
    ids: {},
    clock: { now: () => 1_700_000_000_000 },
    tools: new PromptToolBridge(),
    toolsEnabled: true,
  })
  await assert.rejects(
    () => chat.threadState("jwt", "org_1", "jam_1"),
    (error) => error instanceof CapyError && error.kind === "insufficient_quota" && error.status === 402,
  )
  assert.equal(getJamCalls, 1)
})

test("tool-bridge：驼峰工具名（readFile/writeFile/editFile/runCommand/applyPatch）与 exec_command 正确映射", () => {
  const camelTools = parseClientTools([
    { type: "function", function: { name: "readFile", parameters: { type: "object", properties: { path: { type: "string" } } } } },
    { type: "function", function: { name: "writeFile", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } } },
    { type: "function", function: { name: "editFile", parameters: { type: "object", properties: { path: { type: "string" } } } } },
    { type: "function", function: { name: "runCommand", parameters: { type: "object", properties: { command: { type: "string" } } } } },
    { type: "function", function: { name: "applyPatch", parameters: { type: "object", properties: { patch: { type: "string" } } } } },
  ])
  assert.equal(matchClientTool("read", { path: "a" }, camelTools)?.tool.name, "readFile")
  assert.equal(matchClientTool("write", { path: "a", content: "x" }, camelTools)?.tool.name, "writeFile")
  assert.equal(matchClientTool("edit", { path: "a" }, camelTools)?.tool.name, "editFile")
  assert.equal(matchClientTool("bash", { command: "ls" }, camelTools)?.tool.name, "runCommand")
  assert.equal(matchClientTool("apply_patch", { patch: "" }, camelTools)?.tool.name, "applyPatch")
})

test("parseChatRequest 与 parseResponsesRequest：保留 parallel_tool_calls 布尔值", () => {
  assert.equal(parseChatRequest({ model: "m", messages: [{ role: "user", content: "hi" }], parallel_tool_calls: false }).parallelToolCalls, false)
  assert.equal(parseChatRequest({ model: "m", messages: [{ role: "user", content: "hi" }], parallel_tool_calls: true }).parallelToolCalls, true)
  assert.equal(parseChatRequest({ model: "m", messages: [{ role: "user", content: "hi" }] }).parallelToolCalls, undefined)

  assert.equal(parseResponsesRequest({ model: "m", input: "hi", parallel_tool_calls: false }).parallelToolCalls, false)
  assert.equal(parseResponsesRequest({ model: "m", input: "hi", parallel_tool_calls: true }).parallelToolCalls, true)
  assert.equal(parseResponsesRequest({ model: "m", input: "hi" }).parallelToolCalls, undefined)
})

test("sanitizeMessageUserStream 与 stripToolCallsEnvelopes：不丢尾部 {、未闭合大块按上限放行、回落清洗信封", async () => {
  const trailing = []
  for await (const event of sanitizeMessageUserStream(eventsOf([
    { type: "reasoning", text: "note {" },
    { type: "delta", text: "hello {" },
    { type: "done" },
  ]))) trailing.push(event)
  assert.equal(trailing.filter((e) => e.type === "reasoning").map((e) => e.text).join(""), "note {")
  assert.equal(trailing.filter((e) => e.type === "delta").map((e) => e.text).join(""), "hello {")

  const unclosed = []
  const big = "a".repeat(2048)
  for await (const event of sanitizeMessageUserStream(eventsOf([
    { type: "reasoning", text: '{"tool_calls":[' },
    { type: "reasoning", text: big },
    { type: "delta", text: "ok" },
    { type: "done" },
  ]), { maxEnvelopeBytes: 1024 })) unclosed.push(event)
  const firstReasoning = unclosed.find((e) => e.type === "reasoning")
  assert.ok(firstReasoning)
  assert.match(firstReasoning.text, /^\{"tool_calls":\[/u)

  assert.equal(
    stripToolCallsEnvelopes('Think first {"tool_calls":[{"name":"read","arguments":{}}]} then answer'),
    "Think first  then answer",
  )
})

test("RealtimeClient 与 encodeResponsesStream：抑制正文后内部 message_user 提醒思考，并在正文开始前关闭 reasoning 项", async () => {
  class FakeWS {
    static instances = []
    readyState = 0
    listeners = new Map()
    constructor() { FakeWS.instances.push(this) }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    send() {}
    emit(type, ev) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev) }
    open() { this.readyState = 1; this.emit("open", {}) }
    msg(payload) { this.emit("message", { data: JSON.stringify(payload) }) }
    close(code = 1000) { this.readyState = 3; this.emit("close", { code, reason: "" }) }
  }

  const client = new RealtimeClient({ WebSocketImpl: FakeWS, settleMs: 5 })
  const iter = client.stream({ token: "jwt", jamId: "jam_post" })
  const first = iter.next()
  const ws = FakeWS.instances[0]
  ws.open()
  ws.msg({ type: "delta", jamId: "jam_post", delta: { type: "llm-event", event: { type: "reasoning-delta", text: "First thought" } } })
  ws.msg({ type: "delta", jamId: "jam_post", delta: { type: "llm-event", event: { type: "text-delta", text: "FINAL_ANSWER" } } })
  // Capy internal message_user nudge turn (no native tool was called)
  ws.msg({ type: "delta", jamId: "jam_post", delta: { type: "turn-start" } })
  ws.msg({ type: "delta", jamId: "jam_post", delta: { type: "llm-event", event: { type: "reasoning-delta", text: "The system reminder says use message_user" } } })
  ws.msg({ type: "delta", jamId: "jam_post", delta: { type: "llm-event", event: { type: "tool-call", name: "message_user", input: { state: "final", text: "FINAL_ANSWER" } } } })
  ws.msg({ type: "delta", jamId: "jam_post", delta: { type: "run-end", status: "done" } })

  const out = [await first]
  for (;;) {
    const step = await iter.next()
    if (step.done) break
    out.push(step)
  }
  const values = out.map((s) => s.value)
  assert.deepEqual(values, [
    { type: "reasoning", text: "First thought" },
    { type: "delta", text: "FINAL_ANSWER" },
    { type: "done" },
  ])

  // Responses stream closes reasoning item BEFORE adding message item
  const resp = encodeResponsesStream(eventsOf(values), { id: "resp_order", model: "m", created: 1 })
  const sseText = await resp.text()
  const events = sseText
    .split(/\n\n/u)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const eventLine = block.split("\n").find((l) => l.startsWith("event: "))
      const dataLine = block.split("\n").find((l) => l.startsWith("data: "))
      return { event: eventLine?.slice(7), data: JSON.parse(dataLine.slice(6)) }
    })
  const reasoningDoneIdx = events.findIndex((e) => e.event === "response.output_item.done" && e.data.item?.type === "reasoning")
  const messageAddedIdx = events.findIndex((e) => e.event === "response.output_item.added" && e.data.item?.type === "message")
  assert.ok(reasoningDoneIdx >= 0 && messageAddedIdx > reasoningDoneIdx)
})

test("estimateTokens、SseParser 与 WorkspaceResolver：计数一致性、多换行帧边界与并发单飞", async () => {
  assert.equal(estimateTokens("hello world"), 3)
  assert.equal(estimateTokens("你好世界"), 4)
  assert.equal(estimateTokens("𠀀a"), 2)
  assert.equal(estimateTokensOfMessages([
    { role: "user", content: [{ type: "text", text: "ab" }, { type: "text", text: "cd" }] },
  ]), 1)

  const parser = new SseParser()
  const frames = parser.feed("event: a\r\ndata: 1\r\n\r\nevent: b\ndata: 2\n\nevent: c\rdata: 3\r\r")
  assert.deepEqual(frames, [
    { event: "a", data: "1" },
    { event: "b", data: "2" },
    { event: "c", data: "3" },
  ])

  let projectCalls = 0
  let deviceCalls = 0
  const resolver = new WorkspaceResolver({
    app: {
      async listProjects() {
        projectCalls += 1
        await new Promise((resolve) => setTimeout(resolve, 15))
        return [{ id: "proj_1", name: "repo", repos: ["o/repo"] }]
      },
      async listDeviceWorkspaces() {
        deviceCalls += 1
        await new Promise((resolve) => setTimeout(resolve, 15))
        return [{ id: "dev_1", name: "host", connected: true, workspaces: [{ root: "/repo", repos: ["o/repo"] }] }]
      },
    },
    clock: { now: () => 1_700_000_000_000 },
  })
  const [r1, r2] = await Promise.all([
    resolver.load(SESSION, "jwt"),
    resolver.load(SESSION, "jwt"),
  ])
  assert.equal(projectCalls, 1)
  assert.equal(deviceCalls, 1)
  assert.equal(r1.projects.length, 1)
  assert.equal(r2.devices.length, 1)
})
