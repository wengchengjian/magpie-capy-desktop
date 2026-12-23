import assert from "node:assert/strict";
import test from "node:test";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import {
  ConversationRegistry,
  conversationKeyOf,
  derivedSeed,
  hashMessages,
  lastUserText,
} from "../src/capy/application/conversation.mjs";
import { sniffToolPrefix } from "../src/capy/application/tool-sniff.mjs";
import { PromptToolBridge } from "../src/capy/application/tools.mjs";
import { buildDeltaPrompt } from "../src/capy/domain/chat.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";

const session = {
  accountId: "tester",
  uid: "user_1",
  orgId: "org_1",
  clientId: "0123456789abcdef0123456789abcdef",
  accessToken: "capy_test",
  clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  source: "cookie",
};

function makeIds() {
  let n = 0;
  return {
    ulid: () => `01J0000000000000000000000${n++}`,
    uuid: () => `uuid-${n++}`,
  };
}

function makeChat({ app, realtime, conversations, clock = { now: () => 1_700_000_000_000 } }) {
  const publicApi = {
    calls: 0,
    async* streamThread() {
      this.calls += 1;
      yield { event: "assistant", data: JSON.stringify({ callId: "c1", text: "public" }) };
      yield { event: "run", data: JSON.stringify({ phase: "end" }) };
    },
  };
  const device = {
    async ensure() { return { id: "device_1" } },
    async owns() { return true },
  };
  const chat = new ChatUseCase({
    app,
    publicApi,
    device,
    ids: makeIds(),
    clock,
    tools: new PromptToolBridge(),
    toolsEnabled: true,
    realtime,
    conversations,
    reuseEnabled: true,
  });
  return { chat, publicApi };
}

function makeApp({ createId = "jam_1", sendError } = {}) {
  const calls = { create: [], send: [], get: [], interrupt: [] };
  let created = 0;
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam(jwt, orgId, input, signal, clientId) {
      calls.create.push({ jwt, orgId, input, clientId });
      created += 1;
      return { id: created === 1 ? createId : `${createId}_${created}`, primaryMachine: { kind: "device" }, ask: null };
    },
    async sendMessage(jwt, orgId, jamId, input, signal, clientId) {
      calls.send.push({ jwt, orgId, jamId, input, clientId });
      if (sendError)
        throw sendError;
      return { id: "msg_1", deduped: false };
    },
    async getJam(jwt, orgId, jamId, signal, clientId) {
      calls.get.push({ jwt, orgId, jamId, clientId });
      return { id: jamId, status: "running" };
    },
    async getJamEvents() { return [] },
    async interruptJam(jwt, orgId, jamId, signal, clientId) {
      calls.interrupt.push({ jamId, clientId });
    },
  };
  return { app, calls };
}

function makeRealtime({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    async* stream({ jamId }) {
      calls.push(jamId);
      if (fail)
        throw new Error("realtime down");
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
}

async function collect(events) {
  const out = [];
  for await (const event of events)
    out.push(event);
  return out;
}

test("conversationKeyOf：lead / 子代理 / 嵌套子代理各自隔离", () => {
  const base = { accountKey: "user_1@org_1", orgId: "org_1", modelId: "m", targetKey: "t" };
  const lead = conversationKeyOf({ ...base, conversation: { sessionId: "s1" }, messages: [] });
  const sub1 = conversationKeyOf({ ...base, conversation: { sessionId: "s1", subagentId: "sub1" }, messages: [] });
  const sub2 = conversationKeyOf({ ...base, conversation: { sessionId: "s1", subagentId: "sub2" }, messages: [] });
  const nested1 = conversationKeyOf({ ...base, conversation: { sessionId: "s1", subagentId: "sub1", parentSubagentId: "sub1" }, messages: [] });
  const nested2 = conversationKeyOf({ ...base, conversation: { sessionId: "s1", subagentId: "sub1", parentSubagentId: "sub2" }, messages: [] });
  assert.ok(lead);
  assert.notEqual(lead, sub1);
  assert.notEqual(sub1, sub2);
  assert.notEqual(nested1, nested2);
  assert.notEqual(sub1, nested1);
  const otherModel = conversationKeyOf({ ...base, modelId: "m2", conversation: { sessionId: "s1" }, messages: [] });
  assert.notEqual(lead, otherModel);
});

test("conversationKeyOf：不同客户端指纹隔离同一会话 id", () => {
  const base = { accountKey: "a", orgId: "o", modelId: "m", targetKey: "t", messages: [] };
  const codex = conversationKeyOf({ ...base, conversation: { sessionId: "s1", clientFingerprint: "/v1/responses|codex_cli_rs|codex-ua" } });
  const dsh = conversationKeyOf({ ...base, conversation: { sessionId: "s1", clientFingerprint: "/v1/responses|dsh|dsh-ua" } });
  assert.ok(codex);
  assert.ok(dsh);
  assert.notEqual(codex, dsh);
});

test("conversationKeyOf：无声明会话时至少 3 条消息才派生，且首条 user 决定种子", () => {
  const base = { accountKey: "a", orgId: "o", modelId: "m", targetKey: "t" };
  const one = conversationKeyOf({ ...base, conversation: {}, messages: [{ role: "user", content: "hi" }] });
  assert.equal(one, "");
  const three = conversationKeyOf({
    ...base,
    conversation: {},
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "again" },
    ],
  });
  assert.ok(three);
  const changed = conversationKeyOf({
    ...base,
    conversation: {},
    messages: [
      { role: "user", content: "different" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "again" },
    ],
  });
  assert.notEqual(three, changed);
  assert.ok(derivedSeed([{ role: "user", content: "hi" }]));
  assert.equal(lastUserText([{ role: "user", content: "first" }, { role: "assistant", content: "x" }, { role: "user", content: "last" }]), "last");
});

