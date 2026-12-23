# VS Code Agent Bridge 协议规范（Agent Bridge Protocol）

- **规范版本（`protocolVersion`）**：`1`
- **文档地址**：<https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md>
- **适用实现**：
  - 服务端：`vscode-agent-bridge`（VS Code 扩展）
  - 客户端：`opencode-vscode-connector`（OpenCode 插件）、`dsh-vscode-connector`（DSH 插件）以及任何遵循本规范的本地 Agent 连接器

本文是 **VS Code 与本地 Agent 插件之间跨进程通信协议的唯一权威定义**。`opencode-vscode-connector` 和 `dsh-vscode-connector` 仓库只引用本文，不各自重复定义协议。

---

## 1. 概述与拓扑

### 1.1 拓扑结构

`vscode-agent-bridge`（以下简称 **Server** 或 **VS Code 服务端**）在本机 loopback 地址 `127.0.0.1` 上开启一个 HTTP 服务端口。所有 Agent 连接器（以下简称 **Connector** 或 **客户端**）作为客户端主动出站连接到该端口：

```text
                ┌────────────────────────────────────────────┐
                │ vscode-agent-bridge (VS Code 扩展)          │
                │ BridgeServer: http://127.0.0.1:<port>       │
                │ 发现文件: ~/.vscode-agent-bridge/ide/<pid>.json │
                └───────▲───────────────────────▲────────────┘
                        │ 统一协议 v1           │ 统一协议 v1
       ┌────────────────┴───────────┐   ┌───────┴───────────────────────────┐
       │ opencode-vscode-connector  │   │ dsh-vscode-connector              │
       │ TUI 插件（出站客户端）      │   │ DSH Host 插件（出站客户端）        │
       │ POST /v1/connect (SSE)     │   │ POST /v1/connect (SSE)            │
       │ POST /v1/ack, /disconnect  │   │ POST /v1/ack, /disconnect         │
       │                            │   │ （内部再转发给 DSH 浏览器 Client） │
       │ server 工具按需调用         │   │                                   │
       │ POST /v1/rpc               │   │                                   │
       └────────────────────────────┘   └───────────────────────────────────┘
```

### 1.2 核心规则

1. **只有 VS Code 开启桥接监听端口**。Connector 不得为了接收本协议消息而监听任何本地 TCP 端口。
2. **OpenCode 与 DSH 使用同一套协议接入**。两者的发现、鉴权、会话建立、SSE 推送、ack 确认、超时与重连规则完全一致，仅注册参数（`agent`、`workspacePolicy` 等）不同。
3. **不跨 Agent 回退**。用户在 VS Code 选择 `opencode` 时只投递给 `agent === "opencode"` 的会话；选择 `dsh` 时只投递给 `agent === "dsh"` 的会话。目标 Agent 不可用或投递失败时由 VS Code 扩展按自身策略回退剪贴板，协议层绝不自动改发另一个 Agent。
4. **只插入，不提交**。收到 `insert` 事件后，Connector 将引用写入输入框/composer，但 **MUST NOT** 自动提交消息（不得调用任何 submit API），也不得抢夺窗口焦点或弹出遮挡输入的 UI。
5. **协议不包含 Agent 内部转发细节**。例如 DSH 插件内部 Host 与浏览器 Client 之间的 SSE/ack/presence 属于 `dsh-vscode-connector` 的实现细节，不通过 VS Code 端口传输，也不属于本规范的一部分。OpenCode server 插件的工具查询直接以普通 HTTP 请求调用 `/v1/rpc`。

### 1.3 规范用语

- **MUST（必须）**、**MUST NOT（不得）**：严格遵循的要求。
- **SHOULD（应当）**：强烈建议，偏离需有充分理由。
- **MAY（可以）**：可选行为，其它实现必须能容忍。

---

## 2. 数据与编码约定

- 网络编码统一为 **UTF-8**。JSON 遵循 RFC 8259。
- 所有时间戳字段（`startedAt`、`createdAt`、`expiresAt` 等）均为 **Unix 纪元毫秒整数**（`Date.now()` 量级）。
- 端口与 PID 均为十进制正整数。
- ID（`requestId`、`deliveryId`、`sessionId`、`instanceId`）均为不透明字符串（参考实现使用小写 UUID v4 字符串）。长度约束见各字段表。
- **路径表示**：
  - `filePath`、`workspaceFolder`、`workspaceRoots`、`workspaceFolders`：操作系统原生绝对路径（Windows 上如 `D:\repo\src\a.ts`）。
  - `relativePath`：相对于所属工作区目录的路径，**统一使用正斜杠 `/`**（如 `src/a.ts`），不带前导 `/`。
- **JSON 扩展规则**：接收方收到包含未知额外字段的合法 JSON 对象时 **MUST 忽略未知字段**（不得因此报错），发送方 **MUST NOT** 依赖接收方理解本版本未定义的字段。

### 2.1 目录包含判断（`matchesDirectory`）

协议中所有“文件是否位于某目录下”的判断统一使用以下算法（大小写不敏感、路径段边界安全）：

```text
normalizePath(value):
  s = value 中所有 '\' 替换为 '/'
  s = s 转小写（toLowerCase）
  当 s.length > 1 且 s 以 '/' 结尾时：循环去掉末尾的 '/'（直到 s 不以 '/' 结尾或 s.length <= 1）
  返回 s

matchesDirectory(filePath, directory):
  file = normalizePath(filePath)
  dir  = normalizePath(directory)
  若 file 或 dir 为空字符串：返回 false
  返回 (file === dir) 或 (file 以 dir + '/' 开头)
```

因此 `/repo/a.ts` 匹配 `/repo`，而 `/repo2/a.ts` **不**匹配 `/repo`。

---

## 3. 协议版本与兼容规则

1. 当前协议主版本号为整数 **`1`**，同时体现在三处：
   - 发现文件字段 `protocolVersion: 1`
   - HTTP URL 路径前缀 `/v1/`
   - `POST /v1/connect` 请求体与 `ready` 事件中的 `protocolVersion: 1`
2. 各软件包自身的语义化版本（`package.json` 的 `version`、VS Code 扩展版本）与 `protocolVersion` **相互独立**。包版本升级不代表协议主版本升级。
3. `protocolVersion` 相同时属于同一兼容协议系列：新增可选字段、新增 SSE 事件类型、新增 `reason` 取值均属于向后兼容变更，按第 2 节与第 7 节的忽略规则处理。
4. 任何破坏兼容性的变更（如修改已有字段语义、移除必需字段、改变鉴权或帧格式）**MUST** 递增 `protocolVersion` 并启用新的 URL 前缀（如 `/v2/`）。
5. Server 对整数类型但不等于 `1` 的 `connect` 请求返回 **`426`** 及 `supported` 数组；Connector 收到 `426` 后不得高频重试（见 §8.3）。

---

## 4. 服务发现（Discovery）

### 4.1 发现目录

所有实现按以下优先级解析发现目录 `discoveryDir`（取第一个非空字符串值）：

1. 插件/连接器自身配置项 `discoveryDir`（若提供且为非空字符串，非空白）
2. 环境变量 **`VSCODE_AGENT_BRIDGE_DISCOVERY_DIR`**（若非空字符串）
3. 默认目录：`path.join(os.homedir(), '.vscode-agent-bridge', 'ide')`（即用户主目录下 `~/.vscode-agent-bridge/ide/`）

### 4.2 描述文件命名

