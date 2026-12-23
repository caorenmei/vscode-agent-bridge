// VS Code extension adapter for the Agent Bridge protocol v1 server.
// Owns the VS Code wiring (commands, configuration, clipboard, history webview)
// and delegates all wire protocol behavior to BridgeServer in ./server.

import * as vscode from 'vscode';
import { HistoryStore } from './history';
import { HISTORY_VIEW_ID, HistoryViewProvider } from './historyPanel';
import { computeLegacyTargetMigration, type ConfigWriteLevel } from './migration';
import { BridgeServer } from './server';
import {
  EMPTY_CONNECTION_STATUS,
  buildDshReference,
  formatClipboardReferences,
  formatOpencodeReference,
  parseAgentTarget,
  toPosix,
  type AgentTarget,
  type ConnectionStatus,
  type ReferenceRange
} from './targets';

const CONFIG_SECTION = 'vscodeAgentBridge';
const RESTART_DEBOUNCE_MS = 200;

interface SelectionInfo {
  file: string;
  absolutePath: string;
  startLine: number;
  endLine: number;
  isEmpty: boolean;
  text: string;
}

interface OpenEditorInfo {
  file: string;
  isActive: boolean;
}

let currentServer: BridgeServer | undefined;
let shutdownRuntime: (() => Promise<void>) | undefined;
let extensionDisposed = false;

function relativePath(uri: vscode.Uri): string {
  return toPosix(vscode.workspace.asRelativePath(uri, false));
}

function workspaceFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
}

function currentSelection(): SelectionInfo | null {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return null;
  const selection = editor.selection;
  return {
    file: relativePath(editor.document.uri),
    absolutePath: editor.document.uri.fsPath,
    startLine: selection.start.line + 1,
    endLine: selection.end.line + 1,
    isEmpty: selection.isEmpty,
    text: editor.document.getText(selection)
  };
}

function openEditors(): OpenEditorInfo[] {
  const active = vscode.window.activeTextEditor;
  const byPath = new Map<string, OpenEditorInfo>();
  const add = (editor: vscode.TextEditor): void => {
    const key = editor.document.uri.fsPath.toLowerCase();
    const isActive = editor === active;
    const existing = byPath.get(key);
    if (existing) {
      if (isActive) existing.isActive = true;
      return;
    }
    byPath.set(key, { file: relativePath(editor.document.uri), isActive });
  };
  vscode.window.visibleTextEditors.forEach(add);
  if (active) add(active);
  return Array.from(byPath.values());
}

function selectionRange(editor: vscode.TextEditor): ReferenceRange | undefined {
  const selection = editor.selection;
  if (selection.isEmpty) return undefined;
  return {
    startLine: selection.start.line + 1,
    endLine: selection.end.line + 1
  };
}

function getAgentTarget(): AgentTarget {
  const configuration = vscode.workspace.getConfiguration(CONFIG_SECTION);
  return parseAgentTarget(configuration.get<unknown>('agentTarget', 'opencode'));
}

async function setAgentTarget(target: AgentTarget): Promise<void> {
  await vscode.workspace.getConfiguration(CONFIG_SECTION).update(
    'agentTarget',
    target,
    vscode.ConfigurationTarget.Global
  );
}

function toConfigurationTarget(level: ConfigWriteLevel): vscode.ConfigurationTarget {
  if (level === 'global') return vscode.ConfigurationTarget.Global;
  if (level === 'workspace') return vscode.ConfigurationTarget.Workspace;
  return vscode.ConfigurationTarget.WorkspaceFolder;
}

/**
 * One-time migration of explicit `opencodeBridge.*` settings into
 * `vscodeAgentBridge.*` when the new keys have not been explicitly set.
 */
async function migrateLegacySettings(log: (message: string) => void): Promise<void> {
  const newConfig = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const legacyConfig = vscode.workspace.getConfiguration('opencodeBridge');
  const plan = computeLegacyTargetMigration({
    newAgentTarget: newConfig.inspect<unknown>('agentTarget'),
    legacyAgentTarget: legacyConfig.inspect<unknown>('agentTarget'),
    legacySendToTui: legacyConfig.inspect<unknown>('sendToTui'),
    newCopyToClipboard: newConfig.inspect<unknown>('copyToClipboard'),
    legacyCopyToClipboard: legacyConfig.inspect<unknown>('copyToClipboard')
  });

  if (plan.agentTarget) {
    await newConfig.update(
      'agentTarget',
      plan.agentTarget.value,
      toConfigurationTarget(plan.agentTarget.level)
    );
    log(`Migrated legacy agentTarget to '${plan.agentTarget.value}' (${plan.agentTarget.level}).`);
  }
  if (plan.copyToClipboard) {
    await newConfig.update(
      'copyToClipboard',
      plan.copyToClipboard.value,
      toConfigurationTarget(plan.copyToClipboard.level)
    );
    log(`Migrated legacy copyToClipboard to ${String(plan.copyToClipboard.value)} (${plan.copyToClipboard.level}).`);
  }
}

