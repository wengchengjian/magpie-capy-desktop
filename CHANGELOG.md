# 更新记录

> 每个版本一节，**一条一行**，说用户能感知的变化。
> 格式与规矩见 [UPDATING.md](./UPDATING.md)。

## 0.3.29 — 2026-12-31

**完成 Windows、macOS 和 Linux 跨平台适配，并接入平台验证**

- 按 Windows、macOS 和 Linux 选择设备标识、状态目录、浏览器路径、桌面请求头和设备密钥库，支持环境变量覆盖与 Linux 无桌面会话降级。
- 新增 macOS ARM64 离线模拟测试，覆盖登录入口、设备注册、浏览器定位、请求头和钥匙串选择；CI 增加 Windows 实机测试，Linux 继续在 Ubuntu 实跑。
- 687 项测试全部通过，跨平台相关变更覆盖 `src/capy/adapters/capy`、`src/capy/application/workspace-target.mjs`、`src/capy/domain/workspace.mjs` 和 `tests/capy-macos.test.mjs`。

## 0.3.28 — 2026-12-30

**广告线程页改由静音无头 Chromium 后台加载，修复长程任务中的工具调用、文本读取与模型窗口问题**

- 广告线程页改为复用静音无头 Chromium 后台打开，独立浏览器上下文隔离多账号，关闭时清理临时目录，避免抢占用户桌面窗口；`MAGPIE_CAPY_OPEN_ON_ADS` 与 `MAGPIE_CAPY_WAIT_ON_ADS` 继续按原语义工作，自动续跑可在广告加载完成后直接恢复。
- 修复 Codex / Claude 使用 Capy 免费模型时的工具调用问题：剥离 Capy 注入的联合署名包装脚本，保留原始命令、工作目录和超时；`read` / `file_read` 可正确映射到 `exec_command` / `shell_command`，安全转义路径并保留 offset/limit，同时识别命令回执中的退出码与错误。
- 修复模型将工具 JSON 当作正文输出的问题：合法的原生工具调用继续执行，未声明或参数非法的调用返回协议错误，支持 `allowed_tools`、`tool_choice` 与空工具列表，流式与非流式路径保持一致。
- 补齐 `deepseek/deepseek-v4.1-flash-ads` 的 1,048,576 上下文窗口，并在上游目录缺少 `limits.context` 时回退实测值，确保网关 `/v1/models` 与路由展示一致。
- 增强 Codex / Claude 广告模型冒烟脚本：用随机值读取与成功命令回执双重校验，捕获顶层及嵌套 fallback metadata 警告，避免把失败回答误判为通过。

## 0.3.27 — 2026-12-29

**支持广告拦截真实弹窗 + SSE 保活等待 + 长程任务同线程自动续跑**

- 新增置顶插件选项 `wait-on-ads`（「广告拦截时等待并自动续跑」，默认关闭；亦支持 `MAGPIE_CAPY_WAIT_ON_ADS=1` 与 `MAGPIE_CAPY_ADS_WAIT_MS` / `MAGPIE_CAPY_ADS_RETRY_MS` / `MAGPIE_CAPY_ADS_KEEPALIVE_MS`）：开启后会自动联动打开真实默认浏览器线程页，无需额外再开 `open-on-ads`。
- 全链路支持 SSE `: keepalive` 保活帧：`ChatUseCase`、`sanitizeMessageUserStream`、`sniffToolStream`、`encodeChatStream`（`/v1/chat/completions`）与 `encodeResponsesStream`（`/v1/responses`）透传并输出标准 SSE 注释保活帧，等待广告加载期间保持长连接不断开，不破坏工具嗅探与思考流。
- 实现广告拦截后同线程自动续跑：覆盖复用线程 `sendMessage`、实时流 `realtime` 与公共 SSE 兜底三条路径（仅在尚未输出正文/工具前介入，避免重复内容）；等待期间定期保活、重试前 `forceRefresh` 刷新 JWT 并按同 `jamId` 自动续跑；超时不重复弹窗并回落 `403 upstream_error`（带等待时长提示与独立线程链接），客户端取消时 0ms 即时退出。
- 新增 `tests/capy-ads-resume.test.mjs`（4 条，总计 667 条测试）与真实浏览器弹窗播放广告续跑实测脚本 `scripts/smoke-ads-resume.mjs`，并同步更新 `docs/internals.md`。

## 0.3.26 — 2026-12-29

**优化额度卡片展示与路由权重：消除免费广告账号「已用 100% · 几乎用尽 / 余额未知」误报，缩短显示名避免顶行截断**

- 修复免费广告账号额度卡片误报「已用 100% · 几乎用尽 / 余额未知」及路由沉底问题：`CatalogUseCase` 区分真实账号目录与静态兜底表，`auth.usage()` 并行结合账号实时目录——纯免费广告账号改为 `plan: "Free (Ads)"` 与 `免费模型`（`used: 0`、`广告模型可用`）；混合账号在余额耗尽或未知时通过 `notModels`/`models` 分离付费余额窗口与免费广告窗口；同时兼容 `balanceDollars`/`availableDollars`/`creditsDollars` 及 `*Cents` 字段别名。
- 缩短供应商显示名：`Capy Desktop 助手` → `Capy 助手`（同步更新 `index.mjs`、`src/context.mjs`、`package.json`、`registry-entry.json`、`README.md`、`MAINTENANCE.md`），避免在 Magpie 路由卡片顶行与长模型 ID 一起把账号名挤成单字截断。
- 精简卡片行文案：`Token` 行去掉末尾重复的 `tokens`（显示 `输入 4.12B / 输出 11.3M`，保留 `unit: "tokens"`）；`无头设备` 未连接文案精简为 `待机 · 对话时自动连接`（`used: 0`、`aside: true`）。
- 扩充 `tests/capy-ux.test.mjs`（新增 2 条，共 663 条），覆盖纯免费广告账号、混合账号 `models`/`notModels` 窗口分离、余额字段别名及 `auth.usage()` 端到端集成（含降级兜底不误判）。

