// tests/capy-realtime.test.mjs —— 桌面端 realtime WebSocket 协议与回退边界
//
// 全部离线：WebSocket 用假实现，不发真实连接。

import test from "node:test"
import assert from "node:assert/strict"

import { RealtimeClient, RealtimeUnavailableError } from "../src/capy/adapters/capy/realtime-client.mjs"
import { CAPY_APP_ORIGIN, CAPY_REALTIME } from "../src/capy/adapters/capy/endpoints.mjs"
import { UA } from "../src/capy/adapters/capy/client-version.mjs"

class FakeWebSocket {
  static instances = []
  constructor(url, options = {}) {
    this.url = url
    this.options = options
    this.readyState = 0
    this.listeners = new Map()
    this.sent = []
    FakeWebSocket.instances.push(this)
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(fn)
  }
  emit(type, event = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event)
  }
  send(data) {
    this.sent.push(data)
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit("close", { code, reason })
  }
  open() {
    this.readyState = 1
    this.emit("open", {})
  }
  message(data) {
    this.emit("message", { data })
  }
}

function delta(jamId, value) {
  return JSON.stringify({ type: "delta", jamId, delta: value })
}

test("RealtimeClient：连接 realtime、auth + subscribe、text-delta 与 run-end done", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({
    token: "jwt-token",
    refreshToken: async () => "jwt-token",
    jamId: "jam_1",
  })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  assert.ok(ws)
  assert.equal(ws.url, CAPY_REALTIME)
  assert.equal(ws.options.headers.origin, CAPY_APP_ORIGIN)
  assert.equal(ws.options.headers["user-agent"], UA)
  ws.open()
  const frames = ws.sent.map((item) => JSON.parse(item))
  assert.deepEqual(frames[0], { type: "auth", token: "jwt-token" })
  assert.deepEqual(frames[1], {
    type: "subscribe",
    scopes: ["jam:jam_1"],
    jamOnlyTables: ["ledger", "machine", "machine_backing", "mobile_session"],
  })
  ws.message(JSON.stringify({ type: "subscribed", scopes: ["jam:jam_1"] }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "你" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "好" } }))
  ws.message(delta("jam_1", { type: "run-end", status: "done" }))
  assert.deepEqual(await first, { value: { type: "delta", text: "你" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "delta", text: "好" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
  assert.equal((await iterator.next()).done, true)
})

test("RealtimeClient：reasoning-delta 产出思考事件，message_user tool-input-delta 可提前补齐最终文本", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "reasoning-start", id: "r1" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "reasoning-delta", id: "r1", text: "先看" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "reasoning-delta", id: "r1", text: "日志" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "reasoning-end", id: "r1" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-input-start", id: "c1", name: "message_user" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-input-delta", id: "c1", name: "message_user", text: '{"state":"final","text":"结' } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-input-delta", id: "c1", name: "message_user", text: '论"}' } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-call", id: "c1", name: "message_user", input: { state: "final", text: "结论" } } }))
  ws.message(delta("jam_1", { type: "run-end", status: "done" }))
  assert.deepEqual(await first, { value: { type: "reasoning", text: "先看" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "reasoning", text: "日志" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "delta", text: "结论" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
  assert.equal((await iterator.next()).done, true)
})

test("RealtimeClient：message_user working 文本里出现 state:final 字样不会被误判为最终回答", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-input-start", id: "c1", name: "message_user" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-input-delta", id: "c1", name: "message_user", text: '{"state":"working","text":"里面写着 \\"state\\":\\"final\\""}' } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-call", id: "c1", name: "message_user", input: { state: "working", text: "里面写着 \"state\":\"final\"" } } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "真正答案" } }))
  ws.message(delta("jam_1", { type: "run-end", status: "done" }))
  assert.deepEqual(await first, { value: { type: "delta", text: "真正答案" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
  assert.equal((await iterator.next()).done, true)
})

test("RealtimeClient：message_user final 补齐文本且不与 text-delta 重复", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_1", {
    type: "llm-event",
    event: { type: "tool-call", id: "c1", name: "message_user", input: { state: "final", text: "OK" } },
  }))
  ws.message(delta("jam_1", { type: "run-end", status: "idle" }))
  assert.deepEqual(await first, { value: { type: "delta", text: "OK" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
  assert.equal((await iterator.next()).done, true)

  FakeWebSocket.instances = []
  const dedup = client.stream({ token: "jwt", jamId: "jam_2" })
  const dedupFirst = dedup.next()
  const ws2 = FakeWebSocket.instances[0]
  ws2.open()
  ws2.message(delta("jam_2", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "OK" } }))
  ws2.message(delta("jam_2", {
    type: "llm-event",
    event: { type: "tool-call", id: "c1", name: "message_user", input: { state: "final", text: "OK" } },
  }))
  ws2.message(delta("jam_2", { type: "run-end", status: "idle" }))
  assert.deepEqual(await dedupFirst, { value: { type: "delta", text: "OK" }, done: false })
  assert.deepEqual(await dedup.next(), { value: { type: "done" }, done: false })
  assert.equal((await dedup.next()).done, true)
})

