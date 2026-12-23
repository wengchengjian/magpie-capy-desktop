// tests/capy-chat.test.mjs —— OpenAI 协议、提示词、工具桥、附件、SSE、额度与 ChatUseCase
//
// 全部离线：所有上游调用都用假实现。

import test from "node:test"
import assert from "node:assert/strict"

import {
  encodeChatStream,
  encodeCompletion,
  encodeModelList,
  encodeToolCallCompletion,
  encodeToolCallStream,
  parseChatRequest,
} from "../src/capy/protocol/openai.mjs"
import { buildPrompt, escapeForPrompt } from "../src/capy/domain/chat.mjs"
import { PromptToolBridge, parseToolCalls } from "../src/capy/application/tools.mjs"
import { sniffToolPrefix } from "../src/capy/application/tool-sniff.mjs"
import { collectAttachments } from "../src/capy/application/attachments.mjs"
import { PublicSseNormalizer } from "../src/capy/application/stream.mjs"
import { ChatUseCase } from "../src/capy/application/chat.mjs"
import { WorkspaceResolver } from "../src/capy/application/workspace-target.mjs"
import { buildUsage, withDeviceWindow } from "../src/capy/application/usage.mjs"
import { CapyError, accountSuspendedError, isAccountSuspended } from "../src/capy/domain/errors.mjs"
import { RealtimeUnavailableError } from "../src/capy/adapters/capy/realtime-client.mjs"

function parseSse(text) {
  return text
    .split("\n\n")
    .map((frame) => frame.trim())
    .filter(Boolean)
    .map((frame) => frame.replace(/^data: /, ""))
}

async function* eventsOf(list) {
  for (const event of list) yield event
}

test("parseChatRequest：校验 messages/model，解析 reasoning、tools 与多模态 content", () => {
  const parsed = parseChatRequest({
    model: "capy/anthropic/claude-fable-5",
    stream: true,
    reasoning_effort: "high",
    messages: [
      { role: "system", content: "be brief" },
      { role: "user", content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        { type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,AAAA", media_type: "application/pdf" } },
      ] },
    ],
    tools: [{ type: "function", function: { name: "read", description: "read file", parameters: { type: "object" } } }],
    tool_choice: "auto",
  })
  assert.equal(parsed.model, "capy/anthropic/claude-fable-5")
  assert.equal(parsed.stream, true)
  assert.equal(parsed.reasoningEffort, "high")
  assert.equal(parsed.messages.length, 2)
  assert.equal(parsed.messages[1].content[1].type, "image_url")
  assert.equal(parsed.messages[1].content[2].name, "a.pdf")
  assert.equal(parsed.tools[0].function.name, "read")
  assert.equal(parsed.toolChoice, "auto")
  assert.throws(() => parseChatRequest({ model: "m", messages: [] }), /messages 为空/)
  assert.throws(() => parseChatRequest({ messages: [{ role: "user", content: "hi" }] }), /缺少 model/)
  assert.throws(() => parseChatRequest({ model: "m", messages: [{ role: "nope", content: "x" }] }), /不支持的 role/)
  assert.equal(parseChatRequest({ model: "m", messages: [{ role: "user", content: "hi" }], conversation_id: "conv_1" }).conversationId, "conv_1")
  assert.equal(parseChatRequest({ model: "m", messages: [{ role: "user", content: "hi" }], prompt_cache_key: "cache_1" }).conversationId, "cache_1")
  assert.equal(parseChatRequest({ model: "m", messages: [{ role: "user", content: "hi" }], metadata: { session_id: "meta_1" } }).conversationId, "meta_1")
})

test("encodeCompletion / encodeModelList / 工具调用响应形状", async () => {
  const completion = encodeCompletion("chatcmpl-1", "m", 123, "你好", { promptTokens: 2, completionTokens: 3 })
  const body = await completion.json()
  assert.equal(body.object, "chat.completion")
  assert.equal(body.choices[0].message.content, "你好")
  assert.deepEqual(body.usage, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 })
  const withReasoning = await encodeCompletion("chatcmpl-1", "m", 123, "你好", { promptTokens: 2, completionTokens: 3 }, "思考").json()
  assert.equal(withReasoning.choices[0].message.reasoning_content, "思考")

  const list = await encodeModelList([{ id: "m", name: "Model" }], "capy").json()
  assert.equal(list.object, "list")
  assert.equal(list.data[0].id, "m")
  assert.equal(list.data[0].owned_by, "capy")

  const toolCompletion = await encodeToolCallCompletion("chatcmpl-2", "m", 123, [
    { id: "call_1", name: "read", arguments: '{"path":"a.txt"}' },
  ], { promptTokens: 1, completionTokens: 2 }).json()
  assert.equal(toolCompletion.choices[0].finish_reason, "tool_calls")
  assert.equal(toolCompletion.choices[0].message.tool_calls[0].function.name, "read")

  const toolStream = await encodeToolCallStream({ id: "chatcmpl-3", model: "m", created: 123 }, [
    { id: "call_1", name: "read", arguments: "{}" },
  ], { promptTokens: 1, completionTokens: 2 }).text()
  const frames = parseSse(toolStream)
  assert.equal(frames.at(-1), "[DONE]")
  assert.equal(JSON.parse(frames[0]).choices[0].delta.role, "assistant")
  assert.equal(JSON.parse(frames[1]).choices[0].delta.tool_calls[0].function.name, "read")
  assert.equal(JSON.parse(frames[2]).choices[0].finish_reason, "tool_calls")
})

