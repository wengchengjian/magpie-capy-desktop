// Capy AI provider plugin for magpie
//
// 反代 Capy AI 客户端：对齐 Capy 桌面端 0.14.1 的请求头与 createJam 载荷，
// 通过无头设备隧道把 magpie 的 OpenAI 兼容请求转成 Capy 原生线程与 SSE。
// 协议实现参考 baiz329/magpie-capy-server（MIT），详见 NOTICE.md 与 docs/internals.md。

import { createRefreshLock } from "./src/refresh-lock.mjs"
import { createUsageCache } from "./src/usage-cache.mjs"
import { uidOf } from "./src/credential.mjs"
import { STATIC_CATALOG } from "./src/capy/adapters/capy/static-catalog.mjs"
import { CapyAppClient } from "./src/capy/adapters/capy/app-client.mjs"
import { createDesktopVersionProbe, FALLBACK_DESKTOP_VERSION, UA } from "./src/capy/adapters/capy/client-version.mjs"
import { CapyLoginSources } from "./src/capy/adapters/capy/browser-login.mjs"
import { combineCookieInputs, resolveCookieCredential } from "./src/capy/adapters/capy/cookie-login.mjs"
import { HeadlessDeviceRuntime, FileSecretStore, stateDir } from "./src/capy/adapters/capy/device-tunnel.mjs"
import { FileConversationStore } from "./src/capy/adapters/capy/conversation-store.mjs"
import {
  CAPY_ORIGIN,
  CAPY_PUBLIC,
  CAPY_SIGN_IN_URL,
  clientFeatures,
  clientHeaders,
  deriveClientId,
  newClientId,
  normalizeClientId,
} from "./src/capy/adapters/capy/endpoints.mjs"
import { CapyPublicClient } from "./src/capy/adapters/capy/public-client.mjs"
import { RealtimeClient } from "./src/capy/adapters/capy/realtime-client.mjs"
import { ConsoleLogger } from "./src/capy/adapters/platform/console-logger.mjs"
import { createGuardedFetch } from "./src/capy/adapters/platform/guarded-fetch.mjs"
import { MemoryCache } from "./src/capy/adapters/platform/memory-cache.mjs"
import { createThreadOpener } from "./src/capy/adapters/platform/open-url.mjs"
import { createProxyFetch, describeProxy, resolveProxyUrl } from "./src/capy/adapters/platform/proxy-fetch.mjs"
import { SystemClock } from "./src/capy/adapters/platform/system-clock.mjs"
import { estimateTokens, estimateTokensOfMessages } from "./src/capy/adapters/platform/token-estimate.mjs"
import { SystemIds } from "./src/capy/adapters/platform/ulid.mjs"
import { authRecordOf, authRefreshOf, sessionOfAuth } from "./src/capy/adapters/host/magpie-auth.mjs"
import { redact } from "./src/capy/observability/redact.mjs"
import { collectAttachments } from "./src/capy/application/attachments.mjs"
import { DeviceUseCase } from "./src/capy/application/device.mjs"
import { CatalogUseCase } from "./src/capy/application/catalog.mjs"
import { ChatUseCase } from "./src/capy/application/chat.mjs"
import { ConversationRegistry } from "./src/capy/application/conversation.mjs"
import { WorkspaceResolver } from "./src/capy/application/workspace-target.mjs"
import { MinimalVariantGate } from "./src/capy/application/minimal-gate.mjs"
import { NativeToolGuard } from "./src/capy/application/native-tool-guard.mjs"
import { allowedClientTools, parseClientTools, ToolBridgeHub } from "./src/capy/application/tool-bridge.mjs"
import { LoginUseCase } from "./src/capy/application/login.mjs"
import { sanitizeMessageUserMessages, sanitizeMessageUserStream, sniffToolPrefix, sniffToolStream } from "./src/capy/application/tool-sniff.mjs"
import { PromptToolBridge } from "./src/capy/application/tools.mjs"
import { buildUsage, UsageUseCase, withDeviceWindow } from "./src/capy/application/usage.mjs"
import { accountKey } from "./src/capy/domain/account.mjs"
import { CapyError, isAuthError } from "./src/capy/domain/errors.mjs"
import { normalizeWorkspace } from "./src/capy/domain/workspace.mjs"
import {
  describeModel,
  EXTRA_FREE_MODELS,
  freeFirst,
  reasoningModeOf,
  resolveModelId,
} from "./src/capy/domain/model.mjs"
import {
  encodeChatStream,
  encodeCompletion,
  encodeErrorResponse,
  encodeModelList,
  encodeToolCallCompletion,
  encodeToolCallStream,
  parseChatRequest,
} from "./src/capy/protocol/openai.mjs"
import {
  encodeResponsesCompletion,
  encodeResponsesStream,
  encodeResponsesToolStream,
  parseResponsesRequest,
} from "./src/capy/protocol/responses.mjs"

