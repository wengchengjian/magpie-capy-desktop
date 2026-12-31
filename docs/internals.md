# 实现细节与逆向结论

本文记录 `magpie-capy-desktop` 的协议对齐依据、Capy 桌面端 0.14.1 的逆向结论，以及安全边界。README 只保留用户需要知道的内容。

## 1. 逆向对象与范围

- 本机 Capy 桌面端版本：`0.14.1`，Electron `45.3.3`，Chromium `156.0.8078.100`。
- 主进程：`resources/app.asar` 解包后的 `out/main/main.js`；渲染层：`resources/renderer/assets/index-*.js`、`jams-*.js`、`palette-*.js`、`store.worker-*.js` 等。
- 逆向只读取安装包与公开协议字段，不读取或输出本机 `%APPDATA%\Capy` 下的任何凭据值。
- 本插件不拿本机已登录账号做真实对话或建线程；真实联调需要单独确认。

## 2. 桌面端请求头

渲染层统一请求头构造器（`index-*.js` 中的 `oVe`）为 `/app` 请求添加：

| 头 | 桌面端行为 | 本插件 |
|---|---|---|
| `x-capy-client-features` | 桌面端 `JA` 固定五项：`message-edit,visual,ads-models,needs-you,tolerant-models` | 始终发送完整五项；不再按广告模型条件拼接 |
| `x-capy-client-id` | `localStorage["capy-web:client-id"]`，由 `crypto.randomUUID().replaceAll("-", "")` 生成并持久化，32 位十六进制 | 每账号生成并持久化 32 位十六进制；旧记录用 `sha256(uid:orgId:clientJwt)` 前 32 位稳定回退 |
| `x-capy-client-timezone` | `Intl.DateTimeFormat().resolvedOptions().timeZone` | 使用运行时 IANA 时区，回退 `UTC` |
| `x-capy-client-surface` | `desktop`（`window.capyDesktop` 存在时） | 固定 `desktop` |
| `user-agent` | Electron 桌面 UA 随 Windows、macOS、Linux 切换 | App 请求和设备握手共用下载页版本探测器，初始值为 `0.14.1` |
| `sec-ch-ua-platform` | Chromium 的平台提示 | App 请求按系统发送 `"Windows"`、`"macOS"` 或 `"Linux"` |
| `origin` | `capy://app` | `capy://app` |
| `sec-ch-ua` | Chromium 156 的 GREASE 品牌 + `Chromium` 156 | `"Not:A-Brand";v="8", "Chromium";v="156"` |
| `sec-fetch-*` | `empty` / `cors` / `cross-site` | 同左 |
| `accept-language` | 参考抓包为 `en-US` | `en-US` |
| `priority` | `u=1, i` | `u=1, i` |
| `traceparent` | 观测 SDK 在非 `/telemetry/` 请求上逐请求生成 `00-<32hex>-<16hex>-01` | 每个 `/app` 请求生成同格式随机 `traceparent` |

注意：桌面端实际有两套请求头，不能混用：

- **主 App 客户端（`oVe`）**：`x-capy-client-id`、`x-capy-client-timezone`、`sec-ch-ua`、`sec-ch-ua-mobile`、`sec-ch-ua-platform`、`accept: */*`、有 body 时才带 `content-type: application/json`、`traceparent`、`x-capy-client-features`、`x-capy-client-surface`。用于 `PUT /app/orgs/.../jams/.../read`、`createJam`、`interrupt` 等主 App 请求。
- **store worker（`buildClientHeaders`）**：`x-capy-timezone`、`x-capy-client-features`、`x-capy-client-surface`、`traceparent`、`accept: application/json`（或 `application/x-ndjson`）、有 body 时才带 `content-type`；**不带** `x-capy-client-id`、`x-capy-client-timezone`、`sec-ch-ua`。用于 `GET /app/orgs/.../jams/.../events`、`POST /app/orgs/.../jams/by-id`、`POST /app/orgs/.../threads`、`/telemetry/*` 等 store worker 请求。

本插件按端点选择：`getJamEvents` 与 `getJam`（`POST /jams/by-id`）使用 `storeHeaders`，其余 `/app` 请求使用 `clientHeaders`。2026-12-22 本机 mitmproxy 实测确认：`GET /events` 走 store worker 头，`PUT /read` 走主 App 头，`POST /telemetry/*` 走 store worker 头且不带 `traceparent`。

### 2.1 实测抓包与残余信号

2026-12-22 本机 mitmproxy 抓包（只记录脱敏后的头与 body 形状）确认了以下差异并已修正：

- Clerk 原生换票请求：`POST /v1/client/sessions/{id}/tokens?_is_native=1&__clerk_api_version=2026-08-20&_clerk_js_version=6.43.1`，`authorization: Bearer <clientJwt>`，`origin: capy://app`，`content-type: application/x-www-form-urlencoded`，`priority: u=4, i`，无 `accept`、无 `cookie`、空 body；响应带 `authorization` 时更新 `clientJwt`。
- 主 App 与 store worker 两套头：`PUT /read` 走主 App 头（`x-capy-client-id`、`x-capy-client-timezone`、`sec-ch-ua`、`accept: */*`、有 body 才带 `content-type`）；`GET /events`、`POST /jams/by-id`、`POST /threads`、`GET /models/connections`、`POST /telemetry/*` 走 store worker 头（`x-capy-timezone`、`accept: application/json` 或 `application/x-ndjson`、无 client-id/sec-ch-ua、无 body 不带 `content-type`）。
- `traceparent` 在非 `/telemetry/` 请求上逐请求生成；`/telemetry/*` 不带。
- `getJam` 改为 `POST /app/orgs/{orgId}/jams/by-id` + store worker 头，body 为 `{ shapes: { detail: [jamId] } }`，`accept: application/x-ndjson`，解析 NDJSON/JSON 帧中的 `detail` 记录、`missing` 与错误帧。
- realtime WebSocket 已实现（见 §4.1）：连接 `wss://realtime-production.cloud.capy.ai/realtime`，`auth` + `subscribe`，消费 `delta` 中的 `llm-event`/`run-end`/`turn-end`。
- 设备隧道 `hardware` 已补桌面端字段：Windows 下用 PowerShell/CIM 探测 `formFactor`/`vendor`/`model`/`modelIdentifier`，并保留 `chip`/`cpuCores`/`memoryBytes`/`osName`/`osVersion`。

