// tests/capy-device.test.mjs —— 无头设备隧道 hello、机器工具与路径约束
//
// 全部离线：WebSocket 用假实现，文件操作只在临时目录。

import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  HeadlessDevice,
  HeadlessDeviceRuntime,
  FileSecretStore,
  defaultDeviceName,
  hardwareInfo,
  isInternalWorktreeProbe,
  newInstallId,
  probeHardware,
  resolveWorktreeBase,
  stateDir,
} from "../src/capy/adapters/capy/device-tunnel.mjs"
import { parseClientTools, ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs"
import { isAccountSuspended } from "../src/capy/domain/errors.mjs"
import {
  allowedHandlers,
  machineCapabilityOf,
  refusalFor,
  shouldWarnFull,
} from "../src/capy/adapters/capy/machine-capability.mjs"
import {
  JamRootRegistry,
  confine,
  isInside,
  jamIdOf,
  resolveMachineRoot,
} from "../src/capy/adapters/capy/machine-path.mjs"
import { machineResult } from "../src/capy/adapters/capy/device-tunnel.mjs"
import { NativeToolGuard } from "../src/capy/application/native-tool-guard.mjs"
import { desktopUserAgent, UA } from "../src/capy/adapters/capy/client-version.mjs"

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

function tempDir() {
  return mkdtempSync(join(tmpdir(), "magpie-capy-test-"))
}

test("机器工具能力：默认 full，files 只允许文件类，off 全部禁用", () => {
  assert.equal(machineCapabilityOf({}), "full")
  assert.equal(machineCapabilityOf({ MAGPIE_CAPY_MACHINE_TOOLS: "full" }), "full")
  assert.equal(machineCapabilityOf({ MAGPIE_CAPY_MACHINE_TOOLS: "files" }), "files")
  assert.equal(machineCapabilityOf({ MAGPIE_CAPY_MACHINE_TOOLS: "off" }), "off")
  assert.equal(machineCapabilityOf({ MAGPIE_CAPY_MACHINE_TOOLS: "weird" }), "full")
  assert.equal(shouldWarnFull("full"), true)
  assert.equal(shouldWarnFull("files"), false)
  assert.equal(refusalFor("read", "files"), null)
  assert.match(refusalFor("bash", "files"), /MAGPIE_CAPY_MACHINE_TOOLS=full/)
  assert.match(refusalFor("bash", "files"), /不要重试 bash/)
  assert.match(refusalFor("bash", "files"), /仅允许文件工具/)
  assert.equal(refusalFor("bash", "full"), null)
  assert.match(refusalFor("read", "off"), /已禁用/)
  assert.match(refusalFor("read", "off"), /不要重试任何机器工具/)
  assert.equal(allowedHandlers("files").has("bash"), false)
  assert.equal(allowedHandlers("full").has("bash"), true)
  assert.equal(allowedHandlers("off").size, 0)
})

test("设备与会话状态目录按系统选择，忽略相对的系统目录，显式覆盖优先", () => {
  const win = { platform: "win32", home: "C:\\home", env: {} }
  assert.equal(stateDir(win), "C:\\home\\AppData\\Local\\magpie-capy-desktop")
  assert.equal(stateDir({ ...win, env: { LOCALAPPDATA: "D:\\Local" } }), "D:\\Local\\magpie-capy-desktop")
  assert.equal(stateDir({ platform: "darwin", home: "/mock", env: {} }),
    "/mock/Library/Application Support/magpie-capy-desktop")
  const linux = { platform: "linux", home: "/mock" }
  assert.equal(stateDir({ ...linux, env: { XDG_STATE_HOME: "relative" } }), "/mock/.local/state/magpie-capy-desktop")
  assert.equal(stateDir({ ...linux, env: { XDG_STATE_HOME: "/state" } }), "/state/magpie-capy-desktop")
  assert.equal(stateDir({ ...linux, env: { XDG_STATE_HOME: "/state", MAGPIE_CAPY_STATE_DIR: "/custom" } }), "/custom")
})

test("路径约束：拒绝越界、Windows UNC/设备路径与盘符相对路径", () => {
  const base = tempDir()
  try {
    assert.equal(isInside(base, join(base, "a", "b")), true)
    assert.equal(isInside(base, join(base, "..", "escape")), false)
    assert.equal(confine(base, "a/b.txt").ok, true)
    assert.equal(confine(base, "../escape.txt").ok, false)
    assert.equal(confine(base, "").ok, false)
    assert.equal(confine(base, "a\u0000b").ok, false)
    if (process.platform === "win32") {
      assert.equal(confine(base, "C:\\Windows\\win.ini").ok, false)
      assert.equal(confine(base, "\\\\server\\share\\x").ok, false)
      assert.equal(confine(base, "C:relative.txt").ok, false)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("工作区根目录经过符号链接时接受根内绝对路径，仍拒绝指向外部的链接", t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, "workspace")
  const alias = join(dir, "alias")
  mkdirSync(root)
  symlinkSync(root, alias, "junction")
  symlinkSync(dir, join(root, "outside"), "junction")
  const result = confine(alias, join(alias, "repo", "new.txt"))
  assert.equal(result.real, join(realpathSync(root), "repo", "new.txt"))
  assert.equal(confine(alias, join(alias, "outside", "file")).ok, false)
  assert.equal(confine(alias, join(dir, "sibling")).ok, false)
})

test("JamRootRegistry：按 jam id 记录 root，TTL 与容量有界", () => {
  let now = 1000
  const registry = new JamRootRegistry({ ttlMs: 5000, capacity: 2, now: () => now })
  registry.set("jam_1", "/a")
  registry.set("jam_2", "/b")
  registry.set("jam_3", "/c")
  assert.equal(registry.size, 2)
  assert.equal(registry.get("jam_1"), undefined)
  assert.equal(registry.get("jam_2"), "/b")
  now += 6000
  assert.equal(registry.get("jam_2"), undefined)
  assert.equal(jamIdOf({ "x-capy-jam-id": "jam_9" }), "jam_9")
  assert.equal(jamIdOf({ "x-capy-thread-id": "thread_1" }), "thread_1")
  assert.equal(resolveMachineRoot({ "x-capy-jam-id": "jam_2" }, "/base", registry), "/base")
})

test("machineResult：worktree_ensure/read/write/edit/file_read/file_write 与拒绝分支", async () => {
  const base = tempDir()
  try {
    const ensured = await machineResult("worktree_ensure", { root: "repo" }, { base, root: base, capability: "files" })
    assert.equal(ensured.status, "succeeded")
    assert.equal(ensured.result.created, true)
    assert.equal(ensured.result.root, join(realpathSync(base), "repo"))

    const outside = await machineResult("worktree_ensure", { root: "../escape" }, { base, root: base, capability: "files" })
    assert.equal(outside.status, "failed")
    assert.equal(outside.error.code, "MachineServer.Refused")

    const root = ensured.result.root
    const written = await machineResult("write", { path: "a.txt", content: "hello\nworld\n" }, { base, root, capability: "files" })
    assert.equal(written.status, "succeeded")
    assert.equal(written.result.bytes, 12)

    const read = await machineResult("read", { path: "a.txt", offset: 1, limit: 10 }, { base, root, capability: "files" })
    assert.equal(read.status, "succeeded")
    assert.equal(read.result.content, "hello\nworld\n")
    assert.equal(read.result.totalLines, 3)

    const edited = await machineResult("edit", { path: "a.txt", oldString: "world", newString: "capy" }, { base, root, capability: "files" })
    assert.equal(edited.status, "succeeded")
    assert.equal(edited.result.replacements, 1)

    const fileRead = await machineResult("file_read", { path: "a.txt" }, { base, root, capability: "files" })
    assert.equal(fileRead.status, "succeeded")
    assert.equal(fileRead.result.content.text, "hello\ncapy\n")
    assert.match(fileRead.result.sha, /^[0-9a-f]{64}$/)

    const conflict = await machineResult("file_write", {
      path: "a.txt",
      content: "new",
      baseSha: "0".repeat(64),
    }, { base, root, capability: "files" })
    assert.equal(conflict.status, "succeeded")
    assert.equal(conflict.result.kind, "conflict")

    const written2 = await machineResult("file_write", {
      path: "a.txt",
      content: "new",
      baseSha: fileRead.result.sha,
    }, { base, root, capability: "files" })
    assert.equal(written2.status, "succeeded")
    assert.equal(written2.result.kind, "written")

    const missing = await machineResult("read", { path: "missing.txt" }, { base, root, capability: "files" })
    assert.equal(missing.status, "failed")
    assert.match(missing.error.message, /not-found/)

    const bashRefused = await machineResult("bash", { command: "echo hi" }, { base, root, capability: "files" })
    assert.equal(bashRefused.status, "failed")
    assert.equal(bashRefused.error.code, "MachineServer.Unavailable")
    assert.match(bashRefused.error.message, /MAGPIE_CAPY_MACHINE_TOOLS=full/)
    assert.match(bashRefused.error.message, /不要重试 bash/)

    const list = await machineResult("worktree_list", {}, { base, root, capability: "files" })
    assert.equal(list.status, "succeeded")
    assert.ok(list.result.entries.some((entry) => entry.name === "repo"))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("machineResult：nativeToolGuard 命中的 jam 拒绝所有机器工具并返回 JSON 信封提示", async () => {
  const base = tempDir()
  try {
    const guard = new NativeToolGuard()
    const reason = "Capy 内置工具在本轮已禁用；请只回复 JSON 信封。"
    guard.block("jam_1", reason)
    const blocked = await machineResult("bash", { command: "echo hi" }, {
      base,
      root: base,
      capability: "full",
      jamId: "jam_1",
      nativeToolGuard: guard,
    })
    assert.equal(blocked.status, "failed")
    assert.equal(blocked.error.code, "MachineServer.Unavailable")
    assert.equal(blocked.error.message, reason)
    const other = await machineResult("worktree_list", {}, {
      base,
      root: base,
      capability: "files",
      jamId: "jam_2",
      nativeToolGuard: guard,
    })
    assert.equal(other.status, "succeeded")
    const workspaceSetup = await machineResult("worktree_list", {}, {
      base,
      root: base,
      capability: "files",
      jamId: "jam_1",
      nativeToolGuard: guard,
    })
    assert.equal(workspaceSetup.status, "succeeded")
    guard.unblock("jam_1")
    const allowed = await machineResult("write", { path: "allowed.txt", content: "ok" }, {
      base,
      root: base,
      capability: "files",
      jamId: "jam_1",
      nativeToolGuard: guard,
    })
    assert.equal(allowed.status, "succeeded")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("installId 与 hardware 对齐桌面端格式", async () => {
  assert.match(newInstallId(), /^inst_[0-9a-f]{32}$/)
  const hardware = hardwareInfo()
  assert.equal(typeof hardware, "object")
  assert.ok(hardware.cpuCores >= 1)
  assert.ok(hardware.memoryBytes > 0)
  assert.ok(hardware.osVersion.length > 0)

  const lenovo = await probeHardware({
    platform: "win32",
    probe: {
      vendor: "LENOVO",
      model: "ThinkPad X1 Carbon Gen 11",
      version: "21HM",
      pcSystemType: 10,
      chassis: [10],
      chip: "Intel(R) Core(TM) i7-1365U",
      osName: "Microsoft Windows 11 Pro",
      osVersion: "10.0.22631",
    },
  })
  assert.equal(lenovo.formFactor, "laptop")
  assert.equal(lenovo.vendor, "LENOVO")
  assert.equal(lenovo.model, "21HM")
  assert.equal(lenovo.modelIdentifier, "ThinkPad X1 Carbon Gen 11")
  assert.equal(lenovo.chip, "Intel(R) Core(TM) i7-1365U")
  assert.equal(lenovo.osName, "Microsoft Windows 11 Pro")
  assert.equal(lenovo.osVersion, "10.0.22631")

  const cloud = await probeHardware({
    platform: "win32",
    probe: {
      vendor: "Amazon EC2",
      model: "t3.large",
      version: "",
      pcSystemType: 1,
      chassis: [3],
      chip: "",
      osName: "",
      osVersion: "",
    },
  })
  assert.equal(cloud.formFactor, "cloud")
  assert.equal(cloud.model, "t3.large")
  assert.equal("modelIdentifier" in cloud, false)
})

test("HeadlessDevice hello 对齐桌面端：desktop 0.14.1、desktop:true、installId、UA 头", async () => {
  FakeWebSocket.instances = []
  const base = tempDir()
  const device = new HeadlessDevice({
    credential: {
      orgId: "org_1",
      deviceId: "device_1",
      name: "host",
      token: "capyd_test_token",
      installId: "inst_01J00000000000000000000000",
    },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    capability: "files",
    hardware: {
      formFactor: "desktop",
      vendor: "TestVendor",
      model: "TestModel",
      modelIdentifier: "TM-1",
      chip: "Test CPU",
      cpuCores: 4,
      memoryBytes: 8 * 1024 * 1024 * 1024,
      osName: "Windows 11",
      osVersion: "10.0.26100",
    },
  })
  try {
    const pending = device.ensure(3000)
    const ws = FakeWebSocket.instances[0]
    assert.ok(ws, "应该创建 WebSocket")
    assert.equal(ws.url, "wss://device-tunnel-production.cloud.capy.ai/tunnel")
    assert.equal(ws.options.headers.authorization, "Bearer capyd_test_token")
    assert.equal(ws.options.headers["user-agent"], UA)
    assert.equal(ws.options.headers["x-capy-device-sso-refusal"], "1")
    ws.open()
    const hello = JSON.parse(ws.sent[0])
    assert.equal(hello.type, "hello")
    assert.equal(hello.contractVersion, 2)
    assert.equal(hello.deviceId, "device_1")
    assert.equal(hello.hostname, "host")
    assert.equal(hello.os, process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux")
    assert.deepEqual(hello.workspaces, [])
    assert.equal(hello.worktreeBase, base)
    assert.equal(hello.clientVersion, "desktop 0.14.1")
    assert.equal(hello.desktop, true)
    assert.equal(hello.installId, "inst_01J00000000000000000000000")
    assert.equal(typeof hello.hardware, "object")
    assert.equal(hello.hardware.formFactor, "desktop")
    assert.equal(hello.hardware.vendor, "TestVendor")
    assert.equal(hello.hardware.model, "TestModel")
    assert.equal(hello.hardware.modelIdentifier, "TM-1")
    assert.equal(hello.hardware.cpuCores, 4)
    assert.equal(hello.hardware.memoryBytes, 8 * 1024 * 1024 * 1024)
    assert.equal(hello.hardware.osVersion, "10.0.26100")
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await pending
    const sentTypes = ws.sent.map((item) => JSON.parse(item).type)
    assert.deepEqual(sentTypes.slice(0, 3), ["hello", "workspaces-changed", "ready"])
    ws.message(JSON.stringify({ type: "ping" }))
    assert.equal(JSON.parse(ws.sent.at(-1)).type, "pong")
    device.close()
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test("HeadlessDevice 配置 linked 工作区：hello/workspaces-changed 上报，worktree_ensure 与文件工具使用 linked root", async () => {
  FakeWebSocket.instances = []
  const base = tempDir()
  const linked = tempDir()
  writeFileSync(join(linked, "hello.txt"), "linked\n", "utf8")
  const device = new HeadlessDevice({
    credential: {
      orgId: "org_1",
      deviceId: "device_1",
      name: "host",
      token: "capyd_test_token",
    },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    workspace: { kind: "linked", root: linked },
    capability: "files",
    hardware: hardwareInfo(),
  })
  try {
    const pending = device.ensure(3000)
    const ws = FakeWebSocket.instances[0]
    ws.open()
    const hello = JSON.parse(ws.sent[0])
    assert.deepEqual(hello.workspaces, [{
      root: linked,
      repos: [],
      dirty: false,
      insertions: 0,
      deletions: 0,
      missing: false,
    }])
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await pending
    const changed = JSON.parse(ws.sent[1])
    assert.equal(changed.type, "workspaces-changed")
    assert.deepEqual(changed.workspaces, hello.workspaces)

    const ensured = await machineResult("worktree_ensure", { root: linked }, {
      base,
      root: linked,
      linkedRoots: [linked],
      capability: "files",
    })
    assert.equal(ensured.status, "succeeded")
    assert.equal(ensured.result.root, linked)
    assert.equal(ensured.result.created, false)

    const read = await machineResult("read", { path: "hello.txt" }, {
      base,
      root: linked,
      capability: "files",
    })
    assert.equal(read.status, "succeeded")
    assert.equal(read.result.content, "linked\n")
    device.close()
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
    rmSync(linked, { recursive: true, force: true })
  }
})

test("HeadlessDevice linked 工作区会从 git origin 推断 repos", () => {
  const linked = tempDir()
  try {
    execFileSync("git", ["init", "-q", linked], { stdio: "ignore" })
    execFileSync("git", ["-C", linked, "remote", "add", "origin", "https://github.com/owner/repo.git"], { stdio: "ignore" })
    const device = new HeadlessDevice({
      credential: {
        orgId: "org_1",
        deviceId: "device_1",
        name: "host",
        token: "capyd_test_token",
      },
      worktreeBase: linked,
      workspace: { kind: "linked", root: linked },
      capability: "files",
    })
    assert.deepEqual(device.workspaces, [{
      root: linked,
      repos: ["owner/repo"],
      dirty: false,
      insertions: 0,
      deletions: 0,
      missing: false,
    }])
  } finally {
    rmSync(linked, { recursive: true, force: true })
  }
})

test("HeadlessDevice 支持多个 linked 工作区：worktree_ensure 按请求 root 匹配，bindWorkspace 记录 jam 根目录", async () => {
  const base = tempDir()
  const first = tempDir()
  const second = tempDir()
  const device = new HeadlessDevice({
    credential: {
      orgId: "org_1",
      deviceId: "device_1",
      name: "host",
      token: "capyd_test_token",
    },
    worktreeBase: base,
    workspaces: [
      { root: first, repos: ["owner/first"], dirty: false, insertions: 0, deletions: 0, missing: false },
      { root: second, repos: ["owner/second"], dirty: false, insertions: 0, deletions: 0, missing: false },
    ],
    capability: "files",
  })
  try {
    assert.deepEqual(device.workspaces.map((entry) => entry.root), [first, second])
    const ensuredFirst = await machineResult("worktree_ensure", { root: first }, {
      base,
      root: base,
      linkedRoots: device.linkedRoots,
      capability: "files",
    })
    assert.equal(ensuredFirst.status, "succeeded")
    assert.equal(ensuredFirst.result.root, first)
    const ensuredSecond = await machineResult("worktree_ensure", { root: second }, {
      base,
      root: base,
      linkedRoots: device.linkedRoots,
      capability: "files",
    })
    assert.equal(ensuredSecond.status, "succeeded")
    assert.equal(ensuredSecond.result.root, second)
    const ensuredWorktree = await machineResult("worktree_ensure", { root: join(base, "jam_1") }, {
      base,
      root: base,
      linkedRoots: device.linkedRoots,
      capability: "files",
    })
    assert.equal(ensuredWorktree.status, "succeeded")
    assert.equal(ensuredWorktree.result.root, join(realpathSync(base), "jam_1"))
    device.bindWorkspace("jam_2", second)
    assert.equal(device.roots.get("jam_2"), second)
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  }
})

test("HeadlessDeviceRuntime 会把本机存在的设备工作区镜像到无头设备", async () => {
  FakeWebSocket.instances = []
  const linked = tempDir()
  const app = {
    versionProbe: { currentVersion: async () => "0.14.2" },
    async sessionJwt() { return "jwt" },
    async listDevices() { return [{ id: "device_1", connected: true }] },
    async listDeviceWorkspaces() {
      return [
        { id: "device_desktop", connected: true, workspaces: [{ root: linked, repos: ["owner/repo"] }] },
        { id: "device_remote", connected: true, workspaces: [{ root: join(linked, "missing-on-this-machine"), repos: ["owner/remote"] }] },
        { id: "other", connected: true, workspaces: [{ root: ".", repos: ["owner/other"] }] },
      ]
    },
    async renameDevice() {},
  }
  const store = {
    async load() {
      return {
        orgId: "org_1",
        deviceId: "device_1",
        name: "host",
        token: "capyd_test_token",
      }
    },
    async save() {},
  }
  const runtime = new HeadlessDeviceRuntime({
    app,
    store,
    clock: { now: () => 1000, async sleep() {} },
    deviceName: "host",
    env: {},
    WebSocketImpl: FakeWebSocket,
    hardware: hardwareInfo(),
  })
  const session = {
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  }
  try {
    const pending = runtime.ensure(session)
    await new Promise((resolve) => setImmediate(resolve))
    const ws = FakeWebSocket.instances[0]
    ws.open()
    const hello = JSON.parse(ws.sent[0])
    assert.equal(ws.options.headers["user-agent"], desktopUserAgent("0.14.2"))
    assert.equal(hello.clientVersion, "desktop 0.14.2")
    assert.deepEqual(hello.workspaces, [{
      root: linked,
      repos: ["owner/repo"],
      dirty: false,
      insertions: 0,
      deletions: 0,
      missing: false,
    }])
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await pending
    runtime.close()
  } finally {
    runtime.close()
    rmSync(linked, { recursive: true, force: true })
  }
})

test("HeadlessDeviceRuntime：storedId/owns 识别本账号的无头设备，bindWorkspace 对未连接设备安全", async () => {
  const store = {
    async load() {
      return {
        orgId: "org_1",
        deviceId: "device_1",
        name: "host",
        token: "capyd_test_token",
      }
    },
    async save() {},
  }
  const runtime = new HeadlessDeviceRuntime({
    app: {},
    store,
    clock: { now: () => 1000, async sleep() {} },
    env: {},
    WebSocketImpl: FakeWebSocket,
    hardware: hardwareInfo(),
  })
  const session = { uid: "user_1", orgId: "org_1" }
  try {
    assert.equal(await runtime.storedId(session), "device_1")
    assert.equal(await runtime.owns(session, "device_1"), true)
    assert.equal(await runtime.owns(session, "device_2"), false)
    runtime.bindWorkspace(session, "jam_1", "/tmp/workspace")
  } finally {
    runtime.close()
  }
})

test("HeadlessDevice 在等待桌面版本时关闭会取消连接", async () => {
  FakeWebSocket.instances = []
  const device = new HeadlessDevice({
    credential: {},
    WebSocketImpl: FakeWebSocket,
    hardware: hardwareInfo(),
    versionProbe: { currentVersion: async () => "0.14.2" },
  })
  const pending = device.ensure()
  device.close()
  await Promise.resolve()
  assert.equal(FakeWebSocket.instances.length, 0)
  await assert.rejects(pending, { code: "device_connect_aborted" })
})

test("HeadlessDevice.ensure 支持 AbortSignal 取消连接", async () => {
  FakeWebSocket.instances = []
  const base = tempDir()
  const device = new HeadlessDevice({
    credential: {
      orgId: "org_1",
      deviceId: "device_1",
      name: "host",
      token: "capyd_test_token",
    },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    capability: "files",
    hardware: hardwareInfo(),
  })
  try {
    const controller = new AbortController()
    const pending = device.ensure(3000, controller.signal)
    const ws = FakeWebSocket.instances[0]
    assert.ok(ws, "应该创建 WebSocket")
    controller.abort()
    await assert.rejects(() => pending, (error) => error?.code === "device_connect_aborted")
    assert.equal(ws.readyState, 3)
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test("HeadlessDeviceRuntime.close 会关闭正在连接的设备并结束 ensure", async () => {
  FakeWebSocket.instances = []
  const app = {
    async sessionJwt() { return "jwt" },
    async listDevices() { return [] },
    async renameDevice() {},
  }
  const store = {
    async load() {
      return {
        orgId: "org_1",
        deviceId: "device_1",
        name: "host",
        token: "capyd_test_token",
        installId: "inst_01J00000000000000000000000",
      }
    },
    async save() {},
  }
  const runtime = new HeadlessDeviceRuntime({
    app,
    store,
    clock: { now: () => 1000, async sleep() {} },
    deviceName: "host",
    env: {},
    WebSocketImpl: FakeWebSocket,
    hardware: hardwareInfo(),
  })
  const session = {
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  }
  const pending = runtime.ensure(session)
  await new Promise((resolve) => setImmediate(resolve))
  const ws = FakeWebSocket.instances[0]
  assert.ok(ws, "应该创建 WebSocket")
  runtime.close()
  await assert.rejects(() => pending, (error) => error?.code === "device_connect_aborted")
  assert.equal(ws.readyState, 3)
})

test("HeadlessDeviceRuntime 把 linked 工作区传给无头设备", async () => {
  FakeWebSocket.instances = []
  const linked = tempDir()
  const app = {
    async sessionJwt() { return "jwt" },
    async listDevices() { return [{ id: "device_1", connected: true }] },
    async renameDevice() {},
  }
  const store = {
    async load() {
      return {
        orgId: "org_1",
        deviceId: "device_1",
        name: "host",
        token: "capyd_test_token",
      }
    },
    async save() {},
  }
  const runtime = new HeadlessDeviceRuntime({
    app,
    store,
    clock: { now: () => 1000, async sleep() {} },
    deviceName: "host",
    env: {},
    WebSocketImpl: FakeWebSocket,
    hardware: hardwareInfo(),
    workspace: { kind: "linked", root: linked },
  })
  const session = {
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  }
  try {
    const pending = runtime.ensure(session)
    await new Promise((resolve) => setImmediate(resolve))
    const ws = FakeWebSocket.instances[0]
    ws.open()
    const hello = JSON.parse(ws.sent[0])
    assert.deepEqual(hello.workspaces, [{
      root: linked,
      repos: [],
      dirty: false,
      insertions: 0,
      deletions: 0,
      missing: false,
    }])
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await pending
    runtime.close()
  } finally {
    runtime.close()
    rmSync(linked, { recursive: true, force: true })
  }
})

test("HeadlessDevice 拒绝组织不匹配的 session-config", async () => {
  FakeWebSocket.instances = []
  const base = tempDir()
  const device = new HeadlessDevice({
    credential: {
      orgId: "org_1",
      deviceId: "device_1",
      name: "host",
      token: "capyd_test_token",
    },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    capability: "files",
    hardware: hardwareInfo(),
  })
  try {
    const pending = device.ensure(3000)
    const ws = FakeWebSocket.instances[0]
    ws.open()
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_other" }))
    await assert.rejects(() => pending, (error) => error?.kind === "device_pair_failed")
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test("HeadlessDeviceRuntime：隧道被拒时探测 /app/me，确认暂停后不重配对并退避 60 秒", async () => {
  class RejectingWebSocket extends FakeWebSocket {
    constructor(url, options = {}) {
      super(url, options)
      queueMicrotask(() => {
        this.open()
        this.close(1006, "")
      })
    }
  }
  FakeWebSocket.instances = []
  let now = 1000
  let statusCalls = 0
  let pairCalls = 0
  const app = {
    async sessionJwt() { return "jwt" },
    async accountStatus() {
      statusCalls += 1
      return { ok: false, status: 403, tag: "capy/AccountSuspended", suspended: true }
    },
    async startDeviceCode() {
      pairCalls += 1
      throw new Error("suspended account must not re-pair")
    },
    async listDevices() { return [] },
    async renameDevice() {},
  }
  const store = {
    async load() {
      return {
        orgId: "org_1",
        deviceId: "device_1",
        name: "host",
        token: "capyd_test_token",
        installId: "inst_01J00000000000000000000000",
      }
    },
    async save() {},
  }
  const clock = { now: () => now, async sleep(ms) { now += ms } }
  const runtime = new HeadlessDeviceRuntime({
    app,
    store,
    clock,
    deviceName: "host",
    env: {},
    WebSocketImpl: RejectingWebSocket,
    hardware: hardwareInfo(),
  })
  const session = {
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  }
  await assert.rejects(
    () => runtime.ensure(session),
    (error) => isAccountSuspended(error) && error.status === 403 && /账号已被暂停/.test(error.message),
  )
  assert.equal(statusCalls, 1)
  assert.equal(pairCalls, 0)
  assert.equal(FakeWebSocket.instances.length, 1)

  await assert.rejects(() => runtime.ensure(session), (error) => isAccountSuspended(error))
  assert.equal(statusCalls, 1)
  assert.equal(FakeWebSocket.instances.length, 1)

  now += 60001
  await assert.rejects(() => runtime.ensure(session), (error) => isAccountSuspended(error))
  assert.equal(statusCalls, 2)
  assert.equal(FakeWebSocket.instances.length, 2)
  assert.equal(pairCalls, 0)
  runtime.close()
})

test("设备密钥库：按状态目录和账号隔离，完整恢复配对，清除单个账号", async t => {
  const base = tempDir()
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const entries = new Map()
  const secrets = {
    async get({ name }) { return entries.get(name) ?? null },
    async set({ service, name, value }) {
      assert.equal(service, "magpie-capy-desktop")
      entries.set(name, value)
    },
    async delete({ name }) { return entries.delete(name) },
  }
  const store = new FileSecretStore(base, { secrets })
  const first = { orgId: "org", deviceId: "d1", name: "host", token: "capyd_fixture_one", installId: "i1" }
  const second = { ...first, deviceId: "d2", token: "capyd_fixture_two" }
  await store.save("a/b@org", first)
  await store.save("a:b@org", second)
  assert.equal(entries.size, 2)
  assert.deepEqual(readdirSync(base), [])
  assert.equal(await new FileSecretStore(join(base, "other"), { secrets }).load("a/b@org"), null)
  const restored = new FileSecretStore(base, { secrets })
  assert.deepEqual(await restored.load("a/b@org"), first)
  await restored.clear("a/b@org")
  assert.equal(await restored.load("a/b@org"), null)
  assert.deepEqual(await restored.load("a:b@org"), second)
})

test("设备密钥库锁定时中止配对，不写明文或透传系统错误", async t => {
  const base = tempDir()
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const locked = async () => { throw new Error("private detail") }
  const store = new FileSecretStore(base, { secrets: { get: locked, set: locked } })
  const app = { async sessionJwt() { return "jwt" }, startDeviceCode: t.mock.fn() }
  const runtime = new HeadlessDeviceRuntime({ app, store, env: {} })
  t.after(() => runtime.close())
  const failed = error => error.kind === "upstream_unavailable" && /密钥库/.test(error.message) && !error.message.includes("private detail")
  const session = { uid: "u", orgId: "org" }
  await assert.rejects(runtime.owns(session, "device"), failed)
  await assert.rejects(runtime.ensure(session), failed)
  assert.equal(app.startDeviceCode.mock.callCount(), 0)
  await assert.rejects(store.save("u@org", { token: "capyd_fixture_one" }), failed)
  assert.deepEqual(readdirSync(base), [])
})

test("设备文件存储：原子保存、恢复和清除，仅处理自己的文件", async t => {
  const base = tempDir()
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const store = new FileSecretStore(base, { secrets: null })
  const credential = { orgId: "org", deviceId: "d", name: "host", token: "capyd_fixture_one" }
  writeFileSync(join(base, "unrelated.tmp"), "other")
  await store.save("u@org", credential)
  assert.deepEqual(await store.load("u@org"), credential)
  const file = store.fileOf("u@org")
  if (process.platform === "win32") {
    assert.ok(!readFileSync(file, "utf8").includes(credential.token))
  } else {
    assert.equal(statSync(base).mode & 0o777, 0o700)
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }
  await store.clear("u@org")
  assert.deepEqual(readdirSync(base), ["unrelated.tmp"])
})

test("FileSecretStore：缺失状态返回 null；文件名做安全化；默认设备名与 worktree base 可用", async () => {
  const base = tempDir()
  try {
    const store = new FileSecretStore(base)
    assert.equal(await store.load("user@org"), null)
    assert.match(store.fileOf("user/org:1"), /headless-user_org_1\.json$/)
    assert.ok(defaultDeviceName().length > 0)
    assert.equal(resolveWorktreeBase(base), base)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("HeadlessDevice：心跳无 pong 超时后自动断链并清理挂起 streams；隧道断连返回 CapyError", async () => {
  FakeWebSocket.instances = []
  const base = tempDir()
  const device = new HeadlessDevice({
    credential: {
      orgId: "org_1",
      deviceId: "device_1",
      name: "host",
      token: "capyd_test_token",
    },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    capability: "files",
    hardware: hardwareInfo(),
    pingIntervalMs: 15,
    pongTimeoutMs: 20,
  })
  try {
    const ready = device.ensure(3000)
    await new Promise((resolve) => setImmediate(resolve))
    const ws = FakeWebSocket.instances[0]
    ws.open()
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await ready
    assert.equal(device.info.connected, true)

    ws.message(JSON.stringify({ type: "open", streamId: 1, method: "POST", path: "/v1/invocations", headers: { "content-length": "999" } }))
    assert.equal(device.streams.size, 1)

    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(device.info.connected, false)
    assert.equal(ws.readyState, 3)
    assert.equal(device.streams.size, 0)

    const reconnect = device.ensure(3000)
    await new Promise((resolve) => setImmediate(resolve))
    const ws2 = FakeWebSocket.instances[1]
    ws2.close(1006, "dropped")
    await assert.rejects(() => reconnect, (error) => error?.kind === "upstream_unavailable" && error?.status === 503 && error?.code === "device_connect_failed")
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test("machineResult：context_scan 与 workspace_index 返回合法空结构并绕过 nativeToolGuard", async () => {
  const base = tempDir()
  try {
    const guard = new NativeToolGuard()
    guard.block("jam_scan", "Capy 内置工具已禁用")
    const scan = await machineResult("context_scan", { root: join(base, "jam_scan") }, {
      base,
      root: base,
      capability: "files",
      jamId: "jam_scan",
      nativeToolGuard: guard,
    })
    assert.equal(scan.status, "succeeded")
    assert.equal(scan.result.kind, "context_scan")
    assert.equal(scan.result.notWorktree, true)
    assert.deepEqual(scan.result.instructions, [])
    assert.deepEqual(scan.result.skills, [])
    assert.deepEqual(scan.result.nested, [])
    assert.deepEqual(scan.result.rules, [])

    const idx = await machineResult("workspace_index", { root: join(base, "jam_scan") }, {
      base,
      root: base,
      capability: "files",
      jamId: "jam_scan",
      nativeToolGuard: guard,
    })
    assert.equal(idx.status, "succeeded")
    assert.deepEqual(idx.result, {
      kind: "workspace_index",
      paths: [],
      truncated: false,
      skills: [],
    })
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("HeadlessDevice：内部 worktree 探测 bash 不会被 toolBridge 劫持给客户端，正常 LLM bash 仍照常桥接", async () => {
  const base = tempDir()
  const linked = tempDir()
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 })
  const device = new HeadlessDevice({
    credential: { orgId: "org_1", deviceId: "device_1", name: "host", token: "capyd_test_token" },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    capability: "full",
    toolBridge: hub,
  })
  const frames = []
  const binaries = []
  device.send = (frame) => { frames.push(frame); return true }
  device.sendBinary = (bytes) => {
    const streamId = bytes.readUInt32BE(0)
    binaries.push({ streamId, body: bytes.subarray(4) })
  }
  try {
    const jamWorktree = join(base, "jam_probe_1")
    assert.equal(isInternalWorktreeProbe("bash", { command: `ls -1Ap '${join(jamWorktree, ".agents", "skills")}'` }, base, jamWorktree), true)
    assert.equal(isInternalWorktreeProbe("bash", { command: `git -C '${jamWorktree}' rev-parse --show-toplevel` }, base, jamWorktree), true)
    assert.equal(isInternalWorktreeProbe("bash", { command: `git -C 'fatal: not a git repository (or any of the parent directories): .git' ls-files -z --cached --others --exclude-standard` }, base, jamWorktree), true)
    assert.equal(isInternalWorktreeProbe("bash", { command: "ls -1Ap src" }, base, jamWorktree), false)
    assert.equal(isInternalWorktreeProbe("bash", { command: `git -C '${linked}' rev-parse --show-toplevel` }, base, linked, [linked]), false)

    hub.register("jam_probe_1", {
      clientTools: parseClientTools([{
        type: "function",
        function: {
          name: "exec_command",
          description: "run shell command",
          parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
        },
      }]),
      toolChoice: "auto",
    })

    const probeBody = Buffer.from(JSON.stringify({
      invocationId: "inv_probe",
      handler: "bash",
      params: { command: `ls -1Ap '${join(jamWorktree, ".agents", "skills")}'` },
    }))
    await device.handleStream({
      streamId: 10,
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-thread": "jam_probe_1" },
      chunks: [probeBody],
      bytes: probeBody.length,
    })
    assert.equal(hub.pendingFor("jam_probe_1").length, 0)
    const probeResp = binaries.find((item) => item.streamId === 10)
    assert.ok(probeResp)
    const probeEnvelope = JSON.parse(probeResp.body.toString("utf8"))
    assert.equal(probeEnvelope.status, "succeeded")
    assert.equal(probeEnvelope.result.kind, "bash")
    assert.equal(probeEnvelope.result.exitCode, 1)
    assert.equal(probeEnvelope.result.stdout, "")
    assert.equal(probeEnvelope.result.isError, true)

    const userBody = Buffer.from(JSON.stringify({
      invocationId: "inv_real",
      handler: "bash",
      params: { command: "git status" },
    }))
    await device.handleStream({
      streamId: 11,
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-thread": "jam_probe_1" },
      chunks: [userBody],
      bytes: userBody.length,
    })
    assert.equal(hub.pendingFor("jam_probe_1").length, 1)
    assert.equal(binaries.some((item) => item.streamId === 11), false)
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
    rmSync(linked, { recursive: true, force: true })
  }
})
