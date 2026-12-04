# 浏览器扩展调用 Gopeed API 的技术方案

状态为评估草案。文中的 v2 指 Native Messaging 协议版本。Gopeed 桌面客户端、浏览器扩展和 JS SDK 均独立发布。

## 目标与范围

扩展业务代码使用同一个 `@gopeed/rest` Client 访问本机或已配置的远程 Gopeed。任务列表返回 `Task[]`，进度沿用 Gopeed 的任务模型，安装 Gopeed 扩展返回其 identity。新 HTTP 路由只需在 SDK 补一次方法和类型，就能用于两种连接。

本方案按目标 Gopeed 版本提供的 `/api/v1/*` JSON 请求与响应验收。文件下载、事件流及 Web 登录有各自的传输和认证语义，若需要纳入，应分别设计。首版进度可在任务页面可见期间轮询，合并重叠的刷新，关闭页面时停止。

## 已有实现

| 位置 | 现状及影响 |
| --- | --- |
| 浏览器扩展的 `background/index.ts` | 主分支已通过 #119 引入 `nativeRequestQueue`，每次只允许一个请求在途，断线会拒绝该请求，30 秒超时会关闭 Port。这已经能正确接收旧 Host 的回复。耗时调用会阻塞后续心跳和查询，这是增加请求 ID 和并发处理的直接收益。 |
| Gopeed 的 `cmd/host/main.go` 和 Flutter 的 `HostRpcService` | 从 Gopeed v1.9.0 起已有 `forward → /forward`，接受 `method/path/query/data`，返回 Gopeed 的 JSON 结果。当前 Host 串行读、处理、写回，响应没有 ID。`create` 是独立的桌面唤起和确认流程，它的应答不能作为任务 ID 使用。 |
| gopeed-js 的 `packages/gopeed-rest/src/index.ts` | 各方法汇聚在 `doRequest`，此处直接调用 `fetch`。扩展安装的是 1.3.7，gopeed-js 中版本号为 1.8.0 的源码已包含 `installExtension` 等方法。升级要核对声明和调用签名，例如两个版本的 `getTasks` 第一参数含义不同。 |

用仓库内 macOS Host 和临时 Unix socket 模拟 Gopeed 服务做了帧级验证。旧 Host 对带 ID 的 `hello` 返回无 ID 的 `Unknown method: hello`，对两次 `forward` 分别返回模拟版本信息和内层错误码 2001。此验证覆盖 Host 的收发和包装。桌面 UI、浏览器生命周期以及本文提出的 v2 仍需联调。

## JS SDK 与调用入口

在 `@gopeed/rest` 增加可注入的 transport。SDK 负责端点、参数编码、解开 `Result<T>` 和抛出 `ApiError`。默认 HTTP transport 保留 `new Client({ host, token })` 的用法。本地 Native transport 由浏览器扩展提供，以便 SDK 能独立于浏览器 API 使用。建议的调用外形如下。

```ts
const client = new Client({ transport: nativeTransport })
const tasks = await client.getTasks()
const identity = await client.installExtension({ url: gitUrl })
```

transport 接收 HTTP method、相对 API 路径、保留重复键的查询串、可选 JSON body，交回完整的 `Result<T>`，并可附带传输层实际拿到的 HTTP 状态。HTTP 和 Native 共用一处业务错误解析，保留原始 `code/msg`，修正当前 SDK 的兜底 catch 把业务错误统一改写为 1000 的行为。现有桌面内层调用会丢弃 HTTP 状态，因此协议只保证 Gopeed 业务结果和错误码。

SDK 同时提供公开的 `request<T>(method, path, options?)`，使新增端点上线后即可调用。具名方法及其参数、响应类型维护在 gopeed-js，扩展直接引用 `@gopeed/types`。例如当前 Go 核心已有 `GET /api/v1/tasks/{id}/status`，该版 SDK 的具名方法尚未覆盖。泛型只提供调用侧类型声明，正式支持该端点时仍应在 SDK 补齐类型。

popup 和 options 通过扩展内部消息把请求交给 background，background 统一持有目标连接、Port 和远程 token。通用 API 入口校验发送方是本扩展受信任的 UI 页面，目标由后台配置决定。内容脚本继续使用下载接管和选服务器等专用消息。传给内容脚本的服务器选项只需标识和显示信息。后台及新 Host 校验规范化后的路径属于 `/api/v1/`，并拒绝绝对 URL。远程连接沿用指定服务器的 HTTP 鉴权。

## Native Messaging v2

