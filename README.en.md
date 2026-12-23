# Agent Bridge (`vscode-agent-bridge`)

[中文说明](README.md)

`Agent Bridge` is the **VS Code extension (protocol Server)** of a three-part local bridge that sends file and line references from VS Code into the OpenCode or DSH input box:

- **VS Code server extension** (this repo): [`vscode-agent-bridge`](https://github.com/caorenmei/vscode-agent-bridge) (`local.vscode-agent-bridge`)
- **OpenCode connector**: [`opencode-vscode-connector`](https://github.com/caorenmei/opencode-vscode-connector)
- **DSH connector**: [`dsh-vscode-connector`](https://github.com/caorenmei/dsh-vscode-connector)

## Architecture

Only this VS Code extension listens on a bridge TCP port: **`http://127.0.0.1:<port>`** (IPv4 loopback only). Both OpenCode and DSH discover `<pid>.json` descriptor files in `~/.vscode-agent-bridge/ide/` (override via `vscodeAgentBridge.discoveryDir` or env `VSCODE_AGENT_BRIDGE_DISCOVERY_DIR`) and **connect outbound over the unified protocol** — neither connector listens on a bridge port anymore.

Core rules:
- **Never cross agent targets**: `opencode` only delivers to `agent === "opencode"` SSE sessions; `dsh` only delivers to `agent === "dsh"` sessions.
- **Insert only, never submit**: connectors insert text/chips into the input box without submitting or stealing focus.
- **Delivery & fallback**: candidates are filtered by `workspacePolicy` (`strict`/`any`) and sorted by longest matching root → newest `connectedAt` → `sessionId`. Non-ambiguous failures (per the `ambiguous` whitelist table) may try the next candidate of the **same** agent; ambiguous failures, timeouts, and disconnects stop immediately.

## Protocol Specification

The single authoritative protocol document is **[`docs/PROTOCOL.md`](https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md)**  
Full URL: <https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md>

Summary of `protocolVersion: 1`:
- Descriptor at `<discoveryDir>/<pid>.json` (atomic temp-write + rename, `0o600`/`0o700` best effort), token-checked deletion on dispose/exit, startup sweep of dead-PID `app: "vscode-agent-bridge"` files.
- Endpoints: `GET /v1/health`, `POST /v1/connect` (SSE with `retry: 1000`, `ready`, `: ping` heartbeats and `insert` events), `POST /v1/ack`, `POST /v1/disconnect` (idempotent `200`), `POST /v1/rpc` (`getCurrentSelection`, `getOpenEditors`, `getWorkspaceFolders`).
- Security per request, in order: strict `Host: 127.0.0.1:<port>` (`403 forbidden-host`), reject `Origin` / `Sec-Fetch-Site` (`403 forbidden-origin`), `/v1/` prefix (`404 unknown-route`), `Bearer` token via `timingSafeEqual` (`401 unauthorized`). No CORS headers, `OPTIONS` → `405` with `allow`, 64 KiB POST body limit (`413 body-too-large`). Tokens are never logged.

## Features & Keybinding

- **`Ctrl+Alt+K`** (`Cmd+Alt+K` on macOS) / `Agent Bridge: Insert File Reference`: sends `@relative/path#Lx` (or DSH native chip immediately followed by `#L<N>` / `#L<A>-<B>` via `nativeReference` with no space before `#L` and a trailing space after it) to the selected target and **does not submit**.
- **Panel target radio + green/grey dots**: select `Opencode` or `DSH` in the `Agent Bridge` panel (click again for `none`/clipboard-only). Each button has an independent green (online `insert`-capable SSE sessions) or grey dot, updated immediately on session connect/disconnect plus a 3s poll. Target persists to `vscodeAgentBridge.agentTarget` (Global).
- **Clipboard rule**: clipboard text is always the OpenCode-format reference with a trailing space. It is written when `copyToClipboard || !sent` (always on default `copyToClipboard: true`, and as a fallback whenever delivery fails when `copyToClipboard` is `false`). No success toast, never auto-submit.
- **History view**: session-scoped history (`vscodeAgentBridge.history`, max 500 items), multi-select / Shift-range / Ctrl+A, Reverse Order, drag-and-drop reordering, **Copy Selected** (OpenCode format), Delete Selected, Clear All.

## Commands

| Command ID | Title | Default Keybinding |
| --- | --- | --- |
| `vscodeAgentBridge.insertFileReference` | `Agent Bridge: Insert File Reference` | `ctrl+alt+k` / mac `cmd+alt+k` |
| `vscodeAgentBridge.showHistory` | `Agent Bridge: Show Insert History` | — |

## Configuration

| Setting | Type / Range | Default | Description |
| --- | --- | --- | --- |
| `vscodeAgentBridge.agentTarget` | enum `["opencode","dsh","none"]` | `"opencode"` | Target agent for Ctrl+Alt+K (`none` = clipboard only) |
| `vscodeAgentBridge.copyToClipboard` | `boolean` | `true` | Copy OpenCode reference to clipboard; failed delivery always copies |
| `vscodeAgentBridge.port` | integer `0..65535` | `0` | Preferred loopback port (`0` = ephemeral; `EADDRINUSE` falls back to ephemeral) |
| `vscodeAgentBridge.deliveryTimeoutMs` | integer `500..30000` | `4000` | Overall delivery budget across candidates (ms) |
| `vscodeAgentBridge.candidateAckTimeoutMs` | integer `200..30000` | `2000` | Per-candidate ack timeout (ms) |
| `vscodeAgentBridge.discoveryDir` | `string` | `""` | Descriptor directory override (`""` → env `VSCODE_AGENT_BRIDGE_DISCOVERY_DIR` → `~/.vscode-agent-bridge/ide`) |

No legacy `sendToTui` or `opencodeBridge.*` keys are contributed.

## Migrating from Legacy Versions

- **Uninstall old extensions** (`local.my-vscode-agent-bridge`, and older `local.opencode-bridge` / `local.cao-agent-bridge` builds) to avoid duplicate `Ctrl+Alt+K` bindings, or run `install-extension` with `--remove-legacy` and reload VS Code.
- **Drop `mcp-shim.js` and `mcp.servers.vscode`**: editor state tools are now native tools in `opencode-vscode-connector` calling `/v1/rpc`. Remove the old manual MCP server entry.
- **One-time settings migration**: on activation, if `vscodeAgentBridge.agentTarget` / `vscodeAgentBridge.copyToClipboard` have no explicit values, explicit legacy `opencodeBridge.agentTarget` (valid enum), `opencodeBridge.sendToTui` (`false` → `"none"`), and `opencodeBridge.copyToClipboard` are migrated once.
- **Fresh history store**: storage moved to key `vscodeAgentBridge.history` under the new extension ID `local.vscode-agent-bridge`, so history starts fresh.

## Install, Build and Test

```bash
npm install
npm run check                 # strict TypeScript check (noEmit)
npm test                      # build + node:test suite (tests/*.test.cjs)
npm run install-extension     # build and install to ~/.vscode/extensions/local.vscode-agent-bridge-0.1.1
npm run install-extension -- --remove-legacy   # also remove legacy local.my-vscode-agent-bridge-* / opencode-bridge-* / cao-agent-bridge-*
```

Install script options:
- `--extensions-dir <dir>` or env `VSCODE_EXTENSIONS_DIR`: override target extensions directory (useful for safe testing into a temp folder). Without `--remove-legacy`, unrelated extensions are never touched.
- Reload VS Code windows (`Developer: Reload Window`) after installing.

## Known Limitations

- **IPv4 loopback only** (`127.0.0.1`, strict `Host` check; no `localhost`, IPv6 `::1`, or LAN interfaces). Remote/container setups require port forwarding.
- **Same-user local trust boundary**: another process running as the same OS user could read the descriptor token.
- **Composer/renderer specifics belong to connectors**: OpenCode composer write/cursor/`renderer` behavior and DSH browser chip internals are implemented in their respective connector repos, not in this extension.

## License

[MIT](LICENSE)