## 0.3.25 — 2026-12-29

**抗中途断链加固：修复长流 JWT 续期命中缓存、工具等待触发 90s 空闲断链、单次心跳抖动熔断与设备隧道断线不重连**

- 修复实时流运行约 1 分钟后 JWT 续期可能断链的 Bug：`ChatUseCase.sessionJwt` 支持 `forceRefresh`，`realtime` 与 `ToolBridge` 的 `refreshToken` 绕过 50 秒缓存强制换新；`RealtimeClient.scheduleAuth` 临近过期时缩短重试间隔。
- 避免慢工具调用被实时流 90 秒空闲超时误杀：`ToolBridgeHub` 挂起等待客户端执行工具期间暂停 `RealtimeClient` 空闲超时计时，结算后自动恢复；支持通过 `MAGPIE_CAPY_REALTIME_IDLE_MS` 调整空闲超时，并将 `nativeToolSettleMs` 兜底窗口由 30 秒放宽至 90 秒。
- 增强实时流心跳抗抖动：`RealtimeClient` 收到任意入站帧即清零心跳超时，单次 `pong` 超时后自动补发一次重试心跳（连续 2 次无响应才判定断链熔断），避免偶发代理抖动触发 60 秒全账号熔断。
- 无头设备隧道抗断连与并发隔离：`HeadlessDevice.ensure` 接入 `SharedInflight` 隔离各调用方 `AbortSignal`（单请求取消不再连带关掉共享连接）；已就绪隧道遭遇非鉴权意外断链时按 1s/2s/4s 指数退避自动重连。
- 新增 `tests/capy-anti-interruption.test.mjs`（4 条）并同步更新 `docs/internals.md`。

## 0.3.24 — 2026-12-29

**全面优化模型展示、额度卡片、登录引导、错误提示与首轮/取消响应体验**

- 优化免费 `-ads` 模型展示名与找不到模型时的错误提示：`describeModel` 为缺少友好名的 `-ads` 模型（如 `deepseek/deepseek-v4.1-flash-1214-ads`、`zai/glm-5.3-flash-ads`）自动补全人类可读名称与 `(Free with ads)` 标签；`resolveModelId` 命中 `model_not_found` 时自动推荐当前账号下最多 3 个相近模型 ID。
- 优化额度卡片与 Token 展示：十亿级 Token 用 `B` 单位显示（不再出现 `4119.5M`），支持 `limitDollars`/`usedDollars` 计算真实进度条并兼容 `remainingCents` 字段。
- 降低登录门槛：Cookie 登录直接兼容 DevTools 复制的 `cURL`（`-H 'cookie: ...'` / `-b '...'`）、多行 `Request Headers`、引号包裹串与裸 `__client` JWT；多组织账号支持通过 `MAGPIE_CAPY_ORG_ID`（ID 或组织名）指定，未选中时报错直接列出所有可用组织与 ID；本机导入缺少桌面文件时提示可直接改用浏览器/Cookie 登录。
- 优化首轮与取消响应速度：`loader` 初始化时提前预热无头设备与目录（降低冷启动首字延迟）；`ConversationRegistry.acquire` 由 50ms 轮询改为 0ms 事件唤醒并支持 `AbortSignal` 即时取消；`threadState` / `waitForIdle` 探测休眠支持取消信号立即中断；广告校验报错按是否已自动打开浏览器给出差异化操作提示。
- 新增 `tests/capy-ux.test.mjs`（6 条）并增强 `scripts/smoke-codex-claude-ads.mjs` 网关不可达提示与总耗时汇总。

## 0.3.23 — 2026-12-29

**修复代码审查发现的多项功能与性能 Bug，补齐 Codex / Claude 使用 Capy DeepSeek `-ads` 模型测试**

- 修复 `open-on-ads` 插件选项在 Magpie 宿主中无法实时生效的问题：改由 `_ctx?.magpie?.option?.(providerId, "open-on-ads")` 在使用点实时读取，抽离 `src/capy/adapters/platform/open-url.mjs` 并为子进程补齐 `error` 监听与首次冷却边界保护。
- 统一广告校验错误识别并补齐 Public SSE 路径：`PublicSseNormalizer` 与 `ChatUseCase` 公共 SSE 路径现同样将 `ads_required` / `Ads pay for this free model` 转为 `403 upstream_error`、附带独立线程链接并触发 `onAdsRequired`；`CatalogUseCase` 不再吞掉 `isAuthError` 认证过期错误；`CapyAppClient.listModels` 改用显式零价检查避免 `null`/空串误标 `free: true`；`threadState` 透出 HTTP `402`；`ClerkClient` 合并错误映射并保留脱敏上游原因。
- 修复工具桥与协议层边界：`normalizeName` 改为先拆分驼峰再小写（恢复 `readFile`/`writeFile`/`editFile`/`runCommand`/`applyPatch` 别名匹配），新增 Codex `exec_command` 别名；`parseChatRequest` 与 `parseResponsesRequest` 透传 `parallel_tool_calls`；思考回落清洗 `tool_calls` 信封；`RealtimeClient` 抑制正文输出后（无原生工具调用时）的内部 `message_user` 提醒思考，`encodeResponsesStream` 在正文/工具开始前先关闭 `reasoning` 项。
- 性能优化：长会话 `finalizeThread` 惰性计算历史前缀哈希；`sanitizeMessageUserStream` 改为增量 O(n) 信封扫描并加 64 KB 上限（同时修复流末丢失尾部 `{`）；`estimateTokens` 改为零分配 `charCodeAt` 循环；`SseParser` 帧边界改为无回溯 O(n) 正则；`CatalogUseCase` 与 `WorkspaceResolver` 增加 `SharedInflight` 并发单飞与 128 条容量上限；`RealtimeClient` 合并 `message_user` 重复字段解析并复用编解码器。
- 新增离线集成测试 `tests/capy-codex-claude-ads.test.mjs`（5 条）、回归测试 `tests/capy-review-fixes.test.mjs`（11 条）及本机实测脚本 `scripts/smoke-codex-claude-ads.mjs`，并同步更新 `docs/internals.md`。