沿用顶层 `method/meta/params`，新增可选字符串 `id`。扩展为每次请求生成 UUID。Host 保存 ID 并在成功和可识别请求的错误回复上原样带回。Host 到 Flutter 的每次调用已有独立的 IPC 请求与响应，因此 ID 的关联到 Host 即可完成。

```json
{"id":"r42","method":"forward","params":{"method":"GET","path":"/api/v1/tasks","query":{"status":["running","pause"]}}}
```

```json
{"id":"r42","code":0,"data":{"code":0,"msg":"","data":[]}}
```

外层 `code/message` 表示 Host 是否完成转发。内层 `code/msg/data` 是 Gopeed 的原始结果。例如收到外层 0、内层 2001 时，`client.getTask(id)` 应抛出保留 2001 的 `ApiError`。断线和超时由 transport 单独报告。传参使用 JSON，重复查询参数保留为数组或已编码的查询串。仅历史 `create` 沿用已有 base64 格式。

每个 Port 使用一个监听器和一张 `Map<id, pending>`。先登记再发送，收到终态响应即移除并结算。超时清理单项，断线或后台重启时结束该连接上所有在途调用，下次使用新 Port 重新协商。忽略旧 Port、重复或迟到的回包。列表刷新可以重新读取。创建、删除、安装等操作发出后若失联，向 UI 报告“结果未知”，先查询实际状态，避免重复执行。请求 ID 只关联回复，幂等需要服务端另行支持。

Host 首版可继续串行执行来验证协议。若要让耗时安装期间的心跳和列表查询及时返回，就需对带 ID 的请求实施有上限的并发，stdout 通过一个 writer 写入完整的“长度 + JSON”帧。无 ID 请求保持串行，维持旧扩展的回包顺序。

## 能力协商与兼容

新建 Port 时独占发送一次带 ID 的 `hello`。扩展在 `params.capabilities` 中列出能接收的可选特性，新 Host 在应答中返回 `protocolVersion: 2`、是否支持 `forward` 及双方同意启用的特性。只有双方都声明支持 `chunkedResponse` 时，Host 才发送分片。握手只查询 Host 能力，桌面应用的运行状态通过 `ping` 单独判断。协商期间业务调用排队。

| 组合 | 行为 |
| --- | --- |
| 新扩展 + v2 Host | 握手回显 ID 后允许多个请求在途，按公布的能力使用 API。 |
| 新扩展 + 有 `forward` 的旧 Host，始于 Gopeed v1.9.0 | 收到明确的未知 `hello` 后，在桌面运行时串行探测 `forward(GET /api/v1/info)`。成功后可访问该版本已有的 API。同一 Port 上的心跳、创建和转发共用一条串行队列。 |
| 新扩展 + 只有旧下载命令的 Host | 明确返回未知 `forward` 时，保留该版本已有的下载接管能力。任务管理入口提供升级桌面端或选择已配置远程服务的指引。现有扩展文档的支持起点是 Gopeed v1.6.8。 |
| 旧扩展 + 新 Host | 继续识别无 ID 的 `ping/create` 等旧消息，返回旧格式。桌面确认框、静默创建、自动唤起沿用现有调用语义。 |
| 新扩展 + 远程 Gopeed | 直接使用 HTTP transport，按对应服务端版本处理可用端点。 |

旧协议若有请求超时，沿用现有超时断连逻辑，在新 Port 上重新协商，确保下一项收不到迟到的无 ID 回复。现有扩展超时为 30 秒，Host 的转发超时为 60 秒。接入解析和安装等慢请求时，需要让两端的超时配合。握手超时、Host 缺失、桌面未运行或 IPC 暂时不可用应呈现对应的连接状态。只有明确的未知方法才判定缺少相应能力。查询和后台轮询应遵守自动唤起设置，后台刷新期间避免反复启动桌面。下载接管中的“在桌面确认”继续调用 `create`，需要获取任务 ID 的显式 API 调用使用 `client.createTask()`。

## 大响应和编码