test("ConversationRegistry：acquire 互斥、bind/release、TTL、容量与响应映射", async () => {
  let now = 1_000;
  const registry = new ConversationRegistry({ ttlMs: 1_000, max: 2, now: () => now });
  const first = await registry.acquire("k");
  assert.equal(first.busy, false);
  assert.equal(first.entry.jamId, "");
  const second = await registry.acquire("k", { waitMs: 0 });
  assert.equal(second.busy, true);
  first.release();
  const third = await registry.acquire("k");
  assert.equal(third.busy, false);
  const bound = registry.bind("k", { jamId: "jam_1", accountKey: "a", orgId: "o", modelId: "m", targetKey: "t", sentCount: 1, prefixHash: hashMessages([{ role: "user", content: "hi" }]) });
  third.release();
  assert.equal(registry.get("k").jamId, "jam_1");
  registry.bindResponse("resp_1", bound);
  assert.equal(registry.getResponse("resp_1"), bound);
  now += 1_001;
  assert.equal(registry.get("k"), undefined);
  assert.equal(registry.getResponse("resp_1"), undefined);

  const a = registry.bind("a", { jamId: "jam_a" });
  registry.bind("b", { jamId: "jam_b" });
  registry.bind("c", { jamId: "jam_c" });
  assert.equal(registry.entries.size, 2);
  assert.equal(registry.get("a"), undefined);
  assert.ok(registry.get("b"));
  assert.ok(registry.get("c"));
  registry.drop("b");
  assert.equal(registry.get("b"), undefined);
  assert.equal(a.dropped, true);
});

test("buildDeltaPrompt：包含新增 user / assistant 工具调用 / tool 结果", () => {
  const prompt = buildDeltaPrompt([
    { role: "user", content: "查一下天气" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "weather", arguments: "{}" }] },
    { role: "tool", toolCallId: "c1", name: "weather", content: "晴" },
    { role: "user", content: "那明天呢" },
  ]);
  assert.match(prompt, /\[user\] 查一下天气/);
  assert.match(prompt, /\[assistant 发起了工具调用\] weather/);
  assert.match(prompt, /\[tool 结果\] tool_call_id=c1：晴/);
  assert.match(prompt, /\[user\] 那明天呢/);
  assert.match(prompt, /请基于这些新消息继续/);
});

test("ChatUseCase：同一会话第二次请求复用线程并只发送增量", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  const first = await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.deepEqual(first, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 0);

  const second = await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.deepEqual(second, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.match(calls.send[0].input.text, /again/);
  assert.equal(calls.send[0].input.modelId, "m");
  assert.equal(calls.send[0].clientId, session.clientId);
  assert.equal(realtime.calls.length, 2);
  const entry = conversations.get(conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  }));
  assert.equal(entry.sentCount, 3);
  assert.equal(entry.jamId, "jam_1");
});

test("ChatUseCase：历史前缀变化时放弃复用并新建线程", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "changed" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 2);
  assert.equal(calls.send.length, 0);
});

