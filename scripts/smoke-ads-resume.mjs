#!/usr/bin/env node
// scripts/smoke-ads-resume.mjs —— 验证后台浏览器跨线程复用、保活和自动续跑
//
// 两种模式：
//   1. 默认（--real-browser）：启动本地真实 HTTP 广告页，加载真实 CapyAuthPlugin（waitOnAds: true），
//      第 2、3 轮分别触发 ads_required，用同一无头浏览器加载两个本地页面，收到回执后续跑。
//      加 --no-browser 时模拟 Chromium 子进程。
//   2. --live-gateway：直连本机运行中的 Magpie 网关（http://127.0.0.1:3425），用真实 capy DeepSeek -ads
//      模型跑多轮长程任务，统计保活帧、延迟与续跑表现。
//
// 用法：
//   node scripts/smoke-ads-resume.mjs
//   node scripts/smoke-ads-resume.mjs --live-gateway
//   node scripts/smoke-ads-resume.mjs --ad-ms=3000

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import http from "node:http"
import { CapyAuthPlugin } from "../index.mjs"
import { fakeChromium } from "../tests/fake-chromium.mjs"

const args = process.argv.slice(2)
const LIVE_GATEWAY = args.includes("--live-gateway")
const NO_BROWSER = args.includes("--no-browser")
const adMsArg = args.find((a) => a.startsWith("--ad-ms="))
const AD_PLAY_MS = Math.max(500, Number(adMsArg?.split("=")[1] ?? 2500))
const GATEWAY_URL = process.env.MAGPIE_GATEWAY_URL || "http://127.0.0.1:3425"
const LIVE_MODEL = process.env.MAGPIE_SMOKE_MODEL || "capy/deepseek/deepseek-v4.1-flash-ads"

function makeFakeJwt(sub = "smoke_user") {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify({ azp: "capy://app", sub, sid: "sess_smoke" })).toString("base64url")
  return `${header}.${payload}.sig`
}

