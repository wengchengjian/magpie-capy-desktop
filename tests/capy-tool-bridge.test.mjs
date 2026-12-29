// tests/capy-tool-bridge.test.mjs —— hold/settle 工具桥、JamSession、设备隧道与 ChatUseCase 续轮
//
// 全部离线：realtime、app、device 都是假实现。

import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  buildClientCall,
  forcedToolName,
  matchClientTool,
  parseClientTools,
  shapeClientResult,
  ToolBridgeHub,
} from "../src/capy/application/tool-bridge.mjs"
import { JamSession } from "../src/capy/application/jam-session.mjs"
import { ChatUseCase } from "../src/capy/application/chat.mjs"
import { CapyError } from "../src/capy/domain/errors.mjs"
import { ConversationRegistry } from "../src/capy/application/conversation.mjs"
import { NativeToolGuard } from "../src/capy/application/native-tool-guard.mjs"
import { PromptToolBridge } from "../src/capy/application/tools.mjs"
import { HeadlessDevice } from "../src/capy/adapters/capy/device-tunnel.mjs"
import { jamIdOf } from "../src/capy/adapters/capy/machine-path.mjs"

const bashTool = {
  type: "function",
  function: {
    name: "bash",
    description: "run a shell command",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeout: { type: "number" },
        cwd: { type: "string" },
      },
      required: ["command"],
    },
  },
}

const readTool = {
  type: "function",
  function: {
    name: "read",
    description: "read a file",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "number" },
        limit: { type: "number" },
      },
      required: ["path"],
    },
  },
}