- 文件名格式为 **`<pid>.json`**，其中 `<pid>` 是运行 VS Code 扩展宿主（extension host）进程的 `process.pid`。
- 匹配正则：`/^\d+\.json$/`。
- 扫描器只处理匹配该正则的普通文件，忽略 `.tmp-*`、目录和其它文件名。

### 4.3 描述文件 JSON Schema

描述文件是一个 JSON 对象，包含以下字段（**全部必需**）：

| 字段 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `app` | string | 必须等于字面量 `"vscode-agent-bridge"` | 应用标识，防止与其它工具的 JSON 混淆 |
| `protocolVersion` | integer | 必须等于 `1` | 协议主版本 |
| `pid` | integer | `> 0` 的整数 | VS Code 扩展宿主进程 PID |
| `port` | integer | `1..65535` | Server 实际监听端口（与 `origin` 端口一致） |
| `origin` | string | `http://127.0.0.1:<port>` | 服务基地址（见下方校验规则） |
| `token` | string | 长度 `>= 32` | Bearer 鉴权令牌（参考实现为 32 随机字节的 64 位小写 hex） |
| `workspaceFolders` | string[] | 每项为非空绝对路径字符串 | 当前 VS Code 工作区根目录列表（可为空数组 `[]`） |
| `ideName` | string | 非空字符串 | IDE 名称，参考实现为 `"VS Code"` |
| `extensionVersion` | string | 非空字符串 | 扩展版本号，如 `"0.1.0"` |
| `startedAt` | number | 有限数值（毫秒时间戳） | Server 本次启动时间 |

示例（文件内容就是普通 JSON，格式化与否均可）：

```json
{
  "app": "vscode-agent-bridge",
  "protocolVersion": 1,
  "pid": 12345,
  "port": 54321,
  "origin": "http://127.0.0.1:54321",
  "token": "9f2c1e0b8a746d5c3b2a190817263544aabbccddeeff00112233445566778899",
  "workspaceFolders": ["D:\\Users\\me\\source\\repos\\demo"],
  "ideName": "VS Code",
  "extensionVersion": "0.1.0",
  "startedAt": 1766500000000
}
```

### 4.4 `origin` 与描述文件有效性校验

Connector 在读取描述文件时 **MUST** 验证：

1. JSON 可解析且顶层是非 `null`、非数组的对象。
2. `app === "vscode-agent-bridge"`。
3. `Number.isInteger(protocolVersion) && protocolVersion === 1`（若协议版本不为 1 但结构合法且 PID 存活，Connector 可尝试连接让 Server 返回 `426` 以触发慢速退避，或直接跳过；参考实现直接跳过 `protocolVersion !== 1` 的文件，因为 `426` 防御的是“文件版本与运行时版本不一致”的边界情况。若选择直接跳过，连接器 SHALL 以普通发现间隔重新检查）。
   - **本规范统一规定**：Connector 本地预检要求 `protocolVersion === 1` 才发起连接；`426` 响应主要处理多版本 Server 或未来显式版本探测场景。
4. `Number.isInteger(pid) && pid > 0` 且 `pidAlive(pid)` 为真（见 §4.5），且 `pid !== process.pid`（不自连）。
5. `Number.isInteger(port) && port >= 1 && port <= 65535`。
6. `origin` 可被 `new URL(origin)` 解析，且满足：
   - `url.protocol === 'http:'`
   - `url.hostname === '127.0.0.1'`（严格 IPv4 loopback；不接受 `localhost`、`0.0.0.0`、外部域名或 IPv6）
   - `url.port` 非空且 `Number(url.port) === port`
   - `url.pathname` 为 `""` 或 `"/"`，且无 `username`/`password`/`search`/`hash`
7. `typeof token === 'string' && token.length >= 32`。
8. `Array.isArray(workspaceFolders)` 且每个元素均为非空字符串（建议为绝对路径）。
9. `typeof startedAt === 'number' && Number.isFinite(startedAt)`（`ideName` 与 `extensionVersion` 若非字符串则由读取方忽略或使用默认值，不参与致命校验）。

多个描述文件指向同一个 `origin` 时（例如旧进程崩溃残留），Connector **MUST** 按 `origin` 去重，只保留 `startedAt` 最大的一份。

### 4.5 进程存活判断 `pidAlive(pid)`

Node/Bun 环境标准做法：

```text
尝试 process.kill(pid, 0):
  成功返回（无异常）      → true（存活）
  抛出 code === 'EPERM'   → true（进程存在但无权发信号）
  抛出 code === 'ESRCH'   → false（无此进程）
  其它异常                → false 或交由握手验证（参考实现视为 false）
```

PID 在进程崩溃后可能被操作系统复用给无关进程，因此 `pidAlive` 只能作为快速过滤；最终有效性由 **Bearer 鉴权握手**（`/v1/connect` 或 `/v1/health` 返回非 `401`）确认。若残留文件的 `token` 不属于当前占用该端口的进程，Server 会返回 `401`，Connector 按 `401` 规则退避即可，不会误发数据。

### 4.6 原子写入、更新与清理纪律

**Server（写入方）**：
- 创建目录：`fs.mkdirSync(discoveryDir, { recursive: true, mode: 0o700 })`。
- 原子写入：先写临时文件 `<descriptorPath>.tmp-<process.pid>`（UTF-8 JSON，文件 mode `0o600`；Windows 上 ACL 由系统默认处理，POSIX 下 `0o600`/`0o700` 尽力生效），再 `fs.renameSync(tmpPath, descriptorPath)` 覆盖目标文件。禁止直接非原子覆盖正式描述文件。
- 写入时机：HTTP 端口 `listen` 成功回调内写入一次；当 `workspaceFolders` 发生变化时重写（保持 `token`、`startedAt`、`port`、`pid` 不变）。
- 删除时机：扩展 `deactivate`、`BridgeServer.dispose()` 以及进程 `exit` 钩子中，**仅当磁盘上该路径当前 JSON 的 `token` 等于本实例 `token`（或文件不存在时忽略 ENOENT）时才 `unlink`**，防止误删后来接替同一 PID 文件的新实例描述文件。
- 启动清扫：Server 启动成功后 **MAY** 清理同目录下符合 `<pid>.json` 命名、`app === "vscode-agent-bridge"` 且 `pidAlive(pid) === false` 的陈旧文件（**绝不**删除 `pid === 当前 Server pid` 或 PID 仍存活的文件）。

**Connector（读取方）**：
- **MUST NOT** 删除、修改或重命名任何发现目录中的描述文件（包括看似残留的文件），避免与其它进程竞争。
- **MUST NOT** 跨重连永久缓存 `token`：每次建立新连接（含每次重连尝试）前都应重新从磁盘读取描述文件。
- 周期性扫描发现目录（参考实现默认每 `3000ms` 扫描一次），并维护“当前已连接或正在连接的 `origin`”集合。

---

## 5. 传输、鉴权与安全规则

### 5.1 监听与传输

- Server 使用 HTTP/1.1，**MUST** 只绑定 IPv4 loopback 地址 **`127.0.0.1`**（不得绑定 `0.0.0.0`、`::` 或非回环网卡地址）。
- 默认监听端口 `0`（操作系统分配临时端口），端口由描述文件公布。Server 可以配置首选固定端口；若首选端口被占用（`EADDRINUSE`），Server 可以回退到 `0` 并以实际端口写描述文件（参考实现行为）。
- Server 必须禁用 socket 空闲超时对 SSE 长连接的影响（Node `http.Server` 设置 `server.timeout = 0`，每个 SSE socket 调用 `socket.setTimeout(0)`）。

### 5.2 请求检查顺序与状态码

Server 对**每一个进入的 HTTP 请求**严格按以下顺序处理，任一检查失败立即返回对应错误响应并结束请求（不再执行后续检查）：

