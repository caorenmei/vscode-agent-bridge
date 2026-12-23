import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import type { HistoryStore } from './history';
import {
  EMPTY_CONNECTION_STATUS,
  formatClipboardReferences,
  isAgentTarget,
  type AgentTarget,
  type ConnectionStatus
} from './targets';

function buildHtml(webview: vscode.Webview): string {
  const nonce = crypto.randomBytes(16).toString('base64');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Agent Bridge History</title>
<style>
  body {
    margin: 0;
    padding: 0;
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
  }
  .toolbar {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 8px 12px;
    background: var(--vscode-editor-background);
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
  }
  .summary { margin-right: auto; opacity: 0.85; }
  .status { opacity: 0.85; }
  .agents { display: inline-flex; align-items: center; gap: 3px; white-space: nowrap; }
  .agents .agent-choice {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 5px;
    color: inherit;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 3px;
    cursor: pointer;
    line-height: 18px;
  }
  .agents .agent-choice:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.2)); }
  .agents .agent-choice:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  .agent-choice .radio-mark {
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 12px;
    height: 12px;
    border: 1px solid var(--vscode-radio-inactiveBorder, var(--vscode-descriptionForeground, #888888));
    border-radius: 50%;
  }
  .agent-choice .radio-mark::after {
    content: '';
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--vscode-radio-activeForeground, var(--vscode-button-background, #007acc));
    transform: scale(0);
  }
  .agent-choice[aria-checked="true"] .radio-mark { border-color: var(--vscode-radio-activeForeground, var(--vscode-button-background, #007acc)); }
  .agent-choice[aria-checked="true"] .radio-mark::after { transform: scale(1); }
  .agent-choice .agent-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--vscode-disabledForeground, #888888);
    opacity: 0.7;
  }
  .agent-choice[data-connected="true"] .agent-dot {
    background: var(--vscode-testing-iconPassed, #3fb950);
    opacity: 1;
  }
  button {
    color: var(--vscode-button-secondaryForeground);
    background: var(--vscode-button-secondaryBackground);
    border: 1px solid transparent;
    border-radius: 2px;
    padding: 3px 10px;
    cursor: pointer;
    font-family: inherit;
    font-size: inherit;
  }
  button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
  button:disabled { opacity: 0.5; cursor: default; }
  button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button.primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
  .list { list-style: none; margin: 0; padding: 4px 0; user-select: none; }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 12px;
    cursor: pointer;
  }
  .row:hover { background: var(--vscode-list-hoverBackground); }
  .row.selected { background: var(--vscode-list-inactiveSelectionBackground, var(--vscode-list-hoverBackground)); }
  .row.dragging { opacity: 0.45; }
  .row.drag-over-before { box-shadow: inset 0 2px 0 var(--vscode-focusBorder); }
  .row.drag-over-after { box-shadow: inset 0 -2px 0 var(--vscode-focusBorder); }
  .row input[type="checkbox"] { margin: 0; cursor: pointer; }
  .ref {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--vscode-editor-font-family, monospace);
  }
  .time { opacity: 0.7; font-size: 0.9em; white-space: nowrap; }
  .empty { padding: 24px 12px; opacity: 0.7; }
</style>
</head>
<body>
<div class="toolbar">
  <div class="agents" id="agents" role="radiogroup" aria-label="Agent tool">
    <button type="button" class="agent-choice" data-agent="opencode" role="radio" aria-checked="false">
      <span class="radio-mark" aria-hidden="true"></span><span>Opencode</span><span class="agent-dot" aria-hidden="true"></span>
    </button>
    <button type="button" class="agent-choice" data-agent="dsh" role="radio" aria-checked="false">
      <span class="radio-mark" aria-hidden="true"></span><span>DSH</span><span class="agent-dot" aria-hidden="true"></span>
    </button>
  </div>
  <span class="summary" id="summary"></span>
  <span class="status" id="status"></span>
  <button id="reverse">Reverse Order</button>
  <button id="selectAll">Select All</button>
  <button id="clearSelection">Clear Selection</button>
  <button id="copySelected" class="primary">Copy Selected</button>
  <button id="deleteSelected">Delete Selected</button>
  <button id="clearAll">Clear All</button>
</div>
<ul class="list" id="list"></ul>
<div class="empty" id="empty" hidden>No Ctrl+Alt+K history in this session.</div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const list = document.getElementById('list');
  const empty = document.getElementById('empty');
  const summary = document.getElementById('summary');
  const agents = document.getElementById('agents');
  const agentButtons = Array.from(agents.querySelectorAll('.agent-choice'));
  const status = document.getElementById('status');
  const btnReverse = document.getElementById('reverse');
  const btnSelectAll = document.getElementById('selectAll');
  const btnClearSelection = document.getElementById('clearSelection');
  const btnCopy = document.getElementById('copySelected');
  const btnDelete = document.getElementById('deleteSelected');
  const btnClearAll = document.getElementById('clearAll');

  let items = [];
  let selected = new Set();
  let anchor = null;
  let statusTimer = null;
  let dragId = null;
  let dropHint = null;
  let pointerOnCheckbox = false;
  let suppressClick = false;
  let currentTarget = 'opencode';
  let currentConnection = null;

  function findIndex(id) {
    for (let i = 0; i < items.length; i++) {
      if (items[i].id === id) return i;
    }
    return -1;
  }

  function setSelected(id, value) {
    if (value) selected.add(id);
    else selected.delete(id);
  }

  function rangeSelect(id) {
    const targetIndex = findIndex(id);
    if (targetIndex < 0) return;
    if (anchor === null || findIndex(anchor) < 0) {
      anchor = id;
      setSelected(id, true);
      render();
      return;
    }
    const anchorIndex = findIndex(anchor);
    const lo = Math.min(anchorIndex, targetIndex);
    const hi = Math.max(anchorIndex, targetIndex);
    for (let i = lo; i <= hi; i++) selected.add(items[i].id);
    render();
  }

  function selectAll() {
    selected = new Set(items.map(function (item) { return item.id; }));
    render();
  }

  function clearSelection() {
    selected.clear();
    anchor = null;
    render();
  }

  function renderAgents() {
    for (const button of agentButtons) {
      const agent = button.dataset.agent;
      const selected = currentTarget === agent;
      const connected = !!(currentConnection
        && currentConnection[agent]
        && currentConnection[agent].connected);
      const name = agent === 'dsh' ? 'DSH' : 'Opencode';
      button.setAttribute('aria-checked', selected ? 'true' : 'false');
      button.dataset.connected = connected ? 'true' : 'false';
      button.setAttribute(
        'aria-label',
        name + ', ' + (connected ? 'connected' : 'not connected') + ', ' + (selected ? 'selected' : 'not selected')
      );
      const selectedTabStop = currentTarget === 'none' ? agent === 'opencode' : selected;
      button.tabIndex = selectedTabStop ? 0 : -1;
    }
  }

  function chooseAgent(agent) {
    const next = currentTarget === agent ? 'none' : agent;
    currentTarget = next;
    renderAgents();
    vscode.postMessage({ type: 'setTarget', target: next });
  }

  function updateConnection(value) {
    currentConnection = value && typeof value === 'object' ? value : null;
    renderAgents();
  }

  function updateTarget(value) {
    currentTarget = value === 'opencode' || value === 'dsh' || value === 'none' ? value : 'opencode';
    renderAgents();
  }

  function showStatus(text) {
    status.textContent = text;
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(function () {
      status.textContent = '';
      statusTimer = null;
    }, 2000);
  }

  function render() {
    list.textContent = '';
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const li = document.createElement('li');
      li.className = 'row' + (selected.has(item.id) ? ' selected' : '');
      li.dataset.id = item.id;
      li.draggable = true;

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selected.has(item.id);
      checkbox.tabIndex = -1;

      const ref = document.createElement('span');
      ref.className = 'ref';
      ref.textContent = item.reference;
      ref.title = item.reference;

      const time = document.createElement('span');
      time.className = 'time';
      time.textContent = new Date(item.createdAt).toLocaleTimeString();

      li.appendChild(checkbox);
      li.appendChild(ref);
      li.appendChild(time);
      list.appendChild(li);
    }

    empty.hidden = items.length > 0;
    summary.textContent = items.length + ' items, ' + selected.size + ' selected';
    btnCopy.disabled = selected.size === 0;
    btnDelete.disabled = selected.size === 0;
    btnSelectAll.disabled = items.length === 0 || selected.size === items.length;
    btnClearSelection.disabled = selected.size === 0;
    btnClearAll.disabled = items.length === 0;
    btnReverse.disabled = items.length < 2;
  }

  function clearDropHint() {
    if (!dropHint) return;
    const row = list.querySelector('.row[data-id="' + dropHint.id + '"]');
    if (row) row.classList.remove('drag-over-before', 'drag-over-after');
    dropHint = null;
  }

  function setDropHint(row, position) {
    if (dropHint && dropHint.id === row.dataset.id && dropHint.position === position) return;
    clearDropHint();
    row.classList.add(position === 'before' ? 'drag-over-before' : 'drag-over-after');
    dropHint = { id: row.dataset.id, position: position };
  }

  list.addEventListener('pointerdown', function (ev) {
    pointerOnCheckbox = ev.target instanceof HTMLInputElement && ev.target.type === 'checkbox';
  });

  list.addEventListener('dragstart', function (ev) {
    const row = ev.target instanceof Element ? ev.target.closest('.row') : null;
    if (!row || !row.dataset.id) return;
    if (pointerOnCheckbox) {
      ev.preventDefault();
      return;
    }
    dragId = row.dataset.id;
    if (ev.dataTransfer) {
      ev.dataTransfer.effectAllowed = 'move';
      try { ev.dataTransfer.setData('text/plain', dragId); } catch (e) { /* ignore */ }
    }
    row.classList.add('dragging');
  });

  list.addEventListener('dragover', function (ev) {
    if (dragId === null) return;
    const row = ev.target instanceof Element ? ev.target.closest('.row') : null;
    if (!row || !row.dataset.id || row.dataset.id === dragId) {
      clearDropHint();
      return;
    }
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
    const rect = row.getBoundingClientRect();
    const position = ev.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    setDropHint(row, position);
  });

  list.addEventListener('drop', function (ev) {
    if (dragId === null) return;
    ev.preventDefault();
    const hint = dropHint;
    const id = dragId;
    clearDropHint();
    if (hint && hint.id !== id) {
      vscode.postMessage({ type: 'moveItem', id: id, targetId: hint.id, position: hint.position });
    }
  });

  list.addEventListener('dragend', function () {
    const dragging = list.querySelector('.row.dragging');
    if (dragging) dragging.classList.remove('dragging');
    clearDropHint();
    dragId = null;
    pointerOnCheckbox = false;
    suppressClick = true;
    setTimeout(function () { suppressClick = false; }, 0);
  });

  list.addEventListener('click', function (ev) {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    const row = ev.target instanceof Element ? ev.target.closest('.row') : null;
    if (!row || !row.dataset.id) return;
    const id = row.dataset.id;
    if (ev.shiftKey) {
      ev.preventDefault();
      rangeSelect(id);
      return;
    }
    const isCheckbox = ev.target instanceof HTMLInputElement && ev.target.type === 'checkbox';
    if (isCheckbox) {
      setSelected(id, ev.target.checked);
    } else {
      setSelected(id, !selected.has(id));
    }
    anchor = id;
    render();
  });

  btnReverse.addEventListener('click', function () {
    vscode.postMessage({ type: 'reverse' });
  });
  btnSelectAll.addEventListener('click', selectAll);
  btnClearSelection.addEventListener('click', clearSelection);
  btnCopy.addEventListener('click', function () {
    if (selected.size === 0) return;
    vscode.postMessage({ type: 'copySelected', ids: Array.from(selected) });
  });
  btnDelete.addEventListener('click', function () {
    if (selected.size === 0) return;
    vscode.postMessage({ type: 'deleteSelected', ids: Array.from(selected) });
  });
  btnClearAll.addEventListener('click', function () {
    if (items.length === 0) return;
    vscode.postMessage({ type: 'clearAll' });
  });
  agents.addEventListener('click', function (ev) {
    const button = ev.target instanceof Element ? ev.target.closest('.agent-choice') : null;
    if (!button || !button.dataset.agent) return;
    chooseAgent(button.dataset.agent);
  });
  agents.addEventListener('keydown', function (ev) {
    const button = ev.target instanceof Element ? ev.target.closest('.agent-choice') : null;
    if (!button || !button.dataset.agent) return;
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight' && ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
    ev.preventDefault();
    const nextAgent = button.dataset.agent === 'opencode' ? 'dsh' : 'opencode';
    chooseAgent(nextAgent);
    const nextButton = agents.querySelector('.agent-choice[data-agent="' + nextAgent + '"]');
    if (nextButton) nextButton.focus();
  });

  document.addEventListener('keydown', function (ev) {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'a') {
      ev.preventDefault();
      selectAll();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      clearSelection();
    }
  });

  window.addEventListener('message', function (ev) {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'update') {
      items = Array.isArray(msg.items) ? msg.items : [];
      const ids = new Set(items.map(function (item) { return item.id; }));
      for (const id of Array.from(selected)) {
        if (!ids.has(id)) selected.delete(id);
      }
      if (anchor !== null && !ids.has(anchor)) anchor = null;
      render();
    } else if (msg.type === 'connection') {
      updateConnection(msg.status);
    } else if (msg.type === 'target') {
      updateTarget(msg.target);
    } else if (msg.type === 'status' && typeof msg.text === 'string') {
      showStatus(msg.text);
    }
  });

  renderAgents();
  render();
  vscode.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
}

