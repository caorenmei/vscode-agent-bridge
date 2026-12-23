import * as crypto from 'node:crypto';
import * as vscode from 'vscode';

export interface HistoryItem {
  id: string;
  text: string;
  reference: string;
  createdAt: number;
}

interface StoredHistory {
  sessionId: string;
  items: HistoryItem[];
}

const STORAGE_KEY = 'vscodeAgentBridge.history';
export const MAX_ITEMS = 500;

function parseStoredHistory(raw: unknown): StoredHistory | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.sessionId !== 'string' || !Array.isArray(record.items)) return undefined;
  const items: HistoryItem[] = [];
  for (const entry of record.items) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== 'string' || typeof item.text !== 'string' || typeof item.reference !== 'string') continue;
    if (typeof item.createdAt !== 'number') continue;
    items.push({ id: item.id, text: item.text, reference: item.reference, createdAt: item.createdAt });
  }
  return { sessionId: record.sessionId, items };
}

export class HistoryStore implements vscode.Disposable {
  private items: HistoryItem[];
  private readonly listeners = new Set<() => void>();
  private readonly memento: vscode.Memento;

  constructor(context: vscode.ExtensionContext) {
    this.memento = context.globalState;
    const stored = parseStoredHistory(this.memento.get<unknown>(STORAGE_KEY));
    if (stored && stored.sessionId === vscode.env.sessionId) {
      this.items = stored.items.slice(0, MAX_ITEMS);
    } else {
      this.items = [];
      void this.persist();
    }
  }

  getItems(): readonly HistoryItem[] {
    return this.items;
  }

  add(reference: string, text: string): HistoryItem {
    const item: HistoryItem = {
      id: crypto.randomUUID(),
      text,
      reference,
      createdAt: Date.now()
    };
    this.items = [item, ...this.items].slice(0, MAX_ITEMS);
    void this.persist();
    this.emit();
    return item;
  }

  delete(ids: readonly string[]): boolean {
    const remove = new Set(ids);
    if (remove.size === 0) return false;
    const next = this.items.filter((item) => !remove.has(item.id));
    if (next.length === this.items.length) return false;
    this.items = next;
    void this.persist();
    this.emit();
    return true;
  }

  clear(): boolean {
    if (this.items.length === 0) return false;
    this.items = [];
    void this.persist();
    this.emit();
    return true;
  }

  reverse(): boolean {
    if (this.items.length < 2) return false;
    this.items = this.items.slice().reverse();
    void this.persist();
    this.emit();
    return true;
  }

  move(id: string, targetId: string, position: 'before' | 'after'): boolean {
    if (id === targetId) return false;
    const from = this.items.findIndex((item) => item.id === id);
    if (from < 0) return false;
    if (!this.items.some((item) => item.id === targetId)) return false;
    const next = this.items.slice();
    const [moved] = next.splice(from, 1);
    if (!moved) return false;
    const targetIndex = next.findIndex((item) => item.id === targetId);
    if (targetIndex < 0) return false;
    next.splice(position === 'after' ? targetIndex + 1 : targetIndex, 0, moved);
    this.items = next;
    void this.persist();
    this.emit();
    return true;
  }

  onDidChange(listener: () => void): vscode.Disposable {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  dispose(): void {
    this.listeners.clear();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private persist(): Thenable<void> {
    return this.memento.update(STORAGE_KEY, { sessionId: vscode.env.sessionId, items: this.items });
  }
}