仍未对齐或未验证的残余信号：

- **telemetry**：桌面端每 60 秒向 `/app/orgs/{orgId}/telemetry/metrics` 与 `/spans` 上报；本插件不上报。若服务端把「有桌面头但从不 telemetry」当信号，这是最大残余差异。
- **acquisition**：桌面端在 `/me/acquisition` 带 `x-capy-acquisition-release: <version>`；本插件不调用该端点。
- **`createJam` / `interrupt`**：抓包窗口内没有出现新建线程或中断请求；按主 App 头推断，未实测。
- **realtime 真实连接**：已用真实账号验证连接、`subscribed` 与 `run-end`；订阅晚于运行结束时可能收不到 `text-delta`，已通过回退公共 SSE 兜底。`turn-end` 顺序、auth 失败关闭码与 `provider-error` 字段形状仍需更多样本。

### 2.2 残余信号影响评估

以下判断基于桌面端客户端行为，不是服务端检测逻辑的实证；服务端是否真的据此判定无法从客户端代码确认。

| 残余信号 | 桌面端是否必发 | 服务端可见性 | 对反代的影响 | 建议 |
|---|---|---|---|---|
| telemetry `/telemetry/metrics`、`/spans` | 是，`$S.active()` 在桌面端为真时每 60 秒上报 | 高：同一 JWT、同一 org、固定节奏 | **中低**：可作为「桌面头齐全但从不遥测」的辅助指纹；但遥测本身是客户端可关闭/可失败的观测数据，单独据此封号证据不足 | 若追求高一致性可发最小合法遥测；涉及伪造遥测与隐私，需单独决定；否则接受 |
| realtime WebSocket | 有 active viewer 时建立并订阅 | 中：独立域名与连接 | **已消除**：已实现 realtime 优先，未产出文本前失败或空结束回退公共 SSE；连接失败退避 60 秒 | 保持；真实账号已验证连接与 `subscribed` |
| acquisition `/me/acquisition` | 仅新账号 48 小时内、且 GPC 未拒绝时 | 低：只影响新账号 | **低**：老账号桌面端也不一定调用 | 不实现 |
| `getJam` 用 `GET /jams/:jamId` 主 App 头 | 桌面端 shape 拉取走 `POST /jams/by-id` store worker | 中：端点与头集合可见 | **已消除**：已改为 `POST /jams/by-id` + `storeHeaders` + NDJSON 解析 | 保持 |
| 设备隧道 `hardware` 缺 `vendor`/`model`/`modelIdentifier`/`formFactor` | 桌面端 PowerShell 探测后发送；schema 全部可选 | 中：hello 可见 | **已消除**：Windows 下 PowerShell/CIM 探测并映射桌面端字段；探测失败回退 Node 基础字段 | 保持 |
| `session-config` 的 `bearer`/`transferSecret`/`pushReports`/`presignedParts`/`driveEngine`/`timeoutUntil`/`redial`/`trust`/`priorState` | 桌面端按功能使用 | 中：服务端下发 | **低**：聊天链路不需要；忽略不影响 createJam/SSE | 不处理 |
| `promptVariant` 默认值 | 桌面端默认 `default`，实验未开时不发 | 高：createJam body | **已消除**：本插件默认不发，`minimal` 仅显式开启 | 保持 |
| `x-capy-device-sso-refusal` | 是，WebSocket 握手固定发送 | 高：握手头 | **已消除**：已发送 `1` | 保持 |
| `installId` 格式 | 是，`inst_` + 32 hex | 高：hello | **已消除**：已改为 32 hex | 保持 |
| `traceparent` | 非 `/telemetry/` 请求逐请求发送 | 高：请求头 | **已消除**：主 App 与 store worker 均发送 | 保持 |
| Clerk 原生换票/发现 | 是，Bearer + `_is_native=1` + 6.43.1 | 高：Clerk 请求 | **已消除**：已对齐 | 保持 |
| store worker 头集合 | 是，`/events`、`/jams/by-id` 等 | 高：请求头 | **已消除**：`getJamEvents` 与 `getJam` 已用 `storeHeaders` | 保持 |

### 2.3 其他插件/用户的封禁报告

公开可查的 Capy 封禁/暂停报告很少，且都来自对齐不完整的实现：

| 来源 | 报告内容 | 该实现的设备隧道/请求头状态 | 对本次实现的含义 |
|---|---|---|---|
| `baiz329/magpie-capy-server` | README 2026-11-23 写明作者 Capy 账号已被封；仓库 2026-11-20 创建，v0.3（11-21）已加桌面端请求头对齐，v0.3.2（11-23）补封号警告 | 设备隧道 hello 仍写 `clientVersion: "magpie-headless 1.0"`，无 `desktop`/`installId`/`hardware`；握手只带 `authorization`，无 UA、无 `x-capy-device-sso-refusal`；App features 只有 `message-edit,visual`（ADS 才加 `ads-models`），无 `traceparent` | 其“已完全按桌面端对齐”的说法不成立；封号不能证明“完全对齐也会被封”，但说明只对齐 App 头、不对齐设备隧道不够 |
| `B1NXiN/Capy-Proxy` | README 写明作者本人遇到过 `capy/AccountSuspended`：登录态还在、JWT 也能换，但 app 层 403；设备隧道握手也被拒。仓库 2026-11-20 创建，初始提交 2026-11-22 已记录该现象 | App 头只有 `x-capy-client-surface: desktop` 与 `x-capy-client-features: message-edit,visual,ads-models`，无 timezone/UA/origin/sec-ch-ua/traceparent；clientId 为 `relay...` 而非 32-hex；Clerk JS 5.50.0 且走网页式 origin/referer/cookie；隧道握手只带 `authorization`，hello 的 `clientVersion` 为 `0.1.0`，无 `desktop`/`installId`/`hardware` | 它没有使用任何公开 API（只走 `/app` + 设备隧道），仍被暂停；说明公开 API 不是被暂停的必要条件，设备隧道/App 层本身就是执行点。其对齐同样很弱，不能证明完全对齐也会被封 |
| NodeLoc 帖子（2026-12） | 作者称“反代很复杂并且并发和封号不咋样”，因此改用官方客户端；未给出具体错误或触发条件 | 未提供实现细节 | 仅作行为/并发风险的旁证，不能定位信号 |
| `haohaomin/capy2api-go` README | 同一账号并发 ≥3 会被上游排队（首字固定约 90 秒），建议并发 ≤2 | 未报告封号 | 并发是明确的上游行为限制；高频/高并发可能放大风控，但未证实直接导致封号 |
| `pingmike2/capy-magpie`、`zuiyi233/capy2api` | 2026-12-17/19 新建，未见封号报告 | 新项目，样本时间短 | 不能作为“安全”证据 |