Chrome 的 Native Messaging 对 Host 发往扩展的每条消息设有 1 MiB 上限。已解析任务的文件列表随 `GET /api/v1/tasks` 一起返回，位于 `task.meta.res.files`。一个多文件 BT 任务就可能使这次响应超限。可见页面刷新单个任务的进度时优先使用状态接口。[任务列表接口](https://github.com/GopeedLab/gopeed/blob/6ed7780c372ad215226010a96fae74045df5cc5d/pkg/api/service.go#L293-L295) · [文件列表定义](https://github.com/GopeedLab/gopeed/blob/6ed7780c372ad215226010a96fae74045df5cc5d/pkg/base/model.go#L95-L105)

建议让 Host 执行一次 API 调用，将完整应答（含 `id/code/data` 或 `id/code/message`）序列化成 UTF-8 JSON。能放进一条 Native 消息就原样发送。超限时使用同一个请求 ID 连续发送分片，每片的 `seq` 从 0 起算，`total` 是该响应的总片数，`data` 是这段原始字节各自的 base64 编码。分片规则适用于所有转发的 JSON 响应。

例如 `getTasks()` 的请求 ID 是 `r42`，完整应答为 1.2 MiB。按每片最多 512 KiB 原始字节划分，依次发送以下三帧。表中省略了 `data` 内容。

| id | type | seq | total |
| --- | --- | ---: | ---: |
| r42 | chunk | 0 | 3 |
| r42 | chunk | 1 | 3 |
| r42 | chunk | 2 | 3 |

512 KiB 原始字节经 base64 编码约为 683 KiB，Host 写出前仍按最终 JSON 的 UTF-8 字节数校验单帧大小。多个请求的分片可以交错。background 按 Port 和 `id` 暂存分片，收齐 `0..total-1` 后按序拼接解码后的字节，再进行一次 UTF-8 解码和 JSON 解析，沿用单帧的成功或错误处理。这样即使切分位置落在中文文件名的一个字符中间，也可完整还原。业务侧的 `await client.getTasks()` 只结算一次。

接收端校验序号范围、总片数一致性及单请求和整条连接的缓存上限。重复片只计一次。超时、断线或数据无效时，清理缓存并拒绝受影响的调用，所有迟到分片随该请求失效。未协商分片时，新 Host 在结果超限时用一条小的错误应答告知扩展。已发布的旧 Host 仍受浏览器单帧限制。

Flutter RPC 的 `readJSON` 当前用 `String.fromCharCodes(content)` 构造字符串，直接传入的 UTF-8 中文请求体可能失真。新客户端应按 UTF-8 解码。旧客户端的兼容验证需包含中文文件名、路径及扩展设置。重复查询参数、空响应数据和 Unicode 都应在直连与转发模式下比对。

## 建议交付顺序

1. **SDK 与扩展先跑通现有链路。** 给 SDK 提供 transport，扩展复用现有的后台串行队列连接已有 `forward`。用 `getTasks`、读取进度、`installExtension`、业务失败四条用例验证本地和远程。此阶段可先打通 Gopeed v1.9.0 起的既有客户端。
2. **Gopeed 发布兼容的 v2 Host。** 加握手、请求 ID、受限并发、完整帧写入、大响应分块和 UTF-8 修正。扩展根据能力自动启用，三个仓库无需在同一天发布。
3. **浏览器与桌面版本交叉验收。** 覆盖 Chrome/Edge 和 Firefox、Windows 命名管道及 macOS/Linux Unix socket。重点覆盖响应乱序、心跳和安装同时进行、无 ID 超时后的迟到包、写操作后断线、超过 1 MiB 的任务列表，以及旧版下载确认和唤起。按 Go 核心路由表核对 SDK 方法与原始调用的覆盖范围。

SDK 传输改造和小响应透传的工作量较低。主要联调成本在 Host 混合版本、无 ID 超时恢复、大消息以及后台重启。扩展管理和任务列表界面可独立排期。

## 实现依据

- 扩展现有串行队列、超时和断连处理见 [background/index.ts](https://github.com/GopeedLab/browser-extension/blob/0a9698a49a4888e95f7123d47f7a302b49e4da9a/background/index.ts#L105-L169)。
- 首个包含通用转发的发布标签可查阅 [Gopeed v1.9.0 的 Host](https://github.com/GopeedLab/gopeed/blob/v1.9.0/cmd/host/main.go) 和 [桌面端转发处理](https://github.com/GopeedLab/gopeed/blob/v1.9.0/ui/flutter/lib/app/modules/app/controllers/app_controller.dart#L310-L339)。
- 具名方法和传输改造位置见 [JS SDK 的 Client](https://github.com/GopeedLab/gopeed-js/blob/b69790b75c0eb18aabca27064d46089319519e9a/packages/gopeed-rest/src/index.ts)。桌面目标版本的端点清单见 [Gopeed 的 API 路由表](https://github.com/GopeedLab/gopeed/blob/v2.0.0-beta.4/pkg/api/service.go)。
- Chrome 收发消息的长度限制见 [Native Messaging 协议说明](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging#native-messaging-host-protocol)。