1. **`Host` 头检查（反 DNS-rebinding）**：
   - 请求头 `host` 必须严格等于字符串 `` `127.0.0.1:${actualPort}` ``（忽略大小写）。
   - 不符返回 **`403`**，body `{"ok":false,"reason":"forbidden-host"}`。
2. **浏览器跨源痕迹拦截（反 CSRF / 防网页调用本地端口）**：
   - 只要请求包含 `origin` 头（无论值是什么）**或**包含 `sec-fetch-site` 头，立即拒绝。
   - 返回 **`403`**，body `{"ok":false,"reason":"forbidden-origin"}`。
   - 原因：本协议的合法客户端是 Node / Bun 进程中的 `fetch`（OpenCode TUI、OpenCode server、DSH Host）以及 VS Code 扩展自身，这些非浏览器客户端默认不会发送 `Origin` 或 `Sec-Fetch-Site` 头。而浏览器里的网页（或其它 localhost 端口页面）会带这些头。配合第 3 步禁用 CORS，浏览器 JS 无法调用本服务。
3. **路径前缀检查**：
   - `url` 的 pathname 必须以 `/v1/` 开头，否则返回 **`404`**，body `{"ok":false,"reason":"unknown-route"}`。
4. **Bearer 令牌鉴权**：
   - `authorization` 请求头必须等于 `` `Bearer ${token}` ``。
   - 比较 **MUST** 使用定长安全比较（如 Node `crypto.timingSafeEqual`，先检查两边字节长度相等再比较，长度不等直接失败，不抛异常）。
   - 失败返回 **`401`**，body `{"ok":false,"reason":"unauthorized"}`。
5. **路由与方法分发**：
   - 已知路径但 HTTP 方法不符：返回 **`405`**，body `{"ok":false,"reason":"method-not-allowed"}`，并设置 `allow` 响应头为允许的方法（`GET` 或 `POST`）。`OPTIONS` 预检请求同样走此分支返回 `405`。
   - `/v1/` 下未知路径：返回 **`404`**，body `{"ok":false,"reason":"unknown-route"}`。

> 注意：`/v1/` 下所有端点（包括 `/v1/health`）都要求 Bearer token。`/v1/` 以外路径不暴露任何业务信息。

### 5.3 响应通用约定

**普通 JSON 响应**（所有非 SSE 响应）：
- `content-type: application/json; charset=utf-8`
- `cache-control: no-store`
- `content-length: <UTF-8 字节长度>`
- **绝不输出任何 `access-control-allow-*` 响应头**（不启用 CORS）。

**错误响应体**（所有非 2xx）统一为 JSON 对象：
```json
{ "ok": false, "reason": "unauthorized" }
```
- 仅 `426` 响应额外包含 `"supported": [1]` 字段：`{"ok":false,"reason":"unsupported-protocol-version","supported":[1]}`。
- 除 `reason`（和 `426` 的 `supported`）外不要求是字符串错误消息；Connector 判断错误时 **MUST 以 HTTP 状态码与 `reason` 为准**，不解析人类可读文本。

**请求体大小限制**：
- 所有 `POST` 端点的请求体 UTF-8 字节数上限均为 **`65536`（64 KiB）**。
- 超限返回 **`413`**，body `{"ok":false,"reason":"body-too-large"}`，并终止读取/关闭连接（`req.destroy()` 或响应后关闭连接），不得因未消费完 body 导致套接字挂起。
- 请求体不是合法 JSON 或解析结果不是非数组对象：返回 **`400`**，body `{"ok":false,"reason":"invalid-body"}`。

---

## 6. HTTP 端点详细规范

v1 共 **5 个端点**，此外没有任何未记录的对外路由。

### 6.1 `GET /v1/health`

用途：健康检查、调试与联调状态确认（连接器非必须调用，可直接 `connect`）。

- 方法：`GET`（其它方法 `405`，`allow: GET`）。
- 无请求体要求。

成功响应 `200`：

```json
{
  "ok": true,
  "app": "vscode-agent-bridge",
  "protocolVersion": 1,
  "pid": 12345,
  "startedAt": 1766500000000,
  "workspaceFolders": ["D:\\repo"],
  "agents": {
    "opencode": { "connected": true, "count": 1 },
    "dsh": { "connected": false, "count": 0 }
  }
}
```

字段说明：
- `agents.<agent>.count`：当前已建立 SSE 会话且 `capabilities` 包含 `"insert"` 的该 Agent 会话数量（`opencode` 与 `dsh` 两个键固定存在）。
- `agents.<agent>.connected`：等于 `count > 0`。

### 6.2 `POST /v1/connect`（注册并建立事件流）

用途：Connector 注册一个上游会话，并让本次 HTTP 响应本身成为 Server → Connector 的单向 SSE 事件流（一次请求完成注册与订阅，无孤儿会话）。

- 方法：`POST`（其它方法 `405`，`allow: POST`）。
- 请求头：`authorization: Bearer <token>`、`content-type: application/json`、`accept: text/event-stream`。

请求体 JSON 字段：

| 字段 | 类型 | 必需 | 约束与默认值 |
| --- | --- | --- | --- |
| `protocolVersion` | integer | 是 | 必须为 `1`（非整数或缺失 → `400 invalid-connect`；整数但非 `1` → `426`） |
| `agent` | string | 是 | `"opencode"` 或 `"dsh"`（其它值 → `400 invalid-connect`） |
| `instanceId` | string | 是 | 长度 `1..200`；同一 Connector 进程一次插件激活内保持不变，跨重连复用；新进程激活生成新 UUID |
| `pid` | integer | 是 | `> 0` 整数，Connector 自身进程 PID |
| `workspaceRoots` | string[] | 是 | 最多 `32` 项，每项长度 `1..4096`；OpenCode 通常传 `[工作目录]`，DSH Host 可传 `[]` 或自身根目录列表 |
| `workspacePolicy` | string | 否 | `"strict"` 或 `"any"`，缺省默认 `"any"`；其它值 → `400 invalid-connect` |
| `capabilities` | string[] | 否 | 最多 `32` 项，每项长度 `1..100`；缺省默认 `["insert"]`；只有含 `"insert"` 的会话会收到推送 |
| `label` | string | 否 | 长度 `<= 200` 的可读名称（如 `"OpenCode TUI"`、`"DSH"`），仅用于展示/诊断 |

校验失败返回 `400`，body `{"ok":false,"reason":"invalid-connect"}`（`protocolVersion` 为整数但不等于 `1` 时按上表返回 `426`）。

**成功响应**（SSE 流）：

响应头：
- `content-type: text/event-stream; charset=utf-8`
- `cache-control: no-cache, no-store, no-transform`
- `connection: keep-alive`
- `x-accel-buffering: no`
- `cache-control` 等通用约定同上；调用 `flushHeaders()`（如可用）立即发送响应头。

响应体帧序列：
1. 立即写入 `retry: 1000\n\n`
2. 紧接着写入 `ready` 事件帧（见 §7.2）
3. 保持连接打开，后续按需写入 `: ping\n\n` 心跳注释和 `insert` 事件帧（见 §7.3）。

### 6.3 `POST /v1/ack`

用途：Connector 对收到的某次 `insert` 投递回传执行结果（无论成功或失败）。

- 方法：`POST`（其它方法 `405`，`allow: POST`）。

请求体字段：