目前没有公开报告能证明以下任一项是封禁触发器：telemetry 缺失、acquisition 缺失、`session-config` 可选字段、API key 生命周期。realtime、`getJam` 端点与设备隧道 `hardware` 字段已按桌面端补齐，但同样没有公开证据表明它们曾是封禁触发器。唯一被公开确认的服务端封禁信号是 `capy/AccountSuspended`：`GET /app/me` 返回 403，JSON `_tag` 为 `capy/AccountSuspended`；此时 Clerk 登录仍有效，但 App 接口与设备隧道都会被拒。

## 3. createJam 载荷

0.13.1 渲染层构造器（`palette-*.js` 中的 `N0`）只写入有值字段，缺失字段为 `undefined`，JSON 序列化时省略，不是显式 `null`。

本插件发送：

```json
{
  "jamId": "jam_<ULID>",
  "requestId": "<ULID>",
  "message": "<prompt>",
  "files": [{ "fileId": "...", "name": "...", "mediaType": "...", "sizeBytes": 123 }],
  "clientKey": "<与 requestId 相同的 ULID>",
  "model": { "modelId": "...", "reasoningMode": "high" },
  "device": {
    "deviceId": "device_...",
    "workspace": { "kind": "linked", "root": "F:\\project\\tlbb-rewrite" }
  }
}
```

- 项目不在 body 里：桌面端有项目时走 `POST /app/orgs/{orgId}/projects/{projectId}/jams`，无项目时走 `POST /app/orgs/{orgId}/jams`。`MAGPIE_CAPY_PROJECT_ID` 设置后本插件走项目端点；不设时走无项目端点。
- `device.workspace` 来自 `MAGPIE_CAPY_WORKSPACE`，支持 `linked`（`root`，可选 `roots` 映射）与 `worktree`（可选 `repos`、`base`、`startFromOrigin`、`root`）；不设时由自动解析决定，匹配不到才用 `{ "kind": "worktree" }`。`MAGPIE_CAPY_DEVICE_ID` 可覆盖 `device.deviceId`，此时插件不再连接自己的无头设备。
- `files`、`promptVariant`、`reasoningMode` 仅在存在时出现。
- `model.modes` 仅在需要时出现；`model.reasoningMode` 只在模型声明的 `reasoningModes` 内发送。

### 3.1 自动项目/工作区解析

未设置 `MAGPIE_CAPY_PROJECT_ID`、`MAGPIE_CAPY_WORKSPACE`、`MAGPIE_CAPY_DEVICE_ID` 时，`ChatUseCase` 按每次请求的 `x-magpie-work-dir` 自动解析目标：

- magpie 在插件 fetch 上带 `x-magpie-work-dir`（percent-encoded 的 agent 工作目录）与 `x-magpie-work-git`；插件只读取，不转发给 Capy。Windows 下 `/mnt/<盘符>/...` 会转成 `<盘符>:\...`。
- `WorkspaceResolver` 调用 `GET /app/orgs/{orgId}/projects` 与 `GET /app/orgs/{orgId}/devices`，按账号缓存 60 秒（完全失败时只缓存 5 秒）。
- 用最长目录前缀把 `workDir` 匹配到某个设备的 `workspaces[].root`；再用该工作区的 `repos`（为空时尝试 `git remote origin`）匹配项目仓库，匹配不到时用目录名匹配项目 `name`/`code`。
- 自动匹配只接受绝对路径。Windows 盘符或 UNC 路径按 Windows 规则比较，POSIX 路径区分大小写。等价目录按本机主机名、已连接的外部设备、无头设备排序，使用所选设备的目录和仓库匹配项目。离线设备的目录格式与本机一致时才能交给本机无头设备。
- 匹配成功返回 `{ projectId, deviceId, workspace: { kind: "linked", root } }`；匹配不到返回空，退回无项目线程。
- 固定环境变量任意一个存在时，自动解析整体关闭，按固定值发送。
- `clientKey` 当前桌面端默认等于 `requestId`；旧版抓包（0.9.2）曾使用独立 UUID，0.14.1 仍使用相同字段。
- `deviceGrant`：桌面端在创建 device jam 前会尝试签 `thread-grant`，但生产版 0.13.1 只对 staging tunnel host 配置了 device trust pin；生产 tunnel host 没有 pin，device trust 关闭，渲染层 signer 返回 `undefined`，`lV` 直接返回，因此生产桌面端实际不发送 `deviceGrant`。本插件不实现该字段。
- `promptVariant`：桌面端 UI 有 `Default` / `Minimal` 两档，默认 `default`；实验 `prompt_variants` 未开启时桌面端完全不发该字段。本插件默认不发 `promptVariant`；设置 `MAGPIE_CAPY_PROMPT_VARIANT=minimal` 才显式尝试 `minimal`，遇 403 自动回退为不带 variant 并记住该账号。

## 4. 无头设备隧道

- 端点：`wss://device-tunnel-production.cloud.capy.ai/tunnel`。
- WebSocket 握手头：`authorization: Bearer capyd_...`、桌面端 UA，以及桌面端主进程 `Ufe` 固定发送的 `x-capy-device-sso-refusal: 1`。
- hello 帧对齐桌面端：

```json
{
  "type": "hello",
  "contractVersion": 2,
  "deviceId": "device_...",
  "hostname": "...",
  "os": "win32",
  "workspaces": [
    {
      "root": "F:\\project\\tlbb-rewrite",
      "repos": [],
      "dirty": false,
      "insertions": 0,
      "deletions": 0,
      "missing": false
    }
  ],
  "worktreeBase": "...",
  "clientVersion": "desktop 0.14.1",
  "hardware": {
    "formFactor": "desktop",
    "vendor": "ASUS",
    "model": "...",
    "modelIdentifier": "...",
    "chip": "...",
    "cpuCores": 24,
    "memoryBytes": 34359738368,
    "osName": "Windows 11 Pro",
    "osVersion": "10.0.26100"
  },
  "desktop": true,
  "installId": "inst_<32 位十六进制>"
}
```