test("encodeChatStream：首个内容才发 role，结束发 stop + usage + [DONE]", async () => {
  const meta = { id: "chatcmpl-1", model: "m", created: 123 }
  const response = encodeChatStream(eventsOf([
    { type: "delta", text: "你" },
    { type: "delta", text: "好" },
    { type: "done" },
  ]), meta, { promptTokens: 2, estimateCompletionTokens: (text) => text.length })
  const frames = parseSse(await response.text())
  assert.equal(frames.at(-1), "[DONE]")
  const chunks = frames.slice(0, -1).map((frame) => JSON.parse(frame))
  assert.equal(chunks[0].choices[0].delta.role, "assistant")
  assert.equal(chunks[0].choices[0].delta.content, "")
  assert.equal(chunks[1].choices[0].delta.content, "你")
  assert.equal(chunks[2].choices[0].delta.content, "好")
  assert.equal(chunks[3].choices[0].finish_reason, "stop")
  assert.deepEqual(chunks[4].usage, { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 })
  assert.deepEqual(chunks[4].choices, [])
})

test("encodeChatStream：reasoning 事件发 reasoning_content，随后正文仍正常输出", async () => {
  const meta = { id: "chatcmpl-1", model: "m", created: 123 }
  const response = encodeChatStream(eventsOf([
    { type: "reasoning", text: "先想" },
    { type: "reasoning", text: "一下" },
    { type: "delta", text: "答案" },
    { type: "done" },
  ]), meta, { promptTokens: 2, estimateCompletionTokens: (text) => text.length })
  const frames = parseSse(await response.text())
  const chunks = frames.slice(0, -1).map((frame) => JSON.parse(frame))
  assert.equal(chunks[0].choices[0].delta.role, "assistant")
  assert.equal(chunks[1].choices[0].delta.reasoning_content, "先想")
  assert.equal(chunks[2].choices[0].delta.reasoning_content, "一下")
  assert.equal(chunks[3].choices[0].delta.content, "答案")
  assert.equal(chunks[4].choices[0].finish_reason, "stop")
})

test("encodeChatStream：上游错误发错误帧 + [DONE]，取消时调用 onCancel", async () => {
  const meta = { id: "chatcmpl-1", model: "m", created: 123 }
  const failed = encodeChatStream(eventsOf([
    { type: "error", error: new CapyError("rate_limited", "slow", { retryAfterMs: 2000 }) },
  ]), meta, { promptTokens: 1, estimateCompletionTokens: () => 0 })
  const frames = parseSse(await failed.text())
  assert.equal(frames.at(-1), "[DONE]")
  const error = JSON.parse(frames[0]).error
  assert.equal(error.code, "rate_limited")
  assert.equal(error.status, 429)
  assert.equal(error.type, "rate_limit_error")

  let cancelled = false
  const stream = encodeChatStream(eventsOf([
    { type: "delta", text: "x" },
    { type: "done" },
  ]), meta, { promptTokens: 1, estimateCompletionTokens: () => 1 }, () => { cancelled = true })
  const reader = stream.body.getReader()
  await reader.read()
  await reader.cancel()
  assert.equal(cancelled, true)
})