## 0.3.22 — 2026-12-28

**清洗混入思考内容的 `tool_calls` JSON 信封、放宽长会话请求体上限、优化免费广告模型报错体验并加固桌面端模型目录加载**

- 修复 Claude Code 等客户端中模型把 `{"tool_calls":[...]}` 伪调用信封混入 `thinking` 思考块的问题：`sanitizeMessageUserStream` 跨分片流式剥离思考流里的 `tool_calls` JSON 信封（保留正常思考与非 `tool_calls` JSON）；同时 `RealtimeClient` 在连续内部 `turn-start` 思考段之间自动插入 `\n\n` 分隔，避免多轮思考粘连。
- 放宽长会话请求限制：`MAX_REQUEST_BODY_BYTES` 从 2 MB 提升至 32 MB，`parseChatRequest` 的 `messages` 上限从 200 提升至 2000，解决 Codex 长会话触发 413 并被误判为上下文耗尽的问题。
- 优化 Capy `-ads` 免费模型广告拦截体验：识别 `ads_required` / `Ads pay for this free model` 后直接快速失败返回 `403 upstream_error`（避免 502 重试死等 3 分钟，也避免 402/关键词触发 Magpie 30 分钟冷却），消息中附带独立换行的线程链接 `https://capy.ai/thread/<jamId>`；新增可选插件开关 `open-on-ads`（及环境变量 `MAGPIE_CAPY_OPEN_ON_ADS=1`，带每线程 60 秒冷却与严格 `jamId` 校验），开启后自动用系统默认浏览器打开该线程加载广告。
- 加固桌面端 `/app/models` 目录加载：`CatalogUseCase` 对瞬时网络失败自动重试 1 次并记录告警；若仍降级到公开目录 `/api/v1/models` 仅缓存 15 秒（不再锁死 10 分钟），且已加载过桌面目录时保留上次结果；请求命中 `model_not_found` 时自动 `forceRefresh` 重试一次，防止重启抖动导致 `-ads` 免费模型 404 消失。

## 0.3.21 — 2026-12-28

**拉取桌面端 `/app/models` 免费模型目录，修复 Codex 误劫持内部 worktree 探测命令与实时流长时间卡死**

- 登录后模型目录优先请求 Capy 桌面端 `GET /app/models?orgId=...`（公共 `/api/v1/models` 作为兜底），自动识别 `ads: true` 与 0 费率的免费模型（如 `deepseek/deepseek-v4.1-flash-1214-ads`、`deepseek/deepseek-v4.1-flash-ads`、`zai/glm-5.3-flash-ads`）及对应上下文窗口和推理档位。
- 无头设备实现 Capy 0.14.1 的内部元数据接口 `context_scan` 与 `workspace_index`（绕过 `nativeToolGuard` 直接返回合法空结构），并新增 `isInternalWorktreeProbe` 拦截针对合成 worktree（`.capy/worktrees/...`）或损坏 `git -C 'fatal:...'` 的回退 `bash` 探测，彻底消除 Codex 首轮误执行多条报错命令的问题；同时增强 `shapeClientResult("bash")` 从 Chat Completions 结构化输出识别非零退出码。
- 修复 `RealtimeClient` 对 `provider-status`/`tool-activity` 等非进展 `delta` 无条件重置 90s 空闲计时器导致流无限悬挂的问题，仅在真正产出进展的事件上重置超时；补齐 `run-end` 的 `waiting`/`aborted`/`cancelled`/`interrupted`/空状态处理与 `finish()` 唤醒兜底，并让 `JamSession.waitSubscribed` 在建连前失败时立即退出。
- `CapyAppClient.getJam` 新增解析 `servedModel` 字段，`ChatUseCase` 在服务端发生模型切换/降级（如付费模型额度不足自动降级到 `particle/particle-1`）时输出明确告警日志。

## 0.3.20 — 2026-12-28

**修复流式报错后会话锁死 503，并全面加固流生命周期、设备隧道与错误分类（Fixes #24）**

- 修复流式请求报错或命中工具调用后持续返回 `503 会话正在处理中，请稍后重试` 的死锁：`/chat/completions` 与 `/responses` 流式编码器结束、报错、取消或 `enqueue` 异常时统一关闭上游迭代器，确保 `chat.stream` 释放 `busy` 锁并中断线程；错误路径改为先完成 `interruptJam` 再释放锁，且不刷新 `lastUsed`。
- 修复流式请求返回后 `AbortSignal` 监听被提前移除、工具桥 `JamSession` 不响应 `run.signal` 以及实时流缺少空闲超时的问题：补齐 90 秒实时流空闲超时，流启动前失败同样触发 `interruptJam` 并持久化 `interruptPending`；服务端连续 3 次探测仍 `busy` 时自动轮换新线程，避免单线程卡死 30 分钟；`threadState` 透出 401/403/429/402，不再把认证/暂停/限流/5xx 误报成「会话正在处理中」。
- 修复非流式带工具请求在 `sniffToolPrefix` 吞掉上游异常、返回 HTTP 200 空回复的问题，改为透传错误事件。
- 加固无头设备隧道与并发稳定性：`HeadlessDevice` 新增心跳 `pong` 超时断链与重连 `streams` 清理，连接失败返回 503/504 `CapyError`；`DeviceUseCase.ensure` 与 `sessionJwt` 按调用方隔离 `AbortSignal`；`RealtimeClient` 退避按账号隔离且 4001/4003 认证失败不触发全局退避；`ToolBridge` 续轮前先清理未执行并行工具避免重复吐出；`NativeToolGuard` 增加 TTL 与容量上限。
- 修复刷新与请求底层错误分类：`refresh()` 遇到上游 5xx/429 抖动返回 `undefined` 不再误判登录失效；`ClerkClient` 将 403 WAF 与 408 超时分别映射为 403/503 而非 401；`requestJson` 与公共 SSE 流在外部 `signal` 中止时直抛 `AbortError` 并清理未完成响应体。