- 参考实现曾发送 `clientVersion: "magpie-headless 1.0"` 且没有 `desktop: true`；这是明显的非官方客户端信号，本插件已改为桌面端形态。
- `hello` 与 `workspaces-changed` 上报本机可用的 linked 工作区：配置了 `MAGPIE_CAPY_WORKSPACE=linked:<目录>` 时包含该目录（`roots` 映射会拆成多条并按仓库归属填充 `repos`；未提供映射时尝试从 `git remote origin` 推断 `owner/repo`）；连接前还会读取 `/devices`，把其他设备上、且本机真实存在的 linked 目录镜像到无头设备。`worktree` 工作区不上报。
- 收到 `session-config` 后校验 `orgId`，发送 `workspaces-changed`、`ready`，并启动 10 秒客户端 `ping`（桌面端在 ready 后同样周期发送 `ping`）；收到服务端 `ping` 回 `pong`。
- `installId` 为 `inst_` + 32 位十六进制 UUID（桌面端 `inst_${randomUUID().replaceAll("-", "")}`），随设备凭据持久化；旧状态文件缺失时生成并回写。
- `hardware` 使用本机 CPU 型号、核心数、内存、OS 名称/版本；Windows 下在连接前用 PowerShell/CIM 探测（4 秒超时、进程内缓存）并映射桌面端字段：`formFactor`（cloud/server/laptop/desktop）、`vendor`、`model`、`modelIdentifier`（Lenovo 将 `version` 映射为 `model`、`Win32_ComputerSystem.Model` 映射为 `modelIdentifier`）；探测失败或非 Windows 回退 Node 基础字段，无效值省略，不伪造。`drive`/`driveEngineVersion`/`driveProtocolVersion` 在 Windows 桌面端因 drive 仅支持 Linux 而省略，本插件同样省略；`trust` 在生产版无 pin 时省略。
- Windows 用 DPAPI 加密设备令牌。macOS 和有会话总线的 Linux 在支持 `Bun.secrets` 时，分别将完整配对记录写入钥匙串和 Secret Service。服务名为 `magpie-capy-desktop`，条目按状态目录和账号隔离。密钥库访问失败时返回 503，解锁后可重试。非 Windows 环境缺少该接口或 Linux 没有会话总线时，设备令牌明文保存（目录 0700、文件 0600），首次写入时告警。
- 机器工具：默认 `full`（文件类 `worktree_ensure`、`worktree_list`、`read`、`file_read`、`write`、`edit`、`file_write` 加 `bash`）；`MAGPIE_CAPY_MACHINE_TOOLS=files` 只允许文件类，`off` 全部拒绝。`bash` 使用环境变量白名单、不加载 profile、超时杀进程组，审计只记录命令摘要、耗时与退出码，不记录 stdout/stderr。拒绝消息会带上当前模式与允许的文件工具列表，并明确要求模型不要重试（`files` 下 `bash` 返回「不要重试 bash；请改用文件工具，或告知用户设置 `MAGPIE_CAPY_MACHINE_TOOLS=full` 并重启」），避免模型反复重试被禁用的工具。
- 工具桥：Capy `createJam` 没有原生 `tools` 字段；插件把请求里的 `tools` 定义拼进提示词，明确要求模型只使用这些工具、不直接调用 Capy 内置工具（`execute`/`read`/`write`/`edit`/`bash` 等，即使客户端工具同名也走 JSON 信封；`message_user` 是唯一允许原生调用的 Capy 工具），需要工具时返回 `{"tool_calls":[...]}`；插件解析后转成 OpenAI `tool_calls` 交给 opencode/magpie 执行，权限、MCP、子代理与技能管理仍走客户端。提示词明确禁止把 `message_user` 放进该 JSON 信封（`message_user` 是 Capy 原生工具，应原生调用）；流式路径在嗅探前会清洗正文后的 `message_user` 信封：若正文已输出则丢弃信封，若只有信封则还原其中的 `state: "final"` 文本，避免 JSON 混进最终回答。请求侧在 `chat.stream` 之前对 assistant 消息的文本 content 做同样清洗（`sanitizeMessageUserMessages` / `stripMessageUserEnvelopes`）：正文 + 信封删信封，只有信封还原 final 文本，只取第一个 final 信封；不改 user/system/tool、`toolCalls` 与非文本 part。Capy 内置工具由 Capy 服务端定义，插件无法从 API 禁用；可用 `MAGPIE_CAPY_PROMPT_VARIANT=minimal` 或 `MAGPIE_CAPY_MACHINE_TOOLS=off` 降低其可用性。工具桥请求期间，`NativeToolGuard` 按 jam id 标记当前线程，无头设备隧道拒绝该线程未声明的原生机器工具（`worktree_ensure`/`worktree_list` 仍放行以免影响工作区初始化），并返回带客户端工具列表的拒绝消息。0.3.0 起设备工具调用走 hold/settle：设备隧道收到 `POST /v1/invocations` 时按 `x-capy-thread` 找到 jam，`ToolBridgeHub.hold` 把 `bash`/`read`/`write`/`edit`/`apply_patch`/`file_read`/`file_write`/`mcp_call` 映射成客户端工具调用（精确名、别名、关键词、`execute` 兜底；参数按客户端 schema 映射），挂起设备调用并通过 `JamSession` 的 `held_tool` 事件返回 `tool` 事件；下一轮客户端回传 `role: tool` 后，`settle` 把结果按 Capy 设备 handler 的真实 schema 整形并回填，同一个 jam 继续执行，不再 `interrupt` 线程或丢弃复用绑定。`tool_choice=none`、指定工具不匹配、`parallel_tool_calls=false` 的第二个调用、缺少必需参数或客户端未声明可承接工具时返回明确的失败结果；等待超时自动失败 pending、保留线程映射并 `interrupt`（重试复用同一 jam）。`execute` 仍是云端工具，其内部 `tools.capy.bash` 等设备调用会被 hold 并映射到客户端声明的 `execute` 代码（`tools.capy.*` 改写为客户端 `tools.*`）；非设备工具（如 `wait`/`websearch`）保留延迟回退转换并遵守 `tool_choice`。`GET /v1/invocations/<id>` 长轮询与 `POST /v1/invocations/<id>/cancel` 已接入；`call.id` 在 Chat Completions、Responses 流式/非流式与 `sniffToolPrefix` 路径中保留。非流式路径的 `sniffToolPrefix` 也直接识别 `tool` 事件并返回 `{ kind: "tool", calls }`，因此 `stream: false` 的 `/chat/completions` 与 `/responses` 同样能返回 `tool_calls` / `function_call`。
- 路径约束：拒绝 NUL、Windows UNC/设备路径、盘符相对路径、符号链接逃逸；`worktree_ensure` 的 root 必须位于 worktree base 内；配置或镜像了 linked 工作区时，`worktree_ensure` 按请求 root 精确匹配 linked 根目录（或 linked 根目录内、且不在 worktree base 内的路径），否则仍按 worktree base 处理；`ChatUseCase` 在 `createJam` 前按 jam id 绑定 linked 根目录，机器工具优先使用该 jam 的根目录；`JamRootRegistry` 按 jam id 记录 root，TTL 30 分钟、容量 64。
- 账号暂停：隧道连接失败时先探测 `GET /app/me`（5 秒超时）；若返回 403 且 `_tag` 为 `capy/AccountSuspended`，关闭现有设备、不重新配对，并按账号退避 60 秒；退避期内直接返回暂停错误，不再发起隧道或配对请求。`createJam`/`getJam` 返回暂停时也会触发同一退避，且 `promptVariant` 回退不会对暂停账号重复请求。

