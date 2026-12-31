# MAINTENANCE.md —— 维护台账

> 接手前先读这一页，再按 AGENTS.md 的阅读顺序定位。

## 一、身份

| 项 | 值 |
|---|---|
| 仓库 | `wengchengjian/magpie-capy-desktop` |
| npm 包名 | `magpie-capy-desktop` |
| 当前版本 | `0.3.29` |
| provider id | `capy` |
| 显示名 | `Capy 助手` |
| 定位 | Capy AI 的 magpie provider 插件：桌面端 0.14.1 协议对齐、无头设备隧道、三种登录、原生 SSE、OpenAI Responses API、会话线程复用（含子代理隔离、按账号持久化）、图片/PDF 附件 |

## 二、当前状态（2026-12-31）

```text
功能分支    test/cross-platform
版本        0.3.29
协议来源    baiz329/magpie-capy-server（MIT）转写 + Capy 桌面端 0.14.1 逆向对齐
```

| 资产 | 数量 |
|---|---:|
| `src/` 模块 | 32 个（另有 `src/capy/**` 53 个协议实现） |
| `tests/` | 50 个 / 687 条（`node --test` 全过） |
| `docs/internals.md` | 逆向结论、协议字段、安全边界 |

0.3.29 本地与远端验证

- 687 项测试通过，覆盖 Windows、Linux 和 macOS ARM64 离线模拟路径，包括浏览器定位、设备注册、桌面请求头、状态目录与钥匙串选择。
- 插件检查（45/45）、文档检查（4/4）、错误码、UA、隐私扫描、评分卡和打包预演全过；远端 Windows 与 Linux CI 各通过 687/687。

0.3.27 本地验证

- 667 项测试通过（较 0.3.26 新增 4 条广告拦截保活续跑集成测试 `tests/capy-ads-resume.test.mjs`），覆盖多轮长程任务（含工具调用）命中 `ads_required` 后自动弹窗、SSE `: keepalive` 保活、刷新 JWT 自动续跑、`sendMessage` 阶段续跑、超时/中止安全边界及 `CapyAuthPlugin` 实时开关 `wait-on-ads`。
- 已运行 `node scripts/smoke-ads-resume.mjs --ad-ms=2000` 实测真实默认浏览器弹出广告页、连续 SSE `: keepalive` 保活、广告播放完成后同线程自动续跑完 3 阶段长程任务（3.09s 退出 0）。
- 插件检查（45/45）、文档检查（4/4）、错误码、UA、隐私扫描、评分卡与打包预演全过。

0.3.26 本地验证

- 663 项测试通过（较 0.3.25 新增 2 条额度卡片与路由权重回归测试 `tests/capy-ux.test.mjs`），覆盖纯免费广告账号 `Free (Ads)` / `used: 0` 展示、混合账号 `notModels`/`models` 窗口分离、余额字段别名、显示名缩短为 `Capy 助手`、精简 `Token`/`无头设备` 文案以及 `auth.usage()` 降级兜底不误判。
- 插件检查（45/45）、文档检查（4/4）、错误码、UA、隐私扫描、评分卡与打包预演全过。

0.3.25 本地验证

- 661 项测试通过（较 0.3.24 新增 4 条抗中断回归测试 `tests/capy-anti-interruption.test.mjs`），覆盖 `sessionJwt` 强制换新、`ToolBridgeHub` 挂起工具期间暂停实时流空闲超时、`RealtimeClient` 心跳重试容忍单次抖动、以及 `HeadlessDevice` 意外断链自动重连与并发 `AbortSignal` 隔离。
- 插件检查（45/45）、文档检查（4/4）、错误码、UA、隐私扫描、评分卡与打包预演全过。

0.3.24 本地验证

- 657 项测试通过（较 0.3.23 新增 6 条 UX 专项测试 `tests/capy-ux.test.mjs`），覆盖 `-ads` 友好展示名与相近模型推荐、十亿级 Token `B` 单位与真实额度进度条、Cookie 登录兼容 cURL/多行请求头/裸 JWT、多组织 `MAGPIE_CAPY_ORG_ID` 与报错列出组织清单、`ConversationRegistry.acquire` 0ms 事件唤醒与即时取消、`threadState` 即时取消及广告报错差异化提示。
- 插件检查（45/45）、文档检查（4/4）、错误码、UA、隐私扫描、评分卡与打包预演全过。