| 字段 | 类型 | 必需 | 约束 |
| --- | --- | --- | --- |
| `deliveryId` | string | 是 | 长度 `1..200`，必须等于所确认 `insert` 事件中的 `deliveryId` |
| `requestId` | string | 是 | 长度 `1..200`，必须等于所确认 `insert` 事件中的 `requestId` |
| `ok` | boolean | 是 | `true` 表示引用已成功写入输入框；`false` 表示未写入或部分失败 |
| `reason` | string | 否（`ok:false` 时强烈建议提供） | 必须匹配正则 `^[a-z0-9][a-z0-9-]{0,63}$`；`ok:false` 且省略时默认 `"refused"` |
| `ambiguous` | boolean | 否（参考实现总是显式发送） | 见 §9.4 的歧义语义；省略时按 §9.4 默认表推导 |

校验失败（字段缺失、类型不对、`reason` 含换行或超长、非 boolean 的 `ambiguous`/`ok` 等）返回：
- `400`，body `{"ok":false,"reason":"invalid-ack"}`（**该错误不会结算 pending 投递**，原超时计时器继续有效）。

查找与幂等：
- Server 以 `deliveryId` 查找 pending 投递项。
- 若找不到、`entry.settled === true`、或 `entry.requestId !== body.requestId`：返回 **`404`**，body `{"ok":false,"reason":"unknown-delivery"}`。
  - **Connector 纪律**：Connector 收到 `404 unknown-delivery` **MUST 视为良性终态**（通常是因为该投递已超时或已被新 ack 结算），直接忽略并丢弃本地状态，**MUST NOT** 循环重发 ack 或抛异常。
- 找到有效 pending 项：按 `settle` 幂等结算（第一次结算生效，清除超时计时器、从 pending 表删除、唤醒 `sendReference` 等待者），返回 **`200`**，body `{"ok":true}`。

### 6.4 `POST /v1/disconnect`

用途：Connector 在插件卸载或主动关闭上游会话时优雅注销（可选的加速清理手段；直接断开 SSE TCP 流同样会触发 Server 清理）。

- 方法：`POST`（其它方法 `405`，`allow: POST`）。
- 请求体：`{ "sessionId": "<ready 事件返回的 sessionId>" }`。
  - `sessionId` 缺失、非字符串或长度不在 `1..200`：返回 `400 {"ok":false,"reason":"invalid-body"}`。
- 若 `sessionId` 存在于当前会话表：Server 移除该会话、停止心跳、关闭对应 SSE 响应，并将该会话上所有未结算 pending 投递以 `{ ok:false, reason:"connection-lost", ambiguous:true }` 结算。
- **幂等**：无论 `sessionId` 是否存在（包括重复调用、流已先断开），均返回 **`200`**，body `{"ok":true}`。

### 6.5 `POST /v1/rpc`（编辑器上下文请求/响应）

用途：非流式的编辑器状态查询，供 OpenCode 原生工具（`opencode-vscode-connector` 的 server 部分）或调试工具拉取当前编辑器上下文。它与 SSE 推送互不干扰，不要求调用方建立 `/v1/connect` 会话。

- 方法：`POST`（其它方法 `405`，`allow: POST`）。
- 请求体：

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `method` | string | 是 | 方法名（见下表）；非字符串或空字符串 → `400 {"ok":false,"reason":"method-required"}`（若 body 本身不是合法 JSON 对象则先返回 `400 invalid-body`） |
| `params` | object | 否 | 参数对象，缺省视为 `{}`；若提供但为 `null`、数组或非对象 → `400 {"ok":false,"reason":"invalid-params"}` |

支持的方法与 `result` 类型：

| `method` | `params` | `result` 结构 |
| --- | --- | --- |
| `getCurrentSelection` | `{}`（忽略额外字段） | 无活动编辑器时为 `null`；否则为 `{ "file": string, "absolutePath": string, "startLine": number, "endLine": number, "isEmpty": boolean, "text": string }`。其中 `file` 为正斜杠相对路径，`startLine`/`endLine` 为 1 起始行号（空选区时两者可相等），`isEmpty` 表示选区是否为空，`text` 为选中纯文本 |
| `getOpenEditors` | `{}` | 数组 `[{ "file": string, "isActive": boolean }]`（`file` 为正斜杠相对路径，按路径去重） |
| `getWorkspaceFolders` | `{}` | 字符串数组，当前工作区根目录绝对路径列表，如 `["D:\\repo\\a", "D:\\repo\\b"]` |

成功响应 `200`：

```json
{ "ok": true, "result": ["D:\\repo"] }
```

错误响应：
- 未知 `method`：返回 `404 {"ok":false,"reason":"unknown-method"}`。
- `getRpcResult` 处理函数抛异常：返回 `500 {"ok":false,"reason":"internal-error"}`。

---

## 7. SSE 流格式与事件定义

### 7.1 SSE 帧语法与解析规则

遵循 WHATWG Server-Sent Events 格式子集，双方解析器 **MUST** 满足以下要求：

- 行分隔符兼容 `\n` 与 `\r\n`（解析时遇到 `\n` 取出一行并去掉行尾一个 `\r`）。
- 空行（长度为 0）表示一个事件块结束并触发分发。
- 以 `:` 开头的行是注释（如 `: ping`）：不分发为事件，但**必须刷新底层接收活动时间 `lastSeenAt`**（见 §8.2 看门狗）。
- 非注释行按第一个 `:` 分割为 `field` 与 `value`；若 `value` 以恰好一个空格开头则去掉这一个空格。`field` 取值：
  - `event`：设置当前事件块的事件名（无空格、不 trim 其余内容）。
  - `data`：将 `value` 追加到当前 `dataLines` 数组。
  - `id`：若值不含 `\0`，保存为 `lastEventId`。
  - `retry`：可忽略（Server 仅发送一次 `retry: 1000`）。
  - 其它字段：忽略。
- 分发空行到达时：若 `dataLines.length > 0`，派发事件 `{ type: eventName || "message", data: dataLines.join("\n") }`（`data` 字段多行用 `\n` 连接）；随后重置 `eventName = ""`、`dataLines = []`（注意 `lastEventId` 按 SSE 规范在事件间保留，但本协议不依赖它）。若 `dataLines` 为空（例如纯 `: ping` 注释块），只重置块内状态，**不派发回调**。
- **跨 chunk 处理**：TCP 分片可能把 UTF-8 多字节字符、字段名甚至 `\r\n` 拆在两个 chunk 中。解析器 **MUST** 使用带 `{ stream: true }` 的 `TextDecoder` 解码字节流并保留未含 `\n` 的尾部不完整行到下一轮拼接处理。
- 流结束（EOF / `done`）时：刷新 `TextDecoder` 尾部字节；**未完成空行分发的尾部不完整事件块直接丢弃**（符合 SSE 规范，半条 `data` 不触发插入）。
- 解析或处理单个事件回调抛异常时：不得导致整个读流循环崩溃退出进程；捕获异常后可记录本地调试日志，或按当前连接内部错误回 nack（前提是已拿到合法 `deliveryId`/`requestId`）。

### 7.2 `ready` 事件

Server 接受 `/v1/connect` 后在流开头立即发送的唯一握手事件：

SSE 原文示例：
```text
event: ready
data: {"sessionId":"6f1b2c3d-1111-4222-8333-444455556666","protocolVersion":1,"heartbeatMs":15000}

```

`data` JSON 字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `sessionId` | string | 本条 SSE 连接的唯一会话 ID（每次连接都不同，用于 `/v1/disconnect`） |
| `protocolVersion` | integer | 固定 `1`；Connector 收到非 `1` 时应主动断开并按慢速重试处理 |
| `heartbeatMs` | integer | 服务端心跳间隔毫秒数（默认 `15000`），Connector 据此计算看门狗超时（见 §8.2） |