### 4.1 realtime WebSocket

- 端点：`wss://realtime-production.cloud.capy.ai/realtime`；握手头 `origin: capy://app` 与桌面端 UA。
- 连接打开后依次发送 `{ "type": "auth", "token": "<session JWT>" }` 与 `{ "type": "subscribe", "scopes": ["jam:<jamId>"], "jamOnlyTables": ["ledger", "machine", "machine_backing", "mobile_session"] }`。
- 消费 `subscribed`、`delta`（按 `jamId` 过滤）与 `error`：
  - `delta.type === "llm-event"`：`event.type === "text-delta"` 产出正文；`reasoning-delta` 产出思考（OpenAI 流里写成 `delta.reasoning_content`）；`message_user` 的 `tool-input-delta` 在 `state: "final"` 出现后提前补齐文本，`tool-call` 再用 `input.text` 去重补齐（`input` 兼容对象或 JSON 字符串）；非 `message_user` 的 `tool-input-start`/`tool-call` 标记原生工具待处理并产出 `native_tool`（`{ name, input }`），此时 `turn-end settled` 不会触发 1.5 秒 settle，而是等下一轮 `turn-start`/`run-start` 或 30 秒兜底；`provider-error` 映射为 `CapyError` 并结束。
  - `delta.type === "run-end"`：`done`/`idle` 正常结束；`failed` 触发 `jamFailure` 读取线程详情与事件。
  - `delta.type === "turn-end"`：`settled` 在 `settleMs`（默认 1500ms）后结束；`aborted` 报错。
- 心跳与空闲超时：15 秒 `ping`，10 秒内未收到 `pong` 自动重试一次心跳（连续 2 次未收到且无其他入站消息才判定不可用，避免单次代理抖动触发 60 秒熔断）；90 秒无进展事件（文本/思考/工具流/回合切换等，不含 `provider-status`/`tool-activity`；可用 `MAGPIE_CAPY_REALTIME_IDLE_MS` 调整，工具桥挂起等待客户端执行期间自动暂停计时）时按空闲超时（504 `upstream_timeout`）断开连接且不触发通道退避；JWT 过期前 5 秒通过 `refreshToken`（绕过 50 秒 JWT 缓存强制换新）续期并重发 `auth`。
- 回退：realtime 在产出文本前失败（连接失败、认证失败、提前关闭、心跳超时、空闲超时）或未产出文本就 `done` 时回退公共 API SSE；已产出文本后断开直接报错并中断线程，不重复输出。传输层连接失败按账号退避 60 秒，4001/4003 认证关闭不触发退避。
- 流式与首字延迟：带工具嗅探时 `reasoning` 事件立即产出，不再等正文或工具判定；非工具 JSON 文本在首键不是 `tool_calls` 时立即透传；工具调用在 reasoning 之后以 `tool` 事件进入同一 SSE 流（Chat Completions 发 `tool_calls`，Responses 发 `function_call` 输出项）。整轮只有 `reasoning`、随后收到 `empty reply`（或 `done`/`failed`）时，把已累计的思考文本作为 `delta`（带 `fallback: true`）回落输出，工具嗅探与 `message_user` 清洗不会把它误判成工具信封；已有正文或工具调用时不触发；错误回落时线程标记 `needsProbe`，下次复用前先探测。收到 `native_tool` 时不触发思考回落：设备工具由 hold/settle 工具桥挂起并转成客户端 `tool` 事件，同一 jam 续轮；`execute` 忽略外层调用、由其内部设备调用触发 hold；非设备工具延迟 150ms 回退转换并遵守 `tool_choice`，连续 5 次原生工具调用则中止当前轮次并报错，保留线程映射并标记 `needsProbe`，重试复用同一线程。SSE 响应带 `cache-control: no-cache, no-transform` 与 `x-accel-buffering: no`。新建线程时 realtime 连接与 `getJam` 检查并行启动；登录/模型列表时后台预热模型目录。取消路径：请求中止或响应流取消时调用 `chat.cancel` / `interruptJam`；`chat.stream` 收尾使用独立的 5 秒超时信号，不复用已中止的 `run.signal`；线程创建后若 `run.signal.aborted` 为真会立即 `interrupt` 并抛出 `AbortError`；`onThread` 记住取消标记，覆盖 `createJam` 返回前已取消的竞态。
- 开关：`MAGPIE_CAPY_REALTIME=0` 或构造参数 `realtime: false` 可关闭 realtime，直接走公共 SSE。

## 4.2 Responses API 与线程复用

### Responses API