## 0.3.19 — 2026-12-28

**适配 Capy Desktop 0.14.1，按计费渠道提供模型上下文窗口**

- 桌面端初始版本更新到 0.14.1。设备连接与重连时，握手请求头和 hello 使用同一次版本探测结果。
- 静态快照由 62 个常规模型更新为 77 个，新增 GPT-6.3 Astra、Claude Opus 5.6、Gemini Helium、GLM-5.4 等。登录后只展示账号目录返回的模型和推理档位。
- Magpie 可读取 77 个常规模型的标准上下文窗口。其中 10 个模型按订阅渠道调整，例如 GPT-5.6 Sol 在 Codex 订阅下为 400K，在 Capy 点数及 GitHub Copilot 下为 1.05M。

## 0.3.18 — 2026-12-23

**工具等待超时与原生工具后流报错也保留线程映射，重试复用同一线程**

- 修复工具调用等待超时后插件丢弃线程映射、客户端回传工具结果或重试时新建线程的问题：超时仍失败 pending 并 `interrupt` 当前轮次，但保留线程映射并标记 `needsProbe`，下一次请求复用同一 jam 并把迟到的工具结果作为增量发给模型。
- 修复原生工具调用后流报错（非工具桥路径与延迟回退路径）时 `abandonThread` 仍丢弃线程映射的问题：错误分支改为保留映射并标记 `needsProbe`，正常完成时仍按原行为丢弃。
- 更新工具等待超时回归测试（验证映射保留与带工具结果重试复用同一 jam），新增原生工具后流报错、原生工具回退后流报错两条回归测试。

## 0.3.17 — 2026-12-23

**原生工具连续调用超限后保留线程映射，重试复用同一线程**

- 修复模型连续调用 Capy 内置工具超过 5 次时插件丢弃线程映射、客户端重试就新建线程的问题：现在只中止当前轮次并报错，保留线程映射并标记 `needsProbe`，下一次重试复用同一 jam；显式 `interrupt` 成功后收尾不再重复中断。
- 新增回归测试：原生工具连续调用超限后保留映射，重试复用同一线程。

## 0.3.16 — 2026-12-23

> 版本号跳过 0.3.1–0.3.15：本地仓库带有模板遗留的同名 tag，避免 tag 冲突。

**会话中途出错不再新建线程：保留映射、重试同一线程、并发忙返回 503**

- 修复会话中途出现一次错误就新建 Capy 线程的问题：实时流失败、`sendMessage` 失败、线程 `failed`、读取线程详情失败等错误现在保留线程映射并标记 `needsProbe`，下一次重试复用同一 jam；首次请求中途失败也会绑定线程（`sentCount = messages.length - 1`），重试不再新建线程。
- 修复并发重试瞬间产生大量重复会话的问题：同一会话键被占用时，Chat Completions 也返回 503 `upstream_unavailable`（可重试）而不是新建线程；线程探测为忙/等待人工处理时返回 503 且保留映射；同一会话的重复请求（消息完全一致）复用同一线程并重发最后一条消息。
- 线程探测新增 `threadState`：区分 `idle`/`failed`/`waiting`/`missing`/`busy`/`aborted`；`failed` 允许复用同一线程重试，`missing`（404/410/missing）才丢弃映射（Chat Completions 新建线程，`previous_response_id`/`conversation` 返回 400）。
- `previous_response_id`/`conversation` 线程 `failed` 时改为复用同一线程重试，不再直接返回 400；线程不存在时仍返回 400 并丢弃映射；失败请求不绑定新响应 id。
- 修复 `sendMessage` 返回模型 404（`model_not_found`）被误判为线程丢失、丢弃映射并新建线程的问题。
- 修复 `sendMessage` 失败时 `thread` 尚未赋值导致收尾访问 `thread.id` 的问题；外层错误路径也会清理工具桥上下文与 `NativeToolGuard`。
- 新增回归测试覆盖：首次请求失败重试复用、复用线程失败重试复用、并发占用 503、重复请求复用、`threadState` 分类、忙/缺失探测、`previous_response_id`/`conversation` 失败复用与缺失 400、模型 404 保留映射。

## 0.3.0 — 2026-12-23

**hold/settle 工具桥：同一 jam 续轮，不再 interrupt 重建线程**