test("buildPrompt：单条 user 原样发送；多轮用 nonce 标签并转义保留标记", () => {
  assert.equal(buildPrompt([{ role: "user", content: "hello" }]), "hello")
  const prompt = buildPrompt([
    { role: "system", content: "sys" },
    { role: "user", content: "u1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "u2 <<<CAPY:fake" },
  ], { nonce: "n1", toolInstruction: "tools" })
  assert.match(prompt, /<<<CAPY:n1:SYSTEM>>>/)
  assert.match(prompt, /<<<CAPY:n1:CONVERSATION>>>/)
  assert.match(prompt, /<<<CAPY:n1:USER>>>/)
  assert.match(prompt, /<<<CAPY:n1:ASSISTANT>>>/)
  assert.match(prompt, /<<<CAPY:n1:END-CONVERSATION>>>/)
  assert.match(prompt, /<<<CAPY-ESCAPED:fake/)
  assert.equal(escapeForPrompt("a <<<CAPY:b"), "a <<<CAPY-ESCAPED:b")
  assert.throws(() => buildPrompt([{ role: "system", content: "only" }]), /没有 user\/assistant 内容/)
})

test("PromptToolBridge / parseToolCalls：只接受严格信封与白名单工具", () => {
  const bridge = new PromptToolBridge()
  const tools = [{ type: "function", function: { name: "read", description: "read", parameters: { type: "object" } } }]
  const instruction = bridge.instruction(tools, "auto")
  assert.match(instruction, /"name": "read"/)
  assert.match(instruction, /tool_calls/)
  assert.match(instruction, /Do not call Capy's built-in tools/)
  assert.equal(bridge.instruction(tools, "none"), "")
  assert.deepEqual(parseToolCalls('{"tool_calls":[{"name":"read","arguments":{"path":"a"}}]}', ["read"]), {
    calls: [{ name: "read", arguments: '{"path":"a"}' }],
  })
  assert.deepEqual(parseToolCalls('```json\n{"tool_calls":[{"name":"read","arguments":"{}"}]}\n```', ["read"]), {
    calls: [{ name: "read", arguments: "{}" }],
  })
  assert.equal(parseToolCalls('{"tool_calls":[{"name":"write","arguments":{}}]}', ["read"]), null)
  assert.deepEqual(parseToolCalls('text {"tool_calls":[{"name":"read","arguments":{}}]}', ["read"]), {
    calls: [{ name: "read", arguments: "{}" }],
  })
  assert.equal(parseToolCalls('{"tool_calls":[{"name":"read","arguments":{}}]} {"tool_calls":[]}', ["read"]), null)
})

test("sniffToolPrefix：文本流直接透传，工具 JSON 流识别为 tool", async () => {
  const text = await sniffToolPrefix(eventsOf([
    { type: "delta", text: "hello" },
    { type: "done" },
  ]), ["read"])
  assert.equal(text.kind, "text")
  const textEvents = []
  for await (const event of text.events) textEvents.push(event)
  assert.equal(textEvents[0].text, "hello")
  assert.equal(textEvents.at(-1).type, "done")

  const tool = await sniffToolPrefix(eventsOf([
    { type: "delta", text: '  {"tool_calls":[' },
    { type: "delta", text: '{"name":"read","arguments":{"path":"a"}}]}' },
    { type: "done" },
  ]), ["read"])
  assert.equal(tool.kind, "tool")
  assert.deepEqual(tool.calls, [{ name: "read", arguments: '{"path":"a"}' }])

  const invalid = await sniffToolPrefix(eventsOf([
    { type: "delta", text: '{"tool_calls":[{"name":"write","arguments":{}}]}' },
    { type: "done" },
  ]), ["read"])
  assert.equal(invalid.kind, "text")

  const withReasoning = await sniffToolPrefix(eventsOf([
    { type: "reasoning", text: "先想" },
    { type: "delta", text: '{"tool_calls":[{"name":"read","arguments":{"path":"a"}}]}' },
    { type: "done" },
  ]), ["read"])
  assert.equal(withReasoning.kind, "tool")
  assert.deepEqual(withReasoning.calls, [{ name: "read", arguments: '{"path":"a"}' }])

  const reasoningText = await sniffToolPrefix(eventsOf([
    { type: "reasoning", text: "先想" },
    { type: "delta", text: "答案" },
    { type: "done" },
  ]), ["read"])
  assert.equal(reasoningText.kind, "text")
  const reasoningEvents = []
  for await (const event of reasoningText.events) reasoningEvents.push(event)
  assert.deepEqual(reasoningEvents[0], { type: "reasoning", text: "先想" })
  assert.deepEqual(reasoningEvents[1], { type: "delta", text: "答案" })
})

test("collectAttachments：data URL / 裸 base64 上传，SSRF 地址被拒绝", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64")
  const parsed = parseChatRequest({
    model: "m",
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
        { type: "file", file: { filename: "a.pdf", media_type: "application/pdf", file_data: png } },
      ],
    }],
  })
  const prepared = await collectAttachments(parsed.messages, {
    fetchImpl: async () => { throw new Error("should not fetch") },
  })
  assert.equal(prepared.attachments.length, 2)
  assert.equal(prepared.attachments[0].mediaType, "image/png")
  assert.equal(prepared.attachments[1].name, "a.pdf")
  assert.equal(prepared.messages[0].content[0].text, "看图")
  assert.match(prepared.messages[0].content[1].text, /^\[图片: /)
  assert.match(prepared.messages[0].content[2].text, /^\[附件: /)

  await assert.rejects(
    () => collectAttachments([
      { role: "user", content: [{ type: "image_url", image_url: { url: "http://127.0.0.1:8080/x.png" } }] },
    ], { fetchImpl: async () => { throw new Error("should not fetch") } }),
    (error) => error instanceof CapyError && error.kind === "invalid_request",
  )
})

