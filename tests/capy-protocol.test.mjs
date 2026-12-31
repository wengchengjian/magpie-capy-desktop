// tests/capy-protocol.test.mjs —— 桌面端 0.14.1 协议对齐、登录与错误映射
//
// 全部离线：fetch / WebSocket / Clerk 全部注入假实现，不读取本机凭据，不发真实请求。

import test from "node:test"
import assert from "node:assert/strict"
import { ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { fakeChromium } from "./fake-chromium.mjs"

import {
  CAPY_APP_ORIGIN,
  CAPY_CLIENT_FEATURES,
  CAPY_ORIGIN,
  CAPY_PUBLIC,
  CAPY_SIGN_IN_URL,
  clientFeatures,
  clientHeaders,
  clientTimezone,
  deriveClientId,
  newClientId,
  normalizeClientId,
  publicHeaders,
  storeHeaders,
} from "../src/capy/adapters/capy/endpoints.mjs"
import {
  DESKTOP_CHROME_VERSION,
  DESKTOP_ELECTRON_VERSION,
  FALLBACK_DESKTOP_VERSION,
  UA,
  createDesktopVersionProbe,
  desktopSecChUa,
  desktopUserAgent,
  parseDesktopVersion,
} from "../src/capy/adapters/capy/client-version.mjs"
import { CapyAppClient } from "../src/capy/adapters/capy/app-client.mjs"
import { CapyLoginSources, findBrowser } from "../src/capy/adapters/capy/browser-login.mjs"
import { CapyPublicClient } from "../src/capy/adapters/capy/public-client.mjs"
import { ClerkClient } from "../src/capy/adapters/capy/clerk-client.mjs"
import { requestJson } from "../src/capy/adapters/platform/http.mjs"
import {
  combineCookieInputs,
  cookieCredentialOf,
  resolveCookieCredential,
} from "../src/capy/adapters/capy/cookie-login.mjs"
import { authRecordOf, authRefreshOf, sessionOfAuth } from "../src/capy/adapters/host/magpie-auth.mjs"
import {
  isPathInside,
  matchProject,
  matchWorkspaceRoot,
  normalizePathForMatch,
  normalizeWorkspace,
} from "../src/capy/domain/workspace.mjs"
import { LoginUseCase } from "../src/capy/application/login.mjs"
import {
  ACCOUNT_SUSPENDED_TAG,
  CapyError,
  accountSuspendedError,
  isAccountSuspended,
  isAuthError,
  mapUpstream,
  retryAfterSeconds,
  toOpenAiError,
} from "../src/capy/domain/errors.mjs"
import { encodeErrorResponse } from "../src/capy/protocol/openai.mjs"

function fakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${header}.${body}.sig`
}

function fakeFetch(handler) {
  const calls = []
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init)
  }
  fn.calls = calls
  return fn
}

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

test("浏览器定位：Windows 安装目录、macOS 用户应用、Linux PATH 与显式覆盖", () => {
  const edge = "D:\\Apps\\Microsoft\\Edge\\Application\\msedge.exe"
  const chrome = "/mock/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  const exists = file => [edge, chrome, "/opt/bin/google-chrome-stable", "/custom/browser", "google-chrome"].includes(file)
  assert.equal(findBrowser({ platform: "win32", env: { PROGRAMFILES: "D:\\Apps" }, exists }), edge)
  assert.equal(findBrowser({ platform: "darwin", env: { HOME: "/mock" }, exists }), chrome)
  const env = { PATH: ":/opt/bin:/usr/bin" }
  assert.equal(findBrowser({ platform: "linux", env, exists }), "/opt/bin/google-chrome-stable")
  assert.equal(findBrowser({ platform: "linux", env: { PATH: ":." }, exists }), "")
  env.MAGPIE_CAPY_BROWSER = '"/custom/browser"'
  assert.equal(findBrowser({ platform: "linux", env, exists }), "/custom/browser")
})

test("浏览器启动被系统拒绝时返回登录错误并清理临时目录", async t => {
  fakeChromium(t)
  let profile
  t.mock.method(ChildProcess.prototype, "spawn", function ({ args }) {
    profile = args.find(arg => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length)
    assert.ok(existsSync(profile))
    queueMicrotask(() => this.emit("error", new Error("spawn EACCES")))
  })
  await assert.rejects(new CapyLoginSources().browser(AbortSignal.timeout(1500)), {
    name: "CapyError", message: /MAGPIE_CAPY_BROWSER/,
  })
  assert.ok(profile && !existsSync(profile))
})

test("桌面端 UA / 版本常量对齐 0.14.1", () => {
  assert.equal(FALLBACK_DESKTOP_VERSION, "0.14.1")
  assert.equal(DESKTOP_CHROME_VERSION, "156.0.8078.100")
  assert.equal(DESKTOP_ELECTRON_VERSION, "45.3.3")
  assert.ok(UA.endsWith(" AppleWebKit/537.36 (KHTML, like Gecko) Capy/0.14.1 Chrome/156.0.8078.100 Electron/45.3.3 Safari/537.36"))
  assert.equal(desktopUserAgent("0.14.1"), UA)
  assert.equal(desktopSecChUa(), '"Not:A-Brand";v="8", "Chromium";v="156"')
  assert.equal(parseDesktopVersion("<div>Version 0.14.1</div>"), "0.14.1")
  assert.equal(parseDesktopVersion("no version"), null)
})

test("设备注册、桌面 UA 和客户端提示使用当前平台", async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ userCode: "test", deviceCode: "device" }))
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => "0.14.2" })
  await app.startDeviceCode("test", { hostname: "desktop" })
  const { body, headers } = fetchImpl.calls[0].init
  const device = JSON.parse(body)
  assert.equal(device.os, process.platform)
  assert.equal(device.arch, process.arch === "arm64" ? "arm64" : "x86_64")
  const [name, platform] = {
    win32: ["Windows", "Windows NT 10.0; Win64; x64"],
    darwin: ["macOS", "Macintosh; Intel Mac OS X 10_15_7"],
    linux: ["Linux", process.arch === "arm64" ? "X11; Linux aarch64" : "X11; Linux x86_64"],
  }[process.platform]
  assert.equal(headers["sec-ch-ua-platform"], JSON.stringify(name))
  assert.ok(UA.startsWith(`Mozilla/5.0 (${platform}) `))
  assert.equal(headers["user-agent"], UA.replace("Capy/0.14.1", "Capy/0.14.2"))
})

test("桌面版本探测不阻塞首个请求，后台更新后续 UA", async () => {
  let resolveFetch;
  const fetchImpl = () => new Promise((resolve) => { resolveFetch = resolve; });
  const probe = createDesktopVersionProbe({ fetchImpl, timeoutMs: 1000 });
  assert.equal(await probe.currentVersion(), FALLBACK_DESKTOP_VERSION);
  resolveFetch(new Response("<div>Version 0.14.2</div>", { status: 200 }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await probe.currentVersion(), "0.14.2");
})

test("client features 始终是完整五项，不按广告模型裁剪", () => {
  assert.equal(CAPY_CLIENT_FEATURES, "message-edit,visual,ads-models,needs-you,tolerant-models")
  assert.equal(clientFeatures(false), CAPY_CLIENT_FEATURES)
  assert.equal(clientFeatures(true), CAPY_CLIENT_FEATURES)
})

test("client id 是 32 位十六进制，可生成、归一化、稳定派生", () => {
  const id = newClientId()
  assert.match(id, /^[0-9a-f]{32}$/)
  assert.equal(normalizeClientId(id.toUpperCase()), id)
  assert.equal(normalizeClientId("client_abc"), "")
  assert.equal(normalizeClientId(""), "")
  assert.match(deriveClientId("user:org:jwt"), /^[0-9a-f]{32}$/)
  assert.equal(deriveClientId("user:org:jwt"), deriveClientId("user:org:jwt"))
})

test("clientHeaders 对齐桌面端请求头，不发送 x-capy-timezone", () => {
  const id = "0123456789abcdef0123456789abcdef"
  const headers = clientHeaders("jwt-token", id)
  assert.equal(headers.authorization, "Bearer jwt-token")
  assert.equal(headers.origin, "capy://app")
  assert.equal(headers["user-agent"], UA)
  assert.equal(headers["x-capy-client-surface"], "desktop")
  assert.equal(headers["x-capy-client-features"], CAPY_CLIENT_FEATURES)
  assert.equal(headers["x-capy-client-id"], id)
  assert.equal(headers["x-capy-client-timezone"], clientTimezone())
  assert.equal(headers["x-capy-timezone"], undefined)
  assert.equal(headers["sec-ch-ua"], desktopSecChUa())
  assert.equal(headers["sec-fetch-site"], "cross-site")
  assert.equal(headers["accept-language"], "en-US")
  assert.equal(headers.priority, "u=1, i")
  assert.match(headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  assert.notEqual(clientHeaders("jwt-token", id).traceparent, headers.traceparent)
  assert.equal(clientHeaders("jwt-token", "client_abc")["x-capy-client-id"], undefined)
})

test("storeHeaders 对齐桌面端 store worker：x-capy-timezone、无 client-id/sec-ch-ua", () => {
  const headers = storeHeaders("jwt-token")
  assert.equal(headers.authorization, "Bearer jwt-token")
  assert.equal(headers.accept, "application/json")
  assert.equal(headers.origin, "capy://app")
  assert.equal(headers["user-agent"], UA)
  assert.equal(headers["x-capy-client-surface"], "desktop")
  assert.equal(headers["x-capy-client-features"], CAPY_CLIENT_FEATURES)
  assert.equal(headers["x-capy-timezone"], clientTimezone())
  assert.equal(headers["x-capy-client-timezone"], undefined)
  assert.equal(headers["x-capy-client-id"], undefined)
  assert.equal(headers["sec-ch-ua"], undefined)
  assert.equal(headers["content-type"], undefined)
  assert.match(headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
})

test("publicHeaders 带桌面端 UA", () => {
  const headers = publicHeaders("capy_test")
  assert.equal(headers.authorization, "Bearer capy_test")
  assert.equal(headers.accept, "application/json")
  assert.equal(headers["user-agent"], UA)
})

test("CapyAppClient.createJam 对齐 0.14.1：只发有值字段、clientKey=requestId、model/device 形状正确", async () => {
  const fetchImpl = fakeFetch(async () => jsonResponse({
    id: "jam_01TEST",
    primaryMachine: { kind: "device", name: "headless" },
  }))
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION })
  const clientId = "0123456789abcdef0123456789abcdef"
  const requestId = "01J00000000000000000000000"
  const result = await app.createJam("jwt-token", "org_1", {
    jamId: `jam_${requestId}`,
    requestId,
    clientKey: requestId,
    message: "hello",
    modelId: "anthropic/claude-fable-5",
    reasoningMode: "high",
    deviceId: "device_1",
    files: [{ fileId: "file_1", name: "a.png", mediaType: "image/png", sizeBytes: 3 }],
    promptVariant: "minimal",
  }, undefined, clientId)
  assert.equal(result.id, "jam_01TEST")
  assert.equal(result.primaryMachine.kind, "device")
  assert.equal(fetchImpl.calls.length, 1)
  const call = fetchImpl.calls[0]
  assert.equal(call.url, "https://api.capy.ai/app/orgs/org_1/jams")
  const body = JSON.parse(call.init.body)
  assert.equal(body.jamId, `jam_${requestId}`)
  assert.equal(body.requestId, requestId)
  assert.equal(body.clientKey, requestId)
  assert.equal(body.message, "hello")
  assert.deepEqual(body.model, { modelId: "anthropic/claude-fable-5", reasoningMode: "high" })
  assert.deepEqual(body.device, { deviceId: "device_1", workspace: { kind: "worktree" } })
  assert.deepEqual(body.files, [{ fileId: "file_1", name: "a.png", mediaType: "image/png", sizeBytes: 3 }])
  assert.equal(body.promptVariant, "minimal")
  assert.equal(Object.values(body).some((value) => value === null), false)
  for (const key of ["title", "mentions", "machineSize", "dock", "cloud", "branches", "environmentVariables", "slackChannelId", "personal", "memberIds"]) {
    assert.equal(key in body, false, `${key} 不应显式出现`)
  }
  const headers = call.init.headers
  assert.equal(headers["x-capy-client-id"], clientId)
  assert.equal(headers["x-capy-client-features"], CAPY_CLIENT_FEATURES)
  assert.equal(headers["x-capy-client-surface"], "desktop")
  assert.equal(headers["x-capy-client-timezone"], clientTimezone())
  assert.equal(headers["x-capy-timezone"], undefined)
  assert.equal(headers["user-agent"], UA)
  assert.equal(headers.origin, "capy://app")
})

test("CapyAppClient.createJam 最小载荷不出现 files/promptVariant/reasoningMode，也不出现 null", async () => {
  const fetchImpl = fakeFetch(async () => jsonResponse({
    id: "jam_02TEST",
    primaryMachine: { kind: "device" },
  }))
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION })
  const requestId = "01J00000000000000000000001"
  await app.createJam("jwt-token", "org_1", {
    jamId: `jam_${requestId}`,
    requestId,
    message: "hi",
    modelId: "m",
    deviceId: "device_1",
  }, undefined, "0123456789abcdef0123456789abcdef")
  const body = JSON.parse(fetchImpl.calls[0].init.body)
  assert.deepEqual(body.model, { modelId: "m" })
  assert.equal(body.clientKey, requestId)
  assert.equal("files" in body, false)
  assert.equal("promptVariant" in body, false)
  assert.equal("reasoningMode" in body.model, false)
  assert.equal(Object.values(body).some((value) => value === null), false)
})

test("normalizeWorkspace：支持 linked/worktree 简写与 JSON，拒绝非法配置", () => {
  assert.deepEqual(normalizeWorkspace("linked:F:\\project\\tlbb-rewrite"), {
    kind: "linked",
    root: "F:\\project\\tlbb-rewrite",
  })
  assert.deepEqual(normalizeWorkspace("worktree"), { kind: "worktree" })
  assert.deepEqual(normalizeWorkspace("worktree:owner/a,owner/b"), {
    kind: "worktree",
    repos: ["owner/a", "owner/b"],
  })
  assert.deepEqual(normalizeWorkspace(JSON.stringify({
    kind: "linked",
    root: "F:\\project\\tlbb-rewrite",
    roots: { "owner/tlbb-rewrite": "F:\\project\\tlbb-rewrite" },
  })), {
    kind: "linked",
    root: "F:\\project\\tlbb-rewrite",
    roots: { "owner/tlbb-rewrite": "F:\\project\\tlbb-rewrite" },
  })
  assert.deepEqual(normalizeWorkspace({
    kind: "worktree",
    repos: ["owner/a"],
    base: { "owner/a": "F:\\project\\a" },
    startFromOrigin: false,
    root: "F:\\worktrees\\jam_1",
  }), {
    kind: "worktree",
    repos: ["owner/a"],
    base: { "owner/a": "F:\\project\\a" },
    startFromOrigin: false,
    root: "F:\\worktrees\\jam_1",
  })
  assert.equal(normalizeWorkspace(""), undefined)
  assert.equal(normalizeWorkspace(undefined), undefined)
  assert.throws(() => normalizeWorkspace("linked:"), (error) => error?.kind === "invalid_request")
  assert.throws(() => normalizeWorkspace("bogus"), (error) => error?.kind === "invalid_request")
  assert.throws(() => normalizeWorkspace({ kind: "linked" }), (error) => error?.kind === "invalid_request")
  assert.throws(() => normalizeWorkspace({ kind: "worktree", repos: "owner/a" }), (error) => error?.kind === "invalid_request")
})

test("matchWorkspaceRoot/matchProject：按最长目录前缀匹配工作区，再按仓库或项目名匹配项目", () => {
  const candidates = [
    { deviceId: "device_desktop", connected: true, root: "F:\\project", repos: [] },
    { deviceId: "device_desktop", connected: true, root: "F:\\project\\tlbb-rewrite", repos: ["wengchengjian/tlbb-rewrite"] },
    { deviceId: "device_other", connected: false, root: "F:\\project\\magpie-capy", repos: ["wengchengjian/magpie-capy-desktop"] },
  ]
  const matched = matchWorkspaceRoot("F:\\project\\tlbb-rewrite\\src\\main.ts", candidates, "win32")
  assert.equal(matched.root, "F:\\project\\tlbb-rewrite")
  assert.equal(matched.deviceId, "device_desktop")
  assert.equal(matchWorkspaceRoot("F:\\project\\tlbb-rewrite\\src", candidates, "win32").root, "F:\\project\\tlbb-rewrite")
  assert.equal(matchWorkspaceRoot("F:\\other\\repo", candidates, "win32"), undefined)
  assert.equal(isPathInside("F:\\project\\tlbb-rewrite", "F:\\project\\tlbb-rewrite\\src", "win32"), true)
  assert.equal(isPathInside("F:\\project\\tlbb-rewrite", "F:\\project\\tlbb-rewrite-2", "win32"), false)
  assert.equal(normalizePathForMatch("F:\\project\\tlbb-rewrite\\src"), "f:\\project\\tlbb-rewrite\\src")
  assert.equal(matchWorkspaceRoot("F:\\project\\tlbb-rewrite\\src\\main.ts", candidates).root, "F:\\project\\tlbb-rewrite")

  const projects = [
    { id: "project_tlbb", name: "tlbb-rewrite", code: "TLBB", repos: ["wengchengjian/tlbb-rewrite"] },
    { id: "project_magpie", name: "magpie-capy", code: "MAGP", repos: [] },
  ]
  assert.equal(matchProject(projects, ["wengchengjian/tlbb-rewrite"], "F:\\project\\tlbb-rewrite").id, "project_tlbb")
  assert.equal(matchProject(projects, [], "F:\\project\\magpie-capy").id, "project_magpie")
  assert.equal(matchProject(projects, ["someone/unknown"], "F:\\project\\unknown"), undefined)
})

test("跨平台工作区按路径自身的格式匹配，盘符与 POSIX 根互不混用", () => {
  const windows = { root: "C:\\Projects\\Capy", deviceId: "pc" }
  const posix = { root: "/Projects/Capy", deviceId: "mac" }
  assert.equal(matchWorkspaceRoot("c:/projects/CAPY/src", [posix, windows]).deviceId, "pc")
  assert.equal(matchWorkspaceRoot("/Projects/Capy/src", [windows, posix]).deviceId, "mac")
  assert.equal(matchWorkspaceRoot("/projects/capy/src", [posix], "win32"), undefined)
  assert.equal(matchWorkspaceRoot("relative/src", [{ root: "relative" }]), undefined)
  assert.equal(isPathInside("/", "C:/Projects/Capy"), false)
  assert.equal(isPathInside("/Projects/Capy", "/Projects/Capy-two"), false)
  assert.equal(isPathInside("\\\\server\\share\\Repo", "\\\\server\\share\\repo\\lib"), true)
})

test("CapyAppClient.listProjects/listDeviceWorkspaces 解析项目仓库与设备工作区", async () => {
  const fetchImpl = fakeFetch(async (url) => {
    if (url.endsWith("/projects")) {
      return jsonResponse([{
        id: "project_1",
        name: "tlbb-rewrite",
        code: "TLBB",
        repos: [{ repoFullName: "wengchengjian/tlbb-rewrite", baseBranch: "main" }],
      }])
    }
    if (url.endsWith("/devices")) {
      return jsonResponse([{
        id: "device_1",
        name: "DESKTOP",
        connected: true,
        workspaces: [{ root: "F:\\project\\tlbb-rewrite", repos: ["wengchengjian/tlbb-rewrite"] }],
      }])
    }
    return jsonResponse({})
  })
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION })
  const projects = await app.listProjects("jwt-token", "org_1", undefined, "0123456789abcdef0123456789abcdef")
  assert.deepEqual(projects, [{
    id: "project_1",
    name: "tlbb-rewrite",
    code: "TLBB",
    repos: ["wengchengjian/tlbb-rewrite"],
  }])
  const devices = await app.listDeviceWorkspaces("jwt-token", "org_1", undefined, "0123456789abcdef0123456789abcdef")
  assert.deepEqual(devices, [{
    id: "device_1",
    name: "DESKTOP",
    connected: true,
    workspaces: [{ root: "F:\\project\\tlbb-rewrite", repos: ["wengchengjian/tlbb-rewrite"] }],
  }])
})

test("CapyAppClient.createJam 支持项目端点与自定义 workspace", async () => {
  const fetchImpl = fakeFetch(async () => jsonResponse({
    id: "jam_04TEST",
    primaryMachine: { kind: "device" },
  }))
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION })
  await app.createJam("jwt-token", "org_1", {
    jamId: "jam_04TEST",
    requestId: "req_04",
    message: "hi",
    modelId: "m",
    projectId: "project_01MADSW7BBTF8NY4PHA0K86SFE",
    deviceId: "device_1",
    workspace: { kind: "linked", root: "F:\\project\\tlbb-rewrite" },
  }, undefined, "0123456789abcdef0123456789abcdef")
  assert.equal(fetchImpl.calls[0].url, "https://api.capy.ai/app/orgs/org_1/projects/project_01MADSW7BBTF8NY4PHA0K86SFE/jams")
  const body = JSON.parse(fetchImpl.calls[0].init.body)
  assert.equal("projectId" in body, false)
  assert.deepEqual(body.device, {
    deviceId: "device_1",
    workspace: { kind: "linked", root: "F:\\project\\tlbb-rewrite" },
  })
})

test("CapyAppClient.createJam 缺少 primaryMachine 时报 upstream_error", async () => {
  const fetchImpl = fakeFetch(async () => jsonResponse({ id: "jam_03TEST" }))
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION })
  await assert.rejects(
    () => app.createJam("jwt-token", "org_1", {
      jamId: "jam_x",
      requestId: "req_x",
      message: "hi",
      modelId: "m",
      deviceId: "device_1",
    }),
    (error) => error instanceof CapyError && error.kind === "upstream_error",
  )
})

test("CapyAppClient.getJam 走 POST /jams/by-id + storeHeaders + NDJSON detail", async () => {
  const ndjson = [
    JSON.stringify({ shape: "detail", type: "records", records: [{ id: "jam_1", status: "running", ask: { kind: "credits", text: "no credits" } }], missing: [] }),
    JSON.stringify({ shape: "detail", type: "records", records: [], missing: [] }),
  ].join("\n")
  const fetchImpl = fakeFetch(async () => new Response(ndjson, {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
  }))
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION })
  const clientId = "0123456789abcdef0123456789abcdef"
  const result = await app.getJam("jwt-token", "org_1", "jam_1", undefined, clientId)
  assert.deepEqual(result, { id: "jam_1", status: "running", ask: { kind: "credits", text: "no credits" } })
  assert.equal(fetchImpl.calls.length, 1)
  const call = fetchImpl.calls[0]
  assert.equal(call.url, "https://api.capy.ai/app/orgs/org_1/jams/by-id")
  assert.equal(call.init.method, "POST")
  assert.deepEqual(JSON.parse(call.init.body), { shapes: { detail: ["jam_1"] } })
  const headers = call.init.headers
  assert.equal(headers.accept, "application/x-ndjson")
  assert.equal(headers["content-type"], "application/json")
  assert.equal(headers.authorization, "Bearer jwt-token")
  assert.equal(headers["x-capy-timezone"], clientTimezone())
  assert.equal(headers["x-capy-client-timezone"], undefined)
  assert.equal(headers["x-capy-client-id"], undefined)
  assert.equal(headers["sec-ch-ua"], undefined)
  assert.equal(headers["user-agent"], UA)
  assert.equal(headers.origin, CAPY_APP_ORIGIN)
})

test("CapyAppClient.getJam 保留 runStatus，供线程复用判断是否真正空闲", async () => {
  const ndjson = JSON.stringify({
    shape: "detail",
    type: "records",
    records: [{ id: "jam_1", status: "idle", runStatus: "running" }],
    missing: [],
  })
  const fetchImpl = fakeFetch(async () => new Response(ndjson, {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
  }))
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION })
  assert.deepEqual(await app.getJam("jwt-token", "org_1", "jam_1"), {
    id: "jam_1",
    status: "idle",
    runStatus: "running",
  })
})

test("CapyAppClient.getJam 支持 JSON frames、missing 与 error 帧", async () => {
  const framesFetch = fakeFetch(async () => jsonResponse({
    frames: [{ shape: "detail", type: "records", records: [{ id: "jam_2", status: "failed" }], missing: [] }],
  }))
  const framesApp = new CapyAppClient(framesFetch, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION })
  assert.deepEqual(await framesApp.getJam("jwt", "org_1", "jam_2"), { id: "jam_2", status: "failed" })

  const missingFetch = fakeFetch(async () => new Response(JSON.stringify({
    shape: "detail", type: "records", records: [], missing: ["jam_missing"],
  }), { status: 200, headers: { "content-type": "application/x-ndjson" } }))
  const missingApp = new CapyAppClient(missingFetch, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION })
  await assert.rejects(
    () => missingApp.getJam("jwt", "org_1", "jam_missing"),
    (error) => error instanceof CapyError && error.kind === "upstream_error" && error.status === 502 && error.detail === "missing",
  )

  const suspendedFetch = fakeFetch(async () => new Response(JSON.stringify({
    shape: "detail", type: "error", ids: ["jam_1"], code: ACCOUNT_SUSPENDED_TAG, retryable: false,
  }), { status: 200, headers: { "content-type": "application/x-ndjson" } }))
  const suspendedApp = new CapyAppClient(suspendedFetch, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION })
  await assert.rejects(
    () => suspendedApp.getJam("jwt", "org_1", "jam_1"),
    (error) => isAccountSuspended(error) && error.status === 403,
  )

  const forbiddenFetch = fakeFetch(async () => new Response(JSON.stringify({
    shape: "detail", type: "error", ids: ["jam_1"], code: "capy/Forbidden", retryable: false,
  }), { status: 200, headers: { "content-type": "application/x-ndjson" } }))
  const forbiddenApp = new CapyAppClient(forbiddenFetch, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION })
  await assert.rejects(
    () => forbiddenApp.getJam("jwt", "org_1", "jam_1"),
    (error) => error instanceof CapyError && error.kind === "upstream_error" && error.status === 403,
  )
})

test("ClerkClient.discoverSessionId 与 sessionJwt 对齐桌面端原生 Clerk：Bearer、_is_native、6.43.1", async () => {
  const jwt = fakeJwt({ azp: CAPY_APP_ORIGIN })
  const fetchImpl = fakeFetch(async (url) => {
    if (url.includes("/v1/client?")) {
      return jsonResponse({ response: { sessions: [{ id: "sess_active", status: "active" }] } })
    }
    if (url.includes("/v1/client/sessions/sess_active/tokens")) {
      return jsonResponse({ jwt }, 200, { authorization: "Bearer rotated-client-jwt" })
    }
    return jsonResponse({}, 404)
  })
  const clerk = new ClerkClient(fetchImpl)
  const sessionId = await clerk.discoverSessionId("client-jwt")
  assert.equal(sessionId, "sess_active")
  const first = fetchImpl.calls[0]
  assert.match(first.url, /\/v1\/client\?_is_native=1&__clerk_api_version=2026-08-20&_clerk_js_version=6\.43\.1$/)
  assert.equal(first.init.headers.authorization, "Bearer client-jwt")
  assert.equal(first.init.headers.cookie, undefined)
  assert.equal(first.init.headers.accept, undefined)
  assert.equal(first.init.headers.origin, CAPY_APP_ORIGIN)
  assert.equal(first.init.headers["accept-language"], "en-US")
  assert.equal(first.init.headers.priority, "u=4, i")
  assert.equal(first.init.headers["sec-fetch-site"], "cross-site")
  assert.equal(first.init.headers["user-agent"], UA)

  const auth = { clientJwt: "client-jwt", sessionId: "sess_active" }
  const token = await clerk.sessionJwt(auth)
  assert.equal(token, jwt)
  assert.equal(auth.clientJwt, "rotated-client-jwt")
  const second = fetchImpl.calls[1]
  assert.match(second.url, /\/v1\/client\/sessions\/sess_active\/tokens\?_is_native=1&__clerk_api_version=2026-08-20&_clerk_js_version=6\.43\.1$/)
  assert.equal(second.init.headers.authorization, "Bearer client-jwt")
  assert.equal(second.init.headers.cookie, undefined)
  assert.equal(second.init.headers.accept, undefined)
  assert.equal(second.init.headers["content-type"], "application/x-www-form-urlencoded")
  assert.equal(second.init.headers.origin, CAPY_APP_ORIGIN)
  assert.equal(second.init.headers["accept-language"], "en-US")
  assert.equal(second.init.headers.priority, "u=4, i")
  assert.equal(second.init.headers["sec-fetch-site"], "cross-site")
  assert.equal(second.init.headers["user-agent"], UA)
  assert.equal(second.init.body, "")
})

test("ClerkClient 接受桌面端 capy://app 与网页 https://capy.ai 的 azp", async () => {
  for (const azp of [CAPY_APP_ORIGIN, CAPY_ORIGIN]) {
    const jwt = fakeJwt({ azp })
    const clerk = new ClerkClient(fakeFetch(async () => jsonResponse({ jwt })))
    assert.equal(await clerk.sessionJwt({ clientJwt: "client-jwt", sessionId: "sess" }), jwt)
  }
  const wrong = new ClerkClient(fakeFetch(async () => jsonResponse({ jwt: fakeJwt({ azp: "https://evil.example" }) })))
  await assert.rejects(
    () => wrong.sessionJwt({ clientJwt: "client-jwt", sessionId: "sess" }),
    (error) => error instanceof CapyError && error.kind === "session_expired" && error.detail === "azp=https://evil.example",
  )
})

test("ClerkClient 401 映射 session_expired，429 映射 rate_limited 并保留 retry-after", async () => {
  const unauthorized = new ClerkClient(fakeFetch(async () => jsonResponse({ message: "no" }, 401)))
  await assert.rejects(
    () => unauthorized.sessionJwt({ clientJwt: "client-jwt", sessionId: "sess" }),
    (error) => error instanceof CapyError && error.kind === "session_expired" && error.status === 401,
  )
  const limited = new ClerkClient(fakeFetch(async () => jsonResponse({ message: "slow" }, 429, { "retry-after": "2" })))
  await assert.rejects(
    () => limited.sessionJwt({ clientJwt: "client-jwt", sessionId: "sess" }),
    (error) => error instanceof CapyError && error.kind === "rate_limited" && error.retryAfterMs === 2000,
  )
})

test("Cookie 登录：合并两框、解析 __client/__session、缺 sessionId 时自动发现", async () => {
  const clientJwt = fakeJwt({ id: "client_abc" })
  const sessionJwt = fakeJwt({ sid: "sess_from_jwt" })
  const combined = combineCookieInputs(`__client=${clientJwt}`, sessionJwt)
  assert.match(combined, /__client=/)
  assert.match(combined, /__session=/)
  const credential = cookieCredentialOf(combined)
  assert.equal(credential.clientJwt, clientJwt)
  assert.equal(credential.sessionId, "sess_from_jwt")
  assert.equal("clientId" in credential, false, "不能把 Clerk client id 当成 x-capy-client-id")

  const onlyClient = cookieCredentialOf(`__client=${clientJwt}`)
  assert.equal(onlyClient.sessionId, "")
  const resolved = await resolveCookieCredential(`__client=${clientJwt}`, {
    clerk: { discoverSessionId: async (jwt) => { assert.equal(jwt, clientJwt); return "sess_discovered" } },
  })
  assert.equal(resolved.sessionId, "sess_discovered")

  assert.throws(() => cookieCredentialOf("__session=abc"), (error) => error instanceof CapyError && error.kind === "sign_in_required")
})

test("LoginUseCase：生成 32-hex clientId 并传给 /app 请求；缺 sessionId 时自动发现", async () => {
  const calls = { me: [], orgs: [], mint: [], discover: 0, sessionJwt: [] }
  const app = {
    async discoverSessionId(clientJwt) {
      calls.discover += 1
      assert.ok(clientJwt)
      return "sess_discovered"
    },
    async sessionJwt(clerk) {
      calls.sessionJwt.push(clerk)
      return "jwt"
    },
    async me(jwt, signal, clientId) {
      calls.me.push({ jwt, clientId })
      return { id: "user_1", email: "tester@example.com", preferredOrgId: "org_1" }
    },
    async organizations(jwt, signal, clientId) {
      calls.orgs.push({ jwt, clientId })
      return [{ id: "org_1", name: "Org" }]
    },
    async mintApiKey(jwt, orgId, name, signal, clientId) {
      calls.mint.push({ jwt, orgId, name, clientId })
      return { plaintext: "capy_test_key", keyId: "key_1" }
    },
  }
  const login = new LoginUseCase({ app, sources: { local: async () => ({}), browser: async () => ({}) } })
  const clientJwt = fakeJwt({ id: "client_abc" })
  const session = await login.complete({
    clientJwt,
    sessionId: "",
    userId: "user_1",
    source: "local",
  })
  assert.match(session.clientId, /^[0-9a-f]{32}$/)
  assert.equal(session.clientId === "client_abc", false)
  assert.equal(calls.discover, 1)
  assert.equal(calls.sessionJwt[0].sessionId, "sess_discovered")
  assert.equal(calls.me[0].clientId, session.clientId)
  assert.equal(calls.orgs[0].clientId, session.clientId)
  assert.equal(calls.mint[0].clientId, session.clientId)
  assert.equal(calls.mint[0].orgId, "org_1")
  assert.equal(session.accessToken, "capy_test_key")
  const record = authRecordOf(session)
  assert.equal(sessionOfAuth(record).clientId, session.clientId)
})

test("magpie-auth：sessionOfAuth / authRecordOf 往返保留 32-hex clientId，旧记录稳定回退", () => {
  const clientId = "0123456789abcdef0123456789abcdef"
  const session = {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId,
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
    displayName: "tester@example.com",
    apiKeyId: "key_1",
  }
  const record = authRecordOf(session)
  assert.equal(record.type, "success")
  assert.equal(record.access, "capy_test")
  assert.equal(record.uid, "user_1")
  assert.equal(record.metadata.clientId, clientId)
  const refreshRecord = authRefreshOf(session)
  assert.equal("type" in refreshRecord, false, "refresh 返回合并补丁，不能覆盖宿主保存的 auth.type")
  assert.equal(refreshRecord.access, "capy_test")
  assert.equal(refreshRecord.metadata.clientId, clientId)
  const parsed = sessionOfAuth(record)
  assert.equal(parsed.clientId, clientId)
  assert.equal(parsed.orgId, "org_1")
  assert.equal(parsed.clerk.sessionId, "sess_1")
  assert.equal(parsed.source, "cookie")

  const legacy = { ...record, metadata: { ...record.metadata, clientId: undefined } }
  const legacyRefresh = JSON.parse(legacy.refresh)
  delete legacyRefresh.clientId
  legacy.refresh = JSON.stringify(legacyRefresh)
  const fallback = sessionOfAuth(legacy)
  assert.match(fallback.clientId, /^[0-9a-f]{32}$/)
  assert.equal(fallback.clientId, sessionOfAuth(legacy).clientId)
})

test("错误码词表 12 个 code 全部有断言，且 401/429 响应头正确", () => {
  const cases = [
    ["sign_in_required", 401],
    ["session_expired", 401],
    ["audit_blocked", 400],
    ["invalid_request", 400],
    ["model_not_found", 404],
    ["concurrency_conflict", 409],
    ["rate_limited", 429],
    ["upstream_unavailable", 503],
    ["upstream_timeout", 504],
    ["upstream_error", 502],
    ["internal_error", 502],
    ["not_implemented", 501],
  ]
  for (const [code, status] of cases) {
    const error = new CapyError(code, `message ${code}`, code === "rate_limited" ? { retryAfterMs: 2500 } : {})
    const body = toOpenAiError(error)
    assert.equal(body.error.code, code, `${code} 输出 code`)
    assert.equal(body.error.status, status, `${code} 输出 status`)
    assert.equal(typeof body.error.message, "string")
    const response = encodeErrorResponse(error)
    assert.equal(response.status, status)
    if (status === 401) assert.equal(response.headers.get("x-magpie-sign-in"), "expired")
    if (status === 429) assert.equal(response.headers.get("retry-after"), "3")
  }
  assert.equal(retryAfterSeconds(new CapyError("rate_limited", "x", { retryAfterMs: 2500 })), 3)
  assert.equal(retryAfterSeconds(new CapyError("rate_limited", "x")), null)
  assert.equal(isAuthError(new CapyError("sign_in_required", "x")), true)
  assert.equal(isAuthError(new CapyError("session_expired", "x")), true)
  assert.equal(isAuthError(new CapyError("upstream_error", "x")), false)
})

test("mapUpstream 识别 capy/AccountSuspended：403、非登录失效、不可重试", () => {
  const error = mapUpstream(403, { _tag: ACCOUNT_SUSPENDED_TAG, message: "suspended" })
  assert.equal(error.kind, "upstream_error")
  assert.equal(error.status, 403)
  assert.equal(error.detail, ACCOUNT_SUSPENDED_TAG)
  assert.equal(error.retryable, false)
  assert.equal(isAccountSuspended(error), true)
  assert.equal(isAuthError(error), false)
  assert.match(error.message, /账号已被暂停/)
  assert.match(error.message, /capy\/AccountSuspended/)
  const out = toOpenAiError(error)
  assert.equal(out.error.code, "upstream_error")
  assert.equal(out.error.status, 403)
  assert.equal(out.error.type, "upstream_error")
  const byCode = mapUpstream(403, { code: "AccountSuspended" })
  assert.equal(isAccountSuspended(byCode), true)
  assert.equal(isAccountSuspended(accountSuspendedError()), true)
  assert.equal(isAccountSuspended(new CapyError("upstream_error", "forbidden", { status: 403 })), false)
})

test("CapyAppClient.accountStatus 探测 /app/me 并识别暂停", async () => {
  const suspendedFetch = fakeFetch(async (url) => {
    assert.equal(url, "https://api.capy.ai/app/me")
    return jsonResponse({ _tag: ACCOUNT_SUSPENDED_TAG, message: "suspended" }, 403)
  })
  const suspendedClient = new CapyAppClient(suspendedFetch, undefined, {
    currentVersion: async () => FALLBACK_DESKTOP_VERSION,
  })
  const suspended = await suspendedClient.accountStatus("jwt", undefined, "0123456789abcdef0123456789abcdef")
  assert.deepEqual(suspended, { ok: false, status: 403, tag: ACCOUNT_SUSPENDED_TAG, suspended: true })

  const okFetch = fakeFetch(async () => jsonResponse({ id: "user_1" }))
  const okClient = new CapyAppClient(okFetch, undefined, {
    currentVersion: async () => FALLBACK_DESKTOP_VERSION,
  })
  assert.deepEqual(await okClient.accountStatus("jwt"), { ok: true })
})

test("mapUpstream 分类：401/402/403/429/404/400/409/5xx/未知", () => {
  const cases = [
    [401, {}, "session_expired", "session_expired", 401],
    [402, { _tag: "capy/PaidFeatureUnavailable", message: "no credits" }, "insufficient_quota", "upstream_error", 402],
    [403, { _tag: "capy/Forbidden", code: "region_unsupported", message: "region" }, "region_unsupported", "upstream_error", 403],
    [403, { _tag: "capy/Forbidden", message: "forbidden" }, "upstream_error", "upstream_error", 403],
    [429, { _tag: "capy/RateLimited", message: "slow" }, "rate_limited", "rate_limited", 429],
    [404, { _tag: "capy/ModelNotFound", message: "missing" }, "model_not_found", "model_not_found", 404],
    [404, { _tag: "capy/NotFound", message: "missing" }, "upstream_error", "upstream_error", 502],
    [400, { _tag: "capy/ModelSelection", message: "bad model" }, "model_not_found", "model_not_found", 404],
    [400, { _tag: "capy/AuditFailed", message: "blocked" }, "audit_blocked", "audit_blocked", 400],
    [400, { _tag: "capy/InvalidArgument", message: "bad" }, "invalid_request", "invalid_request", 400],
    [409, { message: "conflict" }, "concurrency_conflict", "concurrency_conflict", 409],
    [503, { _tag: "capy/StreamUnavailable", message: "down" }, "upstream_unavailable", "upstream_unavailable", 503],
    [500, { message: "boom" }, "upstream_unavailable", "upstream_unavailable", 503],
    [418, { message: "teapot" }, "upstream_error", "upstream_error", 502],
  ]
  for (const [status, body, kind, code, outStatus] of cases) {
    const error = mapUpstream(status, body, "", status === 429 ? 2000 : undefined)
    assert.equal(error.kind, kind, `${status} kind`)
    const out = toOpenAiError(error)
    assert.equal(out.error.code, code, `${status} code`)
    assert.equal(out.error.status, outStatus, `${status} status`)
    if (status === 429) assert.equal(out.error.status, 429)
  }
  const notFound = toOpenAiError(new CapyError("not_found", "missing"))
  assert.equal(notFound.error.code, "upstream_error")
  assert.equal(notFound.error.status, 502)
  const devicePair = toOpenAiError(new CapyError("device_pair_failed", "pair"))
  assert.equal(devicePair.error.code, "upstream_error")
  assert.equal(devicePair.error.status, 403)
  const invalid405 = toOpenAiError(new CapyError("invalid_request", "method", { status: 405 }))
  assert.equal(invalid405.error.code, "invalid_request")
  assert.equal(invalid405.error.status, 405)
  const upstream403 = toOpenAiError(new CapyError("upstream_error", "forbidden", { status: 403 }))
  assert.equal(upstream403.error.code, "upstream_error")
  assert.equal(upstream403.error.status, 403)
  const internal = toOpenAiError(new Error("boom"))
  assert.equal(internal.error.code, "internal_error")
  assert.equal(internal.error.status, 502)
  assert.equal(CAPY_PUBLIC, "https://api.capy.ai/api/v1")
  assert.equal(CAPY_SIGN_IN_URL, "https://capy.ai/sign-in")
})

test("ClerkClient：403 WAF 不误判登录失效，408 映射 503", async () => {
  const waf = new ClerkClient(fakeFetch(async () => jsonResponse({ message: "waf" }, 403)))
  await assert.rejects(
    () => waf.sessionJwt({ clientJwt: "c", sessionId: "s" }),
    (error) => error instanceof CapyError && error.kind === "upstream_error" && error.status === 403,
  )
  const timeout = new ClerkClient(fakeFetch(async () => jsonResponse({ message: "timeout" }, 408)))
  await assert.rejects(
    () => timeout.sessionJwt({ clientJwt: "c", sessionId: "s" }),
    (error) => error instanceof CapyError && error.kind === "upstream_unavailable" && error.status === 503,
  )
})

test("requestJson 与 CapyPublicClient.streamThread：外部 signal 中止时直接抛 AbortError", async () => {
  const controller = new AbortController()
  const slowFetch = async (_url, init) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
  })
  const pendingReq = requestJson(slowFetch, "https://api.capy.ai/app/me", { signal: controller.signal }, 5000)
  controller.abort()
  await assert.rejects(() => pendingReq, (error) => error instanceof DOMException && error.name === "AbortError")

  const streamCtrl = new AbortController()
  const stalledStreamFetch = async () => new Response(new ReadableStream({ start() {} }), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
  const publicClient = new CapyPublicClient(stalledStreamFetch, { sseIdleMs: 5000 })
  const iter = publicClient.streamThread("capy_key", "jam_1", streamCtrl.signal)[Symbol.asyncIterator]()
  const nextChunk = iter.next()
  await new Promise((resolve) => setTimeout(resolve, 15))
  streamCtrl.abort()
  await assert.rejects(() => nextChunk, (error) => error instanceof DOMException && error.name === "AbortError")
})