test("ChatUseCase：lead 与子代理、嵌套子代理各自复用独立线程", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  const run = (conversation) => ({ modelId: "m", conversation });
  await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "lead" }] }, run({ sessionId: "s1" })));
  await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "sub1" }] }, run({ sessionId: "s1", subagentId: "sub1" })));
  await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "sub2" }] }, run({ sessionId: "s1", subagentId: "sub2" })));
  await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "nested" }] }, run({ sessionId: "s1", subagentId: "sub1", parentSubagentId: "sub1" })));
  assert.equal(calls.create.length, 4);
  assert.equal(calls.send.length, 0);

  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "sub1" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "sub1 again" },
    ],
  }, run({ sessionId: "s1", subagentId: "sub1" })));
  assert.equal(calls.create.length, 4);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1_2");
  assert.match(calls.send[0].input.text, /sub1 again/);
});

test("ChatUseCase：previous_response_id 复用同一线程并绑定新响应 id", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { sessionId: "s1" }, responseId: "resp_1" }));
  const entry = conversations.getResponse("resp_1");
  assert.ok(entry);
  assert.equal(entry.jamId, "jam_1");

  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "second" }],
  }, { modelId: "m", conversation: { sessionId: "s1" }, reuseEntry: entry, responseId: "resp_2" }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.match(calls.send[0].input.text, /second/);
  assert.equal(conversations.getResponse("resp_2"), entry);
});

test("ChatUseCase：复用线程时实时流失败不回退公共 SSE，保留映射并在重试时复用同一线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const okRealtime = makeRealtime();
  const { chat } = makeChat({ app, realtime: okRealtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  assert.ok(conversations.get(key));

  const failing = makeRealtime({ fail: true });
  const { chat: failingChat, publicApi } = makeChat({ app, realtime: failing, conversations });
  const messages = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "again" },
  ];
  const events = await collect(failingChat.stream(session, {
    model: "m",
    messages,
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(events[0].type, "error");
  assert.equal(publicApi.calls, 0);
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);
  assert.equal(kept.sentCount, 1);
  assert.equal(calls.create.length, 1);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  const retry = await collect(chat.stream(session, {
    model: "m",
    messages,
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.deepEqual(retry, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 2);
  assert.equal(calls.send[1].jamId, "jam_1");
  assert.match(calls.send[1].input.text, /again/u);
  assert.equal(conversations.get(key).needsProbe, false);
  assert.equal(conversations.get(key).sentCount, 3);
});

test("ChatUseCase：sendMessage 404 时回退新建线程", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  app.sendMessage = async () => {
    throw new CapyError("upstream_error", "thread missing", { status: 404 });
  };
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 2);
  assert.equal(calls.send.length, 0);
});

test("ChatUseCase：中途带附件仍复用线程并把 files 传给 sendMessage", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 1);

  const files = [{ fileId: "f1", name: "a.png", mediaType: "image/png", sizeBytes: 4 }];
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "看图 [图片: a.png]" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" }, files }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.deepEqual(calls.send[0].input.files, files);
  assert.match(calls.send[0].input.text, /看图/u);
  assert.match(calls.send[0].input.text, /\[图片: a\.png\]/u);
});

test("ChatUseCase：previous_response_id 带附件仍复用线程并发送 files", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { sessionId: "s1" }, responseId: "resp_1" }));
  const entry = conversations.getResponse("resp_1");
  assert.ok(entry);

  const files = [{ fileId: "f2", name: "b.pdf", mediaType: "application/pdf", sizeBytes: 8 }];
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "看附件 [附件: b.pdf]" }],
  }, { modelId: "m", conversation: { sessionId: "s1" }, reuseEntry: entry, deltaInput: true, responseId: "resp_2", files }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.deepEqual(calls.send[0].input.files, files);
  assert.match(calls.send[0].input.text, /看附件/u);
});

test("ChatUseCase：Responses conversation id 的 deltaInput 只发送新输入", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { conversationId: "conv_1" }, deltaInput: true }));
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "second" }],
  }, { modelId: "m", conversation: { conversationId: "conv_1" }, deltaInput: true }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.match(calls.send[0].input.text, /second/);
  assert.doesNotMatch(calls.send[0].input.text, /first/);
});

test("ChatUseCase：sendMessage 非可复用错误会释放 busy 占用并保留映射待重试", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  app.sendMessage = async () => {
    throw new CapyError("upstream_error", "boom", { status: 500 });
  };
  await assert.rejects(() => collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } })), /boom/u);
  assert.equal(calls.create.length, 1);
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.busy, false);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);
  assert.equal(kept.sentCount, 1);
});

