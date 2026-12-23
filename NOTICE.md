# NOTICE

本项目的部分**协议原语与工程模式**提炼自以下以 MIT 许可发布的项目。通用模块已改写为厂商无关的版本；Capy 专用协议实现来自文末列出的参考仓库，并按各自许可转写或参考。

## magpie-community/plugins

- 仓库：https://github.com/magpie-community/plugins
- 许可：MIT
- 版权：Copyright (c) 2026 magpie-community contributors；`packages/codearts` 包内 LICENSE 另列
  Copyright (c) 2026 yuweihao17 / Sakura-Natsu，`packages/zen-free` 包内 LICENSE 另列
  Copyright (c) 2026 xiaozhou26。
- 吸收内容：
  - `packages/codearts`（https://github.com/magpie-community/plugins/tree/main/packages/codearts）：
    `parseSseEvents` / `completionFromChunks` / `foldAnswer` 的 SSE 折叠与 tool_calls 合并思路；
    `peekAnswer` 的 200 内嵌错误窥探与 replay 思路（`src/openai-sse.mjs`）；
    `createConcurrencyGate` 的并发闸参考（未直接采用）
  - `packages/zen-free`（https://github.com/magpie-community/plugins/tree/main/packages/zen-free）：
    `stream.mjs` 的 Chat accumulator、`tool-response.mjs` 的 `framesFrom` 帧解析、
    `TextDecoder(fatal, ignoreBOM)` 与 32 MiB 上限（`src/openai-sse.mjs`）
  - `packages/raccoon`（https://github.com/magpie-community/plugins/tree/main/packages/raccoon）：
    loopback OAuth 的 state 单值校验、Host 校验、单次回调与 CSP 处理（`src/oauth-pkce.mjs`）；
    refresh 单飞 + 60 秒回放（`src/refresh-lock.mjs`）
  - `packages/workbuddy`（https://github.com/magpie-community/plugins/tree/main/packages/workbuddy）：
    refresh 单飞 / 短回放结构（`src/refresh-lock.mjs`）
  - `packages/qoder`：参数先于名字到达的 tool_call 缓冲，以及流末无名调用不向外发送的边界（`src/openai-sse.mjs`）
  - `packages/raccoon`：签到前后账单按稳定 ID 求差、一次性奖励防双计（`src/checkin.mjs`）

## sabercomo/magpie-workbuddy-plus

- 仓库：https://github.com/sabercomo/magpie-workbuddy-plus
- 许可：MIT
- 吸收内容：Retry-After 秒数 / HTTP-date / 有界退避（`src/http.mjs`）；独立临时名、权限位与 `Intl` 时区日键（`src/store.mjs`）

## MYCF711 自有 MIT 插件

- `magpie-magicrew-auth` — https://github.com/MYCF711/magpie-magicrew-auth
  - `src/model-context.mjs`：查 `~/.cache/magpie/models.json` 的递归索引与 TTL 缓存模式（`src/model-context.mjs`）
  - `src/hooks/loader.mjs`：工具 schema 兼容改写（`walkSchema` 只走 schema 位置、非布尔 `additionalProperties` → `true`、删 `items:{}`、`items` 子树 union 摊平且不留空 schema）的思路与边界（`src/tool-schema.mjs`）
  - `src/key-store.mjs`：`renewOnce` 按 siteId + account 的并发去重（`src/refresh-lock.mjs`）
- `magpie-officeace` — https://github.com/MYCF711/magpie-officeace
  - `src/login.mjs`：`refreshOnce` 按 refreshToken 键控（`src/refresh-lock.mjs`）
- `magpie-trustoken-auth` — https://github.com/MYCF711/magpie-trustoken-auth
  - `src/oauth.mjs`：`beginOAuth` / PKCE S256 / 127.0.0.1 随机端口回调（`src/oauth-pkce.mjs`）
- `magpie-loomy-auth` — https://github.com/MYCF711/magpie-loomy-auth
  - `tests/mount.test.mjs`：入口唯一函数导出 / 九钩子 / config / loader / usage 的挂载测试结构（`tests/mount.test.mjs`）
  - live models 按相同 id 继承静态能力、未知模型不套用第一条的边界（`src/models.mjs`）
- `magpie-cnb-auth` / `magpie-opc-auth`
  - 公共 HTTP 外壳、异构错误文本与保守 401/403 判定（`src/http.mjs`）；凭据读取、指纹与种类优先级（`src/credential.mjs`）
  - CNB 的 RFC 8628 设备码申请、轮询、slow_down 与刷新语义（`src/oauth-device.mjs`）
- `magpie-trustoken-auth` — https://github.com/MYCF711/magpie-trustoken-auth
  - 只读 400/422 clone 的错误分类与 Response 改写、响应头失效处理（`src/status.mjs`）
- `magpie-intern-ai` — https://github.com/MYCF711/magpie-intern-ai
  - 无 zone 的厂商时间按显式 offset 解析（`src/quota.mjs`）
