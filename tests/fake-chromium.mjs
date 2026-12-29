import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"

// 只替代子进程，保留真实的管道读写、命令关联和页面生命周期。
export function fakeChromium(t, onPage) {
  const previous = process.env.MAGPIE_CAPY_BROWSER
  process.env.MAGPIE_CAPY_BROWSER = process.execPath
  t?.after(() => {
    if (previous === undefined) delete process.env.MAGPIE_CAPY_BROWSER
    else process.env.MAGPIE_CAPY_BROWSER = previous
  })
  const launches = []
  const commands = []
  const pages = []
  let contexts = 0
  function spawnImpl(cmd, args, options) {
    const child = new EventEmitter()
    const input = new PassThrough()
    const output = new PassThrough()
    child.stdio = [null, null, null, input, output]
    child.unref = () => {}
    child.kill = () => {
      child.emit("exit", 0)
      child.emit("close", 0)
    }
    launches.push({ cmd, args, options, child })
    input.on("data", (chunk) => {
      const { id, method, params } = JSON.parse(chunk.toString().replace(/\0$/u, ""))
      commands.push({ method, params })
      let result = {}
      if (method === "Target.createBrowserContext") result = { browserContextId: String(++contexts) }
      if (method === "Target.createTarget") {
        pages.push(params)
        onPage?.(params.url)
        result = { targetId: String(pages.length) }
      }
      queueMicrotask(() => {
        const reply = JSON.stringify({ id, result })
        output.write(reply.slice(0, 4))
        output.write(reply.slice(4) + "\0")
        if (method === "Browser.close") child.kill()
      })
    })
    return child
  }
  return { spawnImpl, launches, commands, pages }
}