- 设备隧道 `/v1/invocations` 改为 hold/settle：模型调用 `bash`/`read`/`write`/`edit`/`apply_patch`/`file_read`/`file_write`/`mcp_call` 时，插件挂起设备调用并把它映射成客户端 `tool_calls` 返回；下一轮客户端回传 `role: tool` 结果后，插件把结果整形为 Capy 设备 handler 的真实 schema 并回填给挂起的调用，同一个 jam 继续执行，不再 `interrupt` 线程、不再丢弃复用绑定。
- 新增 `ToolBridgeHub` 与 `JamSession`：按 jam 维护客户端工具、`tool_choice`、`parallel_tool_calls` 与 pending 调用；`tool_choice=none`、指定工具不匹配、`parallel_tool_calls=false` 的第二个调用、缺少必需参数、客户端未声明可承接工具时返回明确的失败结果；等待超时自动失败 pending、丢弃线程并 `interrupt`。
- 工具名/参数/结果映射：支持精确名、常见别名、关键词与 `execute` 兜底；`bash`/`read`/`write`/`edit`/`apply_patch`/`file_read`/`file_write`/`mcp_call` 的参数按客户端 schema 映射；结果按 Capy 设备 handler 形状整形（`bash`/`read`/`write`/`edit`/`apply_patch`/`file_read`/`file_write`/`mcp_call`）。
- `execute` 仍是云端工具：模型调用 `execute` 时不再直接外抛；其内部 `tools.capy.bash` 等设备调用会被 hold 并映射到客户端声明的 `execute` 代码（`tools.capy.*` 改写为客户端 `tools.*`）。非设备工具（如 `wait`/`websearch`）保留延迟回退转换，并遵守 `tool_choice`。
- 设备隧道识别 `x-capy-thread` 作为 jam id；`GET /v1/invocations/<id>` 长轮询与 `POST /v1/invocations/<id>/cancel` 已接入；`call.id` 在 Chat Completions、Responses 流式/非流式与 `sniffToolPrefix` 路径中保留，下一轮 `role: tool` 能精确匹配挂起的调用。
- 线程复用条目新增 `heldTool` 并持久化；工具调用首轮即使对话只有 system+user 也会绑定短会话键，下一轮 `role: tool` 能复用同一 jam；续轮完成或失败后清理工具桥上下文与 `NativeToolGuard`。
- 新增 `tests/capy-tool-bridge.test.mjs`（11 条）：工具映射/参数/结果整形、`tool_choice`/`parallel`/缺参拒绝、超时清理、`JamSession`、设备隧道 hold/settle/GET/cancel/refusal、ChatUseCase 首轮 hold 与下一轮 settle 同一 jam 续轮、`execute` 映射、`tool_choice=none` 文本继续。

## 0.2.10 — 2026-12-23

**非流式原生工具调用修复**

- 修复非流式请求（`stream: false`）里原生工具转换出的 `tool` 事件被 `sniffToolPrefix` 当成普通文本的问题：现在 `sniffToolPrefix` 直接识别 `tool` 事件并返回 `{ kind: "tool", calls }`，非流式 `/chat/completions` 与 `/responses` 也能正确返回 `tool_calls` / `function_call`。

## 0.2.9 — 2026-12-23

**原生工具调用与思考拼接修复**

- 修复 opencode 等客户端看不到工具输出、只看到思考内容拼在一起的问题：realtime 流现在识别非 `message_user` 的原生 `tool-call`（`execute`/`read`/`edit`/`write`/`bash`/`wait` 等），不再把它当成「只有思考」而回落正文；原生工具调用会转成客户端工具调用（`execute` 保留代码并把 `tools.capy.*` 改写为客户端 `tools.*`，`bash`/`shell` 映射为 `tools.shell`；`read`/`edit`/`write`/`bash` 等转成客户端 `execute` 代码），同时立即 `interrupt` 当前 Capy 线程并丢弃该线程的复用绑定，下一轮用完整对话新建线程。
- 工具桥请求期间，无头设备隧道拒绝该线程的 Capy 原生机器工具（`bash`/`read`/`write`/`edit`/`file_*`），返回明确提示要求模型改用 JSON 信封；`worktree_ensure`/`worktree_list` 仍放行，避免影响线程工作区初始化。
- 工具提示词在开头和结尾都强调 Capy 原生工具已禁用并列出客户端工具；复用线程每轮追加 JSON 信封提醒。原生工具调用后不再回落思考正文；连续 5 次原生工具调用会中止线程并报错。

## 0.2.8 — 2026-12-23

**取消与孤立线程修复**

- 修复 opencode 停止/断开请求后 Capy 线程仍在运行的问题：`chat.stream` 收尾不再用已经中止的 `run.signal` 调用 `interruptJam`，改用独立的 5 秒超时信号；请求中止或响应流取消时立即取消当前线程；线程创建后若请求已中止，也会立即 `interrupt` 并抛出 `AbortError`。
- 修复取消发生在 `createJam` 返回之前时 `activeThreadId` 尚为空、无法取消的竞态：`onThread` 记住取消标记，线程一旦创建就补发 `chat.cancel`。
- 0.2.6 的空回复重试循环会让 opencode 每次重试都新建一个 Capy 线程（重试时历史只有 system+user，无法派生会话键）；0.2.7 的 reasoning-only 回落已阻止重试，0.2.8 补齐取消路径，确保用户停止后不再留下运行中的线程。

## 0.2.7 — 2026-12-23

**思考循环与空回复修复**

- 修复 opencode 等客户端里模型只输出思考、没有正文/工具调用时反复重试的问题：realtime 流在只有 `reasoning`、随后收到 Capy 的 `empty reply`（或 `done`/`failed`）时，把已累计的思考文本作为正文回落输出，不再把空回复错误抛给客户端触发重试；已有正文或工具调用时不触发。
- 工具提示词明确禁止直接调用 Capy 内置工具（`execute`/`read`/`write`/`edit`/`bash` 等），即使客户端工具同名也走 JSON 信封；`message_user` 仍是唯一允许原生调用的 Capy 工具，避免模型在「用原生工具」和「用客户端工具」之间反复思考。
- 回落正文带 `fallback` 标记，工具嗅探与 `message_user` 清洗不会把它误判成工具信封；回落来自错误时线程标记 `needsProbe`，下次复用前先探测。

## 0.2.6 — 2026-12-23

**请求侧历史清洗**

