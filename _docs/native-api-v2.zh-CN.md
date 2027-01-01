# 浏览器扩展调用 Gopeed API 的技术方案

本次交付通信协议、SDK 适配器和连接能力查询。任务列表、进度展示、扩展安装入口和升级提示由后续 UI 接入。文中的 v2 指 Native Messaging 协议版本。Gopeed 桌面客户端、浏览器扩展和 JS SDK 均独立发布。

## 目标与范围

扩展业务代码使用同一个 `@gopeed/rest` Client 访问支持 v2 的本机 Gopeed 或已配置的远程 Gopeed。任务列表返回 `Task[]`，进度沿用 Gopeed 的任务模型，安装 Gopeed 扩展返回其 identity。对于所有无请求 ID 的本地 Host，扩展继续支持运行检测、下载接管以及 Host 已提供的单独唤醒。

v2 首发有两项已定要求。第一，目标版本 Gopeed 核心注册的全部 REST API 都可调用，逐项对照路由表中的 HTTP 方法和路径验收。已有 SDK 具名方法直接复用，尚无具名方法的端点通过 `request<T>()` 调用。第二，新版扩展和 Host 都必须实现大响应分片。完整 API 响应超过 Native Messaging 的单帧上限时，由后台重组后一次性交给调用方。后续任务页可在可见期间轮询进度，关闭页面时停止。

## 已有实现

| 位置 | 现状及影响 |
| --- | --- |
| 浏览器扩展的 `background/index.ts` | 主分支已通过 #119 引入 `nativeRequestQueue`，每次只允许一个请求在途，断线会拒绝该请求，30 秒超时会关闭 Port。这已经能正确接收旧 Host 的回复。耗时调用会阻塞后续心跳和查询，这是增加请求 ID 和并发处理的直接收益。 |
| Gopeed 的 `cmd/host/main.go` 和 Flutter 的 `HostRpcService` | 从 Gopeed v1.9.0 起已有 `forward → /forward`，接受 `method/path/query/data`，返回 Gopeed 的 JSON 结果。当前 Host 串行读、处理、写回，响应没有 ID。`create` 是独立的桌面唤起和确认流程，它的应答不能作为任务 ID 使用。 |
| gopeed-js 的 `packages/gopeed-rest/src/index.ts` | 各方法汇聚在 `doRequest`，此处直接调用 `fetch`。扩展安装的是 1.3.7，gopeed-js 中版本号为 1.8.0 的源码已包含 `installExtension` 等方法。升级要核对声明和调用签名，例如两个版本的 `getTasks` 第一参数含义不同。 |

用仓库内 macOS Host 和临时 Unix socket 模拟 Gopeed 服务做了帧级验证。旧 Host 对带 ID 的 `hello` 返回无 ID 的 `Unknown method: hello`，对两次 `forward` 分别返回模拟版本信息和内层错误码 2001。此验证覆盖 Host 的收发和包装。桌面 UI、浏览器生命周期以及本文提出的 v2 仍需联调。

## JS SDK 与调用入口

在 `@gopeed/rest` 增加可注入的 transport。SDK 负责端点、参数编码、解开 `Result<T>` 和抛出 `ApiError`。默认 HTTP transport 保留 `new Client({ host, token })` 的用法。扩展封装 `getGopeedClient()` 供业务使用，返回包含 `api` 和 `app` 两个模块的客户端。

```ts
const client = getGopeedClient()
const task = { req: { url: downloadUrl } }
const tasks = await client.api.getTasks()
// 直接创建
const id = await client.api.createTask(task)
// 在需要确认的操作中，改为交给 Gopeed 应用
await client.app.openCreateTask(task)
```

`client.api` 是配置好 transport 的 SDK Client，REST 调用可使用本地 v2 或已配置的远程服务。`client.app` 操作本机 Gopeed 应用。`openCreateTask` 复用专用 `create`，由应用按需启动并接手确认流程，返回 `Promise<void>`。新旧 Host 均可接收该命令。显式唤醒 `client.app.wake()` 使用 Host 的 `wakeup` 命令。v1.9.0 起的旧 Host 串行返回无 ID 应答，v2 按 ID 匹配。早期 Host 回报未知命令时，适配器返回 `upgrade_required`。当前远程 HTTP 目标上的应用操作返回 `unsupported`。

transport 接收 HTTP method、相对 API 路径、保留重复键的查询串、可选 JSON body，交回完整的 `Result<T>`，并可附带传输层实际拿到的 HTTP 状态。HTTP 和 Native 共用一处业务错误解析，保留原始 `code/msg`，修正当前 SDK 的兜底 catch 把业务错误统一改写为 1000 的行为。现有桌面内层调用会丢弃 HTTP 状态，因此协议只保证 Gopeed 业务结果和错误码。

SDK 同时提供公开的 `request<T>(method, path, options?)`，使新增端点上线后即可调用。具名方法及其参数、响应类型维护在 gopeed-js，扩展直接引用 `@gopeed/types`。例如当前 Go 核心已有 `GET /api/v1/tasks/{id}/status`，该版 SDK 的具名方法尚未覆盖。泛型只提供调用侧类型声明，正式支持该端点时仍应在 SDK 补齐类型。

