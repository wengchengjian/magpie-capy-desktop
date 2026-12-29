#!/usr/bin/env node
// 本地实测脚本：使用本机安装的 codex 与 claude CLI 通过本地 magpie 网关测试 Capy DeepSeek -ads 模型
//
// 用法：
//   node scripts/smoke-codex-claude-ads.mjs
//   node scripts/smoke-codex-claude-ads.mjs --model capy/deepseek/deepseek-v4.1-flash-1214-ads
//   node scripts/smoke-codex-claude-ads.mjs --all
//   node scripts/smoke-codex-claude-ads.mjs --only codex --skip-tools
//
// 说明：
// - 只通过 CLI 参数临时指定模型（codex -m / claude --model），不修改任何本机配置文件。
// - 只读模式运行（codex --sandbox read-only、claude --permission-mode plan），不改动仓库文件。
// - 不纳入默认 `npm test`（因为依赖本机 magpie、codex、claude 与已登录的 Capy 账号）。

import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const DEFAULT_GATEWAY = process.env.MAGPIE_GATEWAY_URL || "http://127.0.0.1:3425"
const DEFAULT_MODELS = [
  "capy/deepseek/deepseek-v4.1-flash-ads",
  "capy/deepseek/deepseek-v4.1-flash-1214-ads",
]

function parseArgs(argv) {
  const opts = {
    gateway: DEFAULT_GATEWAY,
    models: [DEFAULT_MODELS[0]],
    only: "both",
    skipTools: false,
    timeoutMs: 90_000,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--all") {
      opts.models = [...DEFAULT_MODELS]
    } else if (arg === "--model" && argv[i + 1]) {
      opts.models = [argv[++i]]
    } else if (arg === "--gateway" && argv[i + 1]) {
      opts.gateway = argv[++i]
    } else if (arg === "--only" && argv[i + 1]) {
      opts.only = argv[++i].toLowerCase()
    } else if (arg === "--skip-tools") {
      opts.skipTools = true
    } else if (arg === "--timeout-ms" && argv[i + 1]) {
      opts.timeoutMs = Math.max(5_000, Number(argv[++i]) || 90_000)
    } else if (arg === "-h" || arg === "--help") {
      console.log([
        "用法: node scripts/smoke-codex-claude-ads.mjs [选项]",
        "  --model <id>       指定单个模型（默认 capy/deepseek/deepseek-v4.1-flash-ads）",
        "  --all              同时测试 deepseek-v4.1-flash-ads 与 deepseek-v4.1-flash-1214-ads",
        "  --only <cli>       只测 codex 或 claude（默认 both）",
        "  --skip-tools       只跑基础回复，跳过工具调用测试",
        "  --gateway <url>    Magpie 网关地址（默认 http://127.0.0.1:3425）",
        "  --timeout-ms <ms>  单条测试超时毫秒数（默认 90000）",
      ].join("\n"))
      process.exit(0)
    }
  }
  return opts
}

function runCli(command, args, { cwd, timeoutMs }) {
  return new Promise((resolveRun) => {
    const startedAt = Date.now()
    const isWin = process.platform === "win32"
    const child = isWin
      ? spawn("cmd.exe", ["/d", "/s", "/c", command, ...args], {
        cwd,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      })
      : spawn(command, args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
      })

    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false

    const finish = (code, error = null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveRun({
        code,
        stdout,
        stderr,
        timedOut,
        error,
        durationMs: Date.now() - startedAt,
      })
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill("SIGKILL")
      } catch {}
      if (isWin && child.pid) {
        try {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).unref()
        } catch {}
      }
      finish(-1)
    }, timeoutMs)

    child.stdout?.on("data", (chunk) => { stdout += chunk.toString("utf8") })
    child.stderr?.on("data", (chunk) => { stderr += chunk.toString("utf8") })
    child.on("error", (error) => finish(-1, error))
    child.on("close", (code) => finish(typeof code === "number" ? code : -1))
  })
}

async function checkGatewayModels(gateway, wantedModels) {
  const url = `${gateway.replace(/\/+$/u, "")}/v1/models`
  let response
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(5_000) })
  } catch (error) {
    throw new Error(`无法连接本地 Magpie 网关 ${url}（${error instanceof Error ? error.message : String(error)}）；请先启动 Magpie 或用 --gateway 指定地址`)
  }
  if (!response.ok)
    throw new Error(`Magpie 网关 ${url} 返回 HTTP ${response.status}`)
  const body = await response.json()
  const items = Array.isArray(body?.data) ? body.data : []
  const byId = new Map(items.map((item) => [item.id, item]))
  const missing = wantedModels.filter((id) => !byId.has(id))
  if (missing.length > 0) {
    const capyIds = items.map((item) => item.id).filter((id) => String(id).startsWith("capy/"))
    throw new Error(`网关未列出目标模型: ${missing.join(", ")}（当前 capy 模型: ${capyIds.join(", ") || "无"}）`)
  }
  for (const id of wantedModels) {
    const entry = byId.get(id)
    if (entry?.free !== true)
      throw new Error(`模型 ${id} 的 free 字段不为 true（实际: ${JSON.stringify(entry?.free)}）`)
    if (DEFAULT_MODELS.includes(id) && entry.context_window !== 1_048_576)
      throw new Error(`模型 ${id} 的 context_window 为 ${entry.context_window}，请核对 Capy /app/models 的 limits.context`)
  }
}