- 发给 Capy 前清洗 assistant 历史消息里的 `message_user` 工具桥信封：正文 + 信封时删除信封保留正文，只有信封时用 `state: "final"` 文本替换；只采用第一个 final 信封，避免旧历史或模型模仿把 JSON 再带回 prompt。
- 只处理 assistant 的文本 content，不改 user/system/tool 消息，不改 `toolCalls` 与非文本 part；清洗在 `chat.stream` 之前确定性执行，线程复用的 prefix hash / `sentCount` 保持一致。

## 0.2.5 — 2026-12-23

**流式首字延迟与输出清洗**

- 带工具嗅探时 `reasoning` 事件立即产出，不再等正文或工具判定；非工具 JSON 文本在首键不是 `tool_calls` 时立即透传；工具调用在 reasoning 之后以 `tool` 事件进入同一 SSE 流（Chat Completions 发 `tool_calls`，Responses 发 `function_call` 输出项）。
- 清洗模型把 `message_user` 用工具桥 JSON 信封输出的情况：正文已输出则丢弃信封，只有信封则还原其中的 `state: "final"` 文本；工具提示词明确禁止把 `message_user` 放进 JSON 信封。
- 新建线程时 realtime 连接与 `getJam` 检查并行启动；登录/模型列表时后台预热模型目录；SSE 响应带 `cache-control: no-cache, no-transform` 与 `x-accel-buffering: no`。
- 机器工具拒绝消息带上当前模式、允许的文件工具列表和「不要重试」提示，避免模型反复重试被禁用的 `bash`。

## 0.2.4 — 2026-12-23

**机器工具默认开启全部特性**

- 机器工具默认从 `files` 改为 `full`：默认启用 `bash` 等全部机器工具，避免默认配置下工具不可用；需要限制时设 `MAGPIE_CAPY_MACHINE_TOOLS=files`（仅文件类）或 `off`（全部禁用）。`full` 会允许远端下发任意 shell 命令，启动时会打印安全提醒。

## 0.2.3 — 2026-12-23

**附件复用与线程复用边界修复**

- 带图片/文件的请求不再强制新建线程：`/chat/completions` 与 `/responses`（含 `previous_response_id`、`conversation`）中途发附件时继续复用原 Capy 线程，上传后的 `files` 随 `sendMessage` 一起发送；0.2.1 的「Responses 会话复用带附件返回 400」限制已移除。
- 修复 `waitForIdle` 在 `status=idle` 但 `runStatus=failed/waiting` 时误判为空闲的问题，并接受 `runStatus=done`；`previous_response_id` 复用前会先检查线程占用与空闲状态。
- `previous_response_id` 线程忙时返回 503 `upstream_unavailable`（可重试），线程失效/失败时返回 400 `invalid_request` 并提示重发完整对话历史，不再静默新建线程导致上下文丢失；`conversation` 复用失败同样返回明确错误。
- realtime 不可用（`RealtimeClient.isAvailable()` 为 false 或缺少 WebSocket）时禁用线程复用，避免复用请求反复失败；缺少 WebSocket 会标记 60 秒退避。
- 会话头补充 `x-capy-session`、`x-opencode-session`、`session-id`、`session_id`、`x-conversation-id`、`conversation-id`、`x-multi-turn-session-id`、`x-litellm-session-id`、`x-tfy-conversation-id`；`/chat/completions` 也支持 body 的 `conversation`/`conversation_id`/`session_id`/`prompt_cache_key`/`metadata` 会话键。
- 线程复用 `release` 不再每次同步写持久化文件，减少请求结束时的磁盘写入。

## 0.2.2 — 2026-12-23

**线程复用持久化与参考实现对齐**

- 线程复用与 `previous_response_id` 映射按账号持久化到状态目录（`threads-<account>.json`，目录 0700 / 文件 0600，原子替换）；插件重启后仍可继续复用原 Capy 线程与响应 id，过期条目自动丢弃。`MAGPIE_CAPY_THREAD_PERSIST=0` 可关闭持久化。
- 会话键加入客户端指纹（路由 + `Originator` + `User-Agent`），不同客户端即使共用同一个会话头也不会串到同一条 Capy 线程；`previous_response_id` 查询增加账号/组织范围校验。
- 线程空闲判断同时检查 `status` 与 `runStatus`（`status=idle` 但 `runStatus=running` 时继续等待），`jamFailure` 也识别 `runStatus=failed`。
- `POST /app/orgs/{orgId}/jams/{jamId}/message` 载荷对齐真实客户端：显式发送 `mentions: []`、`model: null`、`files: null`、`editOf: null`、`switchTo: null`、`retryOf: null`，并在缺少 `clientKey` 时生成 UUID。
- 参考实现对照：`zuiyi233/capy2api`（持久化会话/响应映射、客户端指纹、`runStatus` 空闲判断、显式 null 字段）、`pingmike2/capy-magpie`（side-thread 与 `jams/delete`）、`grokboot/magpie-capy`（官方公开 API 子代理观测路径）、`techysy/10router`（按凭据持久化 jam 与失效重建）；仅参考行为，未复制代码，详见 `NOTICE.md` 与 `docs/internals.md`。

## 0.2.1 — 2026-12-23

**Responses 会话复用附件保护**

- `/responses` 使用 `previous_response_id` 或 `conversation` 且请求带图片/PDF 附件时，明确返回 400 `invalid_request`（`Responses 会话复用暂不支持带附件的请求`），不再静默新建线程导致上下文丢失；普通 `/responses` 请求、`/chat/completions` 附件与线程复用行为不变。需要带附件继续对话时，请改用完整历史输入或先上传附件后再发起新的会话。

## 0.2.0 — 2026-12-23

**Responses API 与线程复用**