test("PublicSseNormalizer：前缀去重、transcript 校正、dropped 清空、未完成报错", () => {
  const normalizer = new PublicSseNormalizer()
  const out = []
  for (const frame of [
    { event: "assistant", data: JSON.stringify({ callId: "c1", text: "你" }) },
    { event: "assistant", data: JSON.stringify({ callId: "c1", text: "你好" }) },
    { event: "assistant", data: JSON.stringify({ callId: "c1", text: "你" }) },
    { event: "transcript", data: JSON.stringify({ source: "assistant", callId: "c1", text: "你好！" }) },
    { event: "run", data: JSON.stringify({ phase: "end" }) },
  ]) {
    out.push(...normalizer.push(frame))
  }
  assert.deepEqual(out, [
    { type: "delta", text: "你" },
    { type: "delta", text: "好" },
    { type: "delta", text: "好！" },
  ])
  assert.equal(normalizer.completed, true)
  assert.deepEqual(normalizer.finish(), [{ type: "final", text: "你好！" }, { type: "done" }])

  const dropped = new PublicSseNormalizer()
  dropped.push({ event: "assistant", data: JSON.stringify({ callId: "c1", text: "x" }) })
  dropped.push({ event: "turn", data: JSON.stringify({ phase: "end", outcome: "dropped" }) })
  dropped.push({ event: "run", data: JSON.stringify({ phase: "end" }) })
  assert.deepEqual(dropped.finish(), [{ type: "done" }])

  const interrupted = new PublicSseNormalizer()
  interrupted.push({ event: "assistant", data: JSON.stringify({ callId: "c1", text: "x" }) })
  const finish = interrupted.finish()
  assert.equal(finish[0].type, "error")
  assert.equal(finish[0].error.kind, "upstream_unavailable")

  const errored = new PublicSseNormalizer()
  const errorEvents = errored.push({ event: "error", data: JSON.stringify({ code: "unauthorized", message: "expired" }) })
  assert.equal(errorEvents[0].error.kind, "session_expired")
})

test("buildUsage / withDeviceWindow：余额、Token、无头设备窗口，resetsAt 为 ISO", () => {
  const unlimited = buildUsage({ tokens: { inputTokens: 1200, outputTokens: 300 } }, { unlimited: true, currency: "usd" })
  assert.equal(unlimited.plan, "Unlimited")
  assert.equal(unlimited.windows[0].name, "余额")
  assert.equal(unlimited.windows[0].used, 0)
  assert.equal(unlimited.windows[0].display, "无限额度")
  assert.equal(unlimited.windows[1].name, "Token")
  assert.equal(unlimited.windows[1].aside, true)
  assert.equal(unlimited.windows[1].amount, undefined)
  assert.equal(unlimited.windows[1].limit, undefined)

  const remaining = buildUsage({}, { remainingDollars: 12.5, currency: "USD", periodEnd: "2026-12-31T00:00:00Z" })
  assert.equal(remaining.windows[0].used, 0)
  assert.equal(remaining.windows[0].display, "$12.50 可用")
  assert.equal(remaining.windows[0].resetsAt, "2026-12-31T00:00:00.000Z")
  assert.equal(remaining.balance, "$12.50")

  const exhausted = buildUsage({}, { remainingDollars: 0, currency: "USD" })
  assert.equal(exhausted.windows[0].used, 100)
  assert.equal(exhausted.windows[0].display, "余额已用尽")

  const unknown = buildUsage({}, {})
  assert.equal(unknown.windows[0].used, 100)
  assert.equal(unknown.windows[0].display, "余额未知")

  const withDevice = withDeviceWindow(remaining, { connected: true, name: "DESKTOP" })
  assert.equal(withDevice.windows.at(-1).name, "无头设备")
  assert.equal(withDevice.windows.at(-1).aside, true)
  assert.equal(withDevice.windows.at(-1).used, 0)
  assert.match(withDevice.windows.at(-1).display, /已连接 · DESKTOP/)
  const disconnected = withDeviceWindow(remaining, { connected: false, name: "" })
  assert.equal(disconnected.windows.at(-1).used, 100)
  assert.match(disconnected.windows.at(-1).display, /未连接/)
})

test("ChatUseCase：createJam 带 clientKey=requestId 与 clientId，SSE 归一化正常结束", async () => {
  const calls = { create: [], get: [], interrupt: [] }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam(jwt, orgId, input, signal, clientId) {
      calls.create.push({ jwt, orgId, input, clientId })
      return { id: "jam_1", primaryMachine: { kind: "device" } }
    },
    async getJam(jwt, orgId, jamId, signal, clientId) {
      calls.get.push({ jwt, orgId, jamId, clientId })
      return { id: jamId, status: "running" }
    },
    async getJamEvents() { return [] },
    async interruptJam(jwt, orgId, jamId, signal, clientId) {
      calls.interrupt.push({ jwt, orgId, jamId, clientId })
    },
  }
  const publicApi = {
    async* streamThread() {
      yield { event: "assistant", data: JSON.stringify({ callId: "c1", text: "你" }) }
      yield { event: "assistant", data: JSON.stringify({ callId: "c1", text: "你好" }) }
      yield { event: "run", data: JSON.stringify({ phase: "end" }) }
    },
  }
  const device = { async ensure() { return { id: "device_1" } } }
  const ids = { ulid: (() => { let n = 0; return () => `01J0000000000000000000000${n++}` })(), uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const tools = new PromptToolBridge()
  const chat = new ChatUseCase({ app, publicApi, device, ids, clock, tools, toolsEnabled: true })
  const events = []
  for await (const event of chat.stream(session, {
    model: "anthropic/claude-fable-5",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "anthropic/claude-fable-5", promptVariant: "minimal" })) {
    events.push(event)
  }
  assert.equal(calls.create.length, 1)
  const created = calls.create[0]
  assert.equal(created.clientId, session.clientId)
  assert.equal(created.input.clientKey, created.input.requestId)
  assert.match(created.input.jamId, /^jam_/)
  assert.equal(created.input.deviceId, "device_1")
  assert.equal(created.input.modelId, "anthropic/claude-fable-5")
  assert.equal(created.input.promptVariant, "minimal")
  assert.equal(calls.get[0].clientId, session.clientId)
  assert.equal(calls.interrupt.length, 0)
  assert.deepEqual(events, [
    { type: "delta", text: "你" },
    { type: "delta", text: "好" },
    { type: "final", text: "你好" },
    { type: "done" },
  ])
})