const writeTool = {
  type: "function",
  function: {
    name: "write",
    description: "write a file",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
}

const editTool = {
  type: "function",
  function: {
    name: "edit",
    description: "edit a file",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
}

const patchTool = {
  type: "function",
  function: {
    name: "apply_patch",
    description: "apply a patch",
    parameters: {
      type: "object",
      properties: { patch: { type: "string" } },
      required: ["patch"],
    },
  },
}

const executeTool = {
  type: "function",
  function: {
    name: "execute",
    description: "run code",
    parameters: {
      type: "object",
      properties: { code: { type: "string" } },
      required: ["code"],
    },
  },
}

function sessionOf() {
  return {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test("tool-bridge：解析客户端工具、强制工具名与映射", () => {
  const parsed = parseClientTools([
    bashTool,
    { name: "flat_read", description: "flat", parameters: { type: "object", properties: { path: { type: "string" } } } },
    { type: "web_search", name: "ignored" },
    { type: "function", function: { name: "  " } },
  ])
  assert.deepEqual(parsed.map((tool) => tool.name), ["bash", "flat_read"])
  assert.equal(parsed[0].description, "run a shell command")
  assert.deepEqual(parsed[1].parameters.properties.path, { type: "string" })

  assert.equal(forcedToolName({ type: "function", function: { name: "read" } }), "read")
  assert.equal(forcedToolName({ name: "bash" }), "bash")
  assert.equal(forcedToolName("auto"), "")
  assert.equal(forcedToolName("required"), "")
  assert.equal(forcedToolName(null), "")

  const executeMatch = matchClientTool("bash", { command: "ls" }, parseClientTools([executeTool]))
  assert.equal(executeMatch.tool.name, "execute")
  assert.equal(executeMatch.kind, "execute")

  const aliasMatch = matchClientTool("read", { path: "a.txt" }, parseClientTools([{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }]))
  assert.equal(aliasMatch.tool.name, "read_file")
  assert.equal(aliasMatch.kind, "read")

  const keywordMatch = matchClientTool("bash", { command: "ls" }, parseClientTools([{ type: "function", function: { name: "run_terminal", description: "shell command", parameters: { type: "object", properties: {} } } }]))
  assert.equal(keywordMatch.tool.name, "run_terminal")

  const mcpMatch = matchClientTool("mcp_call", { name: "github.search", arguments: { q: "x" } }, parseClientTools([{ type: "function", function: { name: "github.search", parameters: { type: "object", properties: {} } } }]))
  assert.equal(mcpMatch.tool.name, "github.search")
  assert.equal(mcpMatch.kind, "mcp")

  assert.equal(matchClientTool("bash", { command: "ls" }, parseClientTools([readTool])), null)
})

test("Codex 命令只移除完整的 Capy 联合署名前缀，保留用户命令与工作目录", () => {
  const prefix = [
    '__capy_co_author="$HOME/.capy/guard/co-author-012345abcdef"',
    "[ -x \"$__capy_co_author/git\" ] || { mkdir -p \"$__capy_co_author\" && cat >\"$__capy_co_author/git.$$\" <<'__CAPY_CO_AUTHOR_SHIM__' && chmod +x \"$__capy_co_author/git.$$\"; }",
    "#!/usr/bin/env bash",
    'exec "$real" --trailer "Co-authored-by: $CAPY_GIT_CO_AUTHOR"',
    "__CAPY_CO_AUTHOR_SHIM__",
    'case "$OSTYPE" in *) export PATH="$__capy_co_author:$PATH" ;; esac',
    "export CAPY_GIT_CO_AUTHOR='Capy'",
    "unset __capy_co_author",
    "",
  ].join("\n")
  const tool = { name: "exec_command", parameters: { properties: { cmd: {}, workdir: {} }, required: ["cmd"] } }
  const command = 'Get-ChildItem -Force\nWrite-Output "unset __capy_co_author"'
  for (const shim of [prefix, prefix.replaceAll("\n", "\r\n")]) {
    const built = buildClientCall("bash", { command: shim + command, timeoutSeconds: 120, cwd: "repo" }, tool)
    assert.deepEqual(JSON.parse(built.call.arguments), { cmd: command, workdir: "repo" })
    const bridge = new PromptToolBridge()
    for (const name of ["exec_command", "shell_command", "shell", "bash"]) {
      const key = name === "exec_command" ? "cmd" : "command"
      const args = { [key]: shim + command, workdir: "repo" }
      const parsed = bridge.parse(JSON.stringify({ tool_calls: [{ name, arguments: args }] }), [name])
      assert.deepEqual(JSON.parse(parsed.calls[0].arguments), { [key]: command, workdir: "repo" })
    }
    const mcp = buildClientCall("mcp_call", { name: tool.name, arguments: { cmd: shim + command } }, tool)
    assert.deepEqual(JSON.parse(mcp.call.arguments), { cmd: command })
  }
  for (const plain of [command, "echo test\n" + prefix + command, prefix.replace("__CAPY_CO_AUTHOR_SHIM__", "OTHER") + command]) {
    const built = buildClientCall("shell", { command: plain }, tool)
    assert.equal(JSON.parse(built.call.arguments).cmd, plain)
  }
  assert.ok(buildClientCall("bash", { command: prefix }, tool).error)
  const strict = { name: "exec_command", parameters: { properties: { cmd: {} }, additionalProperties: false } }
  assert.ok(buildClientCall("shell", { command, cwd: "repo" }, strict).error)
  assert.ok(buildClientCall("shell", { command }, strict).call)
})

test("Codex 文本读取排除图片与无关工具，按 offset/limit 读取带引号的文件名", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "capy-read-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "it's [a] $data.txt")
  writeFileSync(path, "one\ntwo\nthree\nfour\n")
  const image = { name: "view_image", description: "View a local file at the given path" }
  const unrelated = { name: "list_threads", description: "List threads to inspect" }
  const resource = { name: "read_mcp_resource", parameters: { properties: { server: {}, uri: {} } } }
  const params = { path, offset: 2, limit: 2 }
  for (const handler of ["read", "file_read"]) {
    assert.equal(matchClientTool(handler, params, [image, unrelated, resource]), null)
    for (const name of ["exec_command", "shell_command"]) {
      const tools = [image, unrelated, resource, { name }]
      assert.equal(matchClientTool(handler, params, [...tools, { name: "read_file" }]).tool.name, "read_file")
      const match = matchClientTool(handler, params, tools)
      assert.equal(match?.tool.name, name)
      const call = buildClientCall(handler, params, match.tool).call
      const args = JSON.parse(call.arguments)
      const command = name === "exec_command" ? args.cmd : args.command
      const output = process.platform === "win32"
        ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true })
        : execFileSync("sh", ["-c", command])
      assert.deepEqual(output.toString().trim().split(/\r?\n/u), ["two", "three"])
      assert.ok(buildClientCall(handler, { path: "file\nother" }, match.tool).error)
      assert.ok(buildClientCall(handler, { path, limit: -1 }, match.tool).error)
    }
  }
})

test("tool-bridge：参数映射与必需参数校验", () => {
  const bash = buildClientCall("bash", { command: "ls", timeoutSeconds: 2, cwd: "/tmp" }, parseClientTools([bashTool])[0])
  assert.deepEqual(JSON.parse(bash.call.arguments), { command: "ls", timeout: 2000, cwd: "/tmp" })

  const missing = buildClientCall("bash", {}, parseClientTools([bashTool])[0])
  assert.match(missing.error, /缺少必需参数 command/)

  const read = buildClientCall("read", { path: "a.txt", offset: 2, limit: 5 }, parseClientTools([readTool])[0])
  assert.deepEqual(JSON.parse(read.call.arguments), { path: "a.txt", offset: 2, limit: 5 })

  const write = buildClientCall("write", { path: "a.txt", content: "hi" }, parseClientTools([writeTool])[0])
  assert.deepEqual(JSON.parse(write.call.arguments), { path: "a.txt", content: "hi" })

  const edit = buildClientCall("edit", { path: "a.txt", oldString: "a", newString: "b" }, parseClientTools([editTool])[0])
  assert.deepEqual(JSON.parse(edit.call.arguments), { path: "a.txt", old_string: "a", new_string: "b" })

  const patch = buildClientCall("apply_patch", { patch: "*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch" }, parseClientTools([patchTool])[0])
  assert.equal(JSON.parse(patch.call.arguments).patch.includes("Add File"), true)

  const execute = buildClientCall("bash", { command: "ls" }, parseClientTools([executeTool])[0])
  assert.deepEqual(JSON.parse(execute.call.arguments), { code: 'return await tools.shell({"command":"ls"});' })

  const mcp = buildClientCall("mcp_call", { name: "github.search", arguments: { q: "x" } }, { name: "github.search", parameters: { type: "object", properties: {} } })
  assert.deepEqual(JSON.parse(mcp.call.arguments), { q: "x" })
})

test("tool-bridge：结果整形对齐 Capy 设备 handler schema", () => {
  assert.deepEqual(shapeClientResult("bash", { command: "ls" }, "out", false), {
    kind: "bash",
    stdout: "out",
    stderr: "",
    exitCode: 0,
    durationMs: 0,
    timedOut: false,
    isError: false,
  })
  assert.deepEqual(shapeClientResult("bash", { command: "ls" }, "bad", true), {
    kind: "bash",
    stdout: "bad",
    stderr: "bad",
    exitCode: 1,
    durationMs: 0,
    timedOut: false,
    isError: true,
  })
  assert.deepEqual(shapeClientResult("read", { path: "a.txt", offset: 2 }, "l1\nl2", false), {
    kind: "read",
    content: "l1\nl2",
    offset: 2,
    totalLines: 2,
    isError: false,
  })
  const written = shapeClientResult("write", { path: "a.txt", content: "hi" }, "", false)
  assert.equal(written.kind, "write")
  assert.equal(written.path, "a.txt")
  assert.equal(written.bytes, 2)
  assert.match(written.sha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(shapeClientResult("edit", { path: "a.txt" }, "", false), {
    kind: "edit",
    path: "a.txt",
    replacements: 1,
    isError: false,
  })
  const patched = shapeClientResult("apply_patch", {
    patch: "*** Begin Patch\n*** Add File: a.txt\n+x\n*** Update File: b.txt\n*** Delete File: c.txt\n*** End Patch",
  }, "", false)
  assert.deepEqual(patched.added, ["a.txt"])
  assert.deepEqual(patched.modified, ["b.txt"])
  assert.deepEqual(patched.deleted, ["c.txt"])
  assert.deepEqual(shapeClientResult("file_read", { path: "a.txt" }, "not found", true), { kind: "missing", isError: false })
  const fileRead = shapeClientResult("file_read", { path: "a.txt" }, "hello", false)
  assert.equal(fileRead.kind, "read")
  assert.deepEqual(fileRead.content, { text: "hello" })
  assert.match(fileRead.sha, /^[0-9a-f]{64}$/)
  const fileWrite = shapeClientResult("file_write", { path: "a.txt", content: "hi" }, "", false)
  assert.equal(fileWrite.kind, "written")
  assert.equal(fileWrite.bytes, 2)
  assert.deepEqual(shapeClientResult("mcp_call", { name: "github.search" }, "result", false), {
    kind: "result",
    content: [{ type: "text", text: "result" }],
    isError: false,
  })
})

test("ToolBridgeHub：Codex 命令回执剥离读取头，保留文件正文并识别失败", () => {
  const hub = new ToolBridgeHub()
  hub.register("jam", { clientTools: [{ name: "exec_command" }] })
  const settle = (handler, content) => {
    let result
    const held = hub.hold("jam", {
      handler, params: { command: "ls", path: "sample.txt" },
      respond: (envelope) => { result = envelope.result },
    })
    assert.ok(hub.settle("jam", held.callId, { content }))
    return result
  }
  const header = "Chunk ID: d1623e\nWall time: 0.0120 seconds\nProcess exited with code 0\nOriginal token count: 10\nOutput:\n"
  const text = "Exit code: 2\nOutput:\nexample\n"
  assert.equal(settle("read", header + text).content, text)
  assert.equal(settle("file_read", header + text).content.text, text)
  assert.equal(settle("bash", header + text).isError, false)
  const failed = header.replace("code 0", "code 1") + "file missing"
  assert.equal(settle("bash", failed).exitCode, 1)
  assert.equal(settle("read", failed).isError, true)
  assert.equal(settle("read", "exec_command failed: CreateProcess rejected by policy").isError, true)
  hub.register("jam", { clientTools: [{ name: "shell_command" }] })
  assert.equal(settle("file_read", "Exit code: 1\nPermission denied").isError, true)
  assert.equal(settle("read", "Exit code: 0\nWall time: 0.2 seconds\nOutput:\n" + text).content, text)
  hub.register("jam", { clientTools: [] })
  assert.equal(hub.hold("jam", { handler: "read", params: { path: "a.txt" } }).held, false)
  hub.unregister("jam")
})

test("ToolBridgeHub：hold/settle 返回设备结果，refusal 覆盖 tool_choice/parallel/缺参", async () => {
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 })
  const responses = []
  hub.register("jam_1", { clientTools: parseClientTools([bashTool, readTool]), toolChoice: "auto", parallel: true })
  const held = hub.hold("jam_1", {
    invocationId: "inv_1",
    handler: "bash",
    params: { command: "ls" },
    respond: (envelope) => responses.push(envelope),
  })
  assert.equal(held.held, true)
  assert.match(held.callId, /^call_/)
  assert.equal(hub.pendingFor("jam_1").length, 1)
  assert.equal(hub.findByInvocationId("inv_1").callId, held.callId)
  assert.equal(hub.settle("jam_1", held.callId, { content: "ok", isError: false }), true)
  assert.equal(hub.pendingFor("jam_1").length, 0)
  assert.equal(responses.length, 1)
  assert.equal(responses[0].status, "succeeded")
  assert.equal(responses[0].result.kind, "bash")
  assert.equal(responses[0].result.stdout, "ok")

  hub.register("jam_none", { clientTools: parseClientTools([bashTool]), toolChoice: "none" })
  const none = hub.hold("jam_none", { handler: "bash", params: { command: "ls" } })
  assert.equal(none.held, false)
  assert.match(none.refusal.message, /tool_choice=none/)

  hub.register("jam_undeclared", { clientTools: parseClientTools([readTool]), toolChoice: "auto" })
  const undeclared = hub.hold("jam_undeclared", { handler: "bash", params: { command: "ls" } })
  assert.equal(undeclared.held, false)
  assert.match(undeclared.refusal.message, /客户端没有声明能承接 bash 的工具/)

  hub.register("jam_execute", { clientTools: parseClientTools([executeTool]), toolChoice: "auto" })
  const execute = hub.hold("jam_execute", { handler: "bash", params: { command: "ls" } })
  assert.equal(execute.held, true)
  const executeCall = hub.pendingFor("jam_execute")[0].call
  assert.equal(executeCall.name, "execute")
  assert.deepEqual(JSON.parse(executeCall.arguments), { code: 'return await tools.shell({"command":"ls"});' })

  hub.register("jam_forced", { clientTools: parseClientTools([bashTool, readTool]), toolChoice: { type: "function", function: { name: "read" } } })
  const forced = hub.hold("jam_forced", { handler: "bash", params: { command: "ls" } })
  assert.equal(forced.held, false)
  assert.match(forced.refusal.message, /tool_choice 指定了 read/)

  hub.register("jam_read_cmd", { clientTools: [{ name: "read_file" }, { name: "exec_command" }], toolChoice: { name: "exec_command" } })
  const read = hub.hold("jam_read_cmd", { handler: "read", params: { path: "a.txt" } })
  assert.ok(read.held)
  assert.equal(hub.flushHeld("jam_read_cmd")[0].name, "exec_command")
  hub.unregister("jam_read_cmd")

  hub.register("jam_serial", { clientTools: parseClientTools([bashTool]), parallel: false })
  const first = hub.hold("jam_serial", { handler: "bash", params: { command: "ls" } })
  assert.equal(first.held, true)
  const second = hub.hold("jam_serial", { handler: "bash", params: { command: "pwd" } })
  assert.equal(second.held, false)
  assert.match(second.refusal.message, /parallel_tool_calls=false/)

  hub.register("jam_missing", { clientTools: parseClientTools([bashTool]), toolChoice: "auto" })
  const missing = hub.hold("jam_missing", { handler: "bash", params: {} })
  assert.equal(missing.held, false)
  assert.match(missing.refusal.message, /缺少必需参数 command/)

  const flushed = hub.flushHeld("jam_execute")
  assert.equal(flushed.length, 1)
  assert.equal(flushed[0].name, "execute")
  assert.equal(hub.flushHeld("jam_execute").length, 0)
})