- `magpie-alysis-auth` — https://github.com/MYCF711/magpie-alysis-auth
  - live models 的已知 / 未知条目分支与能力继承边界（`src/models.mjs`）
- `magpie-wps-lingxi` — https://github.com/providers-aaaa/magpie-wps-lingxi（MIT，KevinFX-code and contributors）
  - 空闲超时只摘除等待者、在飞数据块进入队列且 done/error 可重放（`src/stream-reader.mjs`）；usage 旧值立即返回并后台单飞刷新（`src/usage-cache.mjs`）

## Capy 协议参考与移植来源

- [baiz329/magpie-capy-server](https://github.com/baiz329/magpie-capy-server)
  - 许可：MIT（Copyright (c) 2026 baijiu666；Modifications Copyright (c) 2026 baiz329）
  - 吸收内容：`src/capy/**` 的协议实现由该仓库的 TypeScript 源码按 MIT 许可转写为 ESM，包括 Clerk 换票、`/app` 客户端、公共 API 客户端、无头设备隧道、机器工具路径约束、SSE 归一化、工具调用桥、附件上传、模型目录、额度窗口、错误分类、代理与脱敏。转写后按 Capy 桌面端 0.13.1 的逆向结论修改了 UA、`x-capy-client-features`、`x-capy-client-id`、`createJam` 载荷、设备隧道 hello、错误码映射与客户端 ID 持久化。
  - 该仓库 README 明确警告：作者使用该实现时 Capy 账号已被封，建议只使用小号。
- [baijiu666/magpie-Capy](https://github.com/baijiu666/magpie-Capy)
  - 许可：MIT
  - 说明：`magpie-capy-server` 的上游项目，协议结论来源之一。
- [miludeerforest/Capy2API](https://github.com/miludeerforest/Capy2API)
  - 许可：仓库未附许可证文件；本项目未复制其代码。
  - 参考内容：Clerk `GET /v1/client` 会话发现、`/app` 接口与 realtime 轮询行为；仅作为协议行为参考，相关实现为本项目独立编写。
- [haohaomin/capy2api-go](https://github.com/haohaomin/capy2api-go)
  - 许可：MIT
  - 参考内容：Responses API 请求/响应/SSE 映射、会话键与增量投递、线程复用思路；仅作为协议行为参考，本项目未复制其代码，相关实现为本项目独立编写。

- [zuiyi233/capy2api](https://github.com/zuiyi233/capy2api)
  - 许可：仓库未附许可证文件；本项目未复制其代码。
  - 参考内容：持久化会话/响应映射、客户端指纹、`runStatus` 空闲判断与 `/message` 显式 null 字段；仅作为协议行为参考，相关实现为本项目独立编写。
- [pingmike2/capy-magpie](https://github.com/pingmike2/capy-magpie)
  - 许可：MIT
  - 参考内容：side-thread 每请求隔离、`jams/delete` 清理与协议笔记；仅作为协议行为参考，本项目未复制其代码。
- [grokboot/magpie-capy](https://github.com/grokboot/magpie-capy)
  - 许可：MIT
  - 参考内容：官方公开 API `/api/v1/threads/{id}/subagents`、`/api/v1/subagents/{id}/messages` 的子代理观测路径；仅作为公开 API 行为参考，本项目未复制其代码。
- [techysy/10router](https://github.com/techysy/10router)
  - 许可：AGPL-3.0（v1.8.1 起；早期版本为 MIT）
  - 参考内容：按凭据持久化 jam 与 404/400 失效重建；仅作为协议行为参考，本项目未复制其代码。
- [B1NXiN/Capy-Proxy](https://github.com/B1NXiN/Capy-Proxy)
  - 许可：MIT
  - 参考内容：realtime 与 `/app` API 行为；仅作为协议行为参考，本项目未复制其代码。
- [lvyunqi/capy2api-plugin](https://github.com/lvyunqi/capy2api-plugin)
  - 许可：MIT
  - 参考内容：side-thread + `jams/delete` 清理；仅作为协议行为参考，本项目未复制其代码。
- [411304344/magpie-Capy](https://github.com/411304344/magpie-Capy) / [Johorion/magpie-Capy](https://github.com/Johorion/magpie-Capy)
  - 许可：MIT
  - 参考内容：magpie 插件的公共 SSE 路径；仅作为协议行为参考，本项目未复制其代码。
- [ThedoRap/free-riding-agent](https://github.com/ThedoRap/free-riding-agent)
  - 许可：仓库未附许可证文件；本项目未复制其代码。
  - 参考内容：JS 版 Capy 协议移植与 side-thread 回合；仅作为协议行为参考，相关实现为本项目独立编写。

以上项目的版权归各自作者所有，按各自许可使用。本项目自身同样以 MIT 许可发布，完整许可正文见 `LICENSE`。