const PROVIDER = "capy"
const PROVIDER_NAME = "Capy 助手"
const BASE = "https://api.capy.ai/api/v1"
const SDK = "@ai-sdk/openai-compatible"
const REFRESH_LEAD_MS = 24 * 3600_000
const MAX_CONCURRENCY = 2
const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024
const UTF8_DECODER = new TextDecoder()
const SESSION_HEADER = "x-capy-session"
const ICON = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMjggMTI4Ij48ZGVmcz48bGluZWFyR3JhZGllbnQgaWQ9ImciIHgxPSIwIiB5MT0iMCIgeDI9IjEiIHkyPSIxIj48c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiNmNTllMGIiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiNlYTU4MGMiLz48L2xpbmVhckdyYWRpZW50PjwvZGVmcz48cmVjdCB3aWR0aD0iMTI4IiBoZWlnaHQ9IjEyOCIgcng9IjI4IiBmaWxsPSIjMTExODI3Ii8+PGNpcmNsZSBjeD0iNjQiIGN5PSI2NCIgcj0iNDIiIGZpbGw9InVybCgjZykiLz48dGV4dCB4PSI2NCIgeT0iODIiIGZvbnQtc2l6ZT0iNTQiIGZvbnQtZmFtaWx5PSJzeXN0ZW0tdWksc2Fucy1zZXJpZiIgZm9udC13ZWlnaHQ9IjgwMCIgZmlsbD0iI2ZmZmZmZiIgdGV4dC1hbmNob3I9Im1pZGRsZSI+QzwvdGV4dD48L3N2Zz4="
const MODELS = [...STATIC_CATALOG, ...EXTRA_FREE_MODELS]
const UNSUPPORTED_PARAMS = [
  "temperature", "top_p", "max_tokens", "max_completion_tokens",
  "presence_penalty", "frequency_penalty", "logit_bias", "stop",
  "n", "seed", "response_format", "logprobs", "user",
]

function toMagpieModel(model, providerId, toolsEnabled) {
  const variants = model.reasoningModes.length > 0
    ? Object.fromEntries(model.reasoningModes.map((mode) => [mode, {}]))
    : undefined
  return {
    id: model.id,
    providerID: providerId,
    name: model.name,
    ...(model.free ? { free: true } : {}),
    tool_call: toolsEnabled,
    attachment: true,
    api: { id: model.id, url: BASE, npm: SDK },
    status: "active",
    headers: {},
    options: {},
    limit: model.context ? { context: model.context } : {},
    modalities: { input: ["text", "image"], output: ["text"] },
    capabilities: {
      temperature: false,
      reasoning: model.reasoningModes.length > 0,
      attachment: true,
      toolcall: toolsEnabled,
      input: { text: true, image: true, audio: false, video: false, pdf: true },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    ...(variants ? { variants } : {}),
  }
}

function modelMap(models, providerId, toolsEnabled) {
  return Object.fromEntries(
    freeFirst(models).map((model) => [model.id, toMagpieModel(model, providerId, toolsEnabled)]),
  )
}

function staticModels(providerId = PROVIDER, toolsEnabled = true) {
  const models = MODELS.map((raw) => describeModel(raw, { toolsEnabled }))
  return modelMap(models, providerId, toolsEnabled)
}

function assertBodySize(bytes) {
  if (bytes > MAX_REQUEST_BODY_BYTES) {
    throw new CapyError("invalid_request", "请求体超过 32MB 上限", { status: 413 })
  }
}

async function readBodyText(input, init) {
  if (typeof init.body === "string") {
    assertBodySize(Buffer.byteLength(init.body))
    return init.body
  }
  if (init.body instanceof Uint8Array) {
    assertBodySize(init.body.byteLength)
    return UTF8_DECODER.decode(init.body)
  }
  const stream = init.body
    ? new Response(init.body).body
    : input instanceof Request
      ? input.body
      : null
  if (!stream) return ""
  const reader = stream.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > MAX_REQUEST_BODY_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new CapyError("invalid_request", "请求体超过 32MB 上限", { status: 413 })
    }
    chunks.push(value)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return UTF8_DECODER.decode(merged)
}

async function readJsonBody(input, init) {
  const text = await readBodyText(input, init)
  if (!text.trim()) return {}
  return JSON.parse(text)
}

function requestHeader(input, init, name) {
  const wanted = name.toLowerCase()
  const fromInit = init?.headers
  if (fromInit instanceof Headers) {
    const value = fromInit.get(name)
    if (value) return value
  } else if (Array.isArray(fromInit)) {
    for (const pair of fromInit) {
      if (Array.isArray(pair) && String(pair[0]).toLowerCase() === wanted && pair[1] !== undefined && pair[1] !== null)
        return String(pair[1])
    }
  } else if (fromInit && typeof fromInit === "object") {
    for (const [key, value] of Object.entries(fromInit)) {
      if (key.toLowerCase() === wanted && value !== undefined && value !== null)
        return String(value)
    }
  }
  if (input instanceof Request)
    return input.headers.get(name) ?? ""
  return ""
}