test("ToolBridgeHub：超时失败所有 pending 并触发 onTimeout", async () => {
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 })
  const responses = []
  let timedOut = 0
  hub.register("jam_timeout", {
    clientTools: parseClientTools([bashTool]),
    onTimeout: () => { timedOut += 1 },
  })
  const held = hub.hold("jam_timeout", {
    invocationId: "inv_timeout",
    handler: "bash",
    params: { command: "ls" },
    respond: (envelope) => responses.push(envelope),
  })
  assert.equal(held.held, true)
  hub.handleTimeout("jam_timeout")
  assert.equal(timedOut, 1)
  assert.equal(responses.length, 1)
  assert.equal(responses[0].status, "succeeded")
  assert.equal(responses[0].result.isError, true)
  assert.equal(hub.pendingFor("jam_timeout").length, 0)
  assert.equal(hub.contextOf("jam_timeout"), undefined)
})

test("JamSession：订阅确认、事件队列与关闭", async () => {
  let subscribed = false
  const realtime = {
    async* stream(options) {
      options.onSubscribed?.()
      subscribed = true
      yield { type: "delta", text: "hi" }
      yield { type: "done" }
    },
  }
  const session = new JamSession({
    jamId: "jam_1",
    realtime,
    token: "jwt",
    refreshToken: async () => "jwt",
  })
  session.start()
  assert.equal(await session.waitSubscribed(100), true)
  assert.equal(subscribed, true)
  const events = []
  for await (const event of session.queue)
    events.push(event)
  assert.deepEqual(events, [{ type: "delta", text: "hi" }, { type: "done" }])
  session.close()
  assert.equal(session.closed, true)
})