- 路由：`POST /responses`（与 `/chat/completions` 共用模型解析、附件上传、工具桥与错误映射）。
- 请求解析：`input` 支持字符串或数组；数组项支持 `message`（`user`/`assistant`/`system`/`developer`/`tool`）、`function_call`、`function_call_output`，忽略 `reasoning` 与 `item_reference`；`instructions` 作为 system 消息；`input_text`/`output_text`/`input_image`/`input_file` 转成内部 content parts；`function` 工具支持 `{ type: "function", name, description, parameters }` 与 `{ type: "function", function: {...} }` 两种形状；`tool_choice` 支持字符串与 `{ type: "function", name }`。
- 会话键：`conversation`（字符串或 `{ id }`）、`metadata.conversation_id`/`conversationId`/`session_id`/`sessionId`、`prompt_cache_key` 与 magpie 会话头共同决定线程复用键。
- 非流式：返回 `{ id, object: "response", created_at, status: "completed", model, output, usage }`；`output` 可包含 `reasoning`、`message` 与 `function_call` 项；`usage` 使用 `input_tokens`/`output_tokens`/`total_tokens` 与 `output_tokens_details.reasoning_tokens`。
- 流式：按顺序发送 `response.created`、`response.output_item.added`、`response.reasoning_summary_part.added`、`response.reasoning_summary_text.delta`、`response.content_part.added`、`response.output_text.delta`、`response.output_text.done`、`response.content_part.done`、`response.output_item.done`、`response.completed`；工具调用可在 reasoning 之后发送 `response.function_call_arguments.delta`/`done` 与 `response.output_item.done`，`response.completed.output` 同时包含 `reasoning` 与 `function_call` 项；错误发送 `error` 与 `response.failed`。每个事件带递增 `sequence_number`。
- `previous_response_id`：映射到 `response_id -> 线程条目`，按账号/组织范围校验；未知、过期或跨账号返回 400 `invalid_request`；`store: false` 不保存映射。新响应 id 在线程成功完成后绑定，失败不绑定。映射默认按账号持久化到状态目录（`threads-<account>.json`），插件重启后仍可续聊；`MAGPIE_CAPY_THREAD_PERSIST=0` 可关闭。带图片/文件时仍复用原线程，上传后的 `files` 随 `sendMessage` 发送；线程忙或等待人工处理时返回 503 `upstream_unavailable`（可重试）且保留映射；线程 `failed` 时复用同一线程重试；线程不存在（404/410/missing）时丢弃映射并返回 400 `invalid_request` 提示重发完整对话历史，不静默新建线程。

### 线程复用

- 会话键：`sha256(accountKey, orgId, modelId, targetKey, clientFingerprint, sessionId, subagentId, parentSubagentId, conversationId)` 前 32 位十六进制；`clientFingerprint` 为路由 + `Originator` + `User-Agent`，避免不同客户端共用同一会话头时串线程。magpie 头优先：`x-magpie-session`、`x-magpie-subagent`、`x-magpie-parent-subagent`；回退 `x-opencode-parent-session-id`/`x-opencode-session-id`/`x-opencode-session`、`x-claude-code-session-id`/`x-claude-code-agent-id`/`x-claude-code-parent-agent-id`、`x-magpie-conversation`/`x-capy-session`/`x-session-id`/`x-session-affinity`/`session-id`/`session_id`/`x-conversation-id`/`conversation-id`/`x-multi-turn-session-id`/`x-litellm-session-id`/`x-tfy-conversation-id`；`/chat/completions` 也读取 body 的 `conversation`/`conversation_id`/`session_id`/`prompt_cache_key`/`metadata` 会话键。lead、每个子代理、嵌套子代理（含父 id）各自独立；无声明会话时仅在消息数 ≥3 时用 system + 首条 user 派生，避免把独立单轮请求并到同一线程。
- 复用条件：realtime 可用（`RealtimeClient.isAvailable()`）、账号/组织/模型/目标工作区与客户端指纹一致、历史前缀哈希匹配、有新消息、线程空闲或已失败（距上次使用超过 90 秒、上次是工具调用提前收尾或上次失败时先 `getJam` 确认 `status` 与 `runStatus`，最多等待约 2 秒；`idle`/`done` 与 `failed` 允许复用，`waiting` 返回 503）、并发占用等待 1.5 秒后仍忙则返回 503 `upstream_unavailable`（可重试）且不新建线程；线程不存在（404/410/missing）才丢弃映射。带图片/文件的请求同样可以复用，`files` 随 `sendMessage` 发送。
- 增量投递：通过 `POST /app/orgs/{orgId}/jams/{jamId}/message`（`delivery: "queue"`，`clientKey` 为独立 UUID，载荷显式带 `mentions: []`、`model`/`files`/`editOf`/`switchTo`/`retryOf` 的 null 值）发送；工具请求发送 `buildDeltaPrompt(messages[sentCount:])`，工具提示词变化时追加；从带工具切到无工具时，Chat Completions 新建线程，Responses delta 模式追加「本轮没有提供工具」说明；普通请求只发送最后一条 user 文本。带附件时同时发送上传后的 `files`。成功后更新 `sentCount` 与前缀哈希；失败或取消保留映射并标记 `needsProbe`（首次请求失败时绑定 `sentCount = messages.length - 1` 与前缀哈希，重试复用同一线程）；同一会话的重复请求（消息完全一致）复用同一线程并重发最后一条消息。
- 回退：`sendMessage` 返回 404/410 或线程不存在（NotFound/missing，且不是模型错误）时丢弃映射；普通 Chat Completions 回退新建线程，`previous_response_id`/`conversation` 返回 400 并提示重发完整对话历史；线程忙/等待返回 503 且保留映射，线程 `failed` 复用同一线程重试。复用线程的实时流在产出前失败时不回退公共 SSE（避免回放旧事件），直接报错、保留映射并中断线程。
- 持久化：线程条目与 `previous_response_id` 映射按账号写入状态目录的 `threads-<account>.json`（目录 0700 / 文件 0600，临时文件 + 原子替换）；启动时恢复未过期条目，过期/损坏条目跳过并告警。`MAGPIE_CAPY_THREAD_PERSIST=0` 关闭持久化。
- 容量：默认 TTL 30 分钟、最多 256 条；`MAGPIE_CAPY_THREAD_REUSE=0` 关闭，`MAGPIE_CAPY_THREAD_TTL_MS` 与 `MAGPIE_CAPY_THREAD_MAX` 可调。

## 5. 登录与凭据

### 本机导入（Windows）

读取 `%APPDATA%\Capy\session-credential.json`、`Local State` 与可选 `device-credentials.json`。`Local State` 的 `os_crypt.encrypted_key` 去掉 `DPAPI` 前缀后经 PowerShell DPAPI 解出 32 字节 AES key；`ciphertext` 为 `v10` + 12 字节 nonce + 密文 + 16 字节 tag，AES-256-GCM 解出 `clientJwt`。只读，不启动桌面端，不输出凭据。