function codexPassed({ stdout, stderr }, expected, requireRead) {
  if (/fallback metadata/iu.test(stdout + "\n" + stderr)) return false
  let events
  try {
    events = stdout.trim().split(/\r?\n/u).map(JSON.parse)
  } catch {
    return false
  }
  const items = events.filter((event) => event.type === "item.completed").map((event) => event.item)
  if (events.at(-1)?.type !== "turn.completed") return false
  const answer = items.findLast((item) => item?.type === "agent_message" && item.phase !== "commentary")
  if (answer?.text?.trim() !== expected) return false
  // 被策略拒绝时也可能收到 tool_call 和 turn.completed，必须核对命令本身的回执。
  return !requireRead || items.some((item) => item?.type === "command_execution" &&
    item.status === "completed" && item.exit_code === 0 && item.aggregated_output?.trim() === expected)
}

function summarizeFailure(result) {
  const combined = `${result.stdout}\n${result.stderr}`.trim()
  if (/线程链接:\s*https:\/\/capy\.ai\/thread\//u.test(combined)) {
    const line = combined.split(/\r?\n/u).find((l) => l.includes("capy.ai/thread/"))
    return `触发广告校验（${line?.trim() ?? "ads_required"}）`
  }
  if (result.timedOut) return `超时 (${result.durationMs}ms)`
  if (result.error) return result.error.message
  const tail = combined.split(/\r?\n/u).filter(Boolean).slice(-6).join(" | ")
  return `exit=${result.code} ${tail.slice(0, 300)}`
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"))
  const expectedVersion = String(pkg.version ?? "").trim()
  if (!expectedVersion) throw new Error("无法从 package.json 读取 version")

  console.log(`检查本地 Magpie 网关 (${opts.gateway}) ...`)
  await checkGatewayModels(opts.gateway, opts.models)
  console.log(`  ✓ 网关已暴露目标模型（free=true）: ${opts.models.join(", ")}`)

  const cases = []
  for (const model of opts.models) {
    if (opts.only === "both" || opts.only === "codex") {
      const args = ["exec", "--json", "--sandbox", "read-only", "--no-subagents", "--no-read-memories",
        "--skip-git-repo-check", "--web-search", "disabled", "-m", model, "--effort", "low",
        "-c", "model_provider=magpie", "-c", `model_providers.magpie.base_url=${opts.gateway.replace(/\/+$/u, "")}/v1`]
      cases.push({
        name: `codex 基础对话 [${model}]`,
        command: "codex",
        args: [...args, "Reply with exactly CODEX_ADS_OK and nothing else."],
        expect: "CODEX_ADS_OK",
      })
      if (!opts.skipTools) {
        cases.push({
          name: `codex 工具读取随机值 [${model}]`,
          command: "codex",
          args: [...args, "Use your shell tool to read proof.txt in the current directory. Reply with only its single line of text."],
          expect: randomUUID(),
          requireRead: true,
        })
      }
    }
    if (opts.only === "both" || opts.only === "claude") {
      cases.push({
        name: `claude 基础对话 [${model}]`,
        command: "claude",
        args: ["-p", "--model", model, "--permission-mode", "plan", "--max-turns", "2", "Reply with exactly CLAUDE_ADS_OK and nothing else."],
        expect: "CLAUDE_ADS_OK",
      })
      if (!opts.skipTools) {
        cases.push({
          name: `claude 工具读取 package.json [${model}]`,
          command: "claude",
          args: ["-p", "--model", model, "--permission-mode", "plan", "--max-turns", "4", "Use the Read tool to read package.json and reply with ONLY the version value."],
          expect: expectedVersion,
        })
      }
    }
  }

  let passed = 0
  let failed = 0
  let totalMs = 0
  for (const item of cases) {
    const cwd = item.requireRead ? mkdtempSync(join(tmpdir(), "capy-codex-")) : ROOT
    let result
    try {
      if (item.requireRead) writeFileSync(join(cwd, "proof.txt"), item.expect + "\n")
      result = await runCli(item.command, item.args, { cwd, timeoutMs: opts.timeoutMs })
    } finally {
      if (item.requireRead) rmSync(cwd, { recursive: true, force: true })
    }
    totalMs += result.durationMs
    const ok = result.code === 0 && !result.timedOut && (item.command === "codex"
      ? codexPassed(result, item.expect, item.requireRead)
      : result.stdout.trim() === item.expect)
    if (ok) {
      passed += 1
      console.log(`  ✓ ${item.name} (${result.durationMs}ms)`)
    } else {
      failed += 1
      console.error(`  ✗ ${item.name} (${result.durationMs}ms): ${summarizeFailure(result)}`)
    }
  }

  console.log(`\n结果: 通过 ${passed} · 失败 ${failed} · 总耗时 ${(totalMs / 1000).toFixed(1)}s`)
  if (failed > 0) process.exit(1)
}

main().catch((error) => {
  console.error(`错误: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
