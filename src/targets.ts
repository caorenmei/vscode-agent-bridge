export type AgentTarget = 'opencode' | 'dsh' | 'none';

export const AGENT_TARGETS: readonly AgentTarget[] = ['opencode', 'dsh', 'none'];

export interface ReferenceRange {
  startLine: number;
  endLine: number;
}

export interface TargetConnectionStatus {
  connected: boolean;
  count: number;
}

export interface ConnectionStatus {
  opencode: TargetConnectionStatus;
  dsh: TargetConnectionStatus;
}

export interface DshReferenceParts {
  /** Complete serialized reference (mention plus line information). */
  text: string;
  /** Native file mention when DSH's grammar can represent the path. */
  mention?: string;
  /** Short display label for a native DSH file chip. */
  label?: string;
  /** Plain text appended after the chip, without its leading separator. */
  lineText: string;
}

export const EMPTY_CONNECTION_STATUS: ConnectionStatus = {
  opencode: { connected: false, count: 0 },
  dsh: { connected: false, count: 0 }
};

export function isAgentTarget(value: unknown): value is AgentTarget {
  return value === 'opencode' || value === 'dsh' || value === 'none';
}

export function parseAgentTarget(value: unknown): AgentTarget {
  return isAgentTarget(value) ? value : 'opencode';
}

/** Clicking an already-selected radio clears the selection. */
export function targetAfterClick(current: AgentTarget, clicked: 'opencode' | 'dsh'): AgentTarget {
  return current === clicked ? 'none' : clicked;
}

export function toPosix(value: string): string {
  return value.replace(/\\/g, '/');
}

export function normalizePath(value: string): string {
  if (value.length === 0) return '';
  let normalized = toPosix(value).toLowerCase();
  while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized;
}

/** Strict segment-boundary check: `/foo/bar` is not inside `/foo/bar2`. */
export function matchesDirectory(filePath: string, directory: string): boolean {
  const file = normalizePath(filePath);
  const dir = normalizePath(directory);
  if (file.length === 0 || dir.length === 0) return false;
  return file === dir || file.startsWith(dir + '/');
}

function rangeSuffix(range: ReferenceRange | undefined): string {
  if (!range) return '';
  if (range.startLine === range.endLine) return `#L${range.startLine}`;
  return `#L${range.startLine}-${range.endLine}`;
}

/** The reference format already used by the opencode integration. */
export function formatOpencodeReference(relativePath: string, range?: ReferenceRange): string {
  return `@${toPosix(relativePath)}${rangeSuffix(range)}`;
}

/** Join standard references for the clipboard, keeping the existing trailing space. */
export function formatClipboardReferences(references: readonly string[]): string {
  return references.map((reference) => `${reference} `).join('');
}

function dshLineText(range: ReferenceRange | undefined): string {
  if (!range) return '';
  if (range.startLine === range.endLine) return `(line ${range.startLine})`;
  return `(lines ${range.startLine}-${range.endLine})`;
}

function dshNativePath(absolutePath: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(absolutePath)) {
    const normalized = absolutePath.replace(/\//g, '\\');
    return normalized.charAt(0).toUpperCase() + normalized.slice(1);
  }
  return absolutePath;
}

function fileNameOf(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '');
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1);
}

/**
 * DSH's native file reference has no line component. Its chip gets a short
 * basename label, while the reference keeps the full Windows mention and the
 * selected line text is appended separately after the chip.
 */
export function buildDshReference(
  absolutePath: string,
  relativePath: string,
  range?: ReferenceRange
): DshReferenceParts {
  const lineText = dshLineText(range);
  const suffix = lineText ? ` ${lineText}` : '';
  const nativePath = dshNativePath(absolutePath);
  if (/[\u0000-\u001f\u007f-\u009f"]/.test(nativePath)) {
    return {
      text: '`' + toPosix(relativePath).replace(/`/g, '\\`') + '`' + suffix,
      lineText
    };
  }
  const mention = /\s/.test(nativePath) ? `@"${nativePath}"` : `@${nativePath}`;
  return {
    text: mention + suffix,
    mention,
    label: fileNameOf(nativePath),
    lineText
  };
}

export function formatDshReference(
  absolutePath: string,
  relativePath: string,
  range?: ReferenceRange
): string {
  return buildDshReference(absolutePath, relativePath, range).text;
}