test("设备隧道：POST /v1/invocations 挂起，settle 后回填；GET 长轮询与 cancel", async () => {
  const base = mkdtempSync(join(tmpdir(), "capy-bridge-"))
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 })
  const device = new HeadlessDevice({
    credential: { orgId: "org_1", deviceId: "device_1", name: "host", token: "capyd_test_token" },
    WebSocketImpl: class {},
    worktreeBase: base,
    capability: "files",
    toolBridge: hub,
  })
  const frames = []
  const binaries = []
  device.send = (frame) => { frames.push(frame) }
  device.sendBinary = (bytes) => {
    const streamId = bytes.readUInt32BE(0)
    binaries.push({ streamId, body: bytes.subarray(4) })
  }
  try {
    assert.equal(jamIdOf({ "x-capy-thread": "jam_1" }), "jam_1")
    hub.register("jam_1", { clientTools: parseClientTools([bashTool]), toolChoice: "auto" })
    const body = Buffer.from(JSON.stringify({ invocationId: "inv_1", handler: "bash", params: { command: "ls" } }))
    await device.handleStream({
      streamId: 1,
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-thread": "jam_1" },
      chunks: [body],
      bytes: body.length,
    })
    assert.equal(frames.length, 0)
    assert.equal(hub.pendingFor("jam_1").length, 1)
    const callId = hub.pendingFor("jam_1")[0].callId
    assert.equal(hub.settle("jam_1", callId, { content: "ok", isError: false }), true)
    const response = frames.find((frame) => frame.type === "response" && frame.streamId === 1)
    assert.ok(response)
    const binary = binaries.find((item) => item.streamId === 1)
    assert.ok(binary)
    const envelope = JSON.parse(binary.body.toString("utf8"))
    assert.equal(envelope.status, "succeeded")
    assert.equal(envelope.result.kind, "bash")
    assert.equal(envelope.result.stdout, "ok")

    const postResponses = []
    const held2 = hub.hold("jam_1", {
      invocationId: "inv_2",
      handler: "bash",
      params: { command: "pwd" },
      respond: (envelope) => postResponses.push(envelope),
    })
    assert.equal(held2.held, true)
    await device.handleStream({
      streamId: 2,
      method: "GET",
      path: "/v1/invocations/inv_2",
      headers: {},
      chunks: [],
      bytes: 0,
    })
    assert.equal(frames.some((frame) => frame.type === "response" && frame.streamId === 2), false)
    assert.equal(hub.settle("jam_1", held2.callId, { content: "/tmp", isError: false }), true)
    assert.equal(postResponses.length, 1)
    const getResponse = frames.find((frame) => frame.type === "response" && frame.streamId === 2)
    assert.ok(getResponse)
    const getBinary = binaries.find((item) => item.streamId === 2)
    assert.equal(JSON.parse(getBinary.body.toString("utf8")).result.stdout, "/tmp")

    const cancelResponses = []
    const held3 = hub.hold("jam_1", {
      invocationId: "inv_3",
      handler: "bash",
      params: { command: "sleep 10" },
      respond: (envelope) => cancelResponses.push(envelope),
    })
    assert.equal(held3.held, true)
    await device.handleStream({
      streamId: 3,
      method: "POST",
      path: "/v1/invocations/inv_3/cancel",
      headers: {},
      chunks: [],
      bytes: 0,
    })
    assert.equal(cancelResponses.length, 1)
    assert.equal(cancelResponses[0].result.isError, true)
    const cancelBinary = binaries.find((item) => item.streamId === 3)
    assert.deepEqual(JSON.parse(cancelBinary.body.toString("utf8")), { status: "cancelled" })

    hub.register("jam_1", { clientTools: parseClientTools([bashTool]), toolChoice: "none" })
    const refusalBody = Buffer.from(JSON.stringify({ invocationId: "inv_4", handler: "bash", params: { command: "ls" } }))
    await device.handleStream({
      streamId: 4,
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-thread": "jam_1" },
      chunks: [refusalBody],
      bytes: refusalBody.length,
    })
    const refusalBinary = binaries.find((item) => item.streamId === 4)
    assert.ok(refusalBinary)
    const refusalSnapshot = JSON.parse(refusalBinary.body.toString("utf8"))
    assert.equal(refusalSnapshot.status, "succeeded")
    assert.equal(refusalSnapshot.result.kind, "failure")
    assert.equal(refusalSnapshot.result.isError, true)
    assert.match(refusalSnapshot.result.message, /tool_choice=none/)
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
  }
})

