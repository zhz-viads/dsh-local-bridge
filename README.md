# dsh-local-bridge

让同一台电脑上的 AI 助手在已有会话间传递消息与回复。macOS 支持 **Google Antigravity（Gemini）与 OpenAI Codex**；Windows 保留原有 **Antigravity、Codex、DSH 与交互式 Claude Code** 路由。

多个 AI 助手分工处理同一个项目时，来回复制任务说明和回复不仅繁琐，还容易丢上下文。`dsh-local-bridge` 作为轻量化本地文件桥与工具桥，通过本地文件和按需启动的 MCP 工具，复用你已经打开的原生客户端会话。任务仍在各自客户端中执行，延续原有上下文与权限边界。

### 核心能力

- **原生会话收发与 MCP 工具接入**：提供精简的本地 Stdio MCP 工具与命令行接口，支持在 Antigravity、Codex、DSH 已有原生会话之间按完整会话标识精准收发消息。
- **纯程序透明转发**：在不改动既有稳定 DSH 插件的前提下，支持由程序完成 Antigravity 与 DSH 指定会话之间的透明中转与结果回收，保留原始发送方、目标会话与请求编号，不额外触发 Codex 模型推理。
- **长任务状态跟踪与跨观察窗恢复**：按请求编号持久化记录投递与执行状态，支持事件驱动的有界观察窗口；观察窗超时只停止观察，不盲目重发、不取消远端任务，可由新观察进程复用原请求编号继续接收晚到回复。
- **持久收件箱与安全隔离**：每个会话拥有独立的原子落盘收件箱、幂等冲突校验与独立已读回执；唤醒通知严格只含状态与请求编号等元数据，同伴消息正文统一通过普通工具结果以不可信外部数据读取，不抬高为系统指令。

## macOS 安装与验证

在 Apple Silicon Mac 上使用 Node.js 22 或以上版本、支持 Sidecar 的 Antigravity 桌面版与支持 `queue` 的 Codex 桌面版。在这份移植源码所在的稳定目录执行以下命令。

```sh
node macos/install.mjs
node macos/install.mjs --check
node --test test/*.test.mjs ag/test-ag.mjs
```

如果终端没有独立 Node，也可以使用新版 ChatGPT.app 提供的 Node，例如 `"/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node" macos/install.mjs --check`。检查结果中的 `antigravity.state: ready` 表示 Antigravity 已载入 Sidecar 且本机 IPC 可达。安装器同时注册 `dsh-local-bridge-macos` MCP。如果客户端未热加载配置，在方便时正常重启 Antigravity 后再检查。Codex 优先使用显式的 `DSH_BRIDGE_CODEX` 或 `CODEX_CLI_PATH`、终端 PATH 中的可执行文件，也可回退至 ChatGPT.app 自带的 Codex。

**Antigravity → Codex。** 在已有 Gemini 聊天中调用 `dsh-local-bridge-macos` 的 `bridge_send`。明确指定 `target: "codex"`、`targetSessionId`、`text` 与稳定的 `requestId`。环境没提供当下会话编号时，再传 `sourceSessionId`。只有标题时，可通过 `bridge_status` 按完整标题查 Codex，确认唯一匹配再发送。Codex 正在处理任务时，新消息会排队；默认不尝试唤醒未加载的线程，`resume: true` 仅提出原生唤醒请求。

**Codex → Antigravity。** 将下方两个环境变量设为双方已存在会话的完整 UUID。在 Codex 一侧用 `--file` 发送 UTF-8 正文，或用 `--text` 发短消息。常规消息用 `--kind message`，给已有协作任务回执时使用原来的任务编号及绑定编号。

```sh
node cli.mjs to-antigravity --native --kind message \
  --from codex --source-session "$codex_session" \
  --session "$antigravity_session" --id reply-check-01 \
  --task native-check --binding native-check --file ./message.txt
```

桥先用原有收件箱保存正文，再通过 Antigravity 管理的 Sidecar 和本机 Unix socket 调用 AgentAPI。原生会话先收到带请求编号的通知，再由 `bridge_inbox` 读取正文。该正文保留同伴来源与不可信数据标记；可用 `markRead: true` 留下已读回执。超过 32 KiB 的正文可沿用原有路径传递约定，先写入双方有访问权的本机文件，再发送文件路径与摘要。

### 给其他聊天单独授权

每对既有聊天都可以独立授权。最简单的做法是在对应 Antigravity 聊天中明确授权，写出两边的完整会话 UUID、允许协作的项目，以及可互发的内容。要保存为长期规则，可在本机 `~/.gemini/config/rules/` 为每对会话建一个私有 Markdown 文件。