popup 和 options 通过扩展内部消息把请求交给 background，background 统一持有目标连接、Port 和远程 token。通用 API 入口校验发送方是本扩展受信任的 UI 页面，目标由后台配置决定。内容脚本继续使用下载接管和选服务器等专用消息。传给内容脚本的服务器选项只需标识和显示信息。后台及新 Host 校验规范化后的路径属于 `/api/v1/`，并拒绝绝对 URL。远程连接沿用指定服务器的 HTTP 鉴权。

### 扩展后台的传输适配器

调用方通过 `getGopeedConnection()` 获取当前目标的 `mode` 和 `running`。本地协商成功返回 `v2`，仅支持下载接管的连接返回 `legacy`，已配置的远程目标返回 `remote`。后续任务页可以在 `legacy` 时提示升级桌面端。支持 v2 的 Host 在桌面未启动时返回 `mode: "v2", running: false`，供调用方决定是否唤醒。

| 后台确认的条件 | 适配器执行方式 |
| --- | --- |
| 用户选择了远程服务 | 使用该目标的 HTTP transport 和 token。 |
| 本地 Host 的 `hello` 成功，回显本次握手 ID，协议版本为 2 | SDK 请求带 ID，并发走 `forward`。超出单帧上限的响应自动分片。 |
| 本地 Port 使用旧协议，包括已有无 ID `forward` 的 Host | 串行发送 `ping/create` 和显式请求的 `wakeup`。页面处于仅下载模式，管理操作和轮询均未启动，发给 Host 的 `forward` 数量为零。 |

同一 Port 共享一次握手。断线或切换目标时，后台撤销该连接的 API 能力，页面停止轮询。发送前后台仍核对当前连接，避免先前页面发起的操作被转发到新目标。已经发出的创建或安装若断线，适配器向调用方报告结果未知，避免换协议后重复提交。

### 现有请求队列的处理

`nativeRequestQueue` 在上一个请求收到应答后才发送下一个。#119 的回归用例同时提交 `ping` 和 `create`，确保心跳的成功应答只完成心跳，随后桌面拒绝接管的应答能回到下载处理逻辑。[队列实现](https://github.com/GopeedLab/browser-extension/blob/0a9698a49a4888e95f7123d47f7a302b49e4da9a/background/index.ts#L124-L169) · [回归用例](https://github.com/GopeedLab/browser-extension/blob/0a9698a49a4888e95f7123d47f7a302b49e4da9a/tests/native-download.test.cjs#L336-L354)

- 旧协议适配器保留这条队列。同一 Port 上的 `ping/create/wakeup` 共用一个在途名额，超时后关闭 Port，隔离迟到的无 ID 应答。
- v2 握手成功后，带 `_id` 的请求绕过这条队列。适配器登记请求即可发送，按 `_id` 结算对应的 Promise。Host 并发执行独立操作，通过单个 writer 写出完整帧，允许后发的心跳先于耗时的安装操作完成。
- 操作有先后依赖时由调用方等待前一步，例如桌面未运行时先等待共享的 `wakeup`，再发依赖它的 `forward`。Chrome 接管仍从下载事件开始计算 10 秒期限，握手和等待时间都计入其中。

### 下载接管的专用 create 命令

浏览器拦截下载和右键下载在两代本地协议下都使用 Host 的 `create`。旧连接发无 ID 消息，v2 连接可用 ID 匹配同一命令的应答。业务代码主动调用 `client.api.createTask()` 时，走所选目标的 REST API，返回任务 ID。下载接管的应答只确认这次请求已交给桌面处理，用户此时可能仍在确认窗中。

| 用户场景 | 沿用的处理 |
| --- | --- |
| 客户端未运行 | 关闭自动唤起时交给浏览器下载。开启时由 Host 的 `create` 通过 `gopeed:` 唤起桌面并等待 IPC 就绪。当前桌面实现会在后台启动主进程，避免主窗口先闪现。 |
| 确认下载或静默创建 | 扩展传入 `meta.silent = !confirmBeforeDownload`，带上原请求头和支持 Unicode 的 base64 JSON。Flutter 按设置打开创建窗口或直接创建，继续处理浏览器捕获标记和正在等待新下载链接的任务。扩展沿用现有通知开关。 |
| 浏览器等待接管结果 | 收到接管成功应答后才取消浏览器下载。接管失败或超过浏览器等待期限时，按原入口继续、恢复或启动浏览器下载。已成功接管后，任务后续失败或用户取消确认都不会触发第二次浏览器下载。 |