Connector 只有在成功解析到合法 `ready`（含非空 `sessionId`、`protocolVersion === 1`）后才认为该上游会话进入 **connected（已就绪）** 状态，并重置重连退避计时器。

### 7.3 `insert` 事件

Server 向 Connector 推送一次文件/行号引用插入请求：

SSE 原文示例（多行选区、路径含空格）：
```text
event: insert
data: {"requestId":"a111...","deliveryId":"b222...","expiresAt":1766500004000,"filePath":"D:\\my repo\\src\\a.ts","relativePath":"src/a.ts","workspaceFolder":"D:\\my repo","lineStart":12,"lineEnd":30,"opencodeText":"@src/a.ts#L12-30","text":"@\"D:\\my repo\\src\\a.ts\"#L12-30","nativeReference":{"mention":"@\"D:\\my repo\\src\\a.ts\"","label":"a.ts","lineText":"#L12-30"}}

```
（实际 wire 格式为单行紧凑 JSON，上面仅为排版展示对象结构；SSE `data:` 值内不含未转义换行。）

`data` JSON 字段：

| 字段 | 类型 | 必需 | 约束与含义 |
| --- | --- | --- | --- |
| `requestId` | string | 是 | 一次用户发送动作的唯一 ID（长度 1..200）；同一动作在多个候选间重试时 **`requestId` 保持不变** |
| `deliveryId` | string | 是 | 本次尝试投递到特定会话的唯一 ID（长度 1..200，每次尝试新生成）；`/v1/ack` 必须原样带回 |
| `expiresAt` | number | 是 | 本次动作的**整体截止毫秒时间戳**（`createdAt + deliveryTimeoutMs`）；Connector 开始插入前与内部重试前必须检查 |
| `filePath` | string | 是 | 文件绝对路径（原生分隔符） |
| `relativePath` | string | 是 | 相对 `workspaceFolder` 的正斜杠路径 |
| `workspaceFolder` | string | 是 | 文件所属 VS Code 工作区目录绝对路径 |
| `lineStart` | integer | 否 | 非空选区时的起始行（1 起始）；无选区（光标无选中）时 **省略该字段** |
| `lineEnd` | integer | 否 | 非空选区时的结束行；有 `lineStart` 时必存在（单行选区时 `lineStart === lineEnd`） |
| `opencodeText` | string | 是 | OpenCode 标准引用文本（不含尾随空格），供 OpenCode 类连接器直接使用 |
| `text` | string | 是 | DSH 风格完整文本（mention + 空格 + 行号，或不安全路径时的反引号回退文本，均不含尾随空格） |
| `nativeReference` | object | 否 | 原生文件引用提示 `{ mention, label, lineText }`；仅在 `mention` 能安全表达时出现 |

**`opencodeText` 生成规则**（`formatOpencodeReference`）：
- 无行号：`@` + `relativePath`
- 单行：`@` + `relativePath` + `#L<start>`
- 多行：`@` + `relativePath` + `#L<start>-<end>`

示例：
- 无选区：`"@src/a.ts"`
- 第 12 行：`"@src/a.ts#L12"`
- 第 12–30 行：`"@src/a.ts#L12-30"`

**`text` 与 `nativeReference` 生成规则**（`buildDshReference`）：
1. `lineText`（行号纯文本，**本身不含前导或尾随空格**）：
   - 无选区：`""`
   - 单行：`"#L12"`
   - 多行：`"#L12-30"`
2. `suffix`：`lineText`（路径与 `#L` 之间不加空格）。
3. `nativePath`：若 `filePath` 匹配 Windows 盘符（`^[a-zA-Z]:[\\/]`），将所有 `/` 替换为 `\` 并把盘符大写；其它情况保持原 `filePath`。
4. 若 `nativePath` 含控制字符（`\u0000-\u001f`、`\u007f-\u009f`）或双引号 `"`：
   - **不输出** `nativeReference` 字段；
   - `text` = `` "`" + relativePath中反引号替换为\`后的值 + "`" + suffix ``（反引号代码格式回退，例如 `` `bad"name.ts`#L3 ``）。
5. 否则正常生成：
   - `mention`：`nativePath` 含任意空白字符（`/\s/`）时为 `@"<nativePath>"`，否则为 `@<nativePath>`。
   - `label`（hint）：`nativePath` 的文件 basename（最后一段，不含目录）。
   - `text` = `mention + suffix`。
   - `nativeReference` = `{ "mention": mention, "label": label, "lineText": lineText }`。

完整示例：

| 场景 | `opencodeText` | `text` | `nativeReference` |
| --- | --- | --- | --- |
| `D:\repo\src\a.ts` 无选区 | `"@src/a.ts"` | `"@D:\\repo\\src\\a.ts"` | `{"mention":"@D:\\repo\\src\\a.ts","label":"a.ts","lineText":""}` |
| 同上第 12 行 | `"@src/a.ts#L12"` | `"@D:\\repo\\src\\a.ts#L12"` | `{"mention":"@D:\\repo\\src\\a.ts","label":"a.ts","lineText":"#L12"}` |
| `D:\repo\my file.ts` 3–4 行 | `"@my file.ts#L3-4"` | `'@"D:\\repo\\my file.ts"#L3-4'` | `{"mention":"@\"D:\\repo\\my file.ts\"","label":"my file.ts","lineText":"#L3-4"}` |

Connector 使用约定：
- OpenCode 连接器直接使用 `opencodeText`（在其输入框逻辑后追加尾随空格 `" "`）。
- DSH 连接器使用 `text` 作为普通文本回退（插入时尾部追加 `" "`），并在 `nativeReference` 存在时优先尝试原生 chip（`mention`/`label`/`lineText`）：插入 chip 后将 chip 自动空格替换为 `lineText + " "`（所以 chip 与 `#L...` 紧贴无空格、行号后带一个空格；`lineText` 为空则只插 chip）。其中 DSH Host 内部转发时 **SHOULD** 按目标浏览器订阅者工作目录重算 `label`（属 DSH 内部优化，不影响 wire `ref`）。
- 其它第三方连接器可忽略 `nativeReference` 和 `text`，直接基于 `filePath`/`relativePath`/`lineStart`/`lineEnd` 自行格式化，或使用 `opencodeText` 作为通用 `@` 提及文本。

---

## 8. 会话生命周期、心跳与重连

### 8.1 Server 会话表与 `instanceId` 顶替规则

- Server 维护内存会话表，键为 `sessionId`（每次 `/v1/connect` 成功新建会话时生成新 UUID）。
- 会话记录至少包含：`sessionId`、`instanceId`、`agent`、`pid`、`label`、`workspaceRoots`、`workspacePolicy`、`capabilities`（Set）、`res`（SSE 响应流对象）、`connectedAt`（毫秒时间戳）、`closed`（布尔）。
- **相同实例顶替**：新的 `/v1/connect` 请求通过校验准备加入会话表时，若表中已存在 **`agent` 与 `instanceId` 均相同**的旧会话：
  1. 先将旧会话标记 `closed = true`，**按对象身份检查**从会话表中删除（只有 `map.get(old.sessionId) === oldSession` 时才删除该 `sessionId` 键）；
  2. 清理旧会话心跳定时器，将旧会话名下所有 pending 投递以 `{ ok:false, reason:"connection-lost", ambiguous:true }` 结算；
  3. 结束/销毁旧 SSE 响应流（`old.res.end()` 或 `destroy()`）；
  4. 注册新会话。