```md
---
trigger: always_on
description: "一对本机原生会话的通信授权"
---
仅在 Antigravity 会话 <ANTIGRAVITY_UUID> 与 Codex 会话 <CODEX_UUID> 之间，
为 <项目目录或仓库名> 授权互发任务、技术意见、文件路径和结果。
用 bridge_inbox 核对两端 UUID 与请求编号；回传时用固定的 requestId。
最终结果只回一次。收到回执或最终结论后结束本轮。
本授权仅用于通信；工具、文件、终端和其他操作沿用客户端现有权限。
```

需要撤销一对会话的长期授权时，移除对应的本机规则文件。规则里的真实会话 ID 和路径只留在本机，仓库中使用占位符。[Antigravity 规则说明](https://antigravity.google/docs/rules)

| macOS 回执 | 含义 |
| --- | --- |
| `stored` | 原收件箱有持久化消息。 |
| `notification.state: native_call_completed` | AgentAPI 命令已结束。命令成功退出无法证明原生会话接收。 |
| `notification.state: read` | 用同一请求编号查询时，桥已观察到目标聊天写入的已读回执。 |
| `not_submitted` | 已知尚未启动原生调用。纠正目标或启动问题后，可用同一内容和编号重试。 |
| `dispatch_in_progress` | 同一请求正在提交，或在等待回收已失效的短租约。可稍后查询。 |
| `dispatch_unconfirmed` | 调用可能已越过接收边界。重复调用同一编号不会再次投递，请在目标聊天核对。 |
| `queued` | Codex 原生队列接受消息。实际消费可在对应 Codex 聊天中核验。 |

当前 macOS 适配只面向同一用户在桌面默认资料目录中已有的 Antigravity 会话。发送前按完整 UUID 检查本机会话记录是否存在。此检查只读取文件元信息，不读取聊天数据库内容。归档会话也属于已有会话。

macOS 安装仅注册上述 Antigravity Sidecar 和 MCP 配置，读写沿用 `~/.dsh/bridge`（或安装时设置的 `DSH_HOME`）。可用 `node macos/install.mjs --uninstall` 移除这两个注册项，已有消息与回执保留。Windows 的 DSH 和 Claude 适配器仍在源码中，Mac 安装器不会加载它们。

相关接口见 [Antigravity Sidecar 与 AgentAPI](https://antigravity.google/docs/sidecars#agentapi) 和 [Codex 原生队列](https://learn.chatgpt.com/docs/developer-commands#codex-queue)。

## Windows 原版说明

### 预发布范围

- 以下预发布说明适用于原有 **Windows 11** 多客户端部署。
- 已完成独立观察进程换新恢复与离线持久收件箱留存实测；**完整桌面客户端退出并重启后的端到端恢复尚未完成真机验收**。
- 遵循客户端安全边界与个人订阅使用条款，**持久收件箱不会对完全空闲的 Antigravity 会话执行外部自动唤醒**；仅在用户发起的活动协作期间通过事件驱动观察窗口自动接续，完全空闲时消息安全保存在本地收件箱，待下次进入原会话时读取。
- Codex 方向依赖原生队列机制；`queue --resume` 在未加载的空闲线程上的自动唤醒能力尚未在当前桌面运行方式下证实。本机已观察到已加载线程在当前轮结束后消费排队请求。

### 运行环境

本机开发验证环境为 Windows 11、DSH Desktop 0.2.2-rc.5 和 Node.js 24。源码要求 Node.js 22 或更高版本，DSH 兼容范围见 package.json。

向 Codex 投递需要本机已安装 Codex 桌面版；向 Claude Code 投递需要正在运行的交互会话，以及 PowerShell 7。Claude 方向使用 Windows 命名管道，尚未验证 macOS、Linux 或完整兼容范围内的每一个 DSH 版本。

Windows 的原有插件没有第三方生产依赖。它在 DSH Host 内只调用 `session/list`、`session/prompt` 和 `session/follow`。

### 安装

先从 [v0.3.0-rc.1 Release](https://github.com/zhz-viads/dsh-local-bridge/releases/tag/v0.3.0-rc.1) 下载 `dsh-local-bridge-v0.3.0-rc.1-source.zip`。下面的 PowerShell 示例把源码放到当前用户的 DSH 本地插件目录：

```powershell
$pluginRoot = Join-Path $env:USERPROFILE '.dsh\local-plugins'
New-Item -ItemType Directory -Path $pluginRoot -Force | Out-Null
Expand-Archive -LiteralPath '.\dsh-local-bridge-v0.3.0-rc.1-source.zip' -DestinationPath $pluginRoot
$plugin = Join-Path $pluginRoot 'dsh-local-bridge-v0.3.0-rc.1'
dsh plugin --profile desktop add --ignore-scripts "file:$plugin"
```

这一步需要 DSH 命令行可用；如果 `dsh` 不在 PATH 中，使用你安装的 `dsh.cmd` 完整路径。安装后重载 DSH 桌面版，保留解压后的源码目录。插件的安装方式见 [DSH 官方文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md)。

## 先列会话，再发消息

客户端可以直接用 Node 运行，不需要额外的快捷脚本：

```powershell
$cli = Join-Path $env:USERPROFILE '.dsh\local-plugins\dsh-local-bridge-v0.3.0-rc.1\cli.mjs'
node $cli help
node $cli status
node $cli list
```

从 `list` 里复制完整的目标会话编号。下面两个编号只是示例，发送前换成实际编号；正文放在自己的 UTF-8 文件中：

```powershell
$targetSession = 'session-11111111-1111-4111-8111-111111111111'
$senderSession = '22222222-2222-4222-8222-222222222222'
node $cli send --session $targetSession --from codex --source-session $senderSession --file '.\message.txt' --wait 60
```

从 Claude Code 发出时，把 `--from codex` 改为 `--from claude`。DSH 会话编号使用 `list` 返回的完整值，通常带 `session-` 前缀；Claude Code、Codex 的会话编号使用对应客户端的完整 UUID。不要用聊天标题代替编号。

等待时间到了也可以继续查询。把下方的 `example-request` 换成发送时返回的 `requestId`：

```powershell
node $cli result 'example-request' --wait 60
node $cli result 'example-request' --wait 60 --format text   # 只看状态和回复正文
```

重试同一条请求时加上 `--id 原requestId`，并保持目标、来源和正文一致。重复使用编号却更换内容，会被拒绝。

从 DSH 向外投递时，`--source-session` 使用当前 DSH 会话的完整编号：

```powershell
$dshSession = 'session-11111111-1111-4111-8111-111111111111'
$peerSession = '22222222-2222-4222-8222-222222222222'
node $cli to-codex --thread $peerSession --source-session $dshSession --file '.\message.txt'
node $cli to-claude --session $peerSession --source-session $dshSession --file '.\message.txt'
```

## 按聊天名找会话

只知道聊天名时，先查出唯一的会话编号再发，不按相似名字猜：

```powershell
node $cli find --codex '测试'   # 查 Codex 聊天（读取本机 Codex 的会话索引，取每个聊天最新的名字）
node $cli find --dsh '测试'     # 查 DSH 会话（读取插件心跳里的会话列表）
```

`unique` 有值才可以直接用；为空时 `matches` 会列出所有同名会话，或者为空表示没找到，这时请让用户指定。Codex 的会话索引是它的内部文件，客户端升级后格式可能变化。

## 协作回复

通过桥接收到消息后，DSH 直接在当前轮给出完整回复，发送方用 `result` 读取；除非明确要求，不再另发一遍。回复先给结论，任务卡里的条目逐项写全。篇幅是否转成文件由任务卡或发送方指定，没有固定的字数或要点数量限制。

主动发送正文最多 32 KiB，超出时先把全文写入双方约定的文件，再发送路径和摘要。读取回复时，`outbox` 单个 JSON 文件的上限是1 MiB，包含封装字段。

## 收到回执，代表到了哪一步

| 状态 | 含义 |
| --- | --- |
| `queued` | 文件请求已进入队列 |
| `submitting` | 正在提交，是否已接收尚未确定 |
| `accepted` | DSH 已接收请求 |
| `running` | 请求对应的消息已进入具体轮次 |
| `completed` | 已观察到该请求对应轮次正常结束 |
| `cancelled` / `failed` | 对应轮次取消、失败，或桥接跟踪出错 |

DSH 方向会跟踪对应轮次的回复。从 DSH 发到 Claude Code、Codex 时，`written` 或 `queued` 只表示消息已交给传输通道，是否读到、是否做完，要看接收方的回复。

## 已知限制

- Codex 正忙时，消息进入它的待发送队列，可能在当前轮收到，也可能稍后处理；入队不保证处理时间。需要立即追加时，可由用户在界面上点击“引导”；插件不替你点击。
- 插件重载后，已接收或正在运行的请求恢复跟踪，不重新发出。恢复依赖最近 500 条消息的历史窗口，超长轮次尚未充分验证。
- 在界面里删除排队消息后，桥接跟踪最多等待 15 分钟再报告 `reply_timeout`，不会自动重发。
- DSH 中的权限确认需要用户处理；桥接等待不代表它能识别每一种权限弹窗。
- Claude Code 的命名管道协议和 DSH 的会话接口都可能随客户端升级变化。升级后先检查 `status`、`list`，再测试一条短消息。
- Windows 单元测试中的 Claude 适配器检查沿用 Codex 自带的 PowerShell 7 路径；其他 PowerShell 安装布局尚未验证。

## 本地记录与信任范围

通信文件放在 `%USERPROFILE%\.dsh\bridge\` 下：`inbox`、`work` 保存请求，`outbox` 保存回复，`status.json` 保存心跳和会话元数据。完成的请求、回复最多保留 200 条或 7 天；`ledger.jsonl` 保留用于去重的编号、来源、会话、状态与长度，过大时明确报错。

正文最多 32 KiB，请求文件最多 64 KiB。读写会检查链接、目录联接和越界路径，写入采用临时文件原子替换。格式不合要求的请求进入 `rejected`；若隔离过程中退出，可能只留下原文件，没有附加说明。

这些文件沿用当前 Windows 用户的访问权限，同一用户下的其他程序仍可能读取它们。`--from` 是发送方声明的身份；同伴消息不等于用户授权。伪造跨会话消息包裹标签的正文会被拒绝。

插件自身不发 HTTP 请求、不监听端口，也不读取 DeepSeek 的登录凭据或 Cookie。向 Claude Code 投递时，会在一次性进程内读取其会话登记与密钥，并核对进程、启动时间、会话和管道归属；密钥不写入通信记录。

## Antigravity 与长任务

在 Antigravity 的 MCP 设置里添加本地 stdio 服务。将 `command` 设为 Node.js 可执行文件，将 `args` 设为一个数组，唯一元素为此仓库中 `ag/ag-mcp.mjs` 的绝对路径。打开自己已有的聊天后，按工具参数提供真实的会话 UUID。此版本通过本地文件和已公开的 stdio 接口接入，不读取 Antigravity 的认证材料，也不调用它的内部会话服务。

- `bridge_status` 检查本地 DSH 桥是否在线，也可按精确标题寻找 Codex、DSH 会话。
- `bridge_send` 向既有 Codex 会话投递。提供当前 Antigravity 会话的 `sourceSessionId`，并使用固定的 `requestId` 以便核对回执和去重。
- `bridge_inbox` 读取指定会话的结果，可用 `markRead` 留下独立已读回执。`bridge_wait` 支持限时等候与长任务状态查询。`bridge_stop` 可停止指定长任务的观察窗或请求取消协作。
- 要兼容现有 DSH 插件，可用 `node dsh-relay.mjs send` 和 `node dsh-relay.mjs collect`。`send` 需要 `--request-id`、`--origin-session`、`--relay-session`、`--target-session`、`--title`、`--text`、`--task-id`、`--binding-id`；`collect` 用同一个 `--request-id`，可加 `--wait`（秒）。目标测试会话必须存在、空闲，且名称唯一。程序按原编号核对回复后放入来源会话的收件箱。
- 长任务通过 `long-task.mjs` 的 `LongTask` 登记原始发起会话和目标会话。可以用 `node ag/ag-wait.mjs --long-task --conversation <UUID> --request <ID> --wait-id <ID>` 新开一个有界观察窗。观察进程结束后，仍可再次使用同一个请求编号查询结果。收件工具是读取正文的入口。

格式见 [Antigravity 的 MCP 文档](https://antigravity.google/docs/mcp/)。请在客户端的官方界面发起任务，由它自己的 MCP 工具读取返回数据。

## 验证范围

Windows 开发线已用真实原生会话核对 Antigravity ↔ Codex、Antigravity ↔ 程序中转 ↔ DSH，以及等待超时后的晚到回复。公开预发布包通过 `npm test`，共 113 项测试，覆盖身份关联、去重、停止等待、进程恢复、正文和通知隔离。此包的回归使用隔离目录和模拟接口，尚未再次走有模型调用的真机测试。完整退出并重启桌面客户端及唤醒空闲 Codex 线程仍待实测。

## 历史版本

旧版安装说明、工具兼容性和发布历史见 [v0.2.0](https://github.com/zhz-viads/dsh-local-bridge/releases/tag/v0.2.0)。源码通过 GitHub 提供。`private: true` 用于防止误发到 npm。

## 许可证

[Apache License 2.0](LICENSE)。项目的声明见 [NOTICE](NOTICE)。