function pushUpdate(view: vscode.WebviewView, store: HistoryStore): void {
  void view.webview.postMessage({ type: 'update', items: store.getItems() });
}

const CONNECTION_POLL_MS = 3000;
export const HISTORY_VIEW_ID = 'vscodeAgentBridge.history';

type SessionSubscription = { dispose(): void } | (() => void);

export class HistoryViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly activeViews = new Set<() => void>();

  constructor(
    private readonly store: HistoryStore,
    private readonly getConnectionStatus: () => ConnectionStatus | Promise<ConnectionStatus>,
    private readonly getAgentTarget: () => AgentTarget,
    private readonly setAgentTarget: (target: AgentTarget) => Promise<void>,
    private readonly onDidChangeSessions?: (listener: () => void) => SessionSubscription
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = { enableScripts: true };
    view.webview.html = buildHtml(view.webview);

    let disposed = false;
    const pushConnection = (): void => {
      Promise.resolve()
        .then(() => this.getConnectionStatus())
        .then(
          (status) => {
            if (!disposed) void view.webview.postMessage({ type: 'connection', status });
          },
          () => {
            if (!disposed) {
              void view.webview.postMessage({ type: 'connection', status: EMPTY_CONNECTION_STATUS });
            }
          }
        );
    };
    const pushTarget = (): void => {
      if (!disposed) {
        void view.webview.postMessage({ type: 'target', target: this.getAgentTarget() });
      }
    };
    const pollTimer = setInterval(pushConnection, CONNECTION_POLL_MS);
    pollTimer.unref?.();

    const subscriptions: vscode.Disposable[] = [];
    const cleanup = (): void => {
      if (disposed) return;
      disposed = true;
      clearInterval(pollTimer);
      for (const subscription of subscriptions) subscription.dispose();
      this.activeViews.delete(cleanup);
    };
    this.activeViews.add(cleanup);

    subscriptions.push({ dispose: () => clearInterval(pollTimer) });
    subscriptions.push(this.store.onDidChange(() => pushUpdate(view, this.store)));
    subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('vscodeAgentBridge.agentTarget')) pushTarget();
    }));
    if (this.onDidChangeSessions) {
      const sub = this.onDidChangeSessions(() => pushConnection());
      if (typeof sub === 'function') {
        subscriptions.push({ dispose: sub });
      } else if (sub && typeof sub.dispose === 'function') {
        subscriptions.push(sub);
      }
    }
    subscriptions.push(view.webview.onDidReceiveMessage((message: unknown) => {
      if (typeof message !== 'object' || message === null) return;
      const msg = message as Record<string, unknown>;
      if (msg.type === 'ready') {
        pushUpdate(view, this.store);
        pushConnection();
        pushTarget();
        return;
      }
      if (msg.type === 'setTarget' && isAgentTarget(msg.target)) {
        void this.setAgentTarget(msg.target).then(
          () => pushTarget(),
          () => {
            pushTarget();
            void view.webview.postMessage({ type: 'status', text: 'Unable to save target selection' });
          }
        );
        return;
      }
      if (msg.type === 'copySelected' && Array.isArray(msg.ids)) {
        const ids = new Set(msg.ids.filter((id): id is string => typeof id === 'string'));
        const text = formatClipboardReferences(
          this.store.getItems().filter((item) => ids.has(item.id)).map((item) => item.reference)
        );
        if (text.length === 0) return;
        void vscode.env.clipboard.writeText(text).then(() => {
          void view.webview.postMessage({ type: 'status', text: `Copied ${ids.size} item(s)` });
        });
        return;
      }
      if (msg.type === 'deleteSelected' && Array.isArray(msg.ids)) {
        const ids = msg.ids.filter((id): id is string => typeof id === 'string');
        this.store.delete(ids);
        return;
      }
      if (msg.type === 'clearAll') {
        this.store.clear();
        return;
      }
      if (msg.type === 'reverse') {
        this.store.reverse();
        return;
      }
      if (
        msg.type === 'moveItem'
        && typeof msg.id === 'string'
        && typeof msg.targetId === 'string'
        && (msg.position === 'before' || msg.position === 'after')
      ) {
        this.store.move(msg.id, msg.targetId, msg.position);
      }
    }));

    pushConnection();
    pushTarget();
    view.onDidDispose(cleanup);
  }

  dispose(): void {
    for (const cleanup of Array.from(this.activeViews)) cleanup();
    this.activeViews.clear();
  }
}