- **迟到的 close 事件防误删**：任何 socket `close`/`error`/`req close` 回调触发清理函数 `closeSession(session)` 时，必须先检查 `session.closed`，返回前将 `session.closed = true` 并仅在表内当前对象就是该实例时删除；新会话有不同的 `sessionId` 与对象引用，旧连接的迟到回调绝不能影响新会话或其它新投递。
- **断流即离线**：底层 TCP/SSE 连接断开（`res` `close`、`res` `error`、套接字 `close`）**就是会话下线的权威信号**。Server 检测到后 MUST 立即执行与上述相同的 `closeSession` 清理（关闭 pending、删会话、停心跳并通知 `onDidChangeSessions` 监听器），**无需等心跳超时**。

> **Node.js `IncomingMessage` 实现陷阱（重要）**：在 Node.js 18+ 中，`http.ServerRequest`（`IncomingMessage`）在 POST 请求体正常读取结束后也会触发自身的 `'close'` 事件（`autoDestroy: true`，此时 `req.complete === true` 且 `req.socket.destroyed === false`）。因此 Server **MUST NOT** 裸写 `req.on('close', () => closeSession(session))`（否则每个 `/v1/connect` 会话刚发完请求体就会被立刻误杀）。正确做法是监听 `res` 的 `'close'`/`'error'`（以及 `req` 的 `'aborted'`、`req.socket` 的 `'close'`，或对 `req` `'close'` 加 `req.socket.destroyed || req.aborted` 守卫），并在 `closeSession` 清理时移除相关监听器。

### 8.2 心跳与客户端看门狗

- Server 在每条打开的 SSE 流上按 `heartbeatMs`（默认 `15000`ms）周期写入注释帧 `: ping\n\n`。写之前检查 `!session.closed && !res.writableEnded && !res.destroyed`，写失败或抛异常则关闭该会话。心跳定时器调用 `unref?.()`（避免阻止进程退出）。
- Connector 对每个正在进行的 `fetch` SSE 流维护 `lastSeenAt`：
  - 收到 HTTP 响应头时初始化为 `Date.now()`；
  - 每次 `reader.read()` 返回非空字节块时更新为 `Date.now()`（无论字节是事件还是 `: ping` 注释）。
- Connector 运行看门狗定时器（参考实现每 `1000ms` 或 `min(heartbeatMs/2, 5000)`ms 检查一次）：
  - 当 `Date.now() - lastSeenAt > heartbeatTimeoutMs` 时，判定为半开连接，**主动 abort 本次流请求**并进入重连流程。
  - `heartbeatTimeoutMs` 默认取 `2.5 * heartbeatMs`（默认心跳下为 `37500`ms；最小下限 `10000`ms 防止过小心跳误判）。允许 Connector 实现提供测试专用参数覆盖该阈值以便快速测试。
- 非流式 HTTP 请求（`/v1/ack`、`/v1/disconnect`、`/v1/rpc`）**MUST** 有明确超时（建议 ack `2000`ms、disconnect `1000`ms、rpc `3000`ms），防止对端异常时 Promise 永久悬挂。

### 8.3 Connector 连接状态机与退避

每个被发现且合法的 `origin` 在 Connector 内最多对应**一个**活跃状态机实例：

```text
Idle ──start──▶ Scanning / ConnectScheduled
                     │ 定时器到期立即尝试
                     ▼
              Connecting (POST /v1/connect)
                     │ HTTP 200 且 content-type 为 text/event-stream
                     │ 且收到合法 ready 事件
                     ▼
                 Streaming (connected)
                     │ 流关闭 / 网络错误 / 看门狗超时 / ready 版本不符
                     ▼
                 ReconnectWait (退避计时) ──到期且未 stop──▶ Connecting
```

规则：
1. **并发限制**：同一 `origin` 同时最多一个未完成的 `connect` 尝试或一条打开的 SSE 流。发起新尝试前先清理/abort 旧尝试。
2. **重读描述文件**：每次进入 `Connecting` 前重新从磁盘读取该描述文件（按 §4.4 重新校验 PID、`origin`、`token`）。若文件已消失、校验失败或 `origin` 不再出现在扫描结果中，停止该 `origin` 的连接状态机并清理对应会话条目。
3. **指数退避序列**：初始延迟 `1000ms`，失败后依次翻倍为 `2000ms`、`4000ms`、`8000ms`，封顶 **`15000ms`**；每次重试延迟 **SHOULD** 加 `0..20%` 正抖动（或 `±20%` 对称抖动）以防多客户端同时唤醒。一旦收到合法 `ready`，退避延迟重置为 `1000ms`。
4. **特殊 HTTP 状态处理**：
   - `401`（令牌失效，常见于 VS Code 窗口重载后旧描述文件尚在或尚未刷新）：使用慢速退避（封顶 `15000ms`），并在下次尝试前**重新读取描述文件**获取新 token。
   - `403`（Origin/Host 被拦）：正常退避（封顶 `15000ms`）；参考 Node/Bun 客户端正常不会遇到。
   - `426`（协议版本不兼容）：使用长退避（建议 `60000ms`），不快速重试；不得让插件或 TUI 报错崩溃。
   - 其它非 2xx（如 `400`、`409`、`503`）或网络错误（`fetch` reject）：按普通指数退避重连。
   - 响应头到达超时：从发起 `connect` 请求到收到响应头之间建议设 `5000ms` 超时（收到 `200` 响应头进入流式读取后**清除该请求头超时计时器**，改由看门狗负责活性判断）。注意若用同一个 `AbortController` 给 fetch 整体计时，必须在确认进入流后不再触发总超时 abort，否则会把正常 SSE 长流误杀——正确做法是只用“头超时”计时器在收到响应头后 clearTimeout，之后由看门狗和外部 stop 信号控制 abort。
5. **优雅停止（`stop`/`dispose`）**：
   - 置停止标志，取消所有扫描、重连和看门狗定时器；
   - abort 所有进行中的 `connect` 与 ack 请求控制器；
   - 取消 `reader` 并关闭 SSE 流；
   - 若手头已有 `sessionId`，可 best-effort 发送一次 `POST /v1/disconnect`（带 `1000ms` 超时、捕获全部异常），总等待时间不超过 `1000ms` 后即可完成 `stop()` 返回（不要无限 await 关闭）。

### 8.4 Server 优雅关闭

Server `dispose()` / 扩展 `deactivate()` 时：
1. 标记 `disposed = true`，停止接受新 `/v1/connect`（后续请求返回 `503 {"ok":false,"reason":"server-disposed"}`）。
2. 将所有未结算 pending 投递立即以 `{ ok:false, reason:"disposed", ambiguous:true }` 结算，清空 pending 表。
3. 关闭所有会话的心跳定时器并结束/销毁所有 SSE `ServerResponse`（从会话表移除）。
4. 关闭 HTTP `server`（调用 `server.close()`，并调用 Node 支持的 `server.closeAllConnections?.()` 确保立即释放），等待关闭回调或短超时后返回。
5. 按 §4.6 安全规则删除自身描述文件。

---

## 9. 路由选择与投递/确认语义

### 9.1 Server 候选会话选择算法

当 VS Code 扩展请求向 `target`（`"opencode"` 或 `"dsh"`）投递文件引用时，Server 对当前会话表执行统一算法：

1. **基础过滤**：选出同时满足以下条件的会话：
   - `session.closed === false` 且 SSE 响应流可写；
   - `session.agent === target`（严格相等，绝不跨 Agent）；
   - `session.capabilities` 包含字符串 `"insert"`。