### 浏览器登录

查找 Chrome / Edge / Chromium / Brave（可用 `MAGPIE_CAPY_BROWSER` 指定），以临时 profile 启动 `--remote-debugging-port=0`，通过 CDP 读取 `window.Clerk.session.id`、`window.Clerk.user.id`、`__client` Cookie 与已选组织；结束后关闭浏览器并删除临时 profile。

### 后台加载线程页

`open-on-ads` 和 `wait-on-ads` 首次触发时启动静音无头 Chromium，后续请求复用同一插件实例的浏览器进程。插件通过独立管道控制浏览器，每个线程页使用隔离的临时上下文。打开官方线程页前，插件将当前账号的 `__client` 作为仅限 `clerk.capy.ai` 的 Secure、HttpOnly 会话 Cookie 写入该上下文。

同账号、同线程的活动页面在 60 秒内去重。续跑、取消或超时后释放页面，插件退出时关闭浏览器并清理临时目录。浏览器意外退出后，下次触发会重新启动。需要手动操作时可使用错误消息里的线程链接。

### 两框 Cookie 登录

第一框粘贴发往 `clerk.capy.ai` 的完整 Cookie 请求头（必须含 `__client`），第二框粘贴 `__session` 值或 Clerk session id；支持 Cookie-Editor JSON 导出。若 Cookie 里没有 sessionId，调用 Clerk `GET /v1/client?_is_native=1&__clerk_api_version=2026-08-20&_clerk_js_version=6.43.1` 取 active 会话。`x-capy-client-id` 不再使用 Clerk `__client` JWT 的 `id`，而是每账号生成 32 位十六进制并持久化。

### 刷新

`refresh` 先验证 Clerk 会话（`POST /v1/client/sessions/{id}/tokens?_is_native=1&__clerk_api_version=2026-08-20&_clerk_js_version=6.43.1`，`origin: capy://app`，`authorization: Bearer <clientJwt>`，`content-type: application/x-www-form-urlencoded`，`priority: u=4, i`，校验 JWT `azp` 为桌面端 `capy://app` 或网页 `https://capy.ai`），再验证 API key（`GET /api/v1/models`）。Clerk 响应带 `authorization: Bearer <rotated>` 时更新内存中的 `clientJwt`（桌面端原生 Clerk 客户端同样读取 `rotatedJwt`）。Clerk 失效或 API key 401 时用存储的 `clientJwt`/`sessionId`/`orgId` 重新 mint API key；Clerk 暂时不可用（429/5xx）返回 `undefined` 等下次刷新。`refresh` 返回合并补丁时不带 `type`，避免覆盖宿主保存的 `auth.type: "oauth"`。同账号并发刷新用 `refreshLock` 单飞。

## 6. 模型与额度