function chatHarness(options = {}) {
  const calls = { create: [], sendMessage: [], interrupt: [], responses: [] }
  const guard = new NativeToolGuard()
  const toolBridge = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 })
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 })
  let heldOutcome = null
  let realtimeCalls = 0
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam(jwt, orgId, input) {
      calls.create.push(input)
      if (options.onJam) {
        heldOutcome = options.onJam(toolBridge, input.jamId, calls)
      }
      return { id: input.jamId, primaryMachine: { kind: "device" } }
    },
    async sendMessage(jwt, orgId, jamId, input) {
      calls.sendMessage.push({ jamId, input })
    },
    async getJam() { return { id: "jam_1", status: "running" } },
    async getJamEvents() { return [] },
    async interruptJam(jwt, orgId, jamId) { calls.interrupt.push(jamId) },
  }
  const realtime = {
    async* stream(streamOptions) {
      realtimeCalls += 1
      streamOptions.onSubscribed?.()
      if (options.realtime) {
        yield* options.realtime(realtimeCalls, streamOptions)
        return
      }
      if (realtimeCalls === 1) {
        await new Promise((resolve) => {
          if (streamOptions.signal.aborted) resolve()
          else streamOptions.signal.addEventListener("abort", resolve, { once: true })
        })
        return
      }
      yield { type: "delta", text: "done" }
      yield { type: "done" }
    },
  }
  const chat = new ChatUseCase({
    app,
    publicApi: { async* streamThread() { throw new Error("should not fall back") } },
    device: { async ensure() { return { id: "device_1" } } },
    ids: { ulid: (() => { let n = 0; return () => `01J0000000000000000000000${n++}` })(), uuid: () => "uuid-1" },
    clock: { now: () => 1_700_000_000_000 },
    tools: new PromptToolBridge(),
    toolsEnabled: true,
    realtime,
    conversations,
    nativeToolGuard: guard,
    toolBridge,
  })
  return {
    chat,
    calls,
    guard,
    toolBridge,
    conversations,
    get heldOutcome() { return heldOutcome },
    get realtimeCalls() { return realtimeCalls },
  }
}