function conversationOf(input, init, route = "") {
  const clientFingerprint = `${route}|${requestHeader(input, init, "originator").trim()}|${requestHeader(input, init, "user-agent").trim()}`
  const magpieSession = requestHeader(input, init, "x-magpie-session").trim() || requestHeader(input, init, "x-magpie-session-id").trim()
  const magpieSubagent = requestHeader(input, init, "x-magpie-subagent").trim() || requestHeader(input, init, "x-magpie-subagent-id").trim()
  const magpieParent = requestHeader(input, init, "x-magpie-parent-subagent").trim() || requestHeader(input, init, "x-magpie-parent-subagent-id").trim()
  if (magpieSession || magpieSubagent)
    return { clientFingerprint, sessionId: magpieSession, subagentId: magpieSubagent, parentSubagentId: magpieParent, declared: true }
  const opencodeParent = requestHeader(input, init, "x-opencode-parent-session-id").trim()
  const opencodeSession = requestHeader(input, init, "x-opencode-session-id").trim()
    || requestHeader(input, init, "x-opencode-session").trim()
  if (opencodeParent)
    return { clientFingerprint, sessionId: opencodeParent, subagentId: opencodeSession, parentSubagentId: "", declared: true }
  if (opencodeSession)
    return { clientFingerprint, sessionId: opencodeSession, subagentId: "", parentSubagentId: "", declared: true }
  const claudeSession = requestHeader(input, init, "x-claude-code-session-id").trim()
  if (claudeSession)
    return {
      clientFingerprint,
      sessionId: claudeSession,
      subagentId: requestHeader(input, init, "x-claude-code-agent-id").trim(),
      parentSubagentId: requestHeader(input, init, "x-claude-code-parent-agent-id").trim(),
      declared: true,
    }
  const generic = requestHeader(input, init, "x-magpie-conversation").trim()
    || requestHeader(input, init, "x-capy-session").trim()
    || requestHeader(input, init, "x-session-id").trim()
    || requestHeader(input, init, "x-session-affinity").trim()
    || requestHeader(input, init, "session-id").trim()
    || requestHeader(input, init, "session_id").trim()
    || requestHeader(input, init, "x-conversation-id").trim()
    || requestHeader(input, init, "conversation-id").trim()
    || requestHeader(input, init, "x-multi-turn-session-id").trim()
    || requestHeader(input, init, "x-litellm-session-id").trim()
    || requestHeader(input, init, "x-tfy-conversation-id").trim()
  return { clientFingerprint, sessionId: generic, subagentId: "", parentSubagentId: "", declared: Boolean(generic) }
}

function decodeHeaderPath(value) {
  if (!value) return ""
  let decoded = value
  try {
    decoded = decodeURIComponent(value)
  } catch {}
  if (process.platform === "win32") {
    const match = /^\/mnt\/([a-zA-Z])\/(.*)$/u.exec(decoded)
    if (match)
      return `${match[1].toUpperCase()}:\\${match[2].replaceAll("/", "\\")}`
  }
  return decoded
}

function loginErrorText(error) {
  if (error instanceof CapyError) return error.message
  return error instanceof Error ? error.message : String(error)
}

async function collectOutput(events) {
  let text = ""
  let reasoning = ""
  for await (const event of events) {
    if (event.type === "delta") text += event.text
    else if (event.type === "reasoning") reasoning += event.text
    else if (event.type === "final" && !text) text = event.text
    else if (event.type === "error") throw event.error
  }
  return { text, reasoning }
}