function adPageHtml(jamId, playMs) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Capy Thread ${jamId} · Ad Playback Smoke Test</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { width: 460px; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,.45); }
    .badge { display: inline-block; padding: 3px 10px; border-radius: 999px; background: #f59e0b22; color: #fbbf24; font-size: 12px; font-weight: 600; }
    h1 { font-size: 18px; margin: 12px 0 8px; }
    p { color: #94a3b8; font-size: 14px; line-height: 1.5; }
    .bar { height: 10px; background: #334155; border-radius: 999px; overflow: hidden; margin: 18px 0; }
    .fill { height: 100%; width: 0%; background: linear-gradient(90deg, #f59e0b, #22c55e); transition: width 100ms linear; }
    #status { font-weight: 600; color: #38bdf8; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">Sponsored · Capy Free Model Ad Verification</span>
    <h1>正在播放广告以恢复长程任务</h1>
    <p>线程 ID：<code>${jamId}</code><br/>广告播放完成后会自动通知 Capy 服务端，终端里的长程任务将自动续跑。</p>
    <div class="bar"><div class="fill" id="fill"></div></div>
    <div id="status">正在加载广告...</div>
  </div>
  <script>
    const total = ${playMs};
    const start = Date.now();
    const fill = document.getElementById("fill");
    const status = document.getElementById("status");
    const timer = setInterval(async () => {
      const elapsed = Date.now() - start;
      const pct = Math.min(100, Math.round((elapsed / total) * 100));
      fill.style.width = pct + "%";
      status.textContent = pct < 100 ? "广告播放中 " + pct + "%..." : "广告播放完成，正在通知任务续跑...";
      if (elapsed >= total) {
        clearInterval(timer);
        await fetch("/ad-complete/" + encodeURIComponent("${jamId}"), { method: "POST" });
        status.textContent = "✓ 广告已完成！终端任务已自动续跑，可关闭本页。";
        status.style.color = "#4ade80";
      }
    }, 80);
  </script>
</body>
</html>`
}

async function runRealBrowserE2E() {
  const adCompleted = new Set()
  const pageOpened = new Set()
  const t0 = Date.now()
  const ts = () => `+${((Date.now() - t0) / 1000).toFixed(2)}s`

  // 1. 启动本地真实网页端（模拟 capy.ai/thread/<jamId> 广告页）
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1")
    const threadMatch = /^\/thread\/([A-Za-z0-9_-]+)$/u.exec(url.pathname)
    if (req.method === "GET" && threadMatch) {
      const jamId = threadMatch[1]
      pageOpened.add(jamId)
      console.log(`[${ts()}] 🌐 收到线程页请求: ${jamId}`)
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(adPageHtml(jamId, AD_PLAY_MS))
      return
    }
    const doneMatch = /^\/ad-complete\/([A-Za-z0-9_-]+)$/u.exec(url.pathname)
    if (req.method === "POST" && doneMatch) {
      const jamId = doneMatch[1]
      adCompleted.add(jamId)
      console.log(`[${ts()}] 📺 网页端广告播放完毕并回执完成: ${jamId}`)
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404)
    res.end("not found")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  console.log(`[${ts()}] 本地真实广告测试页已启动: http://127.0.0.1:${port}`)

  // 2. 两个独立线程先后触发 ads_required。
  const originalFetch = globalThis.fetch
  const jwt = makeFakeJwt()
  let round = 0
  let currentJamId = ""
  let retriesAfterAds = 0

  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url
    if (url.includes("127.0.0.1")) return originalFetch(input, init)
    if (url.includes("/v1/client/sessions/") && url.includes("/tokens"))
      return new Response(JSON.stringify({ jwt }), { status: 200, headers: { "content-type": "application/json" } })
    if (url.includes("/app/models")) {
      return new Response(JSON.stringify({
        items: [{ id: "deepseek/deepseek-v4.1-flash-ads", name: "DeepSeek V4.1 Flash", ads: true, pricing: { input: 0, output: 0 } }],
      }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("/app/orgs/") && url.endsWith("/jams")) {
      const body = JSON.parse(String(init?.body ?? "{}"))
      currentJamId = body.jamId || "jam_smoke_longrun"
      return new Response(JSON.stringify({
        id: currentJamId,
        primaryMachine: { kind: "device" },
        ask: null,
      }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("/app/orgs/") && url.endsWith("/message")) {
      retriesAfterAds += 1
      return new Response(JSON.stringify({ id: `msg_${retriesAfterAds}` }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("/app/orgs/") && url.endsWith("/interrupt")) {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("/api/v1/threads/") && url.includes("/stream")) {
      if (round === 1) {
        return new Response(
          `event: assistant\ndata: ${JSON.stringify({ callId: "c1", text: "阶段 1 完成：已扫描 3 个核心模块。" })}\n\nevent: done\ndata: {}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        )
      }
      if (!adCompleted.has(currentJamId)) {
        return new Response(
          `event: error\ndata: ${JSON.stringify({ code: "ads_required", message: "Ads pay for this free model. Your client has not loaded them for your recent messages." })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        )
      }
      if (round === 2) {
        return new Response(
          `event: assistant\ndata: ${JSON.stringify({ callId: "c2", text: "阶段 2 续跑成功：广告加载后继续完成全部代码分析与修复！" })}\n\nevent: done\ndata: {}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        )
      }
      return new Response(
        `event: assistant\ndata: ${JSON.stringify({ callId: "c3", text: "阶段 3 总结完成：长程任务全程零中断收尾。" })}\n\nevent: done\ndata: {}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )
    }
    return new Response("{}", { status: 404, headers: { "content-type": "application/json" } })
  }

  const launch = NO_BROWSER ? fakeChromium(null, (target) => {
    void originalFetch(target).then(() => {
      const jamId = target.split("/").pop()
      setTimeout(() => void originalFetch(`http://127.0.0.1:${port}/ad-complete/${jamId}`, { method: "POST" }), AD_PLAY_MS)
    })
  }).spawnImpl : spawn
  let starts = 0
  let plugin
  try {
    plugin = await CapyAuthPlugin({ client: {} }, {
      prewarmDevice: false,
      proxy: false,
      realtime: false,
      deviceId: "dev_smoke_real",
      waitOnAds: true,
      adsWaitTimeoutMs: Math.max(15_000, AD_PLAY_MS + 10_000),
      adsRetryIntervalMs: 1000,
      adsKeepaliveMs: 1000,
      threadUrl: (jamId) => `http://127.0.0.1:${port}/thread/${encodeURIComponent(jamId)}`,
      spawnImpl(exe, args, options) {
        assert.ok(args.includes("--headless=new") && args.includes("--mute-audio") && options.windowsHide)
        starts += 1
        const child = launch(exe, args, options)
        console.log(`[${ts()}] 后台浏览器启动，PID ${child.pid ?? "模拟"}`)
        return child
      },
    })

    const auth = {
      type: "oauth",
      access: "capy_smoke_key",
      refresh: JSON.stringify({
        v: 1,
        clientJwt: jwt,
        sessionId: "sess_smoke",
        orgId: "org_smoke",
        userId: "smoke_user",
        clientId: "0123456789abcdef0123456789abcdef",
      }),
      uid: "smoke_user",
      accountId: "smoke@example.com",
      metadata: { orgId: "org_smoke", userId: "smoke_user", clientId: "0123456789abcdef0123456789abcdef" },
    }
    const loader = await plugin.auth.loader(async () => auth)

    // 阶段 1
    round = 1
    console.log(`[${ts()}] ▶ 长程任务 阶段 1 启动...`)
    const r1 = await loader.fetch("https://api.capy.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek/deepseek-v4.1-flash-ads",
        stream: true,
        messages: [{ role: "user", content: "阶段 1：扫描项目模块" }],
      }),
    })
    const body1 = await r1.text()
    assert.match(body1, /阶段 1 完成/)
    console.log(`[${ts()}] ✅ 阶段 1 完成`)

    // 阶段 2（后台加载线程页 -> SSE 保活 -> 自动续跑）
    round = 2
    console.log(`[${ts()}] ▶ 长程任务 阶段 2 启动（后台加载线程页）...`)
    const r2 = await loader.fetch("https://api.capy.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek/deepseek-v4.1-flash-ads",
        stream: true,
        messages: [
          { role: "user", content: "阶段 1：扫描项目模块" },
          { role: "assistant", content: "阶段 1 完成：已扫描 3 个核心模块。" },
          { role: "user", content: "阶段 2：分析并修复问题" },
        ],
      }),
    })
    assert.equal(r2.status, 200)
    const reader = r2.body.getReader()
    const decoder = new TextDecoder()
    let keepaliveCount = 0
    let body2 = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = decoder.decode(value, { stream: true })
      body2 += chunk
      const hits = (chunk.match(/: keepalive/gu) ?? []).length
      if (hits > 0) {
        keepaliveCount += hits
        console.log(`[${ts()}] 💓 收到 SSE 保活帧 #${keepaliveCount}（保持长连接不断开）`)
      }
    }
    assert.ok(pageOpened.has(currentJamId), "本地服务必须收到线程页请求")
    assert.ok(adCompleted.has(currentJamId), "本地服务必须收到页面回执")
    assert.ok(keepaliveCount >= 1, "等待期间必须发出 SSE keepalive")
    assert.match(body2, /阶段 2 续跑成功/)
    console.log(`[${ts()}] ✅ 阶段 2 自动续跑成功（共收 ${keepaliveCount} 次 keepalive，同线程 ${currentJamId} 未中断）`)

    // 阶段 3
    round = 3
    const r3 = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek/deepseek-v4.1-flash-ads",
        stream: true,
        input: "阶段 3：输出最终总结",
      }),
    })
    const body3 = await r3.text()
    assert.match(body3, /阶段 3 总结完成/)
    assert.equal(pageOpened.size, 2)
    assert.equal(adCompleted.size, 2)
    assert.equal(starts, 1)
    console.log(`[${ts()}] ✅ 两个线程复用一次浏览器启动，均已续跑`)
  } finally {
    plugin?.dispose()
    globalThis.fetch = originalFetch
    server.close()
    server.closeAllConnections?.()
  }
}

