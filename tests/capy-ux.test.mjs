// tests/capy-ux.test.mjs —— 用户体验优化专项测试

import assert from "node:assert/strict"
import test from "node:test"
import { combineCookieInputs, cookieCredentialOf } from "../src/capy/adapters/capy/cookie-login.mjs"
import { modelContext, modelDisplayName } from "../src/capy/adapters/capy/static-catalog.mjs"
import { ChatUseCase } from "../src/capy/application/chat.mjs"
import { ConversationRegistry } from "../src/capy/application/conversation.mjs"
import { LoginUseCase } from "../src/capy/application/login.mjs"
import { PromptToolBridge } from "../src/capy/application/tools.mjs"
import { buildUsage } from "../src/capy/application/usage.mjs"
import { CapyError } from "../src/capy/domain/errors.mjs"
import { describeModel, resolveModelId } from "../src/capy/domain/model.mjs"

function fakeClientJwt(sub = "user_1") {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify({ sub, sid: "sess_from_jwt" })).toString("base64url")
  return `${header}.${payload}.sig`
}

test("模型展示名与错误提示：-ads 模型补全友好名与标签，不存在模型给出相近候选", () => {
  assert.equal(modelDisplayName("deepseek/deepseek-v4.1-flash-1214-ads"), "DeepSeek V4.1 Flash 1214")
  assert.equal(modelContext({ id: "deepseek/deepseek-v4.1-flash-1214-ads" }), 1048576)

  const ds1214 = describeModel({ id: "deepseek/deepseek-v4.1-flash-1214-ads", ads: true }, { toolsEnabled: true })
  assert.equal(ds1214.name, "DeepSeek V4.1 Flash 1214 (Free with ads)")

  const dsPlain = describeModel({ id: "deepseek/deepseek-v4.1-flash-ads", name: "DeepSeek V4.1 Flash", ads: true }, { toolsEnabled: true })
  assert.equal(dsPlain.name, "DeepSeek V4.1 Flash (Free with ads)")

  const glm = describeModel({ id: "zai/glm-5.3-flash-ads", name: "zai/glm-5.3-flash-ads", ads: true }, { toolsEnabled: true })
  assert.equal(glm.name, "GLM-5.3-Flash (Free with ads)")

  const catalog = [ds1214, dsPlain, glm]
  assert.throws(
    () => resolveModelId("deepseek-v4.1-flash", catalog),
    (error) => error instanceof CapyError
      && error.kind === "model_not_found"
      && /当前账号可用相近模型/u.test(error.message)
      && error.message.includes("deepseek/deepseek-v4.1-flash-ads")
      && error.message.includes("deepseek/deepseek-v4.1-flash-1214-ads"),
  )
})

test("buildUsage：十亿级 Token 用 B 格式化，支持 limitDollars/usedDollars 真实进度与 remainingCents", () => {
  const big = buildUsage({ tokens: { inputTokens: 4_119_500_000, outputTokens: 11_300_000 } }, {})
  assert.equal(big.windows[1].display, "输入 4.12B / 输出 11.3M tokens")

  const withLimit = buildUsage({}, { remainingDollars: 6, limitDollars: 20, currency: "USD" })
  assert.equal(withLimit.windows[0].used, 70)
  assert.equal(withLimit.windows[0].display, "$6 / $20 可用")

  const fromCents = buildUsage({}, { remainingCents: 1250, usedDollars: 12.5, currency: "USD" })
  assert.equal(fromCents.windows[0].used, 50)
  assert.equal(fromCents.windows[0].display, "$12.50 / $25 可用")
})

test("Cookie 登录增强：支持 DevTools Copy as cURL、多行 Request Headers、引号包裹与裸 __client JWT", () => {
  const clientJwt = fakeClientJwt()
  const sessionJwt = fakeClientJwt("sess")

  const fromCurlH = cookieCredentialOf(`curl 'https://clerk.capy.ai/v1/client' -H 'accept: */*' -H 'cookie: __client=${clientJwt}; __session=${sessionJwt}'`)
  assert.equal(fromCurlH.clientJwt, clientJwt)
  assert.equal(fromCurlH.sessionId, "sess_from_jwt")

  const fromCurlB = cookieCredentialOf(`curl "https://clerk.capy.ai/v1/client" -b "__client=${clientJwt}; sessionId=sess_curl"`)
  assert.equal(fromCurlB.clientJwt, clientJwt)
  assert.equal(fromCurlB.sessionId, "sess_curl")

  const fromHeaders = cookieCredentialOf([
    "accept: */*",
    `cookie: __client=${clientJwt}; sessionId=sess_hdr`,
    "origin: https://capy.ai",
  ].join("\n"))
  assert.equal(fromHeaders.clientJwt, clientJwt)
  assert.equal(fromHeaders.sessionId, "sess_hdr")

  const fromBareJwt = cookieCredentialOf(combineCookieInputs(`"${clientJwt}"`, `"sess_bare"`))
  assert.equal(fromBareJwt.clientJwt, clientJwt)
  assert.equal(fromBareJwt.sessionId, "sess_bare")
})