test("RealtimeClient：provider-error 映射为 CapyError，run-end failed 产出 failed", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_1", {
    type: "llm-event",
    event: { type: "provider-error", message: "slow down", code: "rate_limited", status: 429, retryable: true },
  }))
  const errorStep = await first
  assert.equal(errorStep.value.type, "error")
  assert.equal(errorStep.value.error.kind, "rate_limited")
  assert.equal(errorStep.value.error.retryable, true)
  assert.equal((await iterator.next()).done, true)

  FakeWebSocket.instances = []
  const failed = client.stream({ token: "jwt", jamId: "jam_2" })
  const failedFirst = failed.next()
  const ws2 = FakeWebSocket.instances[0]
  ws2.open()
  ws2.message(delta("jam_2", { type: "run-end", status: "failed" }))
  assert.deepEqual(await failedFirst, { value: { type: "failed" }, done: false })
  assert.equal((await failed.next()).done, true)
})

test("RealtimeClient：turn-end settled 在 settleMs 后结束；连接提前关闭会退避", async () => {
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    FakeWebSocket.instances = []
    const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
    const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
    const first = iterator.next()
    const ws = FakeWebSocket.instances[0]
    ws.open()
    ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "ok" } }))
    ws.message(delta("jam_1", { type: "turn-end", outcome: "settled" }))
    assert.deepEqual(await first, { value: { type: "delta", text: "ok" }, done: false })
    assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
    assert.equal((await iterator.next()).done, true)

    FakeWebSocket.instances = []
    const closing = client.stream({ token: "jwt", jamId: "jam_3" })
    const pending = closing.next()
    const ws2 = FakeWebSocket.instances[0]
    ws2.open()
    ws2.close(1006, "")
    await assert.rejects(() => pending, (error) => error instanceof RealtimeUnavailableError)
    const count = FakeWebSocket.instances.length
    await assert.rejects(
      () => client.stream({ token: "jwt", jamId: "jam_4" }).next(),
      (error) => error instanceof RealtimeUnavailableError,
    )
    assert.equal(FakeWebSocket.instances.length, count)
  } finally {
    clearTimeout(keepAlive)
  }
})

test("RealtimeClient：原生工具调用产出 native_tool，turn-end settled 不提前结束，下一轮继续", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "reasoning-delta", id: "r1", text: "先想" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-input-start", id: "c1", name: "execute" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-call", id: "c1", name: "execute", input: { code: "return 1" } } }))
  ws.message(delta("jam_1", { type: "turn-end", outcome: "settled" }))
  assert.deepEqual(await first, { value: { type: "reasoning", text: "先想" }, done: false })
  assert.deepEqual(await iterator.next(), {
    value: { type: "native_tool", name: "execute", input: { code: "return 1" } },
    done: false,
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  ws.message(delta("jam_1", { type: "turn-start" }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "改用信封" } }))
  ws.message(delta("jam_1", { type: "run-end", status: "done" }))
  assert.deepEqual(await iterator.next(), { value: { type: "delta", text: "改用信封" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
  assert.equal((await iterator.next()).done, true)
})

test("RealtimeClient：abort 信号以 AbortError 结束", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const controller = new AbortController()
  const iterator = client.stream({ token: "jwt", jamId: "jam_1", signal: controller.signal })
  const pending = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  controller.abort()
  await assert.rejects(() => pending, (error) => error instanceof DOMException && error.name === "AbortError")
})

test("RealtimeClient：缺少 WebSocket 时标记不可用，isAvailable 变 false", async () => {
  const client = new RealtimeClient({ WebSocketImpl: false })
  assert.equal(client.isAvailable(), true)
  await assert.rejects(
    () => client.stream({ token: "jwt", jamId: "jam_1" }).next(),
    (error) => error instanceof RealtimeUnavailableError,
  )
  assert.equal(client.isAvailable(), false)
})

test("RealtimeClient：订阅后长时间无事件会触发空闲超时且不标记通道不可用", async () => {
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    FakeWebSocket.instances = []
    const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, idleTimeoutMs: 25, settleMs: 5 })
    const iterator = client.stream({ token: "jwt", jamId: "jam_idle" })
    const pending = iterator.next()
    const ws = FakeWebSocket.instances[0]
    ws.open()
    ws.message(JSON.stringify({ type: "subscribed", scopes: ["jam:jam_idle"] }))
    await assert.rejects(
      () => pending,
      (error) => error?.kind === "upstream_timeout" && error?.status === 504,
    )
    assert.equal(ws.readyState, 3)
    assert.equal(client.isAvailable(), true)
  } finally {
    clearTimeout(keepAlive)
  }
})