async function runLiveGateway() {
  const sessionId = `smoke-ads-longrun-${Date.now()}`
  const t0 = Date.now()
  const ts = () => `+${((Date.now() - t0) / 1000).toFixed(2)}s`
  console.log(`[${ts()}] ▶ 直连本机 Magpie 网关 (${GATEWAY_URL})，模型 ${LIVE_MODEL}，会话 ${sessionId}`)
  const history = []
  const prompts = [
    "这是一个 3 步长程测试。第 1 步：请只回复一行「STEP1_OK」，不要多余解释。",
    "第 2 步：记住上一步的标记，请只回复一行「STEP2_OK」。",
    "第 3 步：汇总前两步，请只回复一行「ALL_STEPS_DONE」。",
  ]
  for (let i = 0; i < prompts.length; i += 1) {
    history.push({ role: "user", content: prompts[i] })
    console.log(`[${ts()}] ▶ 发送第 ${i + 1}/3 轮...`)
    const res = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-magpie-session": sessionId,
      },
      body: JSON.stringify({
        model: LIVE_MODEL,
        stream: true,
        messages: history,
      }),
    })
    if (!res.ok) {
      const errText = await res.text()
      console.error(`[${ts()}] ❌ 第 ${i + 1} 轮失败 HTTP ${res.status}: ${errText}`)
      process.exitCode = 1
      return
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let keepalives = 0
    let text = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = decoder.decode(value, { stream: true })
      keepalives += (chunk.match(/: keepalive/gu) ?? []).length
      for (const line of chunk.split(/\r?\n/u)) {
        if (!line.startsWith("data: ") || line === "data: [DONE]") continue
        try {
          const parsed = JSON.parse(line.slice(6))
          const delta = parsed?.choices?.[0]?.delta?.content
          if (typeof delta === "string") text += delta
        } catch {}
      }
    }
    history.push({ role: "assistant", content: text.trim() })
    console.log(`[${ts()}] ✅ 第 ${i + 1}/3 轮完成（keepalive=${keepalives}）：${text.trim().slice(0, 120)}`)
  }
  console.log(`[${ts()}] 🎉 真实网关 3 轮长程任务全部完成！`)
}

if (LIVE_GATEWAY) {
  await runLiveGateway()
} else {
  await runRealBrowserE2E()
}