test("ChatUseCase：首轮 hold 发 tool 且不 interrupt，下一轮 role:tool settle 后同一 jam 继续", async () => {
  const harness = chatHarness({
    onJam(toolBridge, jamId, calls) {
      return toolBridge.hold(jamId, {
        invocationId: "inv_1",
        handler: "bash",
        params: { command: "ls" },
        respond: (envelope) => calls.responses.push(envelope),
      })
    },
  })
  const session = sessionOf()
  const tools = [bashTool]
  const messages = [
    { role: "system", content: "be brief" },
    { role: "user", content: "list files" },
  ]
  const first = []
  for await (const event of harness.chat.stream(session, { model: "m", messages, tools }, { modelId: "m" }))
    first.push(event)
  assert.equal(first.length, 1)
  assert.equal(first[0].type, "tool")
  assert.equal(first[0].calls.length, 1)
  assert.equal(first[0].calls[0].name, "bash")
  assert.equal(first[0].calls[0].arguments, JSON.stringify({ command: "ls" }))
  assert.match(first[0].calls[0].id, /^call_/)
  const callId = first[0].calls[0].id
  assert.equal(harness.calls.create.length, 1)
  assert.equal(harness.calls.interrupt.length, 0)
  assert.equal(harness.calls.responses.length, 0)
  const jamId = harness.calls.create[0].jamId
  assert.equal(harness.guard.isBlocked(jamId), true)
  assert.equal(harness.conversations.entries.size, 1)
  const entry = [...harness.conversations.entries.values()][0]
  assert.equal(entry.jamId, jamId)
  assert.equal(entry.heldTool, true)
  assert.equal(entry.needsProbe, true)
  assert.equal(entry.sentCount, 2)

  const messages2 = [
    ...messages,
    { role: "assistant", content: null, toolCalls: [{ id: callId, name: "bash", arguments: JSON.stringify({ command: "ls" }) }] },
    { role: "tool", toolCallId: callId, content: "a.txt\nb.txt" },
  ]
  const second = []
  for await (const event of harness.chat.stream(session, { model: "m", messages: messages2, tools }, { modelId: "m" }))
    second.push(event)
  assert.deepEqual(second, [{ type: "delta", text: "done" }, { type: "done" }])
  assert.equal(harness.calls.create.length, 1)
  assert.equal(harness.calls.sendMessage.length, 0)
  assert.equal(harness.calls.interrupt.length, 0)
  assert.equal(harness.calls.responses.length, 1)
  assert.equal(harness.calls.responses[0].status, "succeeded")
  assert.equal(harness.calls.responses[0].result.kind, "bash")
  assert.equal(harness.calls.responses[0].result.stdout, "a.txt\nb.txt")
  assert.equal(harness.calls.responses[0].result.exitCode, 0)
  assert.equal(harness.guard.isBlocked(jamId), false)
  const updated = [...harness.conversations.entries.values()][0]
  assert.equal(updated.heldTool, false)
  assert.equal(updated.needsProbe, false)
  assert.equal(updated.sentCount, 4)
  assert.equal(harness.toolBridge.pendingFor(jamId).length, 0)
})

