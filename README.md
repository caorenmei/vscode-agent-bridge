# Agent Bridge（`vscode-agent-bridge`）

[English README](README.en.md)

`Agent Bridge` 是运行在 **VS Code 扩展宿主进程内的桥接服务端扩展**（完整扩展 ID：`local.vscode-agent-bridge`）。它与下面两个客户端插件配套组成“三件套”，让 VS Code 中的文件与行号选区一键发送到 OpenCode 或 DSH 的输入框：

- **本仓库**：[`vscode-agent-bridge`](https://github.com/caorenmei/vscode-agent-bridge) —— VS Code 扩展（协议 Server）
- **OpenCode 插件**：[`opencode-vscode-connector`](https://github.com/caorenmei/opencode-vscode-connector) —— OpenCode TUI / server 出站连接器
- **DSH 插件**：[`dsh-vscode-connector`](https://github.com/caorenmei/dsh-vscode-connector) —— DSH Host / Client 出站连接器

## 架构拓扑

与旧版架构不同，新版**只有 VS Code 扩展开启桥接监听端口**：

```text
┌──────────────────────────────────────────────────────┐
│ VS Code 扩展：Agent Bridge（vscode-agent-bridge）     │
│ BridgeServer: http://127.0.0.1:<port>（仅 IPv4 回环） │
│ 发现描述文件：~/.vscode-agent-bridge/ide/<pid>.json   │
└────────────▲──────────────────────────────▲──────────┘
             │ 协议 v1（SSE + HTTP）        │ 协议 v1（SSE + HTTP）
   POST /v1/connect (SSE)          POST /v1/connect (SSE)
   POST /v1/ack, /disconnect       POST /v1/ack, /disconnect
   POST /v1/rpc（原生工具查询）      （内部再转发给 DSH 浏览器 Client）
             │                              │
┌────────────┴──────────────┐   ┌───────────┴────────────────┐
│ opencode-vscode-connector │   │ dsh-vscode-connector       │
│ OpenCode TUI / server     │   │ DSH Host（出站客户端）     │
└───────────────────────────┘   └────────────────────────────┘
```

- **客户端主动出站**：OpenCode 与 DSH 扫描发现目录读取描述文件，主动连接 VS Code 的 `127.0.0.1` 端口；**它们都不再监听任何桥接 TCP 端口**。
- **不跨 Agent 回退**：选择 `opencode` 时只投递给 `agent === "opencode"` 的 SSE 会话；选择 `dsh` 时只投递给 `agent === "dsh"` 的会话。协议层绝不把消息自动改发给另一个 Agent。
- **只插入，不提交**：Connector 收到 `insert` 事件后只写入输入框/composer（保留草稿、不自动按回车提交、不抢焦点）。

## 协议规范

> **本仓库的唯一权威协议定义：[`docs/PROTOCOL.md`](https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md)**  
> 完整 URL：<https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md>

`opencode-vscode-connector` 与 `dsh-vscode-connector` 均直接引用上述文档实现，不各自重复定义协议。

核心要点摘要：

- **协议版本**：`protocolVersion: 1`，同时体现在描述文件 `protocolVersion`、HTTP 路径前缀 `/v1/`、`/v1/connect` 请求与 `ready` 事件中。整数但非 `1` 的版本返回 `426` 及 `supported: [1]`。
- **发现目录解析优先级**（取第一个非空值）：
  1. 配置项 `vscodeAgentBridge.discoveryDir`（非空白字符串）或连接器自身同名配置；
  2. 环境变量 **`VSCODE_AGENT_BRIDGE_DISCOVERY_DIR`**；
  3. 默认目录 **`~/.vscode-agent-bridge/ide/`**（即 `path.join(os.homedir(), '.vscode-agent-bridge', 'ide')`）。
- **描述文件**：`<pid>.json`（扩展宿主进程 PID），先写 `.tmp-<pid>` 临时文件再原子 `rename` 覆盖。字段包括 `app: "vscode-agent-bridge"`、`protocolVersion: 1`、`pid`、`port`、`origin`（`http://127.0.0.1:<port>`）、`token`（默认 64 位小写 hex）、`workspaceFolders`、`ideName`、`extensionVersion`、`startedAt`。`dispose()` / 进程退出时**仅当磁盘文件中的 `token` 与本实例一致才删除**；启动时清理 PID 已死亡的陈旧 `app === "vscode-agent-bridge"` 描述文件。
- **鉴权与安全模型**：
  - 只绑定 `127.0.0.1`（IPv4 loopback），局域网不可达。
  - 每个请求严格按顺序检查：`Host` 必须等于 `127.0.0.1:<port>`（否则 `403 forbidden-host`）→ 拒绝携带 `Origin` 或 `Sec-Fetch-Site` 头的请求（`403 forbidden-origin`）→ 路径必须以 `/v1/` 开头（否则 `404 unknown-route`）→ `Authorization: Bearer <token>` 定长 `timingSafeEqual` 比较（失败 `401 unauthorized`）。
  - **禁用 CORS**：绝不返回 `access-control-allow-*` 头，`OPTIONS` 返回 `405`；浏览器网页 JS 无法跨源调用本服务。
  - `POST` 请求体上限 64 KiB（超限 `413` 并关闭连接），普通响应均为 `application/json; charset=utf-8` + `cache-control: no-store`。
  - **令牌保密**：`token` 只出现在描述文件（尽量 `0o600`）与 `Authorization` 请求头中，绝不写入 URL、SSE 数据、日志（含 OutputChannel）或错误响应体。

## 功能特性

- **一键发送引用（`Ctrl+Alt+K`，macOS `Cmd+Alt+K`）**：
  - 只插入引用文本，不提交消息。
  - 命令 `Agent Bridge: Insert File Reference`（`vscodeAgentBridge.insertFileReference`）。
  - 仅当活动编辑器为 `file` scheme 且文件位于某个工作区目录内时投递；不在工作区/无活动编辑器且任一 Agent 在线时弹出提示 `Agent Bridge: no active editor / file not in workspace`。
- **单选目标 + 独立连接状态点**（底部面板 `Agent Bridge` 视图 `vscodeAgentBridge.history`）：
  - 单选按钮 **`Opencode`** 与 **`DSH`**，再次点击已选中的单选钮可切到 `none`（仅剪贴板模式），支持方向键切换。
  - 每个按钮右侧有独立的**绿/灰圆点**（`.agent-dot`）：数据直接来自当前在线、具备 `"insert"` 能力的 SSE 会话（`server.getConnectionStatus()`），连接/断开/顶替时立即刷新，并辅以 3 秒轮询。
  - 选择通过 `setTarget` 持久化到全局配置 `vscodeAgentBridge.agentTarget`（`ConfigurationTarget.Global`）。
- **剪贴板规则与兜底**：设 `sent` 为是否成功投递到目标 Agent（`none` 时 `sent = false`），扩展严格执行：
  ```text
  if (copyToClipboard || !sent) 写入系统剪贴板
  ```
  即默认 `copyToClipboard: true` 时总是写剪贴板；当 `copyToClipboard: false` 时，只有投递失败（超时、无候选、ambiguous 失败、未选目标等）才自动写入剪贴板兜底，**绝不丢引用**。写入剪贴板的字符串**始终**是 OpenCode 标准格式加尾随空格，与目标选择无关。
- **引用格式对照**：

  | 场景 | OpenCode 标准（`opencodeText` / 剪贴板） | DSH 文本（`text`） | `nativeReference`（可安全表达时） |
  | --- | --- | --- | --- |
  | `D:\repo\src\a.ts` 无选区 | `@src/a.ts` | `@D:\repo\src\a.ts` | `{"mention":"@D:\\repo\\src\\a.ts","label":"a.ts","lineText":""}` |
  | 同上第 12 行 | `@src/a.ts#L12` | `@D:\repo\src\a.ts#L12` | `lineText: "#L12"` |
  | `D:\repo\my repo\a.ts` 12–30 行 | `@my repo/a.ts#L12-30` | `@"D:\repo\my repo\a.ts"#L12-30` | `mention` 带双引号，`label: "a.ts"`，`lineText: "#L12-30"` |
  | 路径含 `"` 或控制字符 | 仍用 `@rel` | 反引号回退 `` `rel`#LN ``（相对路径中的 `` ` `` 转义为 `` \` ``） | **省略** `nativeReference` |

  - Windows 盘符路径统一规范为盘符大写 + `\`（如 `d:/repo/a.ts` → `D:\repo\a.ts`）。
  - `lineText` 本身不含前后空格（`""` / `"#L12"` / `"#L20-24"`），`text` 为 `mention + lineText`（路径与 `#L` 之间无空格）。DSH 原生 chip 插入时会将 chip 后的自动空格替换为 `lineText + ' '`，因此 chip 与 `#L20-24` 紧贴、行号末尾带一个空格。
  - `label` 为原生路径 basename，供 DSH 原生 chip 显示；`insert` 事件同时携带 `opencodeText`、`text` 与可选 `nativeReference`。
- **历史记录面板**：
  - 记录本次 VS Code 会话内的插入历史（`globalState` 键 `vscodeAgentBridge.history`，按 `vscode.env.sessionId` 隔离，上限 `500` 条）。
  - 支持单击多选、`Shift` 范围选择、`Ctrl/Cmd+A` 全选、`Escape` 清除选择、复选框选择。
  - 支持 **Reverse Order** 反转顺序、拖拽行到目标行前/后重排（`moveItem`）。
  - **Copy Selected** 将选中项的 `reference`（OpenCode 格式）拼接尾随空格复制到剪贴板；支持 **Delete Selected**、**Clear All**、**Select All**、**Clear Selection**。

## 命令列表

| 命令 ID | 标题 | 默认快捷键 |
| --- | --- | --- |
| `vscodeAgentBridge.insertFileReference` | `Agent Bridge: Insert File Reference` | `Ctrl+Alt+K`（macOS `Cmd+Alt+K`） |
| `vscodeAgentBridge.showHistory` | `Agent Bridge: Show Insert History` | 无（聚焦历史面板） |

## 配置项（`vscodeAgentBridge.*`）

| 配置键 | 类型 / 范围 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `vscodeAgentBridge.agentTarget` | `string` enum：`"opencode"` \| `"dsh"` \| `"none"` | `"opencode"` | `Ctrl+Alt+K` 的目标 Agent；`none` 表示仅剪贴板不发送 |
| `vscodeAgentBridge.copyToClipboard` | `boolean` | `true` | 发送时是否复制 OpenCode 格式引用到剪贴板；投递失败时无论此项如何都会兜底复制 |
| `vscodeAgentBridge.port` | `integer` `0..65535` | `0` | 首选监听端口（仅 `127.0.0.1`）；`0` 表示随机临时端口；首选端口被占用时自动回退临时端口并写入真实端口到描述文件 |
| `vscodeAgentBridge.deliveryTimeoutMs` | `integer` `500..30000` | `4000` | 单次发送动作在所有候选间重试的整体超时预算（毫秒），对应 `expiresAt` |
| `vscodeAgentBridge.candidateAckTimeoutMs` | `integer` `200..30000` | `2000` | 每个候选 SSE 会话等待 ack 的超时（毫秒），超时按 `ambiguous: true` 保守处理 |
| `vscodeAgentBridge.discoveryDir` | `string` | `""` | 描述文件目录覆盖；留空时依次取环境变量 `VSCODE_AGENT_BRIDGE_DISCOVERY_DIR` 和默认 `~/.vscode-agent-bridge/ide` |

修改 `port`、`discoveryDir`、`deliveryTimeoutMs`、`candidateAckTimeoutMs` 后扩展会在 200ms 防抖后自动重启内部 BridgeServer 并原子更新描述文件。本扩展**不贡献**旧版 `sendToTui` 或 `opencodeBridge.*` 配置键。

## 从旧版迁移

旧扩展（如 `local.my-vscode-agent-bridge` / `local.opencode-bridge` 等 monorepo 内嵌版本）升级到本独立扩展时请注意：

1. **卸载旧扩展避免快捷键冲突**：旧扩展 `local.my-vscode-agent-bridge`（以及更早的 `local.opencode-bridge`、`local.cao-agent-bridge`）同样声明了 `Ctrl+Alt+K`，必须卸载旧扩展（或在安装时加 `--remove-legacy` 清理其安装目录后重载窗口），避免同一按键触发两次插入。
2. **不再需要 `mcp-shim.js` 与 `mcp.servers.vscode`**：旧版手动配置的 MCP shim（`mcp-shim.js`、`mcp.servers.vscode` 等 JSON 配置）已由 [`opencode-vscode-connector`](https://github.com/caorenmei/opencode-vscode-connector) 的 **OpenCode 原生 server 工具**（内部通过 `/v1/rpc` 按需拉取 `getCurrentSelection` / `getOpenEditors` / `getWorkspaceFolders`）替代。请删除旧的 `mcp.servers.vscode` 手动配置，直接安装新版 OpenCode 插件即可。
3. **设置自动一次性迁移**：首次激活时，若新键 `vscodeAgentBridge.agentTarget` / `vscodeAgentBridge.copyToClipboard` 尚未显式配置，会自动读取旧 `opencodeBridge.agentTarget`（枚举值合法时）或旧 `opencodeBridge.sendToTui`（显式 `false` 迁移为 `'none'`）及旧 `opencodeBridge.copyToClipboard` 迁移到新键。旧 `sendToTui` 键本身不再注册。
4. **历史记录重新计数**：历史记录存储键改为 `vscodeAgentBridge.history`，且扩展完整 ID 从 `local.my-vscode-agent-bridge` 变为 `local.vscode-agent-bridge`，因此旧扩展的历史记录不会带入新扩展，历史从空开始计数。

## 安装

### 从源码构建并安装到本机 VS Code

```bash
npm install
npm run build
npm run install-extension
```

`scripts/install-extension.mjs` 会将构建产物复制为真实目录 `<extensionsDir>/local.vscode-agent-bridge-0.1.1/`，保留 `out/` 目录结构（对应 `"main": "./out/extension.js"`），并自动删除同 ID 的旧版本目录。

可选参数与环境变量：

- `npm run install-extension -- --remove-legacy`：**仅当显式传入该 flag 时**，额外删除扩展目录下以 `local.my-vscode-agent-bridge-`、`local.opencode-bridge-`、`local.cao-agent-bridge-` 开头的旧扩展目录。不传该 flag 时绝不触碰其它扩展。
- `--extensions-dir <dir>` 或环境变量 `VSCODE_EXTENSIONS_DIR`：指定目标扩展目录（默认 `~/.vscode/extensions`）。常用于安全地测试安装脚本到临时目录：
  ```bash
  node scripts/install-extension.mjs --extensions-dir /tmp/test-vscode-extensions
  ```
- 安装完成后在 VS Code 中执行 **`Developer: Reload Window`** 重载窗口生效。

## 开发与测试

```bash
npm install        # 安装 typescript / @types/vscode / @types/node（生成 package-lock.json）
npm run check      # tsc --noEmit 严格类型检查
npm test           # 先 npm run build，再用 node:test 运行 tests/*.test.cjs（targets / server / packages）
npm run watch      # 监听编译到 out/
npm run install-extension -- --remove-legacy   # 构建并安装到本机 VS Code 扩展目录（可选清理旧 ID）
```

测试覆盖：`targets` 格式化与目录匹配、纯函数旧配置迁移决策、真实 loopback HTTP/SSE `BridgeServer` 集成测试（发现文件原子写入与安全清理、Host/Origin/Bearer 安全矩阵、64 KiB 限制、会话顶替、候选排序与 `ambiguous` 语义、断流即时结算、`/v1/rpc`、端口占用回退等）、清单与安装脚本以及协议文档同步检查。

## 已知限制

- **仅 IPv4 loopback**：只监听 `http://127.0.0.1:<port>`，`Host` 头严格校验为该地址（不接受 `localhost` 或其它网卡地址、IPv6 `::1` 或非回环网卡）；远程 SSH/WSL 跨机器场景需自行做端口转发（如 VS Code 自动转发 127.0.0.1 端口）。
- **同机同用户信任边界**：能读取用户主目录下描述文件的本机同用户进程理论上可取得 Bearer token；协议防的是网页跨站调用、误连、端口冲突与局域网暴露，不防御同用户恶意进程。
- **OpenCode TUI 输入框细节在 OpenCode 侧**：`composer.insertText`、光标 `gotoBufferEnd`、TUI renderer 重绘以及原生 chip/composer 差异属于各 Connector 的实现范围（参见 `opencode-vscode-connector` 与 `dsh-vscode-connector` 文档），本扩展只负责按协议 v1 准确投递 `insert` 并处理 ack/超时/回退剪贴板。
- **DSH 内部多窗口路由**：DSH Host 对应多个浏览器窗口时的输入框路由（焦点、最近活动等）由 `dsh-vscode-connector` 内部处理，对本扩展表现为单个 `agent: "dsh"`、`workspacePolicy: "any"` 的上游 SSE 会话。

## 许可证

[MIT](LICENSE)