test("ChatUseCase：工具调用提前关闭流后仍保留线程映射，下一次带工具结果复用", async () => {
  const { app, calls } = makeApp();
  const toolRealtime = {
    async* stream() {
      yield { type: "delta", text: JSON.stringify({ tool_calls: [{ name: "weather", arguments: { city: "x" } }] }) };
    },
  };
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: toolRealtime, conversations });
  const run = { modelId: "m", conversation: { sessionId: "s1" } };
  const events = chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "weather?" }],
    tools: [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }],
  }, run);
  const sniffed = await sniffToolPrefix(events, ["weather"], undefined, () => { run.toolCallDetected = true; });
  assert.equal(sniffed.kind, "tool");
  assert.equal(sniffed.calls[0].name, "weather");
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  const entry = conversations.get(key);
  assert.ok(entry);
  assert.equal(entry.jamId, "jam_1");
  assert.equal(entry.needsProbe, true);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.interrupt.length, 1);

  app.getJam = async () => ({ id: "jam_1", status: "idle" });
  const okRealtime = makeRealtime();
  const { chat: nextChat } = makeChat({ app, realtime: okRealtime, conversations });
  await collect(nextChat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "weather?" },
      { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "weather", arguments: "{\"city\":\"x\"}" }] },
      { role: "tool", toolCallId: "call_1", name: "weather", content: "晴" },
    ],
    tools: [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.ok(calls.send[0].input.text.includes("[tool 结果] tool_call_id=call_1：晴"));
});

test("ChatUseCase：从带工具切到无工具时新建线程，避免沿用旧工具提示", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  const tools = [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }];
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "weather?" }],
    tools,
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "weather?" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "no tools now" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 2);
  assert.equal(calls.send.length, 0);
});

test("ConversationRegistry：bind 替换旧条目后，旧请求不能覆盖或删除新绑定", async () => {
  const registry = new ConversationRegistry({ now: () => 1_000 });
  const first = await registry.acquire("k");
  const second = await registry.acquire("k", { waitMs: 0 });
  assert.equal(second.busy, true);
  assert.equal(first.entry.generation, 0);
  const bound = registry.bind("k", { jamId: "jam_new" });
  assert.equal(bound.generation, 1);
  assert.equal(first.entry.dropped, true);
  assert.equal(registry.bindIfCurrent("k", first.entry, { jamId: "jam_old" }), false);
  assert.equal(registry.get("k").jamId, "jam_new");
  assert.equal(registry.dropIfCurrent("k", first.entry), false);
  assert.equal(registry.get("k").jamId, "jam_new");
  const next = registry.bind("k", { jamId: "jam_next" });
  assert.equal(next.generation, 2);
  assert.equal(registry.bindIfCurrent("k", bound, { jamId: "jam_old" }), false);
  assert.equal(registry.get("k").jamId, "jam_next");
  assert.equal(registry.dropIfCurrent("k", next), true);
  assert.equal(registry.get("k"), undefined);
});

test("ChatUseCase：waitForIdle 同时检查 status 与 runStatus，jamFailure 识别 runStatus=failed", async () => {
  const { app } = makeApp();
  let calls = 0;
  app.getJam = async () => {
    calls += 1;
    return calls === 1
      ? { id: "jam_1", status: "idle", runStatus: "running" }
      : { id: "jam_1", status: "idle", runStatus: "idle" };
  };
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations: new ConversationRegistry() });
  assert.equal(await chat.waitForIdle("jwt", "org_1", "jam_1"), true);
  assert.equal(calls, 2);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  app.getJamEvents = async () => [{ kind: "error", payload: { code: "rate_limited", message: "slow" } }];
  const failure = await chat.jamFailure("jwt", "org_1", "jam_1");
  assert.equal(failure.kind, "rate_limited");
  assert.equal(await chat.waitForIdle("jwt", "org_1", "jam_1"), false);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "waiting" });
  assert.equal(await chat.waitForIdle("jwt", "org_1", "jam_1"), false);

  app.getJam = async () => ({ id: "jam_1", status: "done", runStatus: "done" });
  assert.equal(await chat.waitForIdle("jwt", "org_1", "jam_1"), true);
});

test("ChatUseCase：realtime 不可用时不复用线程", async () => {
  const { app, calls } = makeApp();
  const base = makeRealtime();
  const realtime = { ...base, isAvailable: () => false };
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 2);
  assert.equal(calls.send.length, 0);
});