- 新增 OpenAI Responses API 适配：`POST /responses` 支持字符串/数组 `input`、`instructions`、`function` 工具与 `tool_choice`、`reasoning.effort`、`previous_response_id`、`conversation`/`metadata`/`prompt_cache_key` 会话键；非流式返回 `response` 对象，流式输出 `response.created`/`response.output_text.delta`/`response.reasoning_summary_text.delta`/`response.function_call_arguments.delta`/`response.completed` 等事件，工具调用映射为 `function_call` 输出项。
- 新增 Capy 线程复用：同一账号/组织/模型/目标工作区下，按 `x-magpie-session`、`x-magpie-subagent`、`x-magpie-parent-subagent`（以及 `x-opencode-*`、`x-claude-code-*`、`x-session-id` 等回退头）隔离会话；lead 与每个子代理、嵌套子代理各自复用独立线程，历史前缀不匹配、线程忙、附件请求或实时流不可用时自动回退新建线程。
- 复用线程时只发送新增消息（工具请求发送 delta prompt，普通请求发送最后一条 user 文本），通过 `POST /app/orgs/{orgId}/jams/{jamId}/message` 投递；`previous_response_id` 映射到同一线程，`store: false` 不保存响应映射；线程 TTL 默认 30 分钟、最多 256 条，可用 `MAGPIE_CAPY_THREAD_REUSE=0`、`MAGPIE_CAPY_THREAD_TTL_MS`、`MAGPIE_CAPY_THREAD_MAX` 调整。
- 新增 `src/capy/application/conversation.mjs`、`src/capy/protocol/responses.mjs` 与对应测试；`CapyAppClient` 增加 `sendMessage`；`ChatUseCase` 在复用线程时只走 realtime，避免公共 SSE 回放旧事件。

## 0.1.8 — 2026-12-23

**工具桥约束**

- 工具提示词明确要求模型只使用请求里列出的工具，不调用 Capy 内置工具（`execute`/`read`/`write`/`edit`/`bash` 等），需要工具时返回 JSON 信封由客户端执行；避免 Capy 自己跑工具绕过 opencode 的权限、MCP、子代理与技能管理。

## 0.1.7 — 2026-12-23

**思考与输出流适配**

- realtime 消费 Capy 的 `reasoning-start`/`reasoning-delta`/`reasoning-end`，把思考内容转成 OpenAI 兼容的 `delta.reasoning_content`，magpie 里能实时看到思考过程，不再只显示「工作中」。
- `message_user` 支持 `tool-input-start`/`tool-input-delta` 提前解析 `state: "final"` 的文本，并在 `tool-call` 时去重补齐；`tool-input-delta` 的 `input` 也兼容 JSON 字符串。
- 工具前缀嗅探忽略 `reasoning` 事件，带思考的模型仍能正常识别 magpie 工具调用；非流式响应把思考写入 `message.reasoning_content`。

## 0.1.6 — 2026-12-23

**自动项目与工作区**

- 未设置固定环境变量时，按 magpie 请求头 `x-magpie-work-dir` 自动匹配 Capy 项目与设备工作区：读取 `/projects` 与 `/devices`，用最长目录前缀匹配本机已链接的文件夹，再按仓库（或项目名）匹配项目，优先选择已连接的本机桌面端设备并发送 `linked` 工作区；匹配不到时退回无项目线程。
- 无头设备连接前会镜像其他设备上、且本机真实存在的 linked 工作区，支持多个 linked 根目录；`worktree_ensure` 按请求 root 匹配，`createJam` 前按 jam id 绑定工作区根目录，机器工具不再被钉死在空 worktree。
- 固定 `MAGPIE_CAPY_PROJECT_ID`/`MAGPIE_CAPY_WORKSPACE`/`MAGPIE_CAPY_DEVICE_ID` 仍可覆盖自动模式；登录/刷新/模型列表时后台预热项目与设备工作区缓存。

## 0.1.5 — 2026-12-23

**项目与设备工作区**

- `createJam` 支持项目与自定义 `device.workspace`：设置 `MAGPIE_CAPY_PROJECT_ID` 时走桌面端的项目端点 `POST /app/orgs/{orgId}/projects/{projectId}/jams`，不设时走无项目端点；新增 `MAGPIE_CAPY_DEVICE_ID`、`MAGPIE_CAPY_WORKSPACE`（`linked:<目录>`、`worktree[:repo1,repo2]` 或 JSON），默认仍为 `{ kind: "worktree" }`。
- 无头设备配置 `linked` 工作区时，在 `hello` 与 `workspaces-changed` 上报该目录，并把 `worktree_ensure` 与机器工具根目录切到该目录，修复线程落在空 worktree、文件工具被钉死在空目录的问题。
- 设置 `MAGPIE_CAPY_DEVICE_ID` 指向其他设备（例如已登录的 Capy 桌面端设备）时，不再连接插件自己的无头设备。

## 0.1.4 — 2026-12-22

**发布自动化与 CI 修复**

- `release.yml` 改用 npm Trusted Publishing（OIDC，`id-token: write`）并升级到 Node 24，推 `v*` tag 后自动创建 GitHub Release 并发布 npm，不再依赖长期 `NPM_TOKEN`。
- 修复 realtime 测试在 Node 22 CI 下因 `settleTimer` 被 `unref` 导致事件循环提前退出、测试被取消的问题；本地与 CI 均稳定通过。

## 0.1.2 — 2026-12-22

**性能优化**

- 桌面版本探测改为后台进行，首个 `/app` 请求不再等待下载页探测超时（回退 `0.13.1`，探测完成后自动更新后续请求 UA）。
- `createJam` 已返回 `ask` 时跳过额外的 `getJam` 请求，减少一次串行往返并降低 realtime 订阅延迟。
- 登录/刷新/模型列表时后台预热无头设备隧道（`MAGPIE_CAPY_PREWARM_DEVICE=0` 可关闭），首次对话不再等待设备连接与 `connected` 轮询；`dispose` 会中止预热中的连接并关闭待连接设备，避免后台连接挂住进程。
- realtime 识别 `message_user` 的 `state: "final"` 文本并补齐最终回答，同时与 `text-delta` 去重，避免模型只发工具调用时回退公共 SSE 的额外等待。