- 静态快照 77 条，另加两条免费广告模型 `zai/glm-5.3-flash-ads`、`deepseek/deepseek-v4.1-flash-ads`。
- 账号目录成功返回时只保留原有条目和推理档位。免费标记按 [Capy 模型与价格](https://docs.capy.ai/models-and-pricing) 匹配完整 ID，包含 DeepSeek V4.1 Flash 1214 广告版。
- `provider.models` 每条模型写全 `capabilities.input` 五个布尔、`capabilities.output` 五个布尔、`toolcall`、`attachment`、`reasoning`、`temperature: false`、`interleaved: false`、`modalities`、`variants`；`free` 仅在 true 时写；`limit.context` 取自 0.14.1 桌面端的标准模式窗口。按 ID 匹配，未知模型留空。member_seat 按 billing 选择订阅窗口，渠道无法识别时采用该模型已知订阅中的最小值。
- 额度窗口：余额（无限/可用/已用尽/未知）、Token（附加）、无头设备（附加）。`resetsAt` 统一转 ISO；`aside` 窗口不写 `amount`/`limit`。
- 签到：Capy 无每日签到，`checkin` 返回 `outcome: "inactive"`。

## 7. 错误映射

内部错误种类可以包含 `insufficient_quota`、`region_unsupported`、`device_pair_failed`、`not_found` 等语义名；输出到 OpenAI 错误体时映射到 `ERROR-CODES.md` 词表：

| 上游/内部 | 输出 status | 输出 code |
|---|---|---|
| 401 / `capy/Unauthorized` / Clerk 会话失效 | 401 | `session_expired` |
| 缺少凭据 / 登录态不完整 | 401 | `sign_in_required` |
| 402 / `capy/PaidFeatureUnavailable` / 额度不足 | 402 | `upstream_error` |
| 403 / `capy/Forbidden` / 地区限制 / 设备配对失败 | 403 | `upstream_error` |
| 403 / `capy/AccountSuspended` | 403 | `upstream_error`（明确提示账号被暂停；不标登录失效、不重试） |
| 429 / `capy/RateLimited` | 429 | `rate_limited`（带 `retry-after`） |
| 模型不存在 / `ModelSelection` | 404 | `model_not_found` |
| 非模型 404 / 未知业务错误 | 502 | `upstream_error` |
| `AuditFailed` / 风控 | 400 | `audit_blocked` |
| 其他 400 / 参数错误 | 400 | `invalid_request` |
| 409 | 409 | `concurrency_conflict` |
| 503 / `StreamUnavailable` / 5xx | 503 | `upstream_unavailable` |
| 超时 / 流中断 | 504 | `upstream_timeout` |
| 不支持的端点 | 501 | `not_implemented` |
| 插件自身异常 | 502 | `internal_error` |

401 响应带 `x-magpie-sign-in: expired`；429 有 `retryAfterMs` 时带 `retry-after`。

## 8. 安全边界

- 附件 URL：只允许 http/https，禁止 userinfo、localhost、私网/链路本地/保留地址、非 80/443 端口；DNS 全部解析结果必须为公网；逐跳手动跟随重定向（默认 3 跳），跨主机丢弃 authorization/cookie/proxy-authorization。
- 预签名上传：独立 guarded fetch，https:443、0 重定向、60 秒超时、跳过 DNS 检查（预签名 URL 由 Capy 返回）。
- 代理：读取 `MAGPIE_CAPY_PROXY`、`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 与 Windows 系统代理；Bun 用 `proxy` 选项，Node 动态加载 `undici` ProxyAgent；默认 fail-closed，只有 `MAGPIE_CAPY_PROXY_FALLBACK=direct` 才允许直连兜底；日志只打印 `scheme://host:port`。
- 脱敏：`capydc_`、`capyd_`、`capy_`、Bearer、cookie、`__client`、`__session`、JWT、URL userinfo、预签名参数；日志字段名像 secret 的整字段替换为 `[redacted]`。
- 请求体上限 32MB；流式错误帧带 `code` 与 `status`；流在完成前中断不会被包装成成功。

## 9. 环境变量

| 变量 | 作用 |
|---|---|
| `MAGPIE_CAPY_PROVIDER_ID` | 覆盖 provider id（默认 `capy`） |
| `MAGPIE_CAPY_ORG_ID` | 多组织账号登录时指定组织 id 或组织名 |
| `MAGPIE_CAPY_PROJECT_ID` | 固定项目 id；不设时按 `x-magpie-work-dir` 自动匹配 |
| `MAGPIE_CAPY_DEVICE_ID` | 固定 `createJam` 的 `deviceId`（`device_...`，不是 `machine_...`）；不设时自动选择匹配工作区的已连接设备 |
| `MAGPIE_CAPY_WORKSPACE` | 固定工作区：`linked:<绝对目录>`、`worktree[:repo1,repo2]` 或 JSON；不设时自动匹配 `linked`，匹配不到才用 `{ kind: "worktree" }` |
| `MAGPIE_CAPY_PROMPT_VARIANT` | `auto` / `default`（默认不发 variant）/ `minimal`（显式尝试，403 回退） |
| `MAGPIE_CAPY_REALTIME` | `1`（默认，realtime 优先）/ `0`（关闭，直接走公共 SSE；关闭时线程复用也关闭） |
| `MAGPIE_CAPY_REALTIME_IDLE_MS` | 实时流无进展空闲超时毫秒数，默认 `90000`（最低 `5000`） |
| `MAGPIE_CAPY_THREAD_REUSE` | `1`（默认，启用线程复用）/ `0`（关闭） |
| `MAGPIE_CAPY_THREAD_TTL_MS` | 线程复用 TTL，默认 `1800000`（30 分钟） |
| `MAGPIE_CAPY_THREAD_MAX` | 线程复用最多保留条数，默认 `256` |
| `MAGPIE_CAPY_THREAD_PERSIST` | `1`（默认，按账号持久化线程与 `previous_response_id` 映射）/ `0`（仅内存） |
| `MAGPIE_CAPY_PREWARM_DEVICE` | `1`（默认，登录/刷新/模型列表时后台预热设备隧道）/ `0`（关闭） |
| `MAGPIE_CAPY_PROXY` | 代理 URL；`off` 禁用 |
| `MAGPIE_CAPY_PROXY_FALLBACK` | `direct` 允许代理失败时直连兜底 |
| `MAGPIE_CAPY_MACHINE_TOOLS` | `full`（默认，启用全部）/ `files`（仅文件类）/ `off`（全部禁用） |
| `MAGPIE_CAPY_STATE_DIR` | 覆盖设备和会话状态目录。默认在 Windows 的 `%LOCALAPPDATA%`、macOS 的 `~/Library/Application Support`、Linux 的 `$XDG_STATE_HOME` 下创建 `magpie-capy-desktop`。Linux 未设置或使用相对路径时取 `~/.local/state` |
| `MAGPIE_CAPY_DEVICE_NAME` | 设备显示名 |
| `MAGPIE_CAPY_WORKTREE_BASE` | 无头设备 worktree 根目录 |
| `MAGPIE_CAPY_BROWSER` | 手动登录和后台加载线程页使用的 Chromium 可执行文件路径 |
| `MAGPIE_CAPY_BASH` | `bash` 机器工具使用的 shell |
| `MAGPIE_CAPY_OPEN_ON_ADS` | `1`/`true`/`on` 时在免费广告模型触发广告校验后静默加载当前线程页（插件选项 `open-on-ads`） |
| `MAGPIE_CAPY_WAIT_ON_ADS` | `1`/`true`/`on` 时静默加载线程页并用 SSE `: keepalive` 保活等待，加载完成后自动在同一线程重试续跑（插件选项 `wait-on-ads`）。可用 `MAGPIE_CAPY_ADS_WAIT_MS` / `MAGPIE_CAPY_ADS_RETRY_MS` 调整等待上限与重试间隔，默认 90s / 5s |

## 10. 参考源

- `baiz329/magpie-capy-server`（MIT）：主要协议实现来源，`src/capy/**` 由其 TypeScript 源码转写并修改。
- `baijiu666/magpie-Capy`（MIT）：上游项目。
- `miludeerforest/Capy2API`（未附许可证）：仅参考 Clerk `/v1/client` 会话发现与 `/app` 行为，未复制代码。
- `haohaomin/capy2api-go`（MIT）：参考 Responses API 映射、会话键/增量投递、线程复用与 side-thread 思路，未复制代码。
- `zuiyi233/capy2api`（未附许可证）：参考持久化会话/响应映射、客户端指纹、`runStatus` 空闲判断与 `/message` 显式 null 字段，未复制代码。
- `pingmike2/capy-magpie`（MIT）：参考 side-thread 每请求隔离、`jams/delete` 清理与协议笔记，未复制代码。
- `grokboot/magpie-capy`（MIT）：参考官方公开 API `/api/v1/threads/{id}/subagents`、`/api/v1/subagents/{id}/messages` 的子代理观测路径，未复制代码。
- `techysy/10router`（AGPL-3.0）：参考按凭据持久化 jam 与 404/400 失效重建，未复制代码。
- `B1NXiN/Capy-Proxy`（MIT）：参考 realtime 与 `/app` API 行为，未复制代码。
- `lvyunqi/capy2api-plugin`（MIT）：参考 side-thread + `jams/delete` 清理，未复制代码。
- `411304344/magpie-Capy` / `Johorion/magpie-Capy`（MIT）：参考 magpie 插件的公共 SSE 路径，未复制代码。
- `ThedoRap/free-riding-agent`（未附许可证）：参考 JS 版 Capy 协议移植与 side-thread 回合，未复制代码。

完整版权声明见 [NOTICE.md](../NOTICE.md)。