test("ChatUseCase：projectId/workspace 透传到 createJam，deviceId 覆盖时跳过无头设备", async () => {
  const calls = { create: [], ensure: 0 }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam(jwt, orgId, input, signal, clientId) {
      calls.create.push({ jwt, orgId, input, clientId })
      return { id: "jam_1", primaryMachine: { kind: "device" }, ask: null }
    },
    async getJam() { throw new Error("should not reach getJam") },
    async getJamEvents() { return [] },
    async interruptJam() {},
  }
  const publicApi = {
    async* streamThread() {
      yield { event: "assistant", data: JSON.stringify({ callId: "c1", text: "OK" }) }
      yield { event: "run", data: JSON.stringify({ phase: "end" }) }
    },
  }
  const device = {
    async ensure() {
      calls.ensure += 1
      return { id: "device_headless" }
    },
  }
  const ids = { ulid: () => "01J00000000000000000000000", uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const chat = new ChatUseCase({
    app,
    publicApi,
    device,
    ids,
    clock,
    tools: new PromptToolBridge(),
    toolsEnabled: true,
    projectId: "project_01MADSW7BBTF8NY4PHA0K86SFE",
    deviceId: "device_desktop",
    workspace: { kind: "linked", root: "F:\\project\\tlbb-rewrite" },
  })
  for await (const _event of chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m" })) {}
  assert.equal(calls.ensure, 0)
  assert.equal(calls.create.length, 1)
  const created = calls.create[0]
  assert.equal(created.input.projectId, "project_01MADSW7BBTF8NY4PHA0K86SFE")
  assert.equal(created.input.deviceId, "device_desktop")
  assert.deepEqual(created.input.workspace, { kind: "linked", root: "F:\\project\\tlbb-rewrite" })
})

test("WorkspaceResolver：按 workDir 匹配项目与设备工作区，优先已连接的外部设备并缓存", async () => {
  let projectCalls = 0
  let deviceCalls = 0
  const app = {
    async listProjects() {
      projectCalls += 1
      return [{ id: "project_tlbb", name: "tlbb-rewrite", code: "TLBB", repos: ["wengchengjian/tlbb-rewrite"] }]
    },
    async listDeviceWorkspaces() {
      deviceCalls += 1
      return [
        { id: "device_headless", connected: true, workspaces: [{ root: "F:\\project\\tlbb-rewrite", repos: ["wengchengjian/tlbb-rewrite"] }] },
        { id: "device_desktop", connected: true, workspaces: [{ root: "F:\\project\\tlbb-rewrite", repos: ["wengchengjian/tlbb-rewrite"] }] },
      ]
    },
  }
  const resolver = new WorkspaceResolver({ app, clock: { now: () => 1000 } })
  const session = { uid: "user_1", orgId: "org_1", clientId: "0123456789abcdef0123456789abcdef" }
  const target = await resolver.resolve(session, "jwt", "F:\\project\\tlbb-rewrite\\src", undefined, { headlessDeviceId: "device_headless" })
  assert.deepEqual(target, {
    projectId: "project_tlbb",
    deviceId: "device_desktop",
    workspace: { kind: "linked", root: "F:\\project\\tlbb-rewrite" },
  })
  await resolver.resolve(session, "jwt", "F:\\project\\tlbb-rewrite", undefined, { headlessDeviceId: "device_headless" })
  assert.equal(projectCalls, 1)
  assert.equal(deviceCalls, 1)
})

test("ChatUseCase：workDir 自动解析到外部设备时跳过无头设备，并透传项目与工作区", async () => {
  const calls = { create: [], ensure: 0 }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam(jwt, orgId, input, signal, clientId) {
      calls.create.push({ jwt, orgId, input, clientId })
      return { id: "jam_auto", primaryMachine: { kind: "device" }, ask: null }
    },
    async getJam() { throw new Error("should not reach getJam") },
    async getJamEvents() { return [] },
    async interruptJam() {},
  }
  const publicApi = {
    async* streamThread() {
      yield { event: "assistant", data: JSON.stringify({ callId: "c1", text: "OK" }) }
      yield { event: "run", data: JSON.stringify({ phase: "end" }) }
    },
  }
  const device = {
    async storedId() { return "device_headless" },
    async owns(session, deviceId) { return deviceId === "device_headless" },
    async ensure() { calls.ensure += 1; return { id: "device_headless" } },
    bindWorkspace() {},
  }
  const resolver = {
    async resolve(session, jwt, workDir, signal, options) {
      assert.equal(workDir, "F:\\project\\tlbb-rewrite\\src")
      assert.equal(options.headlessDeviceId, "device_headless")
      return {
        projectId: "project_tlbb",
        deviceId: "device_desktop",
        workspace: { kind: "linked", root: "F:\\project\\tlbb-rewrite" },
      }
    },
  }
  const ids = { ulid: () => "01J00000000000000000000000", uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const chat = new ChatUseCase({
    app,
    publicApi,
    device,
    ids,
    clock,
    tools: new PromptToolBridge(),
    toolsEnabled: true,
    workspaceResolver: resolver,
  })
  for await (const _event of chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", workDir: "F:\\project\\tlbb-rewrite\\src" })) {}
  assert.equal(calls.ensure, 0)
  assert.equal(calls.create.length, 1)
  const created = calls.create[0]
  assert.equal(created.input.projectId, "project_tlbb")
  assert.equal(created.input.deviceId, "device_desktop")
  assert.deepEqual(created.input.workspace, { kind: "linked", root: "F:\\project\\tlbb-rewrite" })
})

test("ChatUseCase：自动解析到无头设备时绑定 jam 工作区根目录", async () => {
  const calls = { create: [], ensure: 0, bind: [] }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam(jwt, orgId, input) {
      calls.create.push(input)
      return { id: "jam_headless", primaryMachine: { kind: "device" }, ask: null }
    },
    async getJam() { throw new Error("should not reach getJam") },
    async getJamEvents() { return [] },
    async interruptJam() {},
  }
  const publicApi = {
    async* streamThread() {
      yield { event: "assistant", data: JSON.stringify({ callId: "c1", text: "OK" }) }
      yield { event: "run", data: JSON.stringify({ phase: "end" }) }
    },
  }
  const device = {
    async storedId() { return "device_headless" },
    async owns(session, deviceId) { return deviceId === "device_headless" },
    async ensure() { calls.ensure += 1; return { id: "device_headless" } },
    bindWorkspace(session, jamId, root) { calls.bind.push({ jamId, root }) },
  }
  const resolver = {
    async resolve() {
      return {
        projectId: "project_tlbb",
        deviceId: "device_headless",
        workspace: { kind: "linked", root: "F:\\project\\tlbb-rewrite" },
      }
    },
  }
  const ids = { ulid: () => "01J00000000000000000000000", uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const chat = new ChatUseCase({
    app,
    publicApi,
    device,
    ids,
    clock,
    tools: new PromptToolBridge(),
    toolsEnabled: true,
    workspaceResolver: resolver,
  })
  for await (const _event of chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", workDir: "F:\\project\\tlbb-rewrite" })) {}
  assert.equal(calls.ensure, 1)
  assert.equal(calls.create[0].deviceId, "device_headless")
  assert.equal(calls.bind.length, 1)
  assert.equal(calls.bind[0].jamId, calls.create[0].jamId)
  assert.equal(calls.bind[0].root, "F:\\project\\tlbb-rewrite")
})

test("ChatUseCase：createJam 返回 ask 时跳过 getJam，直接进入流", async () => {
  const calls = { get: 0, interrupt: 0 }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam() { return { id: "jam_1", primaryMachine: { kind: "device" }, ask: null } },
    async getJam() { calls.get += 1; throw new Error("should not reach getJam") },
    async getJamEvents() { return [] },
    async interruptJam() { calls.interrupt += 1 },
  }
  const publicApi = {
    async* streamThread() {
      yield { event: "assistant", data: JSON.stringify({ callId: "c1", text: "OK" }) }
      yield { event: "run", data: JSON.stringify({ phase: "end" }) }
    },
  }
  const device = { async ensure() { return { id: "device_1" } } }
  const ids = { ulid: () => "01J00000000000000000000000", uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const chat = new ChatUseCase({ app, publicApi, device, ids, clock, tools: new PromptToolBridge(), toolsEnabled: true })
  const events = []
  for await (const event of chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m" })) {
    events.push(event)
  }
  assert.equal(calls.get, 0)
  assert.equal(calls.interrupt, 0)
  assert.deepEqual(events, [
    { type: "delta", text: "OK" },
    { type: "final", text: "OK" },
    { type: "done" },
  ])
})

test("ChatUseCase：createJam 返回 ask credits 时直接报额度不足，不调用 getJam", async () => {
  const calls = { get: 0, interrupt: 0 }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam() {
      return { id: "jam_1", primaryMachine: { kind: "device" }, ask: { kind: "credits", text: "no credits" } }
    },
    async getJam() { calls.get += 1; throw new Error("should not reach getJam") },
    async getJamEvents() { return [] },
    async interruptJam() { calls.interrupt += 1 },
  }
  const publicApi = { async* streamThread() { yield { event: "run", data: JSON.stringify({ phase: "end" }) } } }
  const device = { async ensure() { return { id: "device_1" } } }
  const ids = { ulid: () => "01J00000000000000000000000", uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const chat = new ChatUseCase({ app, publicApi, device, ids, clock, tools: new PromptToolBridge(), toolsEnabled: true })
  await assert.rejects(async () => {
    for await (const _event of chat.stream(session, {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
    }, { modelId: "m" })) {
      // 不应产生事件
    }
  }, (error) => error instanceof CapyError && error.kind === "insufficient_quota")
  assert.equal(calls.get, 0)
  assert.equal(calls.interrupt, 0)
})

test("ChatUseCase：createJam 返回 AccountSuspended 时不走 promptVariant 回退，并通知设备退避", async () => {
  const calls = { create: 0, noteSuspended: 0 }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam() {
      calls.create += 1
      throw accountSuspendedError()
    },
    async getJam() { throw new Error("should not reach getJam") },
    async getJamEvents() { return [] },
    async interruptJam() {},
  }
  const publicApi = { async* streamThread() { yield { event: "run", data: JSON.stringify({ phase: "end" }) } } }
  const device = {
    async ensure() { return { id: "device_1" } },
    noteSuspended() { calls.noteSuspended += 1 },
  }
  const ids = { ulid: () => "01J00000000000000000000000", uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const chat = new ChatUseCase({ app, publicApi, device, ids, clock, tools: new PromptToolBridge(), toolsEnabled: true })
  await assert.rejects(async () => {
    for await (const _event of chat.stream(session, {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
    }, { modelId: "m", promptVariant: "minimal" })) {
      // 不应产生事件：暂停在流开始前就抛出
    }
  }, (error) => isAccountSuspended(error) && error.status === 403)
  assert.equal(calls.create, 1)
  assert.equal(calls.noteSuspended, 1)
})

test("ChatUseCase：ask credits 映射额度不足并中断线程", async () => {
  const calls = { interrupt: [] }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam() { return { id: "jam_1", primaryMachine: { kind: "device" } } },
    async getJam() { return { id: "jam_1", status: "running", ask: { kind: "credits", text: "no credits" } } },
    async getJamEvents() { return [] },
    async interruptJam(jwt, orgId, jamId, signal, clientId) { calls.interrupt.push({ jamId, clientId }) },
  }
  const publicApi = { async* streamThread() { yield { event: "run", data: JSON.stringify({ phase: "end" }) } } }
  const device = { async ensure() { return { id: "device_1" } } }
  const ids = { ulid: () => "01J00000000000000000000000", uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const chat = new ChatUseCase({ app, publicApi, device, ids, clock, tools: new PromptToolBridge(), toolsEnabled: true })
  await assert.rejects(async () => {
    for await (const _event of chat.stream(session, {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
    }, { modelId: "m" })) {
      // 不应产生事件：ask credits 在流开始前就抛出
    }
  }, (error) => error instanceof CapyError && error.kind === "insufficient_quota")
  assert.equal(calls.interrupt.length, 0)
})

test("ChatUseCase：realtime 优先，reasoning 与 text-delta 直接产出且不调用公共 SSE", async () => {
  const calls = { realtime: [], public: 0, interrupt: 0 }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam() { return { id: "jam_1", primaryMachine: { kind: "device" } } },
    async getJam() { return { id: "jam_1", status: "running" } },
    async getJamEvents() { return [] },
    async interruptJam() { calls.interrupt += 1 },
  }
  const publicApi = {
    async* streamThread() {
      calls.public += 1
      yield { event: "run", data: JSON.stringify({ phase: "end" }) }
    },
  }
  const realtime = {
    async* stream(options) {
      calls.realtime.push(options)
      yield { type: "reasoning", text: "想" }
      yield { type: "delta", text: "你" }
      yield { type: "delta", text: "好" }
      yield { type: "done" }
    },
  }
  const device = { async ensure() { return { id: "device_1" } } }
  const ids = { ulid: () => "01J00000000000000000000000", uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const chat = new ChatUseCase({ app, publicApi, device, ids, clock, tools: new PromptToolBridge(), toolsEnabled: true, realtime })
  const events = []
  for await (const event of chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m" })) {
    events.push(event)
  }
  assert.deepEqual(events, [
    { type: "reasoning", text: "想" },
    { type: "delta", text: "你" },
    { type: "delta", text: "好" },
    { type: "done" },
  ])
  assert.equal(calls.public, 0)
  assert.equal(calls.interrupt, 0)
  assert.equal(calls.realtime.length, 1)
  assert.equal(calls.realtime[0].token, "jwt")
  assert.equal(calls.realtime[0].jamId, "jam_1")
  assert.equal(typeof calls.realtime[0].refreshToken, "function")
})

test("ChatUseCase：realtime 连接失败且未产出文本时回退公共 SSE", async () => {
  const calls = { public: 0, interrupt: 0 }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam() { return { id: "jam_1", primaryMachine: { kind: "device" } } },
    async getJam() { return { id: "jam_1", status: "running" } },
    async getJamEvents() { return [] },
    async interruptJam() { calls.interrupt += 1 },
  }
  const publicApi = {
    async* streamThread() {
      calls.public += 1
      yield { event: "assistant", data: JSON.stringify({ callId: "c1", text: "回退" }) }
      yield { event: "run", data: JSON.stringify({ phase: "end" }) }
    },
  }
  const realtime = {
    async* stream() {
      throw new RealtimeUnavailableError("down")
    },
  }
  const device = { async ensure() { return { id: "device_1" } } }
  const ids = { ulid: () => "01J00000000000000000000000", uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const chat = new ChatUseCase({ app, publicApi, device, ids, clock, tools: new PromptToolBridge(), toolsEnabled: true, realtime })
  const events = []
  for await (const event of chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m" })) {
    events.push(event)
  }
  assert.equal(calls.public, 1)
  assert.equal(calls.interrupt, 0)
  assert.deepEqual(events, [
    { type: "delta", text: "回退" },
    { type: "final", text: "回退" },
    { type: "done" },
  ])
})

test("ChatUseCase：realtime 未产出文本就 done 时回退公共 SSE", async () => {
  const calls = { public: 0, interrupt: 0 }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam() { return { id: "jam_1", primaryMachine: { kind: "device" } } },
    async getJam() { return { id: "jam_1", status: "running" } },
    async getJamEvents() { return [] },
    async interruptJam() { calls.interrupt += 1 },
  }
  const publicApi = {
    async* streamThread() {
      calls.public += 1
      yield { event: "assistant", data: JSON.stringify({ callId: "c1", text: "补回" }) }
      yield { event: "run", data: JSON.stringify({ phase: "end" }) }
    },
  }
  const realtime = {
    async* stream() {
      yield { type: "done" }
    },
  }
  const device = { async ensure() { return { id: "device_1" } } }
  const ids = { ulid: () => "01J00000000000000000000000", uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const chat = new ChatUseCase({ app, publicApi, device, ids, clock, tools: new PromptToolBridge(), toolsEnabled: true, realtime })
  const events = []
  for await (const event of chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m" })) {
    events.push(event)
  }
  assert.equal(calls.public, 1)
  assert.equal(calls.interrupt, 0)
  assert.deepEqual(events, [
    { type: "delta", text: "补回" },
    { type: "final", text: "补回" },
    { type: "done" },
  ])
})

test("ChatUseCase：realtime 产出文本后断开不回退，直接报错并中断", async () => {
  const calls = { public: 0, interrupt: 0 }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam() { return { id: "jam_1", primaryMachine: { kind: "device" } } },
    async getJam() { return { id: "jam_1", status: "running" } },
    async getJamEvents() { return [] },
    async interruptJam() { calls.interrupt += 1 },
  }
  const publicApi = {
    async* streamThread() {
      calls.public += 1
      yield { event: "run", data: JSON.stringify({ phase: "end" }) }
    },
  }
  const realtime = {
    async* stream() {
      yield { type: "delta", text: "半" }
      throw new RealtimeUnavailableError("closed")
    },
  }
  const device = { async ensure() { return { id: "device_1" } } }
  const ids = { ulid: () => "01J00000000000000000000000", uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const chat = new ChatUseCase({ app, publicApi, device, ids, clock, tools: new PromptToolBridge(), toolsEnabled: true, realtime })
  const events = []
  for await (const event of chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m" })) {
    events.push(event)
  }
  assert.equal(calls.public, 0)
  assert.equal(calls.interrupt, 1)
  assert.equal(events[0].type, "delta")
  assert.equal(events[1].type, "error")
  assert.equal(events[1].error.kind, "upstream_unavailable")
})

test("ChatUseCase：realtime run-end failed 时读取 jamFailure 详情", async () => {
  const calls = { interrupt: 0 }
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam() { return { id: "jam_1", primaryMachine: { kind: "device" } } },
    async getJam() { return { id: "jam_1", status: "failed" } },
    async getJamEvents() {
      return [{ id: "e1", kind: "error", payload: { code: "rate_limited", message: "slow" } }]
    },
    async interruptJam() { calls.interrupt += 1 },
  }
  const publicApi = { async* streamThread() { yield { event: "run", data: JSON.stringify({ phase: "end" }) } } }
  const realtime = {
    async* stream() {
      yield { type: "failed" }
    },
  }
  const device = { async ensure() { return { id: "device_1" } } }
  const ids = { ulid: () => "01J00000000000000000000000", uuid: () => "uuid-1" }
  const clock = { now: () => 1_700_000_000_000 }
  const chat = new ChatUseCase({ app, publicApi, device, ids, clock, tools: new PromptToolBridge(), toolsEnabled: true, realtime })
  const events = []
  for await (const event of chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m" })) {
    events.push(event)
  }
  assert.equal(calls.interrupt, 1)
  assert.equal(events.length, 1)
  assert.equal(events[0].type, "error")
  assert.equal(events[0].error.kind, "rate_limited")
})