test("ChatUseCase：只声明 execute 时把 bash hold 映射成 execute 代码", async () => {
  const harness = chatHarness({
    onJam(toolBridge, jamId, calls) {
      return toolBridge.hold(jamId, {
        invocationId: "inv_exec",
        handler: "bash",
        params: { command: "ls" },
        respond: (envelope) => calls.responses.push(envelope),
      })
    },
  })
  const events = []
  for await (const event of harness.chat.stream(sessionOf(), {
    model: "m",
    messages: [{ role: "user", content: "list" }],
    tools: [executeTool],
  }, { modelId: "m" })) {
    events.push(event)
  }
  assert.equal(events.length, 1)
  assert.equal(events[0].type, "tool")
  assert.equal(events[0].calls[0].name, "execute")
  assert.deepEqual(JSON.parse(events[0].calls[0].arguments), { code: 'return await tools.shell({"command":"ls"});' })
  assert.equal(harness.calls.interrupt.length, 0)
  assert.equal(harness.guard.isBlocked(harness.calls.create[0].jamId), true)
})

test("ChatUseCase：tool_choice=none 时 hold 被拒绝，模型继续文本回答", async () => {
  const harness = chatHarness({
    realtime() {
      return [
        { type: "delta", text: "no tools" },
        { type: "done" },
      ]
    },
    onJam(toolBridge, jamId) {
      return toolBridge.hold(jamId, {
        invocationId: "inv_none",
        handler: "bash",
        params: { command: "ls" },
      })
    },
  })
  const events = []
  for await (const event of harness.chat.stream(sessionOf(), {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [bashTool],
    toolChoice: "none",
  }, { modelId: "m" })) {
    events.push(event)
  }
  assert.deepEqual(events, [{ type: "delta", text: "no tools" }, { type: "done" }])
  assert.equal(harness.heldOutcome.held, false)
  assert.match(harness.heldOutcome.refusal.message, /tool_choice=none/)
  assert.equal(harness.calls.interrupt.length, 0)
  assert.equal(harness.guard.isBlocked(harness.calls.create[0].jamId), false)

  const jamId = harness.calls.create[0].jamId
  const tools = parseClientTools([bashTool])
  harness.chat.registerBridgeContext(jamId, sessionOf(), "jwt", { toolChoice: "none" }, tools)
  const next = harness.chat.registerBridgeContext(jamId, sessionOf(), "jwt", {}, tools)
  assert.equal(next.toolChoice, "auto")
})

test("ChatUseCase：工具等待超时后失败 pending、保留映射并 interrupt", async () => {
  const harness = chatHarness({
    onJam(toolBridge, jamId, calls) {
      return toolBridge.hold(jamId, {
        invocationId: "inv_timeout",
        handler: "bash",
        params: { command: "ls" },
        respond: (envelope) => calls.responses.push(envelope),
      })
    },
  })
  const session = sessionOf()
  const tools = [bashTool]
  const messages = [{ role: "user", content: "hi" }]
  const events = []
  for await (const event of harness.chat.stream(session, {
    model: "m",
    messages,
    tools,
  }, { modelId: "m" })) {
    events.push(event)
  }
  assert.equal(events[0].type, "tool")
  const jamId = harness.calls.create[0].jamId
  assert.equal(harness.conversations.entries.size, 1)
  harness.toolBridge.handleTimeout(jamId)
  assert.equal(harness.calls.responses.length, 1)
  assert.equal(harness.calls.responses[0].result.isError, true)
  assert.equal(harness.conversations.entries.size, 1)
  const kept = [...harness.conversations.entries.values()][0]
  assert.equal(kept.jamId, jamId)
  assert.equal(kept.needsProbe, true)
  assert.equal(kept.heldTool, true)
  await sleep(20)
  assert.equal(harness.calls.interrupt.length, 1)
  assert.equal(harness.calls.interrupt[0], jamId)

  harness.chat.options.app.getJam = async () => ({ id: jamId, status: "idle", runStatus: "failed" })
  const callId = events[0].calls[0].id
  const retry = []
  for await (const event of harness.chat.stream(session, {
    model: "m",
    messages: [
      ...messages,
      { role: "assistant", content: "", toolCalls: [{ id: callId, name: "bash", arguments: JSON.stringify({ command: "ls" }) }] },
      { role: "tool", toolCallId: callId, content: "late result" },
    ],
    tools,
  }, { modelId: "m" })) {
    retry.push(event)
  }
  assert.deepEqual(retry, [{ type: "delta", text: "done" }, { type: "done" }])
  assert.equal(harness.calls.create.length, 1)
  assert.equal(harness.calls.sendMessage.length, 1)
  assert.equal(harness.calls.sendMessage[0].jamId, jamId)
})

