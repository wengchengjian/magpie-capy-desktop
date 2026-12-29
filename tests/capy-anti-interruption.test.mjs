// tests/capy-anti-interruption.test.mjs —— 抗中途断链专项回归测试

import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { HeadlessDevice, hardwareInfo } from "../src/capy/adapters/capy/device-tunnel.mjs"
import { RealtimeClient, RealtimeUnavailableError } from "../src/capy/adapters/capy/realtime-client.mjs"
import { ChatUseCase } from "../src/capy/application/chat.mjs"
import { ToolBridgeHub, parseClientTools } from "../src/capy/application/tool-bridge.mjs"
import { PromptToolBridge } from "../src/capy/application/tools.mjs"

class FakeWS {
  static instances = []
  readyState = 0
  listeners = new Map()
  sent = []
  constructor(url, options) {
    this.url = url
    this.options = options
    FakeWS.instances.push(this)
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  emit(type, ev) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
  }
  send(data) {
    this.sent.push(data)
  }
  open() {
    this.readyState = 1
    this.emit("open", {})
  }
  msg(payload) {
    this.emit("message", { data: typeof payload === "string" ? payload : JSON.stringify(payload) })
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit("close", { code, reason })
  }
}

const SESSION = {
  accountId: "tester@example.com",
  uid: "user_1",
  orgId: "org_1",
  clientId: "0123456789abcdef0123456789abcdef",
  accessToken: "capy_test",
  clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  source: "cookie",
}

test("ChatUseCase.sessionJwt：forceRefresh 绕过 50s 缓存并被 realtime.refreshToken 使用", async () => {
  let seq = 0
  let capturedRefresh = null
  const chat = new ChatUseCase({
    app: {
      async sessionJwt() {
        seq += 1
        return `jwt_v${seq}`
      },
      async createJam(_jwt, _orgId, input) {
        return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null }
      },
      async interruptJam() {},
    },
    publicApi: {},
    device: { async ensure() { return { id: "dev_1" } } },
    ids: { ulid: () => "01JWT000000000000000000000", uuid: () => "u1" },
    clock: { now: () => 1_700_000_000_000 },
    tools: new PromptToolBridge(),
    toolsEnabled: false,
    realtime: {
      async* stream(opts) {
        capturedRefresh = opts.refreshToken
        yield { type: "delta", text: "ok" }
        yield { type: "done" }
      },
    },
  })

  const first = await chat.sessionJwt(SESSION)
  const cached = await chat.sessionJwt(SESSION)
  const forced = await chat.sessionJwt(SESSION, undefined, { forceRefresh: true })
  assert.equal(first, "jwt_v1")
  assert.equal(cached, "jwt_v1")
  assert.equal(forced, "jwt_v2")

  for await (const _ev of chat.stream(SESSION, { model: "m", messages: [{ role: "user", content: "hi" }] }, { modelId: "m" })) {}
  assert.equal(typeof capturedRefresh, "function")
  const renewed = await capturedRefresh()
  assert.equal(renewed, "jwt_v3")
})

test("RealtimeClient + ToolBridgeHub：挂起等待客户端工具期间暂停空闲超时，结算后恢复正常", async () => {
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    FakeWS.instances = []
    const client = new RealtimeClient({ WebSocketImpl: FakeWS, idleTimeoutMs: 30, settleMs: 5 })
    const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 5000 })
    hub.register("jam_hold", {
      clientTools: parseClientTools([{ type: "function", function: { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } } }]),
    })
    const held = hub.hold("jam_hold", { handler: "bash", params: { command: "npm test" }, respond: () => {} })
    assert.equal(held.held, true)

    const session = hub.sessionFor("jam_hold", { realtime: client, token: "jwt", accountKey: "acct" })
    const ws = FakeWS.instances[0]
    ws.open()
    ws.msg({ type: "subscribed", scopes: ["jam:jam_hold"] })

    // Wait well past 30ms idleTimeoutMs while tool is pending: socket MUST stay open
    await new Promise((resolve) => setTimeout(resolve, 90))
    assert.equal(ws.readyState, 1)

    // Settle tool -> normal message arrives cleanly
    hub.settle("jam_hold", held.callId, { content: "all pass", isError: false })
    ws.msg({ type: "delta", jamId: "jam_hold", delta: { type: "llm-event", event: { type: "text-delta", text: "done" } } })
    ws.msg({ type: "delta", jamId: "jam_hold", delta: { type: "run-end", status: "done" } })

    const events = []
    for await (const ev of session.queue) events.push(ev)
    assert.equal(events.some((e) => e.type === "delta" && e.text === "done"), true)
    session.close()
  } finally {
    clearTimeout(keepAlive)
  }
})