test("LoginUseCase：多组织支持 orgId 选项/组织名匹配，未选中时在报错里列出所有组织", async () => {
  const baseApp = {
    async sessionJwt() { return "jwt" },
    async me() { return { id: "u1", email: "user@example.com" } },
    async organizations() {
      return [
        { id: "org_personal", name: "Personal" },
        { id: "org_team", name: "Acme Team" },
      ]
    },
    async mintApiKey(_jwt, orgId) { return { plaintext: `capy_${orgId}_key`, keyId: "k1" } },
  }
  const sources = { local: async () => ({}), browser: async () => ({}) }
  const cred = { clientJwt: "cjwt", sessionId: "s1", source: "cookie" }

  const byName = new LoginUseCase({ app: baseApp, sources, orgId: "acme team" })
  const session = await byName.complete(cred)
  assert.equal(session.orgId, "org_team")

  const unset = new LoginUseCase({ app: baseApp, sources, orgId: "" })
  await assert.rejects(
    () => unset.complete(cred),
    (error) => error instanceof CapyError
      && error.kind === "invalid_request"
      && error.message.includes("Personal (org_personal)")
      && error.message.includes("Acme Team (org_team)")
      && error.message.includes("MAGPIE_CAPY_ORG_ID"),
  )
})

test("ConversationRegistry.acquire：释放后 0ms 事件唤醒（不再等 50ms 轮询）且支持 AbortSignal 即时取消", async () => {
  const registry = new ConversationRegistry()
  const first = await registry.acquire("k1")
  const startedAt = Date.now()
  setTimeout(() => first.release(), 5)
  const second = await registry.acquire("k1", { waitMs: 500 })
  const elapsed = Date.now() - startedAt
  assert.equal(second.busy, false)
  assert.ok(elapsed < 45, `expected instant wakeup (<45ms), got ${elapsed}ms`)

  const ac = new AbortController()
  const abortStart = Date.now()
  setTimeout(() => ac.abort(), 5)
  await assert.rejects(
    () => registry.acquire("k1", { waitMs: 1500, signal: ac.signal }),
    (error) => error instanceof DOMException && error.name === "AbortError",
  )
  assert.ok(Date.now() - abortStart < 100)
  second.release()
})

test("ChatUseCase：threadState 探测支持信号即时取消，广告错误区分自动打开与手动提示", async () => {
  const chat = new ChatUseCase({
    app: {
      async getJam() { return { id: "jam_1", status: "running", runStatus: "running" } },
      async createJam(_jwt, _orgId, input) { return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null } },
      async sessionJwt() { return "jwt" },
      async interruptJam() {},
    },
    publicApi: {},
    device: { async ensure() { return { id: "dev_1" } } },
    ids: { ulid: () => "01UX0000000000000000000000", uuid: () => "u1" },
    clock: { now: () => 1_700_000_000_000 },
    tools: new PromptToolBridge(),
    toolsEnabled: false,
    onAdsRequired: () => true,
    realtime: {
      async* stream() {
        yield { type: "error", error: new CapyError("upstream_error", "Ads pay for this free model", { status: 403, detail: "ads_required" }) }
      },
    },
  })

  const ac = new AbortController()
  const t0 = Date.now()
  setTimeout(() => ac.abort(), 10)
  const state = await chat.threadState("jwt", "org_1", "jam_1", ac.signal)
  assert.equal(state, "aborted")
  assert.ok(Date.now() - t0 < 120)

  const events = []
  for await (const ev of chat.stream({
    accountId: "a",
    uid: "u1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_k",
    clerk: { clientJwt: "c", sessionId: "s" },
    source: "cookie",
  }, { model: "deepseek/deepseek-v4.1-flash-ads", messages: [{ role: "user", content: "hi" }] }, { modelId: "deepseek/deepseek-v4.1-flash-ads" })) {
    events.push(ev)
  }
  assert.equal(events.length, 1)
  assert.equal(events[0].error.status, 403)
  assert.match(events[0].error.message, /已自动打开浏览器/u)
  assert.match(events[0].error.message, /\n线程链接: https:\/\/capy\.ai\/thread\/jam_01UX0000000000000000000000$/u)
  assert.doesNotMatch(events[0].error.message, /\b(?:pay|payment|credit|quota)\b/iu)
})