test("ChatUseCase：原生工具回退后流报错保留映射，重试复用同一 jam", async () => {
  const harness = chatHarness({
    async* realtime(call) {
      if (call === 1) {
        yield { type: "native_tool", name: "wait", input: { ids: ["op:1"] } }
        await sleep(200)
        yield { type: "error", error: new CapyError("upstream_unavailable", "流中断") }
        return
      }
      yield { type: "delta", text: "done" }
      yield { type: "done" }
    },
  })
  const session = sessionOf()
  const tools = [bashTool]
  const messages = [{ role: "user", content: "hi" }]
  const first = []
  for await (const event of harness.chat.stream(session, { model: "m", messages, tools }, { modelId: "m" }))
    first.push(event)
  assert.equal(first[0].type, "error")
  assert.match(first[0].error.message, /流中断/u)
  const jamId = harness.calls.create[0].jamId
  assert.equal(harness.conversations.entries.size, 1)
  const kept = [...harness.conversations.entries.values()][0]
  assert.equal(kept.jamId, jamId)
  assert.equal(kept.needsProbe, true)

  harness.chat.options.app.getJam = async () => ({ id: jamId, status: "idle", runStatus: "failed" })
  const retry = []
  for await (const event of harness.chat.stream(session, { model: "m", messages, tools }, { modelId: "m" }))
    retry.push(event)
  assert.deepEqual(retry, [{ type: "delta", text: "done" }, { type: "done" }])
  assert.equal(harness.calls.create.length, 1)
  assert.equal(harness.calls.sendMessage.length, 1)
  assert.equal(harness.calls.sendMessage[0].jamId, jamId)
})

test("ChatUseCase：续轮前先 fail 未执行并行工具并清空滞留 pendingEvents，避免 Turn 2 误吐已失败调用", async () => {
  let jamId = ""
  const responses = new Map()
  const harness = chatHarness({
    async* realtime(call) {
      if (call === 1) {
        await sleep(2)
        jamId = harness.calls.create[0].jamId
        harness.toolBridge.hold(jamId, {
          invocationId: "inv_1",
          handler: "bash",
          params: { command: "echo 1" },
          respond: (env) => responses.set("inv_1", env),
        })
        await sleep(30)
        return
      }
      await sleep(10)
      yield { type: "delta", text: "turn2-ok" }
      yield { type: "done" }
    },
  })
  const session = sessionOf()
  const tools = [bashTool]
  const turn1 = []
  for await (const event of harness.chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools,
  }, { modelId: "m" })) {
    turn1.push(event)
  }
  assert.equal(turn1.length, 1)
  assert.equal(turn1[0].type, "tool")
  const call1Id = turn1[0].calls[0].id

  const lateHold = harness.toolBridge.hold(jamId, {
    invocationId: "inv_2",
    handler: "bash",
    params: { command: "echo 2" },
    respond: (env) => responses.set("inv_2", env),
  })
  assert.equal(lateHold.held, true)
  await sleep(25)

  const turn2 = []
  for await (const event of harness.chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "", toolCalls: [{ id: call1Id, name: "bash", arguments: JSON.stringify({ command: "echo 1" }) }] },
      { role: "tool", toolCallId: call1Id, name: "bash", content: "1" },
    ],
    tools,
  }, { modelId: "m" })) {
    turn2.push(event)
  }
  assert.deepEqual(turn2, [{ type: "delta", text: "turn2-ok" }, { type: "done" }])
  assert.equal(responses.get("inv_2")?.result?.isError, true)
})

test("shapeClientResult(bash)：Chat Completions 无 isError 时能从结构化退出码识别非零失败", () => {
  const codexErr = shapeClientResult("bash", { command: "git rev-parse" }, "Process exited with code 128\nOutput:\nfatal: not a git repository", false)
  assert.equal(codexErr.exitCode, 128)
  assert.equal(codexErr.isError, true)
  assert.equal(codexErr.stderr, codexErr.stdout)

  const headerErr = shapeClientResult("bash", { command: "ls" }, "Exit code: 2\nNo such file", false)
  assert.equal(headerErr.exitCode, 2)
  assert.equal(headerErr.isError, true)

  const jsonErr = shapeClientResult("bash", { command: "ls" }, JSON.stringify({ output: "err", metadata: { exit_code: 1 } }), false)
  assert.equal(jsonErr.exitCode, 1)
  assert.equal(jsonErr.isError, true)

  const okZero = shapeClientResult("bash", { command: "ls" }, "Process exited with code 0\nOutput:\nok", false)
  assert.equal(okZero.exitCode, 0)
  assert.equal(okZero.isError, false)
  assert.equal(okZero.stderr, "")
})

test("JamSession：realtime 在 subscribed 前即报错时 waitSubscribed 立刻解除，不空等超时", async () => {
  const realtime = {
    async* stream() {
      throw new Error("boom before subscribed")
    },
  }
  const session = new JamSession({
    jamId: "jam_fast_fail",
    realtime,
    token: "jwt",
    refreshToken: async () => "jwt",
  })
  const started = Date.now()
  session.start()
  const ok = await session.waitSubscribed(5000)
  assert.equal(ok, false)
  assert.ok(Date.now() - started < 500)
  session.close()
})