function readServerConfig(): {
  port: number;
  discoveryDir: string | undefined;
  deliveryTimeoutMs: number;
  candidateAckTimeoutMs: number;
} {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const portRaw = config.get<unknown>('port', 0);
  const port = typeof portRaw === 'number' && Number.isInteger(portRaw) && portRaw >= 0 && portRaw <= 65535
    ? portRaw
    : 0;
  const deliveryRaw = config.get<unknown>('deliveryTimeoutMs', 4000);
  const ackRaw = config.get<unknown>('candidateAckTimeoutMs', 2000);
  const dirRaw = config.get<unknown>('discoveryDir', '');
  return {
    port,
    discoveryDir: typeof dirRaw === 'string' && dirRaw.trim().length > 0 ? dirRaw : undefined,
    deliveryTimeoutMs: typeof deliveryRaw === 'number' && deliveryRaw >= 500 ? deliveryRaw : 4000,
    candidateAckTimeoutMs: typeof ackRaw === 'number' && ackRaw >= 200 ? ackRaw : 2000
  };
}

async function insertFileReference(
  getServer: () => BridgeServer | undefined,
  historyStore: HistoryStore | undefined,
  log: (message: string) => void
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (
    !editor
    || editor.document.uri.scheme !== 'file'
    || !vscode.workspace.getWorkspaceFolder(editor.document.uri)
  ) {
    const server = getServer();
    const status: ConnectionStatus = server ? server.getConnectionStatus() : EMPTY_CONNECTION_STATUS;
    if (status.opencode.connected || status.dsh.connected) {
      void vscode.window.showWarningMessage('Agent Bridge: no active editor / file not in workspace');
    }
    return;
  }

  const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
  if (!folder) return;
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const target = getAgentTarget();
  const file = relativePath(editor.document.uri);
  const range = selectionRange(editor);
  const opencodeReference = formatOpencodeReference(file, range);
  const dshReference = buildDshReference(editor.document.uri.fsPath, file, range);
  // Preserve the old HistoryStore contract: `reference` is always the OpenCode
  // reference (used for Copy Selected / clipboard), while `text` is the
  // target-specific serialized string with its trailing space.
  const outputReference = target === 'dsh' ? dshReference.text : opencodeReference;
  const text = outputReference + ' ';
  const clipboardText = formatClipboardReferences([opencodeReference]);
  historyStore?.add(opencodeReference, text);

  const copyToClipboard = config.get<boolean>('copyToClipboard', true);
  let sent = false;
  const server = getServer();
  if (server && (target === 'opencode' || target === 'dsh')) {
    try {
      const result = await server.sendReference({
        agent: target,
        filePath: editor.document.uri.fsPath,
        relativePath: file,
        workspaceFolder: folder.uri.fsPath,
        ...(range ? { lineStart: range.startLine, lineEnd: range.endLine } : {})
      });
      sent = result.delivered;
      if (!sent) {
        log(`sendReference to ${target} failed: reason=${result.reason ?? 'unknown'} attempts=${result.attempts}`);
      }
    } catch (err) {
      log(`sendReference to ${target} threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (copyToClipboard || !sent) {
    await vscode.env.clipboard.writeText(clipboardText);
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  extensionDisposed = false;
  const outputChannel = vscode.window.createOutputChannel('Agent Bridge');
  context.subscriptions.push(outputChannel);
  const log = (message: string): void => {
    outputChannel.appendLine(`[${new Date().toISOString()}] ${message}`);
  };

  const store = new HistoryStore(context);
  context.subscriptions.push(store);

  const sessionEvents = new vscode.EventEmitter<void>();
  context.subscriptions.push(sessionEvents);

  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeServerSessions: (() => void) | undefined;
  let startGeneration = 0;
  let pendingServerDisposal: Promise<void> = Promise.resolve();

  const createConfiguredServer = (): BridgeServer => {
    const serverConfig = readServerConfig();
    const manifest = context.extension.packageJSON as { version?: unknown } | undefined;
    const extensionVersion = manifest && typeof manifest.version === 'string' ? manifest.version : '0.1.0';
    const server = new BridgeServer({
      port: serverConfig.port,
      discoveryDir: serverConfig.discoveryDir,
      deliveryTimeoutMs: serverConfig.deliveryTimeoutMs,
      candidateAckTimeoutMs: serverConfig.candidateAckTimeoutMs,
      extensionVersion,
      ideName: 'VS Code',
      getWorkspaceFolders: workspaceFolders,
      getRpcResult: (method: string, _params: Record<string, unknown>): unknown => {
        switch (method) {
          case 'getCurrentSelection':
            return currentSelection();
          case 'getOpenEditors':
            return openEditors();
          case 'getWorkspaceFolders':
            return workspaceFolders();
          default:
            throw new Error(`Unsupported RPC method: ${method}`);
        }
      },
      logger: log
    });
    return server;
  };

  const startBridgeServer = async (replaceExisting: boolean): Promise<void> => {
    const generation = ++startGeneration;
    if (replaceExisting && currentServer) {
      const previous = currentServer;
      currentServer = undefined;
      if (unsubscribeServerSessions) {
        unsubscribeServerSessions();
        unsubscribeServerSessions = undefined;
      }
      const disposal = previous.dispose();
      pendingServerDisposal = disposal.then(() => undefined, () => undefined);
      await pendingServerDisposal;
    }
    if (extensionDisposed || generation !== startGeneration) return;

    const server = createConfiguredServer();
    currentServer = server;
    unsubscribeServerSessions = server.onDidChangeSessions(() => {
      sessionEvents.fire();
    });
    context.subscriptions.push({
      dispose(): void {
        if (currentServer === server) currentServer = undefined;
        void server.dispose();
      }
    });

    try {
      await server.start();
      log(`Bridge listening on ${server.getOrigin()} (discoveryDir=${server.getDiscoveryDir()})`);
      sessionEvents.fire();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`Failed to start BridgeServer: ${message}`);
      void vscode.window.showErrorMessage(`Agent Bridge failed to start local server: ${message}`);
    }
  };

  shutdownRuntime = async (): Promise<void> => {
    if (extensionDisposed) return;
    extensionDisposed = true;
    startGeneration += 1;
    if (restartTimer !== undefined) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
    if (unsubscribeServerSessions) {
      unsubscribeServerSessions();
      unsubscribeServerSessions = undefined;
    }
    const server = currentServer;
    currentServer = undefined;
    if (server) await server.dispose();
  };

  // Register server disposal in context.subscriptions as well as deactivate().
  context.subscriptions.push({
    dispose(): void {
      void shutdownRuntime?.();
    }
  });

  try {
    await migrateLegacySettings(log);
  } catch (err) {
    log(`Legacy settings migration failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const provider = new HistoryViewProvider(
    store,
    () => (currentServer ? currentServer.getConnectionStatus() : EMPTY_CONNECTION_STATUS),
    getAgentTarget,
    setAgentTarget,
    (listener: () => void) => sessionEvents.event(listener)
  );

  context.subscriptions.push(
    provider,
    vscode.window.registerWebviewViewProvider(HISTORY_VIEW_ID, provider),
    vscode.commands.registerCommand('vscodeAgentBridge.insertFileReference', () =>
      insertFileReference(() => currentServer, store, log).catch((err: unknown) => {
        log(`insertFileReference failed: ${err instanceof Error ? err.message : String(err)}`);
      })
    ),
    vscode.commands.registerCommand('vscodeAgentBridge.showHistory', () => {
      void vscode.commands.executeCommand('vscodeAgentBridge.history.focus');
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      currentServer?.updateWorkspaceFolders();
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration(CONFIG_SECTION)) return;
      const restartKeys = ['port', 'discoveryDir', 'deliveryTimeoutMs', 'candidateAckTimeoutMs'];
      if (restartKeys.some((key) => event.affectsConfiguration(`${CONFIG_SECTION}.${key}`))) {
        if (restartTimer !== undefined) clearTimeout(restartTimer);
        restartTimer = setTimeout(() => {
          restartTimer = undefined;
          if (extensionDisposed) return;
          startBridgeServer(true).catch((err: unknown) => {
            log(`BridgeServer restart failed: ${err instanceof Error ? err.message : String(err)}`);
          });
        }, RESTART_DEBOUNCE_MS);
      }
    })
  );

  await startBridgeServer(false);
}

export async function deactivate(): Promise<void> {
  if (shutdownRuntime) {
    await shutdownRuntime();
    shutdownRuntime = undefined;
  } else if (currentServer) {
    const server = currentServer;
    currentServer = undefined;
    await server.dispose();
  }
}
