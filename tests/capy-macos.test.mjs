import assert from "node:assert/strict"
import test from "node:test"

test("模拟 macOS ARM64：登录入口、设备注册、桌面请求头和钥匙串选择", async t => {
  // node --test 按文件隔离进程。平台常量在首次导入时确定。
  for (const [key, value] of Object.entries({ platform: "darwin", arch: "arm64" })) {
    const original = Object.getOwnPropertyDescriptor(process, key)
    t.after(() => Object.defineProperty(process, key, original))
    Object.defineProperty(process, key, { value })
  }
  const { CapyAuthPlugin } = await import("../index.mjs")
  const { CapyAppClient } = await import("../src/capy/adapters/capy/app-client.mjs")
  const { FileSecretStore } = await import("../src/capy/adapters/capy/device-tunnel.mjs")
  const plugin = await CapyAuthPlugin({}, { prewarmDevice: false })
  assert.deepEqual(plugin.auth.methods.map(method => method.label.split("（")[0]), ["浏览器登录", "粘贴 Cookie 登录"])

  const fetchImpl = t.mock.fn(() => Response.json({ userCode: "test", deviceCode: "device" }))
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => "0.14.2" })
  await app.startDeviceCode("test", { hostname: "desktop" })
  const { body, headers } = fetchImpl.mock.calls[0].arguments[1]
  const device = JSON.parse(body)
  assert.equal(device.os, "darwin")
  assert.equal(device.arch, "arm64")
  assert.equal(headers["sec-ch-ua-platform"], '"macOS"')
  assert.ok(headers["user-agent"].startsWith("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "))

  globalThis.Bun = { secrets: {} }
  t.after(() => { delete globalThis.Bun })
  assert.equal(new FileSecretStore().secrets, globalThis.Bun.secrets)
})