test("RealtimeClient：心跳容忍单次 pong 抖动重试，连续 2 次无响应才断链熔断", async () => {
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    FakeWS.instances = []
    const client = new RealtimeClient({
      WebSocketImpl: FakeWS,
      pingIntervalMs: 20,
      pongTimeoutMs: 40,
      maxMissedPongs: 2,
      idleTimeoutMs: 1000,
      settleMs: 5,
    })

    // Case 1: 1st ping misses pong -> retry ping gets pong -> stream finishes cleanly
    const iter1 = client.stream({ token: "jwt", jamId: "jam_jitter", accountKey: "acct_j" })
    const p1 = iter1.next()
    p1.catch(() => {})
    const ws1 = FakeWS.instances[0]
    let resolveSecondPing
    const secondPing = new Promise((resolve) => { resolveSecondPing = resolve })
    const origSend = ws1.send.bind(ws1)
    ws1.send = (data) => {
      origSend(data)
      const count = ws1.sent.map((s) => JSON.parse(s)).filter((f) => f.type === "ping").length
      if (count >= 2) resolveSecondPing?.()
    }
    try {
      ws1.open()
      await secondPing
      assert.equal(ws1.readyState, 1)
      ws1.msg({ type: "pong" })
      ws1.msg({ type: "delta", jamId: "jam_jitter", delta: { type: "llm-event", event: { type: "text-delta", text: "survived" } } })
      ws1.msg({ type: "delta", jamId: "jam_jitter", delta: { type: "run-end", status: "done" } })
      assert.deepEqual(await p1, { value: { type: "delta", text: "survived" }, done: false })
      assert.deepEqual(await iter1.next(), { value: { type: "done" }, done: false })
      assert.equal(client.isAvailable("acct_j"), true)
    } finally {
      await iter1.return?.()
    }

    // Case 2: 2 consecutive missed pongs -> fail & mark unavailable
    const iter2 = client.stream({ token: "jwt", jamId: "jam_dead", accountKey: "acct_dead" })
    const p2 = iter2.next()
    const ws2 = FakeWS.instances[1]
    ws2.open()
    await assert.rejects(() => p2, (error) => error instanceof RealtimeUnavailableError)
    assert.equal(client.isAvailable("acct_dead"), false)
  } finally {
    clearTimeout(keepAlive)
  }
})

test("HeadlessDevice：意外断链自动重连（鉴权拒绝不重连）且并发 ensure 隔离单调用方 AbortSignal", async () => {
  const base = mkdtempSync(join(tmpdir(), "capy-anti-drop-"))
  FakeWS.instances = []
  const device = new HeadlessDevice({
    credential: { orgId: "org_1", deviceId: "device_1", name: "host", token: "capyd_tok" },
    WebSocketImpl: FakeWS,
    worktreeBase: base,
    capability: "files",
    hardware: hardwareInfo(),
    reconnectBaseDelayMs: 50,
  })
  try {
    // 1. Concurrent ensure: aborting caller 1 does NOT abort caller 2
    const ac1 = new AbortController()
    const c1 = device.ensure(3000, ac1.signal)
    const c2 = device.ensure(3000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(FakeWS.instances.length, 1)
    const ws1 = FakeWS.instances[0]
    ac1.abort()
    await assert.rejects(() => c1, (error) => error?.code === "device_connect_aborted")
    assert.equal(ws1.readyState, 0)
    ws1.open()
    ws1.msg({ type: "session-config", orgId: "org_1" })
    await c2
    assert.equal(device.info.connected, true)

    // 2. Unexpected 1006 close triggers background auto-reconnect
    ws1.close(1006, "network hiccup")
    assert.equal(device.info.connected, false)
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(FakeWS.instances.length, 2)
    const ws2 = FakeWS.instances[1]
    ws2.open()
    ws2.msg({ type: "session-config", orgId: "org_1" })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(device.info.connected, true)

    // 3. Auth rejection 4001 does NOT auto-reconnect
    ws2.close(4001, "unauthorized")
    await new Promise((resolve) => setTimeout(resolve, 90))
    assert.equal(FakeWS.instances.length, 2)
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
  }
})