2. **工作区策略过滤（`workspacePolicy`）**：
   - 若 `session.workspacePolicy === "strict"`：要求 `session.workspaceRoots` 中**至少存在一个** `root` 使得 `matchesDirectory(filePath, root)` 为 `true`（若 `workspaceRoots` 为空数组则不满足，无候选）。
     - OpenCode TUI 声明 `"strict"`，因此文件不在该 TUI 目录下时不会误发到该 TUI。
   - 若 `session.workspacePolicy === "any"`：不做目录过滤，允许跨工作区投递。
     - DSH 声明 `"any"`，与 DSH 原生“任何 VS Code 工作区文件都可发到主输入框”的体验一致。
3. **排序规则**（从最优先到最后）：
   - 第一关键字 `matchScore(session)` **降序**：`session.workspaceRoots` 中满足 `matchesDirectory(filePath, root)` 的最长 `normalizePath(root).length` 值（一个都不匹配时为 `0`；因此精确工作区匹配总是排在 `workspacePolicy:"any"` 的非匹配会话之前）。
   - 第二关键字 `connectedAt` **降序**（后连接/重连的优先）。
   - 第三关键字 `sessionId` **字典序升序**（字符串 `<` 比较，保证完全确定性，不依赖遍历偶然顺序）。

补充说明：DSH 的多浏览器窗口内部路由（一个 DSH Host 对应多个不同 `cwd` 或不同焦点的主对话输入框）由 `dsh-vscode-connector` 在内部按“最近获得焦点 `lastFocusedAt` → 最近活动 `lastActivityAt` → 连接序号”选择浏览器订阅者，对 VS Code 而言呈现为一个 `agent: "dsh"`、`workspacePolicy: "any"` 的上游会话。

### 9.2 投递流程与超时预算

输入：`target`（`opencode` 或 `dsh`）、`filePath`、`relativePath`、`workspaceFolder`、可选 `lineStart`/`lineEnd`。

1. Server 生成：
   - `requestId = randomUUID()`（本次用户动作全程不变）；
   - `expiresAt = Date.now() + deliveryTimeoutMs`（配置项 `vscodeAgentBridge.deliveryTimeoutMs`，默认 `4000`ms，允许范围 `500..30000`）。
   - 按 §7.3 规则计算 `opencodeText`、`text`、可选 `nativeReference`。
2. 按 §9.1 得到有序候选列表 `candidates`。若为空：立即返回 `{ delivered: false, reason: "no-candidates", attempts: 0 }`（扩展层据此写剪贴板）。
3. 按顺序遍历 `candidates`：
   - 计算剩余预算 `remaining = expiresAt - Date.now()`；若 `remaining <= 0`，跳出循环。
   - 新建 `deliveryId = randomUUID()` 和 pending 项 `{ deliveryId, requestId, sessionId: candidate.sessionId, settled: false, timer, resolve }` 存入 `pending` Map。
   - 启动定时器，延迟 `attemptTimeout = Math.min(remaining, candidateAckTimeoutMs)` 毫秒（`candidateAckTimeoutMs` 默认 **`2000`**ms，可配置范围 `200..30000`；定时器 `unref?.()`）。定时器触发时执行幂等 `settle(entry, { ok: false, reason: "timeout", ambiguous: true })`。
   - 通过该会话的 SSE 流发送 `insert` 事件，`data` 含上述字段（其中 `expiresAt` 为整体截止时间戳）。
     - 若发送前/发送时发现流已关闭或写入失败：立即以 `{ ok: false, reason: "connection-lost", ambiguous: true }` 结算并关闭该会话。
   - `await` 该 pending 项的 Promise 得到结果 `outcome`（可能由 `/v1/ack`、超时定时器、会话 `closeSession` 或 `dispose` 触发结算，且**只会结算一次**）。
   - 处理结果：
     - `outcome.ok === true` → 立即返回 `{ delivered: true, reason: undefined, attempts: 已尝试次数 }`。
     - `outcome.ok === false` 且 `outcome.ambiguous === true` → **立即停止循环**，返回 `{ delivered: false, reason: outcome.reason, attempts: 已尝试次数 }`（绝不尝试下一个候选，因为输入框可能已经被部分或全部写入）。
     - `outcome.ok === false` 且 `outcome.ambiguous === false` → 记录 `lastReason = outcome.reason`，继续尝试下一个候选（只要预算未耗尽）。
4. 循环耗尽或预算耗尽：返回 `{ delivered: false, reason: lastReason || "timeout", attempts: 已尝试次数 }`。

### 9.3 `insert` 在 Connector 侧的执行纪律

Connector 收到 `insert` 事件后：

1. 校验基本字段：`requestId` 为长度 `1..200` 字符串、`deliveryId` 为长度 `1..200` 字符串（两者任一缺失则无法关联 ack，直接忽略该帧，不发 ack）。
2. **同一连接内串行处理**：同一 SSE 会话上的多个 `insert` 事件 **SHOULD** 进入 Promise 链串行执行（前一个写入及 ack 完成后才开始下一个），防止编辑器光标/草稿版本竞争。不同上游会话之间可并行。
3. **检查 `expiresAt`**：在开始任何插入动作前，若 `typeof expiresAt === "number" && Date.now() >= expiresAt`，立即回 ack `{ ok: false, reason: "expired", ambiguous: false }`，不执行插入。
4. **完成去重（`requestId`）**：Connector 维护最近已成功处理的 `requestId` 有界集合（建议容量 `300`，FIFO 淘汰最旧项）：
   - 若 `requestId` 已在成功集合中：直接回 ack `{ ok: true }`，**不再重复插入**。
   - 若当前有相同 `requestId` 正在处理中（尚未完成）：回 ack `{ ok: false, reason: "busy", ambiguous: false }`。
5. **执行插入**：
   - OpenCode：将 `opencodeText + " "` 写入 composer（追加尾随空格；通过 `composer.insertText(...)` 写入后调用 `gotoBufferEnd` 将光标移到末尾并触发重绘）。找不到可用 composer → `{ ok:false, reason:"composer-not-found", ambiguous:false }`；`insertText` 抛异常等已尝试写入但结果不确定的失败 → `{ ok:false, reason:"composer-insert-failed", ambiguous:true }`。
   - DSH（内部转发到浏览器输入框后的汇总结果）：原生 chip 插入后行号写入失败 → `{ ok:false, reason:"partial-line-text", ambiguous:true }`（且绝不再追加普通文本，避免重复 chip）；输入框未挂载/忙碌等未发生插入的失败 → 对应非 ambiguous 原因。
6. **发送 ack**：向该连接所属 `<origin>/v1/ack` 发 `POST`（Bearer token、`content-type: application/json`，超时 `2000ms`）：
   - 成功时 body：`{"deliveryId":"...","requestId":"...","ok":true}`
   - 失败时 body：`{"deliveryId":"...","requestId":"...","ok":false,"reason":"<reason>","ambiguous":true|false}`（两个参考 Connector 都显式带上 `ambiguous` 布尔值）。
   - ack 请求遇到网络错误、超时或非 2xx（含 `404 unknown-delivery`）：捕获并忽略（仅可写本地调试日志），**不抛出未捕获异常、不无限重试**。投递是否超时由 Server 自己的计时器负责。

### 9.4 `ambiguous`（歧义）语义与默认推导表

`ambiguous` 回答的问题是：**“这次失败返回时，引用是否有可能已经被部分或全部写进了某个输入框？”**
- `ambiguous: false`：确定**没有**写入任何内容。Server 可以安全地尝试下一个候选（仅限同一目标 Agent）。
- `ambiguous: true`：写入可能已发生或无法确定（例如等 ack 超时、写到一半连接断开、chip 已插入但行号失败）。Server **绝不**再尝试任何其它候选或会话，避免用户输入框里出现两份引用或剪贴板回退后又迟到插入。