## 0.1.1 — 2026-12-22

**真实账号联调修复**

- Clerk 会话换票的 `azp` 同时接受桌面端 `capy://app` 与网页 `https://capy.ai`，修复本机导入登录被误判为会话失效。
- `refresh` 返回合并补丁时不再带 `type: "success"`，避免覆盖宿主保存的 `auth.type: "oauth"` 导致 `loader` / `provider.models` 失效。
- realtime 未产出任何文本就结束时回退公共 API SSE，避免订阅晚于运行时返回空内容。
- 真实联调验证：本机导入登录、`refresh`、live models（75 条）、`loader /models`、usage 窗口、非流式与流式对话（realtime 优先 + 公共 SSE 回退）均通过。

## 0.1.0 — 2026-12-22

**初始版本：Capy Desktop 助手（provider id `capy`）**

- 基于 `magpie-plugin-scaffold` 的九钩子结构实现 Capy provider：`config`、三种登录方式、`refresh`、`loader`、`usage`、`checkin`、`provider.models`、`chat.headers` 与 `dispose`。
- 登录：Windows 本机 Capy 客户端导入（DPAPI + AES-256-GCM 解密，只读凭据）、浏览器 CDP 登录（Chrome / Edge / Chromium / Brave）、两框 Cookie 登录（支持 Cookie-Editor JSON、`__client` + `__session`，缺 sessionId 时自动调用 Clerk `/v1/client` 发现 active 会话）。Clerk 换票与发现请求对齐桌面端原生客户端：`_is_native=1`、`__clerk_api_version=2026-08-20`、`_clerk_js_version=6.43.1`、`authorization: Bearer <clientJwt>`、`priority: u=4, i`。
- 按 Capy 桌面端 0.13.1 逆向结论对齐协议：UA 为 `Capy/0.13.1 Chrome/156.0.8078.100 Electron/45.3.3`；`x-capy-client-features` 始终发送完整五项 `message-edit,visual,ads-models,needs-you,tolerant-models`；`x-capy-client-id` 为每账号持久化的 32 位十六进制 UUID；`x-capy-client-timezone` 使用 IANA 时区；`x-capy-client-surface: desktop`；每个 `/app` 请求带随机 `traceparent`；`/events` 等 store worker 端点使用 `x-capy-timezone` 且不带 client-id/sec-ch-ua，与桌面端两套请求头一致。
- `createJam` 载荷对齐当前桌面端：只发送有值字段（不显式 null）、`clientKey` 默认等于 `requestId`（ULID）、`model` 只带 `modelId` 与可选 `reasoningMode`/`modes`、`device` 为 `{ deviceId, workspace: { kind: "worktree" } }`；`promptVariant` 默认不发（桌面端默认 `default`），`MAGPIE_CAPY_PROMPT_VARIANT=minimal` 才显式尝试并在 403 时回退。生产版 0.13.1 不发送 `deviceGrant`，本插件同样不实现。
- 无头设备隧道：WebSocket 握手带 `x-capy-device-sso-refusal: 1`；hello 使用 `clientVersion: "desktop 0.13.1"`、`desktop: true`、持久化 `installId` 与本机 `hardware` 信息（Windows 下探测 `formFactor`/`vendor`/`model`/`modelIdentifier` 及 CPU/内存/OS）；支持 `session-config`、`workspaces-changed`、`ready`、`ping`/`pong` 与 10 秒客户端 ping；设备 token 在 Windows 用 DPAPI 加密，其他平台 0600；机器工具默认 `files`，`MAGPIE_CAPY_MACHINE_TOOLS=full` 才启用 `bash`，`off` 全部禁用。
- 线程详情改为 `POST /app/orgs/{orgId}/jams/by-id` + store worker 请求头，body 为 `{ shapes: { detail: [jamId] } }`，解析 NDJSON/JSON 帧与 `missing`/错误帧。
- realtime WebSocket 优先：连接 `wss://realtime-production.cloud.capy.ai/realtime`，发送 `auth` 与 `subscribe`，消费 `text-delta`、`run-end`、`turn-end` 与 `provider-error`；未产出文本前失败回退公共 API SSE，已产出文本后断开直接报错并中断线程；连接失败退避 60 秒，`MAGPIE_CAPY_REALTIME=0` 可关闭。
- 账号暂停识别与退避：识别 `capy/AccountSuspended`（App 层 403），返回明确提示且不标成登录失效；设备隧道被拒时探测 `/app/me`，确认暂停后不重新配对，并按账号退避 60 秒再试；`promptVariant` 回退不会对暂停账号重复请求。
- OpenAI 兼容层：`/models`、`/chat/completions`、原生 SSE 归一化、工具调用前缀嗅探与严格 JSON 信封、图片/PDF 附件上传、模型目录（62 条静态快照 + 2 条免费广告模型，免费仅按厂商声明）、余额/Token/无头设备额度窗口、错误码词表映射与 `x-magpie-sign-in` / `retry-after` 头。
- 安全：附件 URL SSRF 防护（DNS/私网/端口/userinfo/逐跳重定向）、预签名上传独立约束、代理默认 fail-closed、日志与错误脱敏、路径约束防符号链接与 Windows UNC/设备路径逃逸、请求体 2MB 上限。
- 参考源：`baiz329/magpie-capy-server`（MIT）协议实现转写；`miludeerforest/Capy2API` 仅作 Clerk 会话发现等协议行为参考；完整声明见 [NOTICE.md](./NOTICE.md)。