test("ChatUseCase：previous_response_id 线程忙时返回可重试错误，不新建线程", async () => {
  const { app, calls } = makeApp();
  const entry = {
    key: "k",
    jamId: "jam_old",
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    sentCount: 0,
    prefixHash: "",
    toolHash: "",
    lastUsed: 1_700_000_000_000,
  };
  const conversations = {
    async acquire() { return { entry, busy: true, release: () => {} }; },
    get() { return undefined; },
    bind() { return entry; },
    bindIfCurrent() { return false; },
    dropIfCurrent() { return false; },
    bindResponse() {},
  };
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await assert.rejects(() => collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", reuseEntry: entry, deltaInput: true, responseId: "resp_1" })), (error) => {
    assert.equal(error.kind, "upstream_unavailable");
    assert.equal(error.status, 503);
    return true;
  });
  assert.equal(calls.send.length, 0);
  assert.equal(calls.create.length, 0);
});

test("ChatUseCase：previous_response_id 线程失败时复用同一线程重试，不新建线程", async () => {
  const { app, calls } = makeApp();
  const registry = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const entry = registry.bind("k", {
    jamId: "jam_old",
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    sentCount: 0,
    prefixHash: "",
    toolHash: "",
    needsProbe: true,
    lastUsed: 1_700_000_000_000,
  });
  app.getJam = async () => ({ id: "jam_old", status: "idle", runStatus: "failed" });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations: registry });
  const events = await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", reuseEntry: entry, deltaInput: true, responseId: "resp_1" }));
  assert.deepEqual(events, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_old");
  assert.equal(calls.create.length, 0);
  assert.equal(registry.get("k"), entry);
  assert.equal(registry.getResponse("resp_1"), entry);
});

test("ChatUseCase：首次请求中途失败后保留映射，重试复用同一线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  let attempts = 0;
  const realtime = {
    async* stream() {
      attempts += 1;
      if (attempts === 1) {
        yield { type: "error", error: new CapyError("upstream_error", "boom") };
        return;
      }
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const { chat } = makeChat({ app, realtime, conversations });
  const messages = [{ role: "user", content: "hi" }];
  const first = await collect(chat.stream(session, { model: "m", messages }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(first[0].type, "error");
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);
  assert.equal(kept.sentCount, 0);
  assert.equal(calls.create.length, 1);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  const retry = await collect(chat.stream(session, { model: "m", messages }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.deepEqual(retry, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.equal(calls.send[0].input.text, "hi");
  assert.equal(conversations.get(key).sentCount, 1);
});

test("ChatUseCase：同会话并发请求占用时返回 503，不新建线程", async () => {
  const { app, calls } = makeApp();
  const conversations = {
    async acquire() { return { entry: { jamId: "jam_1" }, busy: true, release: () => {} }; },
    get() { return undefined; },
    bind() { throw new Error("should not bind"); },
    bindIfCurrent() { return false; },
    dropIfCurrent() { return false; },
    bindResponse() {},
    drop() { throw new Error("should not drop"); },
  };
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await assert.rejects(() => collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } })), (error) => {
    assert.equal(error.kind, "upstream_unavailable");
    assert.equal(error.status, 503);
    return true;
  });
  assert.equal(calls.create.length, 0);
  assert.equal(calls.send.length, 0);
});

test("ChatUseCase：同一会话重复发送相同消息时复用同一线程，不新建线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  const messages = [{ role: "user", content: "hi" }];
  await collect(chat.stream(session, { model: "m", messages }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 1);
  await collect(chat.stream(session, { model: "m", messages }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.equal(calls.send[0].input.text, "hi");
});

test("ChatUseCase：threadState 区分 idle/failed/waiting/missing", async () => {
  const { app } = makeApp();
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations: new ConversationRegistry() });
  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "idle" });
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1"), "idle");
  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1"), "failed");
  app.getJam = async () => ({ id: "jam_1", status: "waiting", runStatus: "idle" });
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1"), "waiting");
  app.getJam = async () => { throw new CapyError("upstream_error", "missing", { status: 502, detail: "missing" }); };
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1"), "missing");
});

test("ChatUseCase：线程探测为忙时返回 503 且保留映射，不新建线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  conversations.get(key).needsProbe = true;
  chat.threadState = async () => "busy";
  await assert.rejects(() => collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } })), (error) => {
    assert.equal(error.kind, "upstream_unavailable");
    assert.equal(error.status, 503);
    return true;
  });
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 0);
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.busy, false);
});