0.3.23 本地验证

- 651 项测试通过（较 0.3.22 新增 16 条：5 条 Codex/Claude DeepSeek `-ads` 离线集成测试 + 11 条审查修复回归测试），覆盖 `open-on-ads` 实时开关与 `spawn` 异步错误、Public SSE 广告校验 403、`CatalogUseCase` 认证透出与并发单飞、`listModels` 严格零价判断、`threadState` HTTP 402、驼峰工具名归一化、`parallel_tool_calls` 透传、O(n) 增量信封扫描与尾部 `{` 保留、正文后内部 `message_user` 思考抑制、Responses `reasoning` 项关闭顺序、`estimateTokens` / `SseParser` / `WorkspaceResolver` 优化。
- 已运行 `node scripts/smoke-codex-claude-ads.mjs` 实测本地 `codex` 与 `claude` 使用 `capy/deepseek/deepseek-v4.1-flash-ads`（4/4 通过）及 `capy/deepseek/deepseek-v4.1-flash-1214-ads`（工具读取 `package.json` 版本均通过）。
- 插件检查（45/45）、文档检查、错误码、UA、隐私扫描、评分卡、打包预演与维护台账检查全过。

0.3.22 本地验证

- 635 项测试通过（较 0.3.21 新增 7 条回归单测），覆盖思考流 `{"tool_calls":...}` 跨分片清洗、`turn-start` 思考换行分隔、32 MB 请求体 / 2000 消息上限、`-ads` 广告拦截快速失败（`403 upstream_error` + 独立线程链接 + `open-on-ads` 自动拉起浏览器）以及 `CatalogUseCase` 桌面端 `/app/models` 重试、15 秒降级短缓存与 `forceRefresh` 恢复。
- 已在本地 Magpie 网关实测 `capy/deepseek/deepseek-v4.1-flash-1214-ads`（流式、非流式与 `magpie provider test` 全通）。
- 插件检查、文档检查、错误码、UA、隐私扫描与维护台账检查全过。

0.3.21 本地验证

- 628 项测试通过（较 0.3.20 新增 8 条回归单测），覆盖桌面端 `/app/models` 免费/广告模型目录拉取、`context_scan` / `workspace_index` 内部接口、`isInternalWorktreeProbe` 防止 worktree 探测被 `toolBridge` 劫持、`shapeClientResult("bash")` 结构化退出码解析、`RealtimeClient` 非进展 delta 不重置空闲超时与 `run-end` 状态处理、`JamSession.waitSubscribed` 快速失败以及 `getJam` 解析 `servedModel`。
- 已通过 `codex-cli` 实测 `capy/deepseek/deepseek-v4.1-flash-1214-ads`（基础问答、联网检索与本地工作目录读取权限验证），零报错命令且无卡死。
- 插件检查、文档检查、错误码、UA、隐私扫描与维护台账检查全过。

0.3.20 本地验证

- 620 项测试通过（较 0.3.19 新增 22 条回归单测），覆盖流式报错/工具调用/异常 `enqueue` 锁释放、中断优先于解锁、服务端卡 `busy` 轮换、`threadState` 401/403/429/402/5xx/`empty` 分类、非流式 `sniffToolPrefix` 异常透传、无头设备 `pong` 超时断链与 `streams` 清理、共享 `inflight` `AbortSignal` 隔离、实时流按账号退避与 90s 空闲超时、`ToolBridge` 并行工具续轮竞态、`NativeToolGuard` TTL/容量上限、Clerk 403/408、`refresh` 503 抖动与 `requestJson`/公共 SSE 中止。
- 插件检查、文档检查、错误码、UA 与隐私扫描全过。

0.3.19 本地验证

- 598 项测试通过，覆盖设备握手版本、探测期间关闭、账号模型目录、订阅窗口和静态快照。
- 插件检查 45 项通过，文档检查 4 项通过，错误码、UA 和隐私扫描通过，自动评分 65/65。
- 打包清单包含 171 个文件，含协议实现、静态模型表和文档。

历史验证（0.3.18）