**当 `POST /v1/ack` 省略 `ambiguous` 字段时**，Server 按以下默认表根据 `reason` 推导：

| 类别 | `reason` 取值 | 推导的 `ambiguous` |
| --- | --- | --- |
| **明确未写入白名单** | `busy`、`no-input`、`composer-not-found`、`stale-session`、`draft-changed`、`no-native-input`、`native-error`（仅限确认 chip 未插入的场景）、`no-subscriber`、`expired`、`refused`、`unavailable` | `false` |
| **其余所有情况** | 包括但不限于 `timeout`、`connection-lost`、`partial-line-text`（及任何 `partial-` 前缀）、`client-error`、`disposed`、`composer-insert-failed`，以及任何未列出的未知 `reason` | `true` |

> 设计原则：**未知即保守（默认 ambiguous）**。白名单之外的失败一律假定“可能已经写入”，优先防止重复插入。参考实现的两个 Connector 都在 ack 中显式传递 `ambiguous`，不依赖默认表猜测。

`ok: true` 时 ack 不携带 `reason`/`ambiguous`（即使携带，Server 也按 `ok:true` 处理成功）。

---

## 10. 格式化参考实现对照

为保证跨语言/跨进程结果一致，Server 端参考实现（`vscode-agent-bridge` 的 `src/targets.ts`）的关键函数行为如下：

- `toPosix(value)`：`value.replace(/\\/g, '/')`。
- `formatOpencodeReference(relativePath, range)`：`` `@${toPosix(relativePath)}${rangeSuffix}` ``，其中 `rangeSuffix` 为无 range 时 `""`、`startLine === endLine` 时 `` `#L${startLine}` ``、否则 `` `#L${startLine}-${endLine}` ``。
- 剪贴板标准格式：VS Code 扩展写入系统剪贴板的字符串**始终**是 OpenCode 标准格式加尾随空格（即 `` `${opencodeReference} ` ``，与当前选择的 target 无关），历史面板 Copy Selected 亦同。
- `buildDshReference(absolutePath, relativePath, range)`：严格按 §7.3 第 1–5 步返回 `{ text, mention?, label?, lineText }`。映射到 `insert` 事件字段时：`opencodeText` 取 `formatOpencodeReference` 结果，`text` 取 `.text`，仅当 `.mention` 与 `.label` 存在时附加 `nativeReference: { mention: .mention, label: .label, lineText: .lineText }`。

---

## 11. 端到端完整报文示例

假设用户机器上 VS Code 窗口 PID 为 `12345`，分配端口 `54321`：

**1. Server 写入 `~/.vscode-agent-bridge/ide/12345.json`**：
```json
{
  "app": "vscode-agent-bridge",
  "protocolVersion": 1,
  "pid": 12345,
  "port": 54321,
  "origin": "http://127.0.0.1:54321",
  "token": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "workspaceFolders": ["D:\\repo"],
  "ideName": "VS Code",
  "extensionVersion": "0.1.0",
  "startedAt": 1766500000000
}
```

**2. OpenCode TUI Connector 发起连接**：
```http
POST /v1/connect HTTP/1.1
host: 127.0.0.1:54321
authorization: Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
content-type: application/json
accept: text/event-stream

{"protocolVersion":1,"agent":"opencode","instanceId":"0f8f...","pid":23456,"workspaceRoots":["D:\\repo"],"workspacePolicy":"strict","capabilities":["insert"],"label":"OpenCode TUI"}
```

**3. Server 响应**：
```http
HTTP/1.1 200 OK
content-type: text/event-stream; charset=utf-8
cache-control: no-cache, no-store, no-transform
connection: keep-alive
x-accel-buffering: no

retry: 1000

event: ready
data: {"sessionId":"7c9e...","protocolVersion":1,"heartbeatMs":15000}

```
随后每 15 秒收到 `: ping`：
```text
: ping

```

**4. 用户在 VS Code 选中第 12–30 行按下 `Ctrl+Alt+K`（目标选 `opencode`），Server 在同一条 SSE 流推送**：
```text
event: insert
data: {"requestId":"req-uuid-1","deliveryId":"del-uuid-1","expiresAt":1766500004000,"filePath":"D:\\repo\\src\\a.ts","relativePath":"src/a.ts","workspaceFolder":"D:\\repo","lineStart":12,"lineEnd":30,"opencodeText":"@src/a.ts#L12-30","text":"@D:\\repo\\src\\a.ts#L12-30","nativeReference":{"mention":"@D:\\repo\\src\\a.ts","label":"a.ts","lineText":"#L12-30"}}

```

**5. OpenCode TUI 将 `@src/a.ts#L12-30 ` 写入 composer（不提交）后回 ack**：
```http
POST /v1/ack HTTP/1.1
host: 127.0.0.1:54321
authorization: Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
content-type: application/json

{"deliveryId":"del-uuid-1","requestId":"req-uuid-1","ok":true}
```
Server 回复：
```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8
cache-control: no-store

{"ok":true}
```

---

## 12. 安全模型与隐私

- **网络暴露面**：只绑定 `127.0.0.1`，局域网其它机器无法连接；不使用 Unix socket 或命名管道，跨平台行为一致。
- **网页跨站防护**：不返回 CORS 头、`OPTIONS` 返回 `405`、拒绝任何携带 `Origin` 或 `Sec-Fetch-Site` 的请求、校验 `Host` 严格为 `127.0.0.1:<port>`、所有 `/v1/*` 接口强制 Bearer 令牌。常规浏览器网页脚本无法读取 token，也无法伪造不带 `Origin` 的跨源 POST。
- **令牌保密**：`token` 只出现在描述文件（尽量 `0o600` 权限、目录 `0o700`）和 `Authorization` HTTP 请求头中。**绝不**出现在 URL 查询参数、SSE `data` 内容、日志（包括 VS Code OutputChannel 和 DSH/OpenCode 日志）或错误响应体里。
- **残余信任边界（如实说明）**：同一台机器上以**同一个操作系统用户身份**运行的其它恶意进程，理论上可以读取用户主目录下的发现文件。本协议防的是误连、端口冲突、网页跨站调用和局域网窃听，不把“同用户下的本地恶意 rootkit/木马”列为可防御对手。
- **日志纪律**：Server 与 Connector 诊断日志只记录 `origin`、`sessionId` 前缀/Agent 类型、`reason` 等元数据，不记录完整 `token` 或 `Authorization` 头。

---

## 13. 参考实现索引

- 协议规范（本文）：`vscode-agent-bridge/docs/PROTOCOL.md`
- 服务端参考实现：
  - 仓库：<https://github.com/caorenmei/vscode-agent-bridge>
  - 核心服务：`src/server.ts`（编译为 `out/server.js`）
  - 格式化与匹配：`src/targets.ts`
- OpenCode 连接器参考实现：
  - 仓库：<https://github.com/caorenmei/opencode-vscode-connector>
  - TUI 出站客户端与 composer 写入：`tui.ts`、`src/protocol-client.js`、`src/composer.js`
  - 原生工具走 `/v1/rpc`：`index.ts`、`src/tools.js`
- DSH 连接器参考实现：
  - 仓库：<https://github.com/caorenmei/dsh-vscode-connector>
  - Host 出站客户端：`upstream.js`（在 `index.js` 中按订阅者数量启停）
  - 内部转发与浏览器原生 chip：`bridge.js`、`client.js`