test("ChatUseCase：线程探测为 missing 时丢弃映射并新建线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  conversations.get(key).needsProbe = true;
  app.getJam = async () => { throw new CapyError("upstream_error", "missing", { status: 502, detail: "missing" }); };
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 2);
  assert.equal(calls.send.length, 0);
  assert.equal(conversations.get(key).jamId, "jam_1_2");
});

test("ChatUseCase：previous_response_id 线程不存在时丢弃并返回 400", async () => {
  const { app, calls } = makeApp();
  const registry = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const entry = registry.bind("k", {
    jamId: "jam_old",
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    sentCount: 0,
    prefixHash: "",
    toolHash: "",
    needsProbe: true,
    lastUsed: 1_700_000_000_000,
  });
  app.getJam = async () => { throw new CapyError("upstream_error", "missing", { status: 502, detail: "missing" }); };
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations: registry });
  await assert.rejects(() => collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", reuseEntry: entry, deltaInput: true, responseId: "resp_1" })), (error) => {
    assert.equal(error.kind, "invalid_request");
    assert.equal(error.status, 400);
    return true;
  });
  assert.equal(calls.send.length, 0);
  assert.equal(calls.create.length, 0);
  assert.equal(registry.get("k"), undefined);
});

test("ChatUseCase：Responses conversation 线程失败时复用同一线程重试", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { conversationId: "conv_1" }, deltaInput: true }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { conversationId: "conv_1" },
    messages: [],
  });
  conversations.get(key).needsProbe = true;
  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "second" }],
  }, { modelId: "m", conversation: { conversationId: "conv_1" }, deltaInput: true }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.match(calls.send[0].input.text, /second/u);
});

test("ChatUseCase：Responses 首次请求失败不绑定响应 id，重试复用同一线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  let attempts = 0;
  const realtime = {
    async* stream() {
      attempts += 1;
      if (attempts === 1) {
        yield { type: "error", error: new CapyError("upstream_error", "boom") };
        return;
      }
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const { chat } = makeChat({ app, realtime, conversations });
  const first = await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { conversationId: "conv_1" }, deltaInput: true, responseId: "resp_1" }));
  assert.equal(first[0].type, "error");
  assert.equal(conversations.getResponse("resp_1"), undefined);
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { conversationId: "conv_1" },
    messages: [],
  });
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  const retry = await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { conversationId: "conv_1" }, deltaInput: true, responseId: "resp_2" }));
  assert.deepEqual(retry, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.equal(conversations.getResponse("resp_2"), kept);
});

test("ChatUseCase：复用线程时模型 404 不当作线程丢失，保留映射待重试", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  app.sendMessage = async (jwt, orgId, jamId, input) => {
    calls.send.push({ jamId, input });
    throw new CapyError("model_not_found", "Capy 不认识模型", { status: 404 });
  };
  await assert.rejects(() => collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } })), /不认识模型/u);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);
});

test("ChatUseCase：原生工具连续调用超限后保留映射，重试复用同一线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  let attempts = 0;
  const realtime = {
    async* stream() {
      attempts += 1;
      if (attempts === 1) {
        for (let i = 0; i < 6; i += 1)
          yield { type: "native_tool", name: "execute", input: {} };
        yield { type: "done" };
        return;
      }
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const { chat } = makeChat({ app, realtime, conversations });
  const tools = [{ type: "function", function: { name: "execute", parameters: { type: "object" } } }];
  const messages = [{ role: "user", content: "hi" }];
  const first = await collect(chat.stream(session, { model: "m", messages, tools }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(first[0].type, "error");
  assert.match(first[0].error.message, /连续调用 Capy 内置工具/u);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.interrupt.length, 1);
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  const retry = await collect(chat.stream(session, { model: "m", messages, tools }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.deepEqual(retry, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
});

test("ChatUseCase：原生工具后流报错保留映射，重试复用同一线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  let attempts = 0;
  const realtime = {
    async* stream() {
      attempts += 1;
      if (attempts === 1) {
        yield { type: "native_tool", name: "wait", input: { ids: ["op:1"] } };
        yield { type: "error", error: new CapyError("upstream_unavailable", "流中断") };
        return;
      }
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const { chat } = makeChat({ app, realtime, conversations });
  const tools = [{ type: "function", function: { name: "execute", parameters: { type: "object" } } }];
  const messages = [{ role: "user", content: "hi" }];
  const first = await collect(chat.stream(session, { model: "m", messages, tools }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(first[0].type, "error");
  assert.match(first[0].error.message, /流中断/u);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.interrupt.length, 1);
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  const retry = await collect(chat.stream(session, { model: "m", messages, tools }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.deepEqual(retry, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
});