test("RealtimeClient：按账号隔离熔断且 4001/4003 认证关闭不触发退避", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })

  const authIter = client.stream({ token: "jwt", jamId: "jam_auth", accountKey: "acct_a" })
  const authPending = authIter.next()
  const wsAuth = FakeWebSocket.instances[0]
  wsAuth.open()
  wsAuth.close(4001, "unauthorized")
  await assert.rejects(() => authPending, (e) => e instanceof RealtimeUnavailableError && e.code === "realtime_auth_failed")
  assert.equal(client.isAvailable("acct_a"), true)

  const failIter = client.stream({ token: "jwt", jamId: "jam_fail", accountKey: "acct_a" })
  const failPending = failIter.next()
  const wsFail = FakeWebSocket.instances[1]
  wsFail.open()
  wsFail.close(1006, "")
  await assert.rejects(() => failPending, (e) => e instanceof RealtimeUnavailableError)
  assert.equal(client.isAvailable("acct_a"), false)
  assert.equal(client.isAvailable("acct_b"), true)
})

test("RealtimeClient：provider-status/tool-activity 等非进展 delta 不重置空闲超时，避免流无限悬挂", async () => {
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    FakeWebSocket.instances = []
    const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, idleTimeoutMs: 40, settleMs: 5 })
    const iterator = client.stream({ token: "jwt", jamId: "jam_stall" })
    const pending = iterator.next()
    const ws = FakeWebSocket.instances[0]
    ws.open()
    ws.message(JSON.stringify({ type: "subscribed", scopes: ["jam:jam_stall"] }))
    const spam = setInterval(() => {
      if (ws.readyState === 1) {
        ws.message(delta("jam_stall", { type: "provider-status", state: "retrying", reason: "stall", silentMs: 5000 }))
        ws.message(delta("jam_stall", { type: "tool-activity", toolCallId: "t1", calls: [] }))
      }
    }, 10)
    try {
      await assert.rejects(
        () => pending,
        (error) => error?.kind === "upstream_timeout" && error?.status === 504,
      )
    } finally {
      clearInterval(spam)
    }
  } finally {
    clearTimeout(keepAlive)
  }
})

test("RealtimeClient：run-end waiting 产出 failed，aborted/cancelled 产出中止错误，空状态产出 done", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })

  const waitIter = client.stream({ token: "jwt", jamId: "jam_wait" })
  const waitFirst = waitIter.next()
  FakeWebSocket.instances[0].open()
  FakeWebSocket.instances[0].message(delta("jam_wait", { type: "run-end", status: "waiting" }))
  assert.deepEqual(await waitFirst, { value: { type: "failed" }, done: false })
  assert.equal((await waitIter.next()).done, true)

  const abortIter = client.stream({ token: "jwt", jamId: "jam_abort" })
  const abortFirst = abortIter.next()
  FakeWebSocket.instances[1].open()
  FakeWebSocket.instances[1].message(delta("jam_abort", { type: "run-end", status: "cancelled" }))
  const abortStep = await abortFirst
  assert.equal(abortStep.value.type, "error")
  assert.equal(abortStep.value.error.kind, "upstream_unavailable")
  assert.equal((await abortIter.next()).done, true)

  const emptyIter = client.stream({ token: "jwt", jamId: "jam_empty_end" })
  const emptyFirst = emptyIter.next()
  FakeWebSocket.instances[2].open()
  FakeWebSocket.instances[2].message(delta("jam_empty_end", { type: "run-end" }))
  assert.deepEqual(await emptyFirst, { value: { type: "done" }, done: false })
  assert.equal((await emptyIter.next()).done, true)
})

test("RealtimeClient：广告校验 provider-error 映射为 403 upstream_error（不触发 502 重试与 402 冷却）", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_ads" })
  const first = iterator.next()
  FakeWebSocket.instances[0].open()
  FakeWebSocket.instances[0].message(delta("jam_ads", {
    type: "llm-event",
    event: {
      type: "provider-error",
      message: "Ads pay for this free model, and your app has not loaded them for your recent messages.",
      code: "ads_required",
    },
  }))
  const step = await first
  assert.equal(step.value.type, "error")
  assert.equal(step.value.error.kind, "upstream_error")
  assert.equal(step.value.error.status, 403)
  assert.equal((await iterator.next()).done, true)
})

test("RealtimeClient：多个内部 turn-start 之间的 reasoning 自动补换行分隔，不再粘连", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_multi_reason" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_multi_reason", { type: "llm-event", event: { type: "reasoning-delta", id: "r1", text: "Turn 1." } }))
  ws.message(delta("jam_multi_reason", { type: "turn-start" }))
  ws.message(delta("jam_multi_reason", { type: "llm-event", event: { type: "reasoning-delta", id: "r2", text: "Turn 2." } }))
  ws.message(delta("jam_multi_reason", { type: "run-end", status: "done" }))
  assert.deepEqual(await first, { value: { type: "reasoning", text: "Turn 1." }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "reasoning", text: "\n\nTurn 2." }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
  assert.equal((await iterator.next()).done, true)
})