export const CapyAuthPlugin = async (_ctx = {}, _options = {}) => {
  const providerId = String(_options?.providerId || process.env.MAGPIE_CAPY_PROVIDER_ID || PROVIDER).trim()
  const toolsEnabled = _options?.toolsEnabled !== false
  const projectId = String(_options?.projectId ?? process.env.MAGPIE_CAPY_PROJECT_ID ?? "").trim()
  const deviceIdOverride = String(_options?.deviceId ?? process.env.MAGPIE_CAPY_DEVICE_ID ?? "").trim()
  const workspace = normalizeWorkspace(
    _options?.workspace !== undefined ? _options.workspace : process.env.MAGPIE_CAPY_WORKSPACE,
  )
  const configuredVariant = String(
    _options?.promptVariant ?? process.env.MAGPIE_CAPY_PROMPT_VARIANT ?? "auto",
  ).trim().toLowerCase()
  const minimalGate = new MinimalVariantGate(configuredVariant !== "minimal")

  const refreshLock = createRefreshLock({ replayMs: 0 })
  const checkinLock = createRefreshLock({ replayMs: 0 })
  const usageCache = createUsageCache({ ttlMs: 60_000, failTtlMs: 5_000 })

  const clock = new SystemClock()
  const ids = new SystemIds()
  const logger = new ConsoleLogger("capy")

  const proxyUrl = resolveProxyUrl({
    ...(_options?.proxy === undefined ? {} : { proxy: _options.proxy }),
  })
  const fetchImpl = createProxyFetch(fetch, proxyUrl, {
    onWarn: (message) => logger.warn(message),
  })
  if (proxyUrl) logger.event("proxy_enabled", { proxy: describeProxy(proxyUrl) })

  const attachmentFetch = createGuardedFetch(fetch, {
    maxRedirects: 3,
    timeoutMs: 15_000,
    allowPorts: [80, 443],
    onBlock: (reason) => logger.warn("attachment fetch blocked", { reason }),
  })

  const cache = new MemoryCache(() => clock.now())
  const app = new CapyAppClient(fetchImpl, undefined, createDesktopVersionProbe({
    fetchImpl,
    onWarn: (message) => logger.warn(message),
  }))
  const publicApi = new CapyPublicClient(fetchImpl)
  const realtimeEnabled = _options?.realtime !== false && String(process.env.MAGPIE_CAPY_REALTIME ?? "1").trim().toLowerCase() !== "0"
  const realtimeIdleMs = Number(process.env.MAGPIE_CAPY_REALTIME_IDLE_MS)
  const prewarmDevice = _options?.prewarmDevice !== false && String(process.env.MAGPIE_CAPY_PREWARM_DEVICE ?? "1").trim().toLowerCase() !== "0"
  const prewarmAbort = new AbortController()
  const realtime = realtimeEnabled
    ? new RealtimeClient({
      ...Number.isFinite(realtimeIdleMs) && realtimeIdleMs >= 5000 ? { idleTimeoutMs: realtimeIdleMs } : {},
    })
    : undefined
  const reuseFlag = String(process.env.MAGPIE_CAPY_THREAD_REUSE ?? "1").trim().toLowerCase()
  const reuseEnabled = reuseFlag !== "0" && reuseFlag !== "false" && reuseFlag !== "off"
  const persistFlag = String(process.env.MAGPIE_CAPY_THREAD_PERSIST ?? "1").trim().toLowerCase()
  const persistEnabled = persistFlag !== "0" && persistFlag !== "false" && persistFlag !== "off"
  const conversationStore = reuseEnabled && persistEnabled
    ? new FileConversationStore({ dir: stateDir(), onWarn: (message) => logger.warn(message) })
    : undefined
  const conversations = new ConversationRegistry({
    ttlMs: Number(process.env.MAGPIE_CAPY_THREAD_TTL_MS) || undefined,
    max: Number(process.env.MAGPIE_CAPY_THREAD_MAX) || undefined,
    now: () => clock.now(),
    store: conversationStore,
    onWarn: (message) => logger.warn(message),
  })
  const store = new FileSecretStore(undefined, { onWarn: (message) => logger.warn(message) })
  const nativeToolGuard = new NativeToolGuard()
  const toolBridge = new ToolBridgeHub()
  const runtime = new HeadlessDeviceRuntime({ app, store, clock, logger, workspace, nativeToolGuard, toolBridge })
  const device = new DeviceUseCase(runtime)
  const login = new LoginUseCase({ app, sources: new CapyLoginSources(logger) })
  const catalog = new CatalogUseCase({
    publicPort: publicApi,
    appPort: app,
    getJwt: (session, signal) => chat.sessionJwt(session, signal),
    fallback: MODELS,
    toolsEnabled,
    cache,
    logger,
  })
  const usage = new UsageUseCase({ publicApi, cache })
  const tools = new PromptToolBridge()
  const workspaceResolver = new WorkspaceResolver({ app, clock })
  const openOnAdsEnv = String(process.env.MAGPIE_CAPY_OPEN_ON_ADS ?? "").trim().toLowerCase()
  const openOnAdsEnvEnabled = openOnAdsEnv === "1" || openOnAdsEnv === "true" || openOnAdsEnv === "on"
  const waitOnAdsEnv = String(process.env.MAGPIE_CAPY_WAIT_ON_ADS ?? "").trim().toLowerCase()
  const waitOnAdsEnvEnabled = waitOnAdsEnv === "1" || waitOnAdsEnv === "true" || waitOnAdsEnv === "on"
  const adsWaitTimeoutMs = Number(_options?.adsWaitTimeoutMs ?? process.env.MAGPIE_CAPY_ADS_WAIT_MS)
  const adsRetryIntervalMs = Number(_options?.adsRetryIntervalMs ?? process.env.MAGPIE_CAPY_ADS_RETRY_MS)
  const adsKeepaliveMs = Number(_options?.adsKeepaliveMs ?? process.env.MAGPIE_CAPY_ADS_KEEPALIVE_MS)
  const isWaitOnAdsEnabled = () => {
    const live = _ctx?.magpie?.option?.(providerId, "wait-on-ads")
    if (typeof live === "boolean")
      return live
    return _options?.waitOnAds === true || waitOnAdsEnvEnabled
  }
  const isOpenOnAdsEnabled = () => {
    if (isWaitOnAdsEnabled())
      return true
    const live = _ctx?.magpie?.option?.(providerId, "open-on-ads")
    if (typeof live === "boolean")
      return live
    return _options?.openOnAds === true || openOnAdsEnvEnabled
  }
  const openThreadInBrowser = createThreadOpener({
    isEnabled: isOpenOnAdsEnabled,
    clock,
    logger,
    ...typeof _options?.spawnImpl === "function" ? { spawnImpl: _options.spawnImpl } : {},
  })
  const chat = new ChatUseCase({
    app,
    publicApi,
    device,
    ids,
    clock,
    logger,
    onAdsRequired: openThreadInBrowser,
    isWaitOnAdsEnabled,
    ...Number.isFinite(adsWaitTimeoutMs) && adsWaitTimeoutMs > 0 ? { adsWaitTimeoutMs } : {},
    ...Number.isFinite(adsRetryIntervalMs) && adsRetryIntervalMs > 0 ? { adsRetryIntervalMs } : {},
    ...Number.isFinite(adsKeepaliveMs) && adsKeepaliveMs > 0 ? { adsKeepaliveMs } : {},
    ...typeof _options?.threadUrl === "function" ? { threadUrl: _options.threadUrl } : {},
    tools,
    toolsEnabled,
    nativeToolGuard,
    toolBridge,
    realtime,
    conversations,
    reuseEnabled,
    projectId,
    deviceId: deviceIdOverride,
    workspace,
    workspaceResolver,
  })
  const initialModels = staticModels(providerId, toolsEnabled)

  async function modelsFor(session) {
    try {
      const snapshot = await catalog.load(session.accessToken, undefined, session)
      return modelMap(snapshot.models, providerId, toolsEnabled)
    } catch (error) {
      if (isAuthError(error)) throw error
      return initialModels
    }
  }

  function prewarm(session) {
    if (prewarmAbort.signal.aborted) return
    void catalog.load(session.accessToken, prewarmAbort.signal, session).catch(() => {})
    if (!prewarmDevice || deviceIdOverride) return
    void device.ensure(session, prewarmAbort.signal).catch(() => {})
    void (async () => {
      const jwt = await chat.sessionJwt(session, prewarmAbort.signal)
      await workspaceResolver.load(session, jwt, prewarmAbort.signal)
    })().catch(() => {})
  }

  async function complete(credential) {
    const session = await login.complete(credential)
    workspaceResolver.clear()
    prewarm(session)
    return authRecordOf(session)
  }

  async function fetchUsage(auth) {
    const session = sessionOfAuth(auth)
    const [raw, catalogSnapshot] = await Promise.all([
      usage.fetch(session.accessToken),
      catalog.load(session.accessToken, undefined, session).catch(() => null),
    ])
    if (raw.error) return { error: raw.error, windows: [] }
    const accountModels = catalogSnapshot && catalogSnapshot.source !== "fallback"
      ? catalogSnapshot.models
      : undefined
    const snapshot = buildUsage(raw.usageData, raw.balance, { models: accountModels })
    const info = device.peek(session)
    return withDeviceWindow(snapshot, {
      connected: info.connected,
      name: info.connected ? info.name : "",
    })
  }

  return {
    config: (cfg) => {
      const providers = (cfg.provider ??= {})
      providers[providerId] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: initialModels,
        searches: false,
      }
    },

    auth: {
      provider: providerId,
      icon: ICON,
      maxConcurrency: MAX_CONCURRENCY,
      refreshLead: REFRESH_LEAD_MS,
      options: [
        {
          key: "session-header",
          label: "附带会话头",
          description: "打开后每个请求带 x-capy-session；关掉便于对比上游的缓存命中。",
          default: true,
          placement: "top",
        },
        {
          key: "open-on-ads",
          label: "广告校验触发时后台打开线程页",
          description: "免费广告模型需要加载广告时，复用静音的无头 Chromium 在后台打开当前 Capy 线程页（也可设 MAGPIE_CAPY_OPEN_ON_ADS=1）。",
          default: false,
          placement: "top",
        },
        {
          key: "wait-on-ads",
          label: "广告拦截时等待并自动续跑",
          description: "触发免费广告校验时在后台静默加载线程页并保活当前请求，加载完成后自动续跑任务（默认最多等 90 秒，也可设 MAGPIE_CAPY_WAIT_ON_ADS=1）。",
          default: false,
          placement: "top",
        },
      ],
      methods: [
        ...(process.platform === "win32" ? [{
          type: "oauth",
          label: "从本机 Capy 客户端导入（只登录，不需要运行桌面端）",
          async authorize() {
            const probe = login.login("local").then((session) => authRecordOf(session))
            probe.catch(() => {})
            return {
              url: CAPY_ORIGIN,
              opened: true,
              method: "auto",
              instructions: "正在读取本机 Capy 登录态（只读登录凭据，不需要启动 Capy 桌面端）…",
              async callback() {
                try {
                  return await probe
                } catch (error) {
                  return { type: "failed", error: redact(loginErrorText(error)) }
                }
              },
            }
          },
        }] : []),
        {
          type: "oauth",
          label: "浏览器登录（Google / GitHub / Passkey / 邮箱）",
          async authorize() {
            const controller = new AbortController()
            const probe = login.login("browser", controller.signal).then((session) => authRecordOf(session))
            probe.catch(() => {})
            return {
              url: CAPY_SIGN_IN_URL,
              opened: true,
              method: "auto",
              instructions:
                "已打开 Capy 官方登录页。用 Google、GitHub、Passkey 或邮箱登录；"
                + "登录成功后会自动读取登录态，不需要复制任何东西。",
              close: () => controller.abort(),
              async callback(_value, callbackOptions = {}) {
                const onAbort = () => controller.abort()
                callbackOptions.signal?.addEventListener("abort", onAbort, { once: true })
                try {
                  return await probe
                } catch (error) {
                  return { type: "failed", error: redact(loginErrorText(error)) }
                } finally {
                  callbackOptions.signal?.removeEventListener("abort", onAbort)
                  controller.abort()
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "粘贴 Cookie 登录（无头 / 服务器适用）",
          prompts: [
            {
              type: "text",
              key: "clerkCookie",
              message: "粘贴 clerk 请求的完整 Cookie 请求头（从 Network（网络）→ clerk.capy.ai 请求 → Request Headers（请求标头）复制，必须包含 __client）",
            },
            {
              type: "text",
              key: "sessionCookie",
              message: "粘贴 __session 的值（从 Application（应用）→ Cookies（Cookie）→ https://capy.ai → __session 复制完整值；若没有 __session，可粘贴 __session_VSH_xxx 的值，或直接填 Clerk session id）",
            },
          ],
          async authorize(inputs = {}) {
            const probe = (async () => {
              const combined = combineCookieInputs(
                typeof inputs.clerkCookie === "string" ? inputs.clerkCookie : "",
                typeof inputs.sessionCookie === "string" ? inputs.sessionCookie : "",
              )
              const credential = await resolveCookieCredential(combined, { clerk: app.clerk })
              return authRecordOf(await login.complete(credential))
            })()
            probe.catch(() => {})
            return {
              url: "",
              method: "auto",
              instructions: "正在用两段 Cookie 登录…",
              async callback() {
                try {
                  return await probe
                } catch (error) {
                  return { type: "failed", error: redact(loginErrorText(error)) }
                }
              },
            }
          },
        },
      ],

      async refresh(auth) {
        if (!auth?.refresh) return undefined
        let session
        try {
          session = sessionOfAuth(auth)
        } catch {
          throw Object.assign(new Error("Capy 登录已失效，请重新登录"), { signIn: "expired" })
        }
        try {
          return await refreshLock.run(`${PROVIDER}\n${auth.refresh}`, async () => {
            let clerkValid = true
            try {
              await app.sessionJwt(session.clerk)
            } catch (error) {
              if (isAuthError(error)) clerkValid = false
              else return undefined
            }
            if (clerkValid) {
              try {
                await publicApi.listModels(session.accessToken)
                workspaceResolver.clear()
                prewarm(session)
                return authRefreshOf(session, { expires: Date.now() + 7 * 24 * 3600_000 })
              } catch (error) {
                if (!isAuthError(error)) return undefined
              }
            }
            try {
              const record = await complete({
                clientJwt: session.clerk.clientJwt,
                sessionId: session.clerk.sessionId,
                userId: session.uid,
                orgId: session.orgId,
                clientId: session.clientId,
                source: "refresh",
              })
              delete record.type
              return record
            } catch (error) {
              if (isAuthError(error))
                throw Object.assign(new Error("Capy 登录已失效，请重新登录"), { signIn: "expired" })
              return undefined
            }
          })
        } catch (error) {
          if (error?.signIn === "expired") throw error
          throw error
        }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth || auth.type !== "oauth") return {}
        if (prewarmDevice) {
          try {
            prewarm(sessionOfAuth(auth))
          } catch {}
        }
        return {
          baseURL: BASE,
          apiKey: auth.access,
          headers: { "user-agent": UA },
          async fetch(input, init = {}) {
            const fresh = await getAuth()
            let session
            try {
              session = sessionOfAuth(fresh)
            } catch (error) {
              return encodeErrorResponse(error)
            }
            const key = accountKey(session)
            const request = input instanceof Request ? input : null
            const url = typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : request?.url ?? ""
            const method = String(init.method ?? request?.method ?? "GET").toUpperCase()
            const route = url.split("?")[0] ?? ""
            const signal = init.signal ?? request?.signal ?? undefined
            const workDir = decodeHeaderPath(requestHeader(input, init, "x-magpie-work-dir"))

            try {
              if (method === "GET" && /\/models$/u.test(route)) {
                const models = await modelsFor(session)
                return encodeModelList(
                  Object.values(models).map((model) => ({ id: model.id, name: model.name })),
                  providerId,
                )
              }
              const isResponses = /\/responses$/u.test(route)
              if (!/\/chat\/completions$/u.test(route) && !isResponses) {
                return encodeErrorResponse(new CapyError("not_implemented", `该端点没有实现：${method} ${url}`))
              }
              if (method !== "POST") {
                return encodeErrorResponse(new CapyError("invalid_request", `${isResponses ? "responses" : "chat/completions"} 只支持 POST`, { status: 405 }))
              }

              let body
              try {
                body = await readJsonBody(input, init)
              } catch (error) {
                if (error instanceof CapyError) return encodeErrorResponse(error)
                return encodeErrorResponse(new CapyError("invalid_request", "请求体不是合法 JSON"))
              }
              const requestBody = isResponses ? parseResponsesRequest(body) : parseChatRequest(body)
              if (!isResponses && body !== null && typeof body === "object" && !Array.isArray(body)) {
                const ignored = UNSUPPORTED_PARAMS.filter((name) => body[name] !== undefined)
                if (ignored.length > 0) logger.warn("请求里不支持的参数已忽略", { params: ignored.join(",") })
              }
              const messages = sanitizeMessageUserMessages(requestBody.messages)
              const promptTokens = estimateTokensOfMessages(messages)
              let snapshot = await catalog.load(session.accessToken, signal, session)
              let modelId
              try {
                modelId = resolveModelId(requestBody.model, snapshot.models)
              } catch (error) {
                if (error instanceof CapyError && error.kind === "model_not_found") {
                  snapshot = await catalog.load(session.accessToken, signal, session, { forceRefresh: true })
                  modelId = resolveModelId(requestBody.model, snapshot.models)
                } else {
                  throw error
                }
              }
              const model = snapshot.models.find((item) => item.id === modelId)
              const reasoningMode = reasoningModeOf(requestBody, model)
              const prepared = await collectAttachments(messages, {
                fetchImpl,
                directFetch: attachmentFetch,
                ...(signal ? { signal } : {}),
              })
              const files = prepared.attachments.length > 0
                ? await publicApi.uploadFiles(session.accessToken, prepared.attachments, signal)
                : []
              const conversation = conversationOf(input, init, route)
              const responseId = isResponses ? `resp_${ids.ulid()}` : ""
              const previousEntry = isResponses && requestBody.previousResponseId
                ? conversations.getResponse(requestBody.previousResponseId, { accountKey: accountKey(session), orgId: session.orgId })
                : undefined
              if (isResponses && requestBody.previousResponseId && !previousEntry)
                return encodeErrorResponse(new CapyError("invalid_request", "previous_response_id 不存在或已过期"))
              let activeThreadId = ""
              let canceled = false
              let abortCleanupDeferred = false
              const cancelActive = () => {
                canceled = true
                if (activeThreadId) void chat.cancel(session, activeThreadId)
              }
              const onAbort = () => cancelActive()
              const cleanupAbort = () => {
                signal?.removeEventListener("abort", onAbort)
              }
              signal?.addEventListener("abort", onAbort, { once: true })
              try {
                const run = {
                  ...(signal ? { signal } : {}),
                  modelId,
                  ...(reasoningMode ? { reasoningMode } : {}),
                  ...(files.length > 0 ? { files } : {}),
                  ...(workDir ? { workDir } : {}),
                  conversation: requestBody.conversationId
                    ? { ...conversation, conversationId: requestBody.conversationId }
                    : conversation,
                  ...(previousEntry ? { reuseEntry: previousEntry } : {}),
                  ...(isResponses && (requestBody.conversationId || requestBody.previousResponseId) ? { deltaInput: true } : {}),
                  ...(isResponses && requestBody.store !== false ? { responseId } : {}),
                  onThread: (thread) => {
                    activeThreadId = thread.id
                    if (canceled || signal?.aborted) void chat.cancel(session, thread.id)
                  },
                  onVariantFallback: () => { minimalGate.markUnsupported(key) },
                  ...(configuredVariant === "minimal" && !minimalGate.isUnsupported(key) ? { promptVariant: "minimal" } : {}),
                }
                const wantsTools = toolsEnabled && (requestBody.tools?.length ?? 0) > 0
                const events = sanitizeMessageUserStream(chat.stream(session, {
                  ...requestBody,
                  messages: prepared.messages,
                }, run), { clientTools: wantsTools })
                const meta = {
                  id: isResponses ? responseId : `chatcmpl-${ids.ulid()}`,
                  model: modelId,
                  created: Math.floor(clock.now() / 1000),
                }
                const onCancel = () => cancelActive()
                const encodeText = async (streamEvents) => {
                  const streamHooks = { onCancel, onFinish: cleanupAbort }
                  if (isResponses) {
                    if (requestBody.stream) {
                      abortCleanupDeferred = true
                      return encodeResponsesStream(streamEvents, meta, {
                        promptTokens,
                        estimateCompletionTokens: estimateTokens,
                      }, streamHooks)
                    }
                    const output = await collectOutput(streamEvents)
                    return encodeResponsesCompletion({
                      id: meta.id,
                      model: meta.model,
                      createdAt: meta.created,
                      text: output.text,
                      reasoning: output.reasoning,
                      usage: {
                        promptTokens,
                        completionTokens: estimateTokens(output.text) + estimateTokens(output.reasoning),
                        reasoningTokens: estimateTokens(output.reasoning),
                      },
                    })
                  }
                  if (requestBody.stream) {
                    abortCleanupDeferred = true
                    return encodeChatStream(streamEvents, meta, {
                      promptTokens,
                      estimateCompletionTokens: estimateTokens,
                    }, streamHooks)
                  }
                  const output = await collectOutput(streamEvents)
                  return encodeCompletion(meta.id, meta.model, meta.created, output.text, {
                    promptTokens,
                    completionTokens: estimateTokens(output.text),
                  }, output.reasoning)
                }
                if (wantsTools) {
                  const allowed = allowedClientTools(parseClientTools(requestBody.tools), requestBody.toolChoice)
                  if (requestBody.stream) {
                    const streamEvents = sniffToolStream(events, allowed, undefined, () => { run.toolCallDetected = true })
                    return await encodeText(streamEvents)
                  }
                  const sniffed = await sniffToolPrefix(events, allowed, undefined, () => { run.toolCallDetected = true })
                  if (sniffed.kind === "tool") {
                    const calls = sniffed.calls.map((call) => ({
                      id: typeof call.id === "string" && call.id ? call.id : `call_${ids.ulid()}`,
                      name: call.name,
                      arguments: call.arguments,
                    }))
                    const completionTokens = estimateTokens(calls.map((call) => `${call.name}${call.arguments}`).join(""))
                    if (isResponses) {
                      return requestBody.stream
                        ? encodeResponsesToolStream(meta, calls, { promptTokens, completionTokens })
                        : encodeResponsesCompletion({
                          id: meta.id,
                          model: meta.model,
                          createdAt: meta.created,
                          text: "",
                          calls,
                          usage: { promptTokens, completionTokens },
                        })
                    }
                    return requestBody.stream
                      ? encodeToolCallStream(meta, calls, { promptTokens, completionTokens })
                      : encodeToolCallCompletion(meta.id, meta.model, meta.created, calls, { promptTokens, completionTokens })
                  }
                  return await encodeText(sniffed.events)
                }
                return await encodeText(events)
              } finally {
                if (!abortCleanupDeferred)
                  cleanupAbort()
              }
            } catch (error) {
              return encodeErrorResponse(error)
            }
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (!auth) return { error: "未登录", windows: [] }
        const usageKey = uidOf(auth)
        if (!usageKey) return { error: "未登录", windows: [] }
        let u
        try {
          u = await usageCache.readSWR(String(usageKey), () => fetchUsage(auth), { timeoutMs: 10_000 })
        } catch (e) {
          if (isAuthError(e)) return { error: "Capy 登录已失效，请重新登录", windows: [], signIn: "expired" }
          return { error: redact(String(e?.message ?? e)), windows: [] }
        }
        return u
      },

      async checkin(getAuth, provider) {
        const auth = await getAuth()
        if (!auth) return { outcome: "failed", message: "未登录" }
        const account = uidOf(auth)
        if (!account) return { outcome: "failed", message: "未登录" }
        const key = `${provider?.id || PROVIDER}\n${account}`
        return checkinLock.run(key, async () => {
          try {
            return { outcome: "inactive", message: `${PROVIDER_NAME} 无每日签到` }
          } catch (e) {
            return { outcome: "failed", message: String(e?.message ?? e) }
          }
        })
      },
    },

    provider: {
      id: providerId,
      async models(_fallback, { auth } = {}) {
        if (!auth || auth.type !== "oauth") return initialModels
        try {
          const session = sessionOfAuth(auth)
          prewarm(session)
          return await modelsFor(session)
        } catch (error) {
          if (isAuthError(error)) {
            throw Object.assign(new Error("Capy 登录已失效，请重新登录"), { signIn: "expired" })
          }
          return initialModels
        }
      },
    },

    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== providerId || !input?.sessionID) return
      if (_ctx?.magpie?.option?.(providerId, "session-header") === false) return
      output.headers[SESSION_HEADER] = String(input.sessionID).slice(0, 128)
    },

    dispose() {
      prewarmAbort.abort()
      openThreadInBrowser.dispose()
      device.close()
    },
  }
}

export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  BASE,
  SDK,
  ICON,
  SESSION_HEADER,
  MODELS,
  staticModels,
  toMagpieModel,
  clientFeatures,
  clientHeaders,
  newClientId,
  normalizeClientId,
  deriveClientId,
  UA,
  FALLBACK_DESKTOP_VERSION,
  authRecordOf,
  sessionOfAuth,
  CapyError,
  isAuthError,
  encodeErrorResponse,
  requestHeader,
  conversationOf,
  decodeHeaderPath,
}