- `node --test`：596 通过 / 0 失败（43 个测试文件）；
- `node scripts/check.mjs`：45 通过 / 0 警告 / 0 失败；
- `node scripts/check-error-codes.mjs .`：0 失败；
- `node scripts/check-ua.mjs .`：0 失败 / 0 警告；
- `node scripts/check-docs.mjs`：4 通过 / 0 失败；
- `node scripts/privacy-scan.mjs`：PASS（0 处）；
- `node scripts/score.mjs`：身份门通过，自动分 65/65；
- `npm pack --dry-run`：171 个文件，`docs/internals.md`、`src/capy/**`、`src/capy/application/tool-bridge.mjs` 与 `jam-session.mjs` 均在包内；
- npm 发布：`magpie-capy-desktop@0.3.18` 已发布（dist.shasum `7fd4b80680b6f922caf8d5ef0239130e7485c675`；`latest` 已指向 `0.3.18`；由 `release.yml` 通过 npm Trusted Publishing 自动发布）；`0.3.17` 的 dist.shasum 为 `026dab21ea2d628deb8ed2103d71240c41ff70ef`；`0.3.16` 的 dist.shasum 为 `228d1c118429118d95d39e34e44b982acef9b25d`；`0.3.0` 的 dist.shasum 为 `ce94d529ce26b3911e01b57547c2d8f779818add`；`0.2.10` 的 dist.shasum 为 `ecd9b94355fc80f570ed86ca82ef291310c73c2c`；`0.2.9` 的 dist.shasum 为 `cb6e61613dcb1ca702ab78f1b3d86efce60e45d2`；`0.2.8` 的 dist.shasum 为 `fe1b1340ffe8e78d65aac5e0bf561f4fa48226b4`；`0.2.7` 的 dist.shasum 为 `ecfb60467328bf0cb7b6a6182dd03d6f0e147af8`；
- GitHub Release `v0.3.18` 已创建：https://github.com/wengchengjian/magpie-capy-desktop/releases/tag/v0.3.18（release workflow `51321426153` 成功）；`v0.3.17`：https://github.com/wengchengjian/magpie-capy-desktop/releases/tag/v0.3.17（release workflow `51318427278` 成功）；`v0.3.16`：https://github.com/wengchengjian/magpie-capy-desktop/releases/tag/v0.3.16（release workflow `51316855827` 成功）；`v0.3.0`：https://github.com/wengchengjian/magpie-capy-desktop/releases/tag/v0.3.0（release workflow `51307507819` 成功）；`v0.2.10`：https://github.com/wengchengjian/magpie-capy-desktop/releases/tag/v0.2.10；`v0.2.9`：https://github.com/wengchengjian/magpie-capy-desktop/releases/tag/v0.2.9；`v0.2.8`：https://github.com/wengchengjian/magpie-capy-desktop/releases/tag/v0.2.8；`v0.2.7`：https://github.com/wengchengjian/magpie-capy-desktop/releases/tag/v0.2.7；
- `node scripts/check-maintenance.mjs`：8 通过 / 0 警告 / 0 失败；
- 真实联调：本机导入登录、`refresh`、live models（75 条）、`loader /models`、usage 窗口、非流式与流式对话（realtime 优先 + 公共 SSE 回退）均通过；
- 性能实测：后台预热后首次对话 `device.ensure` 从约 5~7 秒降到 0ms；`createJam` 返回 `ask` 时跳过 `getJam`；realtime `message_user` final 可直接补齐最终文本；
- 工作区：`createJam` 支持项目端点与 `device.workspace`（`linked`/`worktree`），无头设备配置 `linked` 工作区时上报并在该目录执行机器工具；
- 真实 app API 校验：`POST /app/orgs/{orgId}/projects/{projectId}/jams` 接受 `device.workspace` 的 `linked` 与 `worktree` 形状（用不存在的模型触发 `ModelSelection.Rejected`，未创建线程）；无项目端点对 `linked` 工作区返回 `A thread without a project runs on a device in a new folder, not a linked one`；
- 自动解析：用真实账号只读验证 `WorkspaceResolver`：`F:\project\tlbb-rewrite` 与子目录解析到 TLBB 项目 + 桌面端设备 + linked 工作区，`F:\project\magpie-capy` 按项目名解析到 magpie-capy 项目，未知目录返回空；`x-magpie-work-dir` 为 percent-encoded，已解码并支持 Windows `/mnt/<盘符>` 路径；
- 工具桥：提示词开头和结尾都明确要求模型只使用请求里的工具、不调用 Capy 内置工具；Capy 内置工具由服务端定义，插件无法从 API 禁用，可用 `MAGPIE_CAPY_PROMPT_VARIANT=minimal` 或 `MAGPIE_CAPY_MACHINE_TOOLS=off` 降低其可用性；工具桥请求期间 `NativeToolGuard` 按 jam 拒绝未声明的原生机器工具（`worktree_ensure`/`worktree_list` 放行）；0.3.0 起设备工具调用走 hold/settle：设备隧道挂起 `/v1/invocations`，`ToolBridgeHub` 映射成客户端 `tool_calls`，下一轮 `role: tool` 结果整形回填后同一 jam 继续，不再 `interrupt` 重建线程；`tool_choice`/`parallel_tool_calls`/缺参/未声明工具拒绝；
- Responses API：`/responses` 非流式/流式/工具调用/未知 `previous_response_id` 路由测试通过；`parseResponsesRequest` 与 `encodeResponses*` 单测通过；`previous_response_id`/`conversation` 带附件时继续复用线程并发送 `files`；线程忙/等待返回 503 且保留映射，线程 `failed` 复用同一线程重试，线程不存在返回 400 并丢弃映射，不静默新建线程；
- 线程复用：lead/子代理/嵌套子代理 key 隔离、前缀不匹配回退、`sendMessage` 404 回退、中途带附件复用并发送 `files`、`previous_response_id` 复用、realtime 失败不回退公共 SSE 且保留映射、首次请求失败重试复用、并发占用 503、重复请求复用、`threadState` 忙/缺失/失败分类、模型 404 不当作线程丢失均通过单测；
- 0.2.3 新增能力（附件复用、`waitForIdle` 失败/等待顺序修复、`previous_response_id` 占用/失效错误、realtime 不可用禁用复用、会话头/body 会话键扩展）通过离线单测与路由测试；真实 Capy 账号端到端联调未在本轮重跑。
- 0.2.4：机器工具默认改为 `full`（默认启用 `bash` 等全部特性）；`MAGPIE_CAPY_MACHINE_TOOLS=files` 只允许文件类，`off` 全部禁用；离线单测通过。
- 0.3.18：工具等待超时与原生工具后流报错也保留线程映射——超时仍失败 pending 并 `interrupt` 当前轮次，但保留映射并标记 `needsProbe`，带工具结果重试复用同一 jam；原生工具后流报错（非工具桥与延迟回退路径）错误分支保留映射，正常完成仍按原行为丢弃；新增 2 条回归测试（共 596 条）。
- 0.3.17：原生工具连续调用超限（>5 次）不再丢弃线程映射——只中止当前轮次并报错，保留映射并标记 `needsProbe`，重试复用同一 jam；显式 `interrupt` 成功后收尾不再重复中断；新增 1 条回归测试（共 594 条）。
- 0.3.16：会话中途出错不再新建线程——实时流失败、`sendMessage` 失败、线程 `failed`、读取线程详情失败等错误保留线程映射并标记 `needsProbe`，重试复用同一 jam；首次请求失败绑定 `sentCount = messages.length - 1`；同一会话键被占用时 Chat Completions 返回 503 而不是新建线程；`threadState` 区分 `idle`/`failed`/`waiting`/`missing`/`busy`/`aborted`，`failed` 允许复用、`waiting`/`busy` 返回 503 且保留映射、`missing` 才丢弃；`previous_response_id`/`conversation` 线程 `failed` 改为复用同一线程重试；同一会话重复请求复用同一线程；模型 404 不再被当作线程丢失；外层错误路径清理工具桥与 `NativeToolGuard`；新增 10 条回归测试。
- 版本号说明：本地存在模板仓库遗留的 `v0.3.1`–`v0.3.15` tag（指向模板提交，未推到 origin），为避免 tag 冲突，0.3.0 之后直接使用 0.3.16。
- 0.3.0：hold/settle 工具桥——设备隧道挂起 `/v1/invocations`，把 `bash`/`read`/`write`/`edit`/`apply_patch`/`file_read`/`file_write`/`mcp_call` 映射成客户端 `tool_calls`；下一轮 `role: tool` 结果按 Capy 设备 handler schema 整形并回填，同一 jam 继续，不再 `interrupt` 重建线程；`tool_choice`/`parallel_tool_calls`/缺参/未声明工具拒绝；`execute` 内部设备调用映射到客户端 `execute` 代码；`x-capy-thread` 识别 jam id，`GET /v1/invocations/<id>` 长轮询与 `cancel` 接入；`call.id` 在 Chat Completions / Responses / `sniffToolPrefix` 保留；线程复用条目持久化 `heldTool` 并支持短会话键；新增 `tests/capy-tool-bridge.test.mjs` 11 条。
- 0.2.10：非流式原生工具调用修复——`sniffToolPrefix` 直接识别 `tool` 事件并返回 `{ kind: "tool", calls }`，非流式 `/chat/completions` 与 `/responses` 也能正确返回 `tool_calls` / `function_call`。
- 0.2.9：原生工具调用与思考拼接修复——realtime 识别非 `message_user` 的 `tool-call` 为 `native_tool`，不再触发思考回落；`execute` 转成客户端 `execute`（`tools.capy.bash`/`shell` → `tools.shell`，其余 `tools.capy.*` → `tools.*`），`read`/`edit`/`write`/`bash` 等转成客户端 `execute` 代码；转换后立即 `interrupt` 线程并丢弃复用绑定；工具桥期间 `NativeToolGuard` 拒绝原生机器工具；连续 5 次原生工具调用中止并报错。
- 0.2.8：取消与孤立线程修复——`chat.stream` 收尾改用独立 5 秒超时信号调用 `interruptJam`，不再用已中止的 `run.signal`；请求中止/响应流取消立即取消当前线程；线程创建后若信号已中止立即 `interrupt` 并抛 `AbortError`；`onThread` 记住取消标记，覆盖 `createJam` 返回前已取消的竞态。
- 0.2.7：思考循环与空回复修复——realtime 只有 `reasoning` 后收到 `empty reply`（或 `done`/`failed`）时把思考文本作为正文回落输出，避免 opencode 反复重试；工具提示词禁止直接调用 Capy 内置工具（`message_user` 除外），避免模型在原生工具与客户端 JSON 信封之间反复思考；回落正文带 `fallback` 标记，工具嗅探不误判；错误回落时线程标记 `needsProbe`。
- 0.2.6：请求侧历史清洗——发给 Capy 前清洗 assistant 文本 content 里的 `message_user` 工具桥信封（正文 + 信封删信封，只有信封还原 `state: "final"` 文本，只取第一个 final 信封）；不改 user/system/tool、`toolCalls` 与非文本 part；清洗在 `chat.stream` 之前确定性执行，线程复用 prefix hash / `sentCount` 保持一致。
- 0.2.5：流式首字延迟与输出清洗——带工具嗅探时 `reasoning` 立即产出、非工具 JSON 文本立即透传、工具调用在 reasoning 后以 `tool` 事件进入同一 SSE 流；清洗正文后的 `message_user` 工具桥信封（正文已输出则丢弃，只有信封则还原 `state: "final"` 文本）；工具提示词禁止把 `message_user` 放进 JSON 信封；新建线程时 realtime 连接与 `getJam` 并行；登录/模型列表时后台预热模型目录；SSE 带 `x-accel-buffering: no` 与 `no-transform`；机器工具拒绝消息带当前模式、允许工具列表与「不要重试」提示。
- 思考流：用真实账号只读连接 realtime 验证运行中的线程会持续发送 `reasoning-delta`，插件已转成 `reasoning_content`；`message_user` 的 `tool-input-delta` 与 `tool-call` 去重补齐最终文本。

## 三、下一步

- 如需 GitHub Release / tag，按 `UPDATING.md` 走分支 / PR / tag / Release 流程；
- 继续观察 realtime `turn-end`/`provider-error` 与附件上传的真实样本。

## 四、硬约束

- 不要打印或提交任何真实凭据：`%APPDATA%\Capy` 下的 `session-credential.json`、`Local State`、`device-credentials.json`、Cookie、JWT、`capy_`/`capyd_` token、代理 URL 凭据。
- 不要用用户本机已登录的 Capy 账号做真实对话、建线程、创建 API key 或设备配对，除非用户明确同意。
- 机器工具默认 `full`；可用 `MAGPIE_CAPY_MACHINE_TOOLS=files` 只允许文件类，`off` 全部禁用。
- 错误码输出必须落在 `ERROR-CODES.md` 词表内；内部语义名不得直接作为 OpenAI `code` 输出。
- 出站请求必须显式带桌面端 UA；远程 URL 与 UA 常量集中在 `src/capy/adapters/capy/`。