握手和后台版本查询都应避免唤醒桌面。运行检测与用户触发下载各走原有入口。[扩展接管实现](https://github.com/GopeedLab/browser-extension/blob/0a9698a49a4888e95f7123d47f7a302b49e4da9a/background/index.ts#L719-L769) · [Gopeed Host 唤起与创建](https://github.com/GopeedLab/gopeed/blob/6ed7780c372ad215226010a96fae74045df5cc5d/cmd/host/main.go#L96-L115) · [桌面创建处理](https://github.com/GopeedLab/gopeed/blob/6ed7780c372ad215226010a96fae74045df5cc5d/ui/flutter/lib/app/application/app_platform_controller.dart#L205-L229)

### 创建面板的可选回调

支持后续事件的 `client.app` 方法共用一个约定。每次调用可以传入一个匿名函数，该函数按顺序接收零到多个业务事件。回调参数是 `AppEvent`，包含 `type: string` 和可选的 `data: unknown`。本 PR 和 Gopeed #1748 已实现事件传输。创建面板的按钮留给后续 Flutter UI 接入。

```ts
await client.app.openCreateTask(task, event => {
  if (event.type === "returnToBrowser") {
    return downloadInBrowser(originalDownload)
  }
})
```

应用接手时，`openCreateTask` 的 `Promise<void>` 即可完成。适配器保留此次调用的回调，直到面板交互结束。扩展适配器根据第二个参数识别是否需要后续事件。传了函数才带 `meta.events: true`，省略函数时只等待接管应答。两种 v2 调用都有各自的 `_id`。下表以将来可能增加的 `selectionChanged` 演示一次调用收到两种事件，具体 UI 另行接入。

| 同一次调用的消息 | Native Messaging 示例（请求体沿用 base64） |
| --- | --- |
| 扩展传入回调，请求打开面板 | `{"_id":"r1","method":"create","meta":{"silent":false,"events":true},"params":"eyJyZXEiOnsidXJsIjoiaHR0cHM6Ly9leGFtcGxlLm9yZy9hIn19"}` |
| Host 确认桌面已接手 | `{"_id":"r1","code":0}` |
| 假设用户更改了文件选择，可重复发生 | `{"_id":"r1","type":"event","event":"selectionChanged","data":{"fileIndexes":[0,2]}}` |
| 用户选择返回浏览器，本次面板交互结束 | `{"_id":"r1","type":"event","event":"returnToBrowser"}` |

**扩展端。** 调用方传入函数时，适配器在发出命令前按 Native Port 和 `_id` 登记该函数。普通应答（包括分片重组后的应答）结算原 Promise。成功应答后的业务事件按同一 Port 和 `_id` 查找回调。有登记时适配器将事件转换为 `{ type, data? }` 交给该函数，无登记时忽略该事件。普通事件执行后保留登记，后续同类事件也可继续投递。每个方法约定哪些操作会结束交互。对创建面板，`returnToBrowser` 先移除登记再调用函数，避免重复下载。用户直接关窗或确认在 Gopeed 下载时，桌面发送 `closed` 供适配器清理，调用方的下载函数无需执行。接管失败、原下载已回退、断连或登记到期时也释放登记，此后丢弃迟到事件。

JS 函数保存在注册它的扩展上下文。扩展页面通过扩展内部 Port 接收事件，后台把该 Port 绑定到这次 Native 请求。面板事件只投递给原调用方，页面关闭即解除绑定。浏览器拦截下载的回调及原下载信息应由 background 持有，关闭 popup 不影响它。扩展后台重启后，原连接上的回调失效。

**Gopeed 端如何把事件送回原浏览器。** ID 在打开确认面板前就已生成。它只在本次交互有效，保存在窗口启动参数中。

1. 每个 v2 `create` 都由 Host 将 Native 消息的 `_id` 原样写入 `POST /create` 的 `X-Gopeed-Host-Meta`。扩展传入回调且请求打开确认面板时，Host 在该元数据中设置 `events: true`，并使用 `Accept: application/x-ndjson`。
2. Flutter 的 `HostRpcService` 根据 `_id`、事件标记和 IPC 媒体类型登记该调用。普通面板只发送一次接管应答。事件面板通过同一 HTTP 响应按行发送 UTF-8 JSON，每行写出后立即刷新。第一行是 `{"_id":"r1","code":0}`，后续每行是上表所示的事件帧。Host 先向原 Native Port 写接管应答，再依次转发面板事件。
3. 主窗口将 `BrowserPanel(requestId, events: ...)` 随任务传给 `AppRouter.openCreateTask`。桌面子窗口从窗口启动参数中读取它，应用内的 `/create` 从 GoRouter 的 `extra` 读取它。复用表单时同步替换任务和来源信息，并结束旧面板的订阅。普通关窗、确认在 Gopeed 创建及桌面子窗口引擎退出都能清理登记。
4. 后续添加按钮时，创建面板可以使用已接入的窗口 RPC。下面代码在用户点击时执行，`accepted` 表示主窗口是否仍有对应的事件流。

   ```dart
   final panel = _browserPanel;
   if (panel == null || !panel.events) return;
   final accepted = await _navigation.sendPanelEvent(panel.requestId, 'returnToBrowser');
   if (accepted && mounted && _browserPanel == panel) await _closeWindow();
   ```

事件等待独立于 Host 的 8 个普通命令并发名额。扩展和 Host 每条 Native Port 最多保留 64 个面板事件流，Flutter 主窗口最多保留 64 个，存活时间最多 30 分钟。达到上限时仍可打开普通面板。断线、过期或终态事件会清理相应登记。

**兼容与回退。** 回调是可选增强。新扩展连接旧 Host 时直接使用原有 `create`。新版 Host 收到旧桌面的普通 HTTP 成功应答时，向 v2 扩展报告接管成功。对于请求了后续事件的 v2 调用，IPC 应答若正常结束且没有面板终态事件，Host 随后用同一 ID 发出 `closed`，让扩展释放登记。无 ID 的旧连接沿用单次应答。静默创建和更新已有任务链接沿用原有流程。

**下载动作。** Chrome 接管成功后会取消并清除原下载项。后续用户明确要求返回时，后台需等原下载的接管处理结束，再从保存的上下文发起一次浏览器下载，并使这次下载跳过扩展的再次拦截。扩展后台为可重放的普通 HTTP(S) GET 注册返回回调，保存下载地址和文件名。未知请求方法、POST、隐私浏览和 Firefox 容器，以及已捕获 Authorization、Range 或 X- 请求头的下载走普通接管流程。仅关闭面板、丢失连接或收到重复事件都不能触发下载。

分别用带回调和省略回调的 v2 调用打开面板，两者都能从面板参数取到各自的原始 ID，并各自收到一次接管应答。仅传入回调的调用建立事件流。省略回调时验证面板仅提供常规创建操作，后续事件帧数为零。并发打开 Chrome 和 Firefox 的面板、逆序点击，验证每条事件只投递给对应调用。模拟同一面板连续发送两次普通事件再选择返回，验证同一个函数依序收到三次通知，重复的返回事件只触发一次浏览器下载。另测接管应答前快速点击、关闭面板、重复事件、旧桌面、10 秒接管超时后迟到的应答和后台断连，确认下载只由对应的选择触发。对返回浏览器的实际下载同时覆盖 Chrome 下载事件和 Firefox 的响应头拦截。

### 管理功能如何唤醒客户端

Host 从 Gopeed v1.9.0 起已提供独立命令 `wakeup`。它先检查桌面 IPC，若已运行就立即返回，否则按 `meta.silent` 选择启动方式，再等待 IPC 就绪。现有扩展的本地下载通过专用 `create` 间接唤醒桌面。新管理功能可在 v2 握手成功后由后台适配器直接调用 `wakeup`，让页面继续使用原来的 SDK 方法。[Host 的唤醒实现](https://github.com/GopeedLab/gopeed/blob/v1.9.0/cmd/host/main.go#L40-L60) · [独立命令入口](https://github.com/GopeedLab/gopeed/blob/v1.9.0/cmd/host/main.go#L84-L95)

`client.api` 默认只访问已经运行的本机 Gopeed。使用 `getGopeedClient({ wake: "if-enabled" })` 时遵循自动唤醒设置。`getGopeedClient({ wake: "always" })` 允许直接启动桌面。这些选项属于扩展适配器。

| 触发场景 | 建议的行为 |
| --- | --- |
| 用户主动打开任务列表、点击刷新或安装扩展，且已开启自动唤醒 | 已运行就直接调用 API。未运行时后台发带 ID 的 `wakeup`，传入 `meta.silent: true`，收到成功应答后再发原始 `forward`。 |
| 用户主动操作，但关闭了自动唤醒且桌面未运行 | 适配器返回 `not_running`。后续页面可提供显式启动操作，使用 `wake: "always"` 唤醒后再发送业务请求。 |
| 握手、自动查询版本、定时刷新进度，或浏览器启动时恢复页面 | 只在桌面已运行时读取。用户退出 Gopeed 后，轮询暂停，页面可提供手动启动入口。 |

例如扩展发送 `{"_id":"w1","method":"wakeup","meta":{"silent":true}}`，Host 在桌面 IPC 就绪后回复 `{"_id":"w1","code":0}`。随后的 API 请求使用新的 `_id`。

同一连接上同时到达的用户操作共用一次唤醒，分别等待它完成。唤醒超时或失败时提示启动失败，业务请求尚未发出。成功后再核对目标、Port 和操作是否仍有效，每个有效操作只发一次。旧协议串行处理下载接管的 `create` 和显式唤醒的 `wakeup`，远程目标走自身的 HTTP 连接。

## Native Messaging v2

沿用顶层 `method/meta/params`，新增可选字符串 `_id`。下划线前缀标明它是 Native 消息信封上的请求标识。Gopeed 业务数据中的 `task.id` 标识任务。新扩展给握手探针分配 UUID，只有成功进入 v2 的连接才为业务请求生成 UUID。Host 保存 ID 并在成功和可识别请求的错误回复上原样带回。普通请求由 Host 根据各自的 IPC 应答关联 ID。上文的面板回调提案还需要把本次 `create` 的 ID 传给 Flutter，以便用户稍后的操作能回到发起调用的扩展。

```json
{"_id":"r42","method":"forward","params":{"method":"GET","path":"/api/v1/tasks","query":{"status":["running","pause"]}}}
```

```json
{"_id":"r42","code":0,"data":{"code":0,"msg":"","data":[]}}
```

外层 `code/message` 表示 Host 是否完成转发。内层 `code/msg/data` 是 Gopeed 的原始结果。例如收到外层 0、内层 2001 时，`client.api.getTask(id)` 应抛出保留 2001 的 `ApiError`。断线和超时由 transport 单独报告。传参使用 JSON，重复查询参数保留为数组或已编码的查询串。仅历史 `create` 沿用已有 base64 格式。

### 错误处理

沿用 SDK 的 Promise 调用方式。成功时返回业务数据，失败时抛出异常。页面可直接展示 `error.message`，需要采取不同动作时再读取 `kind`。HTTP 与本地 v2 使用相同的约定。

| 场景 | 调用方收到的结果 | 页面如何处理 |
| --- | --- | --- |
| Gopeed 明确返回错误，例如任务不存在 | `kind: "api"`，沿用 `ApiError` 的原始 `code/msg`，此例为 2001 | 展示具体原因或刷新列表 |
| 连接失败导致请求未发出，或读取列表时超时、断线 | `kind: "transport"`，附上连接或超时原因 | 恢复连接后可再次查询 |
| 创建任务或安装扩展已经发出，在拿到明确结果前超时、断线或丢失完整应答 | `kind: "outcome_unknown"`，保留底层原因 | 提示“结果待确认”。恢复连接后查询任务或已安装扩展，避免重复提交 |

适配器依据实际发送阶段判断写入结果。发送前已知连接失败归入通信错误，收到 Gopeed 的明确拒绝归入 API 错误。业务代码只需一次 `try/catch`。

每个 Port 使用一个监听器和一张以 `_id` 为键的待响应请求表。先登记再发送，收到终态响应即移除并结算。超时清理单项，断线或后台重启时结束该连接上所有在途调用，下次使用新 Port 重新协商。忽略旧 Port、重复或迟到的回包。列表刷新可以重新读取。创建、删除、安装等操作发出后若失联，向 UI 报告“结果未知”，先查询实际状态，避免重复执行。请求 ID 只关联回复，幂等需要服务端另行支持。

## Gopeed 桌面端改动

一次本地调用经过浏览器扩展、`cmd/host`、桌面 Flutter 的 `POST /forward`、Go 核心的 API 路由。浏览器为每个 Port 启动一个 Host 进程。请求 ID、协议版本握手和分片由这个 Host 处理，桌面 IPC 继续用一次 HTTP 请求对应一次响应。Windows 走现有命名管道，macOS 和 Linux 走现有 Unix socket。

| Gopeed 中的位置 | 要实现的行为 |
| --- | --- |
| `cmd/host/main.go` 的 `Message/Response`、`apiMap` 和收发循环 | 为请求和响应加可选 `_id`，实现 `hello`，把协商结果保存在当前连接。启动时先等扩展发消息。没有握手的旧扩展可以直接发 `ping/create`，按原顺序收到一个无 ID、无分片的应答。 |
| Host 请求调度和 stdout 写入 | 握手后允许多个带 ID 请求在途，并限制并发数。每个 handler 在自己的调用上下文保存 ID，成功、未知方法及 IPC 失败都回显它。通过同一个 writer 完整写完每帧的四字节长度和 JSON，再写下一帧。stdout 断开时释放队列和在途 IPC 资源。 |
| Host 的 `forward` 与响应编码 | 校验相对 API 路径，向现有 `/forward` 发一次请求。区分桌面 IPC 路由缺失、连接失败与核心返回的 `Result`，保留后者的 `code/msg/data`。能放进一帧的响应直接发送。更大的响应在 v2 下分片，旧协议返回一条简短的单帧超限错误。 |
| Flutter 的 `HostRpcService`、`RpcContext` 与 `AppPlatformController` | `/forward` 校验 method 和路径后复用 `api.forward`。请求体按 UTF-8 解码，保留重复查询参数和 JSON 数据。对 `/create` 继续解析历史 base64 参数与 `X-Gopeed-Host-Meta`，沿用静默创建、确认窗口和唤起行为。Host 读取并关闭 IPC 响应，报告 IPC 失败。 |
| Go 核心的 `pkg/rest/invoke.go` 和 `pkg/api/service.go` | 复用桌面当前的进程内分发及现有业务路由。扩展通过 Host 的信任边界访问本机，用户无需开启 TCP API。每个新增业务端点在核心注册一次，桌面转发使用相同的路由与业务错误码。 |
| 桌面构建与安装 | 通过现有桌面构建流程把新版 `host` 或 `host.exe` 打包进 Flutter assets，应用启动时安装并注册为 `com.gopeed.gopeed`。升级替换时先准备好完整可执行文件。若系统因浏览器占用而拒绝替换，保留可工作的版本，下次可替换时重试。新 Port 重新握手决定实际可用能力。 |

实现入口可对照 [Host 收发与转发](https://github.com/GopeedLab/gopeed/blob/6ed7780c372ad215226010a96fae74045df5cc5d/cmd/host/main.go)、[Flutter Host RPC](https://github.com/GopeedLab/gopeed/blob/6ed7780c372ad215226010a96fae74045df5cc5d/ui/flutter/lib/app/rpc/host_rpc_service.dart)、[IPC 编解码](https://github.com/GopeedLab/gopeed/blob/6ed7780c372ad215226010a96fae74045df5cc5d/ui/flutter/lib/app/rpc/server.dart)、[桌面构建](https://github.com/GopeedLab/gopeed/blob/6ed7780c372ad215226010a96fae74045df5cc5d/.github/workflows/build.yml) 和 [Host 安装与注册](https://github.com/GopeedLab/gopeed/blob/6ed7780c372ad215226010a96fae74045df5cc5d/ui/flutter/lib/util/browser_extension_host/entry/browser_extension_host_native.dart)。

## 协议版本与兼容

每个新 Port 独占发送一次带 ID 的 `hello`。Host 在成功应答中回显握手 ID 和 `protocolVersion: 2`。v2 规定请求 ID、并发转发和大响应分片。桌面的运行状态由 `ping` 检测，实际转发链路由 Info 请求验证。

一次成功握手的报文如下。

```json
{"_id":"h1","method":"hello","params":{"protocolVersion":2}}
```

```json
{"_id":"h1","code":0,"data":{"protocolVersion":2}}
```

### 新旧扩展与桌面版本矩阵

旧扩展以已发布的 v1.1.5 为验收样本，新扩展指实现本文协商逻辑的版本。#119 的串行队列已经合入扩展主分支，已发布的 v1.1.5 仍使用原监听器。旧扩展连新版 Host 时，例如发送 `{"method":"ping"}`，桌面已运行就只收到 `{"code":0,"data":true}`。桌面产品 v2.0.0 的 Host 也属于无请求 ID 的一代。首个搭载新协议的桌面发行版本号待定。运行时按实际回包选择能力。

| Gopeed 桌面与随附 Host | 旧浏览器扩展 | 新浏览器扩展 |
| --- | --- | --- |
| v1.6.8–v1.8.1，`ping/create` 通过进程探测和 URL scheme 接管下载 | 使用历史下载接管和桌面打开流程。 | 使用同一下载流程。连接能力返回 `legacy`，远程服务按其自身能力工作。 |
| v1.8.2–v1.8.3，`ping/create` 已走桌面 IPC | 下载接管沿用这个版本的静默或确认设置。 | 回退到仅下载模式，继续使用 `ping/create` 和 `meta.silent`。 |
| 从 v1.9.0 引入无 ID 的 `forward`，包括已发布的 v2.0.0 | 继续使用无 ID 的下载命令。 | 同样回退到仅下载模式。新扩展通过 `ping/create` 接管下载，显式唤醒发送无 ID 的 `wakeup`，连接能力返回 `legacy`。 |
| 首个随附 v2 协议 Host 的桌面版本及后续兼容版本 | Host 识别无握手的旧消息，按原顺序回单帧。旧扩展照常接管下载和调用桌面确认流程。 | 握手回显 ID 后并发调用，按 ID 收取成功或失败结果。超出单帧上限的应答按同一 ID 分片。 |

源码基线见 [扩展 v1.1.5](https://github.com/GopeedLab/browser-extension/blob/v1.1.5/background/index.ts)、[Gopeed v1.6.8](https://github.com/GopeedLab/gopeed/blob/v1.6.8/cmd/host/main.go)、[v1.8.2](https://github.com/GopeedLab/gopeed/blob/v1.8.2/cmd/host/main.go)、[v1.9.0](https://github.com/GopeedLab/gopeed/blob/v1.9.0/cmd/host/main.go) 和 [v2.0.0](https://github.com/GopeedLab/gopeed/blob/v2.0.0/cmd/host/main.go)。远程模式独立走配置的 HTTP 服务，旧扩展使用已有远程功能，新扩展按服务端实际端点提供 SDK 调用。

### 探测、升级和回退

- **旧 Host 返回未知方法。** 收到明确的 `Unknown method: hello` 后，在该 Port 上直接进入仅下载模式。旧 Host 使用原有下载命令。只有调用方请求单独唤醒时才发送 `wakeup`。
- **未能确认新协议。** 首次 `hello` 最多等待 30 秒，包含浏览器启动 Host 进程的时间。超时、断线、回显 ID 错误或协议版本不兼容时，这次连接报告错误。下一次后台心跳或操作在新 Port 上重新发 `hello`。两代 Host 都能成功回应无 ID 的 `ping`，因此只有握手明确收到无 ID 的 `Unknown method: hello` 才确认旧协议。下载接管仍遵守自身的 10 秒期限。
- **桌面、Host 或端点暂不可用。** Host 未安装、桌面未启动和 IPC 连接失败分别报告连接状态。单个业务端点缺失或返回业务错误，只影响这次调用。桌面未运行时按触发来源和自动唤起设置处理。
- **桌面与 Host 更新不同步。** 桌面已更新而浏览器仍连着旧 Host 时，该 Port 只支持下载接管。重连并成功协商 v2 后，才可以用带 ID 的 `forward(GET /api/v1/info)` 验证桌面链路。若新版 Host 连到缺少 `/forward` 的旧桌面，提示升级或重启桌面，保留双方可用的下载命令。IPC 与业务 API 的“路由不存在”要分别处理。
- **同一连接上的回包格式。** 新 Host 以兼容模式启动。首个请求是无 ID 的旧命令时，整个 Port 走串行单帧模式。只有带 ID 的 `hello` 协商成功才允许后续请求并发及分片。扩展或桌面回滚后，新建 Port 按相同流程探测。

旧协议若有请求超时，沿用 #119 的超时断连逻辑，在新 Port 上重新协商，确保下一项收不到迟到的无 ID 回复。扩展主分支的超时为 30 秒，现有 Host 的转发超时为 60 秒。接入解析和安装等慢请求时，需要让两端的超时配合。下载接管中的“在桌面确认”继续调用 `create`。需要任务 ID 的 SDK 调用 `client.api.createTask()` 与其他 SDK 方法共用同一能力判断。

## 大响应和编码

Chrome 的 Native Messaging 对 Host 发往扩展的每条消息设有 1 MiB 上限。已解析任务的文件列表随 `GET /api/v1/tasks` 一起返回，位于 `task.meta.res.files`。一个多文件 BT 任务就可能使这次响应超限。可见页面刷新单个任务的进度时优先使用状态接口。[任务列表接口](https://github.com/GopeedLab/gopeed/blob/6ed7780c372ad215226010a96fae74045df5cc5d/pkg/api/service.go#L293-L295) · [文件列表定义](https://github.com/GopeedLab/gopeed/blob/6ed7780c372ad215226010a96fae74045df5cc5d/pkg/base/model.go#L95-L105)

Host 执行一次 API 调用，将完整应答（含 `_id/code/data` 或 `_id/code/message`）序列化成 UTF-8 JSON。能放进一条 Native 消息就原样发送。超限时使用同一个请求 ID 连续发送分片，每片的 `seq` 从 0 起算，`total` 是该响应的总片数，`data` 是这段原始字节各自的 base64 编码。分片规则适用于所有转发的 JSON 响应。

例如 `getTasks()` 的请求 ID 是 `r42`，完整应答为 1.2 MiB。按每片最多 512 KiB 原始字节划分，依次发送以下三帧。表中省略了 `data` 内容。

| `_id` | type | seq | total |
| --- | --- | ---: | ---: |
| r42 | chunk | 0 | 3 |
| r42 | chunk | 1 | 3 |
| r42 | chunk | 2 | 3 |

512 KiB 原始字节经 base64 编码约为 683 KiB，Host 写出前仍按最终 JSON 的 UTF-8 字节数校验单帧大小。多个请求的分片可以交错。background 按 Port 和 `_id` 暂存分片，收齐 `0..total-1` 后按序交给同一个流式 UTF-8 解码器，边解码边释放分片，最后解析一次 JSON，沿用单帧的成功或错误处理。这样即使切分位置落在中文文件名的一个字符中间，也可完整还原。业务侧的 `await client.api.getTasks()` 只结算一次。

v2 不限制完整响应的字节数，也不对同一连接上并发响应的分片缓存设置合计字节上限。接收端校验单片大小、序号范围、总片数一致性、UTF-8 和请求 ID。重复片只计一次。超时、断线或数据无效时，清理对应请求并忽略迟到分片。旧协议只能发送单帧，超过 1 MiB 时新 Host 返回简短错误。

浏览器内部消息也有单条大小限制。后台通过独立的 Port 回复 popup、设置页和网页下载面板。小响应直接发送，大响应的 JSON 文本按每段最多 4 × 1024 × 1024 个 UTF-16 码元依序发送，接收端拼齐后解析。面板收到的每段内容都来自过滤后的预览。网页侧拿不到原始文件请求。大响应仍需要足够的内存和处理时间，扩展可以使用 HTTPS 缩略图或省略封面来减少传输量。

[文件选项预览草案](https://github.com/GopeedLab/gopeed/blob/codex/extension-download-options-rfc/_docs/extension-download-options.md#预览更新协议)复用现有的 `forward`。浏览器后台保留解析结果中的 `previewId` 和原始请求，合并本次编辑后调用 `POST /api/v1/resolve/options`，只向面板返回对应行的展示结果。`file.onOptionsChange` 在 Gopeed 内核执行，通道只传 JSON。`_id` 区分传输请求，`previewId` 关联一次预览。取消或创建完成后通过 `DELETE /api/v1/resolve/preview/{previewId}` 释放。只有静态选择的完整列表不需要预览更新请求。

Flutter RPC 的 `readJSON` 当前用 `String.fromCharCodes(content)` 构造字符串，直接传入的 UTF-8 中文请求体可能失真。新客户端应按 UTF-8 解码。旧客户端用带中文的下载请求验收原有 `create` 流程。重复查询参数、空响应数据和中文扩展设置应在远程 HTTP 与本地 v2 转发之间比对。

## 建议交付顺序

1. **SDK 与扩展先接入适配器。** 给 SDK 提供 transport，用已配置的远程服务验证任务列表、进度、扩展安装和业务错误。使用旧 Host 验证下载接管、`legacy` 状态及零管理 API 调用。
2. **Gopeed 发布兼容的 v2 Host。** 加握手、请求 ID、受限并发、完整帧写入、大响应分块和 UTF-8 修正。扩展根据能力自动启用，三个仓库无需在同一天发布。
3. **按版本矩阵交叉验收。** 两代扩展分别连接表中四代桌面。先升级扩展、先升级桌面及从新版 Host 回滚都应落入对应模式。覆盖 Chrome/Edge 和 Firefox、Windows 命名管道及 macOS/Linux Unix socket。具体用例见下表。

| 验收场景 | 预期结果 |
| --- | --- |
| 对照目标版本的核心 API 路由表，以 HTTP 和本地 v2 调用每一项 | 每个方法和路径都可通过具名方法或通用入口访问，查询参数、请求体、业务数据与错误码一致。 |
| 旧扩展连接新版桌面，桌面已启动和未启动各测一次 | 使用原有唤起设置，静默创建只建一个任务，需要确认时只打开一次创建流程。Host 只回一个无 ID 应答。 |
| 新扩展连接 v1.8.3、v1.9.0 和 v2.0.0 | 三者均只开放原有下载接管。打开 popup 或设置页后，检查管理查询、进度轮询和 `forward` 消息数均为零。 |
| 握手返回有效结果、未知方法、错误 ID 或超时分别测一次 | 同一连接只协商一次。v2 握手成功后才探测桌面转发链路。旧模式下串行使用下载命令及显式唤醒。切换目标期间上一个页面的请求也无法转发到旧 Host。 |
| 两代 Host 分别测试本地拦截和右键下载，组合客户端已运行或已退出、自动唤起开关和确认开关 | 走专用 `create` 完成对应的唤起、静默创建或确认流程。接管成功与失败分别断言浏览器下载的取消和回退行为。 |
| v2 桌面已退出，分别测试用户主动打开任务页、安装扩展、后台轮询以及关闭自动唤醒 | 主动操作可依设置或显式点击启动。并发操作只启动一次，业务请求在 IPC 就绪后才发送。唤醒失败时业务请求数为零。后台轮询的唤醒次数为零。 |
| 新扩展连接新版 Host，同时安装扩展、读取列表、发送心跳 | 慢操作与快操作各自按 ID 结算。中文、重复筛选项、空数据和内层业务错误码与同版本远程 HTTP 调用一致。 |
| 同时发起 `ping` 和 `create`，分别连接旧 Host 与 v2 Host | 旧协议先发一个，收到回复后才发另一个。v2 在首条回复前即可发出两个请求，按相反顺序返回接管失败和心跳成功，各自的 Promise 仍得到正确结果。 |
| 新扩展请求大任务列表，分别测试 v2 分片、旧协议单帧限制和传输中断 | v2 可重组超过 64 MiB 的响应。并发请求互不干扰，页面端收到的完整结果与原始列表一致。新版 Host 在旧协议模式下给出单帧超限错误。中断会清空已收分片，写操作结果未知时避免重放。 |
| 升级时保留旧 Port、重启桌面、回退 Host 或连接旧桌面 IPC | 新 Port 重新探测。区分 Host 可连、桌面未启动、IPC 无转发路由、业务端点缺失。任一端先发布都保留可用下载路径。 |

SDK 传输改造和小响应透传的工作量较低。主要联调成本在 Host 混合版本、无 ID 超时恢复、大消息以及后台重启。扩展管理和任务列表界面可独立排期。

扩展通过 TypeScript 复用 `@gopeed/types` 的数据模型。运行时由 `@gopeed/rest` 的 `Client` 生成方法和路径、解包 Gopeed 应答。扩展适配器负责本地握手、ID 和分片，以及选择本机或远程服务。[扩展实现](https://github.com/GopeedLab/browser-extension/pull/121) · [桌面实现](https://github.com/GopeedLab/gopeed/pull/1748) · [SDK 实现](https://github.com/GopeedLab/gopeed-js/pull/5)

## 实现依据

- 扩展现有串行队列、超时和断连处理见 [background/index.ts](https://github.com/GopeedLab/browser-extension/blob/0a9698a49a4888e95f7123d47f7a302b49e4da9a/background/index.ts#L105-L169)。
- 首个包含通用转发的发布标签可查阅 [Gopeed v1.9.0 的 Host](https://github.com/GopeedLab/gopeed/blob/v1.9.0/cmd/host/main.go) 和 [桌面端转发处理](https://github.com/GopeedLab/gopeed/blob/v1.9.0/ui/flutter/lib/app/modules/app/controllers/app_controller.dart#L310-L339)。
- 具名方法和传输改造位置见 [JS SDK 的 Client](https://github.com/GopeedLab/gopeed-js/blob/b69790b75c0eb18aabca27064d46089319519e9a/packages/gopeed-rest/src/index.ts)。桌面目标版本的端点清单见 [Gopeed 的 API 路由表](https://github.com/GopeedLab/gopeed/blob/v2.0.0-beta.4/pkg/api/service.go)。
- Chrome 收发消息的长度限制见 [Native Messaging 协议说明](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging#native-messaging-host-protocol)。
