// Pure Node implementation of the VS Code Agent Bridge protocol (protocolVersion 1).
// MUST NOT import `vscode`: compiled CommonJS is required directly by connectors,
// tests and plain Node smoke scripts via `require('<repo>/out/server.js')`.

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildDshReference,
  formatOpencodeReference,
  matchesDirectory,
  normalizePath,
  type ReferenceRange
} from './targets';

export const PROTOCOL_VERSION = 1;
export const PROTOCOL_SPEC_URL = 'https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md';

const MAX_BODY_BYTES = 65536;
const DESCRIPTOR_FILE_PATTERN = /^\d+\.json$/;
const REASON_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RPC_METHODS = new Set(['getCurrentSelection', 'getOpenEditors', 'getWorkspaceFolders']);

/** §9.4 whitelist of reasons that guarantee nothing was written to any input. */
const NON_AMBIGUOUS_REASONS = new Set([
  'busy',
  'no-input',
  'composer-not-found',
  'stale-session',
  'draft-changed',
  'no-native-input',
  'native-error',
  'no-subscriber',
  'expired',
  'refused',
  'unavailable'
]);

export interface BridgeServerOptions {
  port?: number;
  discoveryDir?: string;
  token?: string;
  deliveryTimeoutMs?: number;
  candidateAckTimeoutMs?: number;
  heartbeatMs?: number;
  getWorkspaceFolders: () => string[];
  getRpcResult: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  extensionVersion?: string;
  ideName?: string;
  pid?: number;
  logger?: (message: string) => void;
}

export interface ConnectionStatus {
  opencode: { connected: boolean; count: number };
  dsh: { connected: boolean; count: number };
}

export interface SendReferenceInput {
  agent: 'opencode' | 'dsh';
  filePath: string;
  relativePath: string;
  workspaceFolder: string;
  lineStart?: number;
  lineEnd?: number;
}

export interface SendReferenceResult {
  delivered: boolean;
  reason?: string;
  attempts: number;
}

export function defaultDiscoveryDir(): string {
  return path.join(os.homedir(), '.vscode-agent-bridge', 'ide');
}

export function resolveDiscoveryDir(explicit?: string): string {
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return path.resolve(explicit);
  }
  const fromEnv = process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
  return defaultDiscoveryDir();
}

export function defaultAmbiguous(reason: string): boolean {
  return !NON_AMBIGUOUS_REASONS.has(reason);
}

export function pidAlive(pid: number): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return isErrnoException(err) && err.code === 'EPERM';
  }
}

type BridgeAgent = 'opencode' | 'dsh';
type WorkspacePolicy = 'strict' | 'any';

interface Session {
  sessionId: string;
  instanceId: string;
  agent: BridgeAgent;
  pid: number;
  label: string;
  workspaceRoots: string[];
  workspacePolicy: WorkspacePolicy;
  capabilities: Set<string>;
  res: http.ServerResponse;
  req: http.IncomingMessage;
  connectedAt: number;
  closed: boolean;
  heartbeatTimer?: NodeJS.Timeout;
  cleanupListeners?: () => void;
}

interface DeliveryOutcome {
  ok: boolean;
  reason?: string;
  ambiguous?: boolean;
}

interface PendingEntry {
  deliveryId: string;
  requestId: string;
  sessionId: string;
  settled: boolean;
  timer?: NodeJS.Timeout;
  resolve: (outcome: DeliveryOutcome) => void;
}

interface ConnectBody {
  agent: BridgeAgent;
  instanceId: string;
  pid: number;
  workspaceRoots: string[];
  workspacePolicy: WorkspacePolicy;
  capabilities: string[];
  label: string;
}

type JsonBodyResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

export class BridgeServer {
  private readonly options: BridgeServerOptions;
  private readonly configuredPort: number;
  private readonly token: string;
  private readonly deliveryTimeoutMs: number;
  private readonly candidateAckTimeoutMs: number;
  private readonly heartbeatMs: number;
  private readonly extensionVersion: string;
  private readonly ideName: string;
  private readonly pid: number;
  private readonly discoveryDir: string;

  private server: http.Server | undefined;
  private actualPort = 0;
  private startedAt = Date.now();
  private disposed = false;
  private started = false;
  private startPromise: Promise<void> | undefined;
  private disposePromise: Promise<void> | undefined;
  private exitHandler: (() => void) | undefined;

  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<string, PendingEntry>();
  private readonly sessionListeners = new Set<() => void>();

  constructor(options: BridgeServerOptions) {
    this.options = options;
    this.configuredPort = validPort(options.port) ? options.port : 0;
    this.token = typeof options.token === 'string' && options.token.length > 0
      ? options.token
      : crypto.randomBytes(32).toString('hex');
    this.deliveryTimeoutMs = positiveFinite(options.deliveryTimeoutMs, 4000);
    this.candidateAckTimeoutMs = positiveFinite(options.candidateAckTimeoutMs, 2000);
    this.heartbeatMs = positiveFinite(options.heartbeatMs, 15000);
    this.extensionVersion = typeof options.extensionVersion === 'string' && options.extensionVersion.length > 0
      ? options.extensionVersion
      : '0.1.0';
    this.ideName = typeof options.ideName === 'string' && options.ideName.length > 0
      ? options.ideName
      : 'VS Code';
    this.pid = typeof options.pid === 'number' && Number.isInteger(options.pid) && options.pid > 0
      ? options.pid
      : process.pid;
    this.discoveryDir = resolveDiscoveryDir(options.discoveryDir);
  }

  start(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error('BridgeServer has been disposed'));
    }
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal();
    return this.startPromise;
  }

  private async startInternal(): Promise<void> {
    const tryListen = (port: number): Promise<http.Server> => {
      return new Promise<http.Server>((resolve, reject) => {
        const srv = http.createServer((req, res) => {
          this.handleRequest(req, res).catch((err: unknown) => {
            this.handleUnexpectedError(res, err);
          });
        });
        srv.timeout = 0;
        srv.requestTimeout = 0;

        const onListenError = (err: Error): void => {
          try { srv.close(); } catch { /* ignore */ }
          reject(err);
        };
        srv.once('error', onListenError);
        srv.listen(port, '127.0.0.1', () => {
          srv.removeListener('error', onListenError);
          srv.on('error', (err: Error) => {
            this.log(`HTTP server error: ${err.message}`);
          });
          resolve(srv);
        });
      });
    };

    let srv: http.Server;
    try {
      srv = await tryListen(this.configuredPort);
    } catch (err) {
      if (isErrnoException(err) && err.code === 'EADDRINUSE' && this.configuredPort !== 0 && !this.disposed) {
        this.log(`Preferred port ${this.configuredPort} is already in use on 127.0.0.1; falling back to an ephemeral port.`);
        srv = await tryListen(0);
      } else {
        throw err;
      }
    }

    if (this.disposed) {
      try { srv.close(); } catch { /* ignore */ }
      srv.closeAllConnections?.();
      throw new Error('BridgeServer was disposed during startup');
    }

    this.server = srv;
    const address = srv.address();
    this.actualPort = address && typeof address === 'object' ? address.port : 0;
    this.startedAt = Date.now();
    this.started = true;

    try {
      this.writeDescriptor();
    } catch (err) {
      this.log(`Failed to write discovery descriptor: ${errorMessage(err)}`);
      try { srv.close(); } catch { /* ignore */ }
      srv.closeAllConnections?.();
      this.server = undefined;
      this.actualPort = 0;
      this.started = false;
      throw err;
    }

    this.sweepStaleDescriptors();

    this.exitHandler = () => {
      this.safeDeleteOwnDescriptor();
    };
    process.on('exit', this.exitHandler);

    this.log(`Bridge listening on ${this.getOrigin()} (discovery: ${this.getDescriptorPath()})`);
  }

  getPort(): number {
    return this.actualPort;
  }

  getOrigin(): string {
    return `http://127.0.0.1:${this.actualPort}`;
  }

  getToken(): string {
    return this.token;
  }

  getDiscoveryDir(): string {
    return this.discoveryDir;
  }

  getDescriptorPath(): string {
    return path.join(this.discoveryDir, `${this.pid}.json`);
  }

  updateWorkspaceFolders(): void {
    if (this.disposed || !this.started || !this.server) return;
    try {
      this.writeDescriptor();
    } catch (err) {
      this.log(`Failed to update discovery descriptor: ${errorMessage(err)}`);
    }
  }

  getConnectionStatus(): ConnectionStatus {
    let opencode = 0;
    let dsh = 0;
    for (const session of this.sessions.values()) {
      if (session.closed || !session.capabilities.has('insert')) continue;
      if (session.agent === 'opencode') opencode += 1;
      else if (session.agent === 'dsh') dsh += 1;
    }
    return {
      opencode: { connected: opencode > 0, count: opencode },
      dsh: { connected: dsh > 0, count: dsh }
    };
  }

  onDidChangeSessions(listener: () => void): () => void {
    this.sessionListeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.sessionListeners.delete(listener);
    };
  }

  async sendReference(input: SendReferenceInput): Promise<SendReferenceResult> {
    if (this.disposed) {
      return { delivered: false, reason: 'disposed', attempts: 0 };
    }
    const target = input.agent;
    const range = toReferenceRange(input);
    const opencodeText = formatOpencodeReference(input.relativePath, range);
    const dsh = buildDshReference(input.filePath, input.relativePath, range);
    const requestId = crypto.randomUUID();
    const expiresAt = Date.now() + this.deliveryTimeoutMs;

    const candidates = this.selectCandidates(target, input.filePath);
    if (candidates.length === 0) {
      return { delivered: false, reason: 'no-candidates', attempts: 0 };
    }

    let attempts = 0;
    let lastReason: string | undefined;

    for (const candidate of candidates) {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) break;
      attempts += 1;

      const deliveryId = crypto.randomUUID();
      const payload: Record<string, unknown> = {
        requestId,
        deliveryId,
        expiresAt,
        filePath: input.filePath,
        relativePath: input.relativePath,
        workspaceFolder: input.workspaceFolder
      };
      if (range) {
        payload.lineStart = range.startLine;
        payload.lineEnd = range.endLine;
      }
      payload.opencodeText = opencodeText;
      payload.text = dsh.text;
      if (dsh.mention !== undefined && dsh.label !== undefined) {
        payload.nativeReference = {
          mention: dsh.mention,
          label: dsh.label,
          lineText: dsh.lineText
        };
      }

      let resolveEntry!: (outcome: DeliveryOutcome) => void;
      const outcomePromise = new Promise<DeliveryOutcome>((resolve) => {
        resolveEntry = resolve;
      });
      const entry: PendingEntry = {
        deliveryId,
        requestId,
        sessionId: candidate.sessionId,
        settled: false,
        resolve: resolveEntry
      };
      const attemptTimeout = Math.max(1, Math.floor(Math.min(remaining, this.candidateAckTimeoutMs)));
      entry.timer = setTimeout(() => {
        this.settlePending(entry, { ok: false, reason: 'timeout', ambiguous: true });
      }, attemptTimeout);
      entry.timer.unref?.();
      this.pending.set(deliveryId, entry);

      if (candidate.closed || !this.writeSseEvent(candidate, 'insert', payload)) {
        this.settlePending(entry, { ok: false, reason: 'connection-lost', ambiguous: true });
        this.closeSession(candidate);
      }

      const outcome = await outcomePromise;
      if (outcome.ok) {
        return { delivered: true, attempts };
      }
      const reason = outcome.reason ?? 'timeout';
      if (outcome.ambiguous !== false) {
        return { delivered: false, reason, attempts };
      }
      lastReason = reason;
    }

    return { delivered: false, reason: lastReason || 'timeout', attempts };
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = this.disposeInternal();
    return this.disposePromise;
  }

  private async disposeInternal(): Promise<void> {
    if (this.exitHandler) {
      process.removeListener('exit', this.exitHandler);
      this.exitHandler = undefined;
    }

    // Spec §8.4 step 2: settle all outstanding deliveries with reason "disposed" first.
    for (const entry of Array.from(this.pending.values())) {
      this.settlePending(entry, { ok: false, reason: 'disposed', ambiguous: true });
    }
    this.pending.clear();

    // Spec §8.4 step 3: close all SSE sessions and streams.
    for (const session of Array.from(this.sessions.values())) {
      this.closeSession(session, false);
    }
    this.sessions.clear();
    this.emitSessionsChanged();

    const srv = this.server;
    this.server = undefined;
    if (srv) {
      await new Promise<void>((resolve) => {
        let finished = false;
        const done = (): void => {
          if (finished) return;
          finished = true;
          clearTimeout(fallbackTimer);
          resolve();
        };
        const fallbackTimer = setTimeout(done, 1000);
        fallbackTimer.unref?.();
        try {
          srv.close(() => done());
          srv.closeIdleConnections?.();
          // SSE responses were ended above; release any remaining sockets immediately.
          srv.closeAllConnections?.();
        } catch {
          done();
        }
      });
    }

    // Spec §8.4 step 5: token-checked safe delete of our own descriptor.
    this.safeDeleteOwnDescriptor();
    this.log(`Bridge server disposed (origin ${this.getOrigin()})`);
  }

  // ---------------------------------------------------------------------------
  // Discovery file handling (spec §4)
  // ---------------------------------------------------------------------------

  private currentWorkspaceFolders(): string[] {
    try {
      const folders = this.options.getWorkspaceFolders();
      if (!Array.isArray(folders)) return [];
      return folders.filter((folder): folder is string => typeof folder === 'string' && folder.length > 0);
    } catch (err) {
      this.log(`getWorkspaceFolders failed: ${errorMessage(err)}`);
      return [];
    }
  }

  private writeDescriptor(): void {
    fs.mkdirSync(this.discoveryDir, { recursive: true, mode: 0o700 });
    const descriptor = {
      app: 'vscode-agent-bridge',
      protocolVersion: PROTOCOL_VERSION,
      pid: this.pid,
      port: this.actualPort,
      origin: this.getOrigin(),
      token: this.token,
      workspaceFolders: this.currentWorkspaceFolders(),
      ideName: this.ideName,
      extensionVersion: this.extensionVersion,
      startedAt: this.startedAt
    };
    const descriptorPath = this.getDescriptorPath();
    const tmpPath = `${descriptorPath}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(descriptor, null, 2), { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(tmpPath, 0o600); } catch { /* Windows ACLs are handled by the OS */ }
      fs.renameSync(tmpPath, descriptorPath);
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch { /* best-effort temp cleanup */ }
      throw err;
    }
  }

  private safeDeleteOwnDescriptor(): void {
    const descriptorPath = this.getDescriptorPath();
    let raw: string;
    try {
      raw = fs.readFileSync(descriptorPath, 'utf8');
    } catch {
      return; // ENOENT or unreadable -> nothing to remove.
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.token !== this.token) return;
      fs.unlinkSync(descriptorPath);
    } catch {
      // Only unlink when token matches; ignore ENOENT races.
    }
  }

  private sweepStaleDescriptors(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.discoveryDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!DESCRIPTOR_FILE_PATTERN.test(name)) continue;
      const filePid = Number(name.slice(0, -'.json'.length));
      if (!Number.isInteger(filePid) || filePid <= 0) continue;
      if (filePid === this.pid || filePid === process.pid) continue;
      const fullPath = path.join(this.discoveryDir, name);
      try {
        const stat = fs.lstatSync(fullPath);
        if (!stat.isFile()) continue;
        const parsed: unknown = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        if (!isRecord(parsed) || parsed.app !== 'vscode-agent-bridge') continue;
        if (pidAlive(filePid)) continue;
        if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          if (parsed.pid === this.pid || parsed.pid === process.pid || pidAlive(parsed.pid)) continue;
        }
        fs.unlinkSync(fullPath);
      } catch {
        // Ignore unreadable/locked entries or races with other processes.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // HTTP routing, security checks and endpoints (spec §5, §6, §7)
  // ---------------------------------------------------------------------------

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // 1. Host header (anti DNS-rebinding), case-insensitive strict match.
    const host = singleHeader(req.headers.host);
    const expectedHost = `127.0.0.1:${this.actualPort}`;
    if (typeof host !== 'string' || host.toLowerCase() !== expectedHost.toLowerCase()) {
      this.sendJson(res, 403, { ok: false, reason: 'forbidden-host' });
      return;
    }

    // 2. Browser cross-origin markers.
    if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
      this.sendJson(res, 403, { ok: false, reason: 'forbidden-origin' });
      return;
    }

    // 3. Path prefix /v1/.
    let pathname: string;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      this.sendJson(res, 404, { ok: false, reason: 'unknown-route' });
      return;
    }
    if (!pathname.startsWith('/v1/')) {
      this.sendJson(res, 404, { ok: false, reason: 'unknown-route' });
      return;
    }

    // 4. Bearer token with constant-time comparison.
    const authorization = singleHeader(req.headers.authorization);
    if (!this.verifyBearer(authorization)) {
      this.sendJson(res, 401, { ok: false, reason: 'unauthorized' });
      return;
    }

    // 5. Route and method dispatch.
    const method = req.method || '';
    switch (pathname) {
      case '/v1/health':
        if (method !== 'GET') {
          this.sendMethodNotAllowed(res, 'GET');
          return;
        }
        this.handleHealth(res);
        return;
      case '/v1/connect':
        if (method !== 'POST') {
          this.sendMethodNotAllowed(res, 'POST');
          return;
        }
        await this.handleConnect(req, res);
        return;
      case '/v1/ack':
        if (method !== 'POST') {
          this.sendMethodNotAllowed(res, 'POST');
          return;
        }
        await this.handleAck(req, res);
        return;
      case '/v1/disconnect':
        if (method !== 'POST') {
          this.sendMethodNotAllowed(res, 'POST');
          return;
        }
        await this.handleDisconnect(req, res);
        return;
      case '/v1/rpc':
        if (method !== 'POST') {
          this.sendMethodNotAllowed(res, 'POST');
          return;
        }
        await this.handleRpc(req, res);
        return;
      default:
        this.sendJson(res, 404, { ok: false, reason: 'unknown-route' });
    }
  }

  private verifyBearer(authorization: string | undefined): boolean {
    if (typeof authorization !== 'string') return false;
    const expected = Buffer.from(`Bearer ${this.token}`, 'utf8');
    const actual = Buffer.from(authorization, 'utf8');
    if (actual.length !== expected.length) return false;
    try {
      return crypto.timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    body: unknown,
    extraHeaders?: Record<string, string>
  ): void {
    if (res.writableEnded || res.destroyed) return;
    const payload = JSON.stringify(body);
    try {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(payload, 'utf8'),
        ...extraHeaders
      });
      res.end(payload);
    } catch {
      try { res.destroy(); } catch { /* ignore */ }
    }
  }

  private sendMethodNotAllowed(res: http.ServerResponse, allow: string): void {
    this.sendJson(res, 405, { ok: false, reason: 'method-not-allowed' }, { allow });
  }

  private handleUnexpectedError(res: http.ServerResponse, err: unknown): void {
    this.log(`Unhandled request error: ${errorMessage(err)}`);
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      this.sendJson(res, 500, { ok: false, reason: 'internal-error' });
    } else if (!res.writableEnded) {
      try { res.end(); } catch { /* ignore */ }
    }
  }

  private readJsonBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<JsonBodyResult> {
    return new Promise<JsonBodyResult>((resolve) => {
      const contentLength = Number(singleHeader(req.headers['content-length']));
      if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
        this.rejectBodyTooLarge(req, res);
        resolve({ ok: false });
        return;
      }

      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;

      const cleanup = (): void => {
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        req.removeListener('error', onError);
        req.removeListener('aborted', onAborted);
      };
      const finishInvalid = (): void => {
        this.sendJson(res, 400, { ok: false, reason: 'invalid-body' });
        resolve({ ok: false });
      };
      const onData = (chunk: Buffer | string): void => {
        if (done) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > MAX_BODY_BYTES) {
          done = true;
          cleanup();
          req.pause();
          this.rejectBodyTooLarge(req, res);
          resolve({ ok: false });
          return;
        }
        chunks.push(buf);
      };
      const onEnd = (): void => {
        if (done) return;
        done = true;
        cleanup();
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          finishInvalid();
          return;
        }
        if (!isRecord(parsed)) {
          finishInvalid();
          return;
        }
        resolve({ ok: true, body: parsed });
      };
      const onError = (): void => {
        if (done) return;
        done = true;
        cleanup();
        finishInvalid();
      };
      const onAborted = (): void => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ ok: false });
      };

      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
      req.on('aborted', onAborted);
    });
  }

  private rejectBodyTooLarge(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (res.writableEnded || res.destroyed) return;
    const payload = JSON.stringify({ ok: false, reason: 'body-too-large' });
    try {
      res.shouldKeepAlive = false;
      res.writeHead(413, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(payload, 'utf8'),
        'connection': 'close'
      });
      res.end(payload, () => {
        // Response bytes are flushed: now close the connection so unread request
        // bytes cannot hang the socket or trigger HTTP parser errors on leftovers.
        try { req.socket.end(); } catch { /* ignore */ }
        const hardClose = setTimeout(() => {
          if (!req.socket.destroyed) req.socket.destroy();
        }, 500);
        hardClose.unref?.();
      });
    } catch {
      try { req.socket.destroy(); } catch { /* ignore */ }
    }
  }

  private handleHealth(res: http.ServerResponse): void {
    this.sendJson(res, 200, {
      ok: true,
      app: 'vscode-agent-bridge',
      protocolVersion: PROTOCOL_VERSION,
      pid: this.pid,
      startedAt: this.startedAt,
      workspaceFolders: this.currentWorkspaceFolders(),
      agents: this.getConnectionStatus()
    });
  }

  private async handleConnect(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.disposed) {
      this.sendJson(res, 503, { ok: false, reason: 'server-disposed' }, { connection: 'close' });
      return;
    }

    const bodyResult = await this.readJsonBody(req, res);
    if (!bodyResult.ok) return;
    const body = bodyResult.body;

    if (!Number.isInteger(body.protocolVersion)) {
      this.sendJson(res, 400, { ok: false, reason: 'invalid-connect' });
      return;
    }
    if (body.protocolVersion !== PROTOCOL_VERSION) {
      this.sendJson(res, 426, {
        ok: false,
        reason: 'unsupported-protocol-version',
        supported: [PROTOCOL_VERSION]
      });
      return;
    }

    const parsed = parseConnectFields(body);
    if (!parsed) {
      this.sendJson(res, 400, { ok: false, reason: 'invalid-connect' });
      return;
    }

    const session: Session = {
      sessionId: crypto.randomUUID(),
      instanceId: parsed.instanceId,
      agent: parsed.agent,
      pid: parsed.pid,
      label: parsed.label,
      workspaceRoots: parsed.workspaceRoots,
      workspacePolicy: parsed.workspacePolicy,
      capabilities: new Set(parsed.capabilities),
      res,
      req,
      connectedAt: Date.now(),
      closed: false
    };

    // Supersede previous sessions from the same connector instance (agent + instanceId).
    // Close old sessions without emitting intermediate states, then register and emit once.
    for (const existing of Array.from(this.sessions.values())) {
      if (existing.agent === session.agent && existing.instanceId === session.instanceId) {
        this.closeSession(existing, false);
      }
    }

    try {
      req.socket.setTimeout(0);
      req.socket.setNoDelay?.(true);
    } catch { /* ignore socket option failures */ }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no'
    });
    res.flushHeaders();

    this.sessions.set(session.sessionId, session);
    this.attachSessionLifecycle(session);

    session.heartbeatTimer = setInterval(() => {
      if (session.closed || res.writableEnded || res.destroyed) return;
      try {
        const ok = res.write(': ping\n\n');
        if (!ok && (res.writableEnded || res.destroyed)) this.closeSession(session);
      } catch {
        this.closeSession(session);
      }
    }, this.heartbeatMs);
    session.heartbeatTimer.unref?.();

    let initialWriteOk = true;
    try {
      res.write('retry: 1000\n\n');
      res.write(`event: ready\ndata: ${JSON.stringify({
        sessionId: session.sessionId,
        protocolVersion: PROTOCOL_VERSION,
        heartbeatMs: this.heartbeatMs
      })}\n\n`);
    } catch {
      initialWriteOk = false;
    }

    if (!initialWriteOk || res.writableEnded || res.destroyed || this.disposed) {
      this.closeSession(session, false);
      this.emitSessionsChanged();
      return;
    }

    this.log(`Session connected: agent=${session.agent} session=${session.sessionId.slice(0, 8)} policy=${session.workspacePolicy}`);
    this.emitSessionsChanged();
  }

  private attachSessionLifecycle(session: Session): void {
    const { req, res } = session;
    const onDisconnect = (): void => {
      this.closeSession(session);
    };
    const onReqClose = (): void => {
      // IncomingMessage emits 'close' after normal body consumption (autoDestroy).
      // Only treat it as a disconnect when the underlying TCP socket is gone.
      if (req.socket.destroyed || req.aborted) onDisconnect();
    };
    res.on('close', onDisconnect);
    res.on('error', onDisconnect);
    res.on('finish', onDisconnect);
    req.on('aborted', onDisconnect);
    req.on('close', onReqClose);
    req.socket.on('close', onDisconnect);

    session.cleanupListeners = (): void => {
      res.removeListener('close', onDisconnect);
      res.removeListener('error', onDisconnect);
      res.removeListener('finish', onDisconnect);
      req.removeListener('aborted', onDisconnect);
      req.removeListener('close', onReqClose);
      req.socket.removeListener('close', onDisconnect);
    };
  }

  private closeSession(session: Session, notify = true): void {
    if (session.closed) return;
    session.closed = true;
    if (this.sessions.get(session.sessionId) === session) {
      this.sessions.delete(session.sessionId);
    }
    if (session.heartbeatTimer) {
      clearInterval(session.heartbeatTimer);
      session.heartbeatTimer = undefined;
    }
    if (session.cleanupListeners) {
      session.cleanupListeners();
      session.cleanupListeners = undefined;
    }

    for (const entry of Array.from(this.pending.values())) {
      if (entry.sessionId === session.sessionId) {
        this.settlePending(entry, { ok: false, reason: 'connection-lost', ambiguous: true });
      }
    }

    const res = session.res;
    if (!res.writableEnded && !res.destroyed) {
      try { res.end(); } catch { try { res.destroy(); } catch { /* ignore */ } }
    }

    this.log(`Session closed: agent=${session.agent} session=${session.sessionId.slice(0, 8)}`);
    if (notify) this.emitSessionsChanged();
  }

  private writeSseEvent(session: Session, eventName: string, data: unknown): boolean {
    if (session.closed || session.res.writableEnded || session.res.destroyed) return false;
    try {
      session.res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      return !(session.res.writableEnded || session.res.destroyed);
    } catch {
      return false;
    }
  }

  private async handleAck(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const bodyResult = await this.readJsonBody(req, res);
    if (!bodyResult.ok) return;
    const body = bodyResult.body;

    if (
      typeof body.deliveryId !== 'string'
      || body.deliveryId.length < 1
      || body.deliveryId.length > 200
      || typeof body.requestId !== 'string'
      || body.requestId.length < 1
      || body.requestId.length > 200
      || typeof body.ok !== 'boolean'
    ) {
      this.sendJson(res, 400, { ok: false, reason: 'invalid-ack' });
      return;
    }
    if (body.reason !== undefined && (typeof body.reason !== 'string' || !REASON_PATTERN.test(body.reason))) {
      this.sendJson(res, 400, { ok: false, reason: 'invalid-ack' });
      return;
    }
    if (body.ambiguous !== undefined && typeof body.ambiguous !== 'boolean') {
      this.sendJson(res, 400, { ok: false, reason: 'invalid-ack' });
      return;
    }

    const entry = this.pending.get(body.deliveryId);
    if (!entry || entry.settled || entry.requestId !== body.requestId) {
      this.sendJson(res, 404, { ok: false, reason: 'unknown-delivery' });
      return;
    }

    let outcome: DeliveryOutcome;
    if (body.ok) {
      outcome = { ok: true };
    } else {
      const reason = typeof body.reason === 'string' ? body.reason : 'refused';
      const ambiguous = typeof body.ambiguous === 'boolean' ? body.ambiguous : defaultAmbiguous(reason);
      outcome = { ok: false, reason, ambiguous };
    }

    this.settlePending(entry, outcome);
    this.sendJson(res, 200, { ok: true });
  }

  private settlePending(entry: PendingEntry, outcome: DeliveryOutcome): boolean {
    if (entry.settled) return false;
    entry.settled = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (this.pending.get(entry.deliveryId) === entry) {
      this.pending.delete(entry.deliveryId);
    }
    entry.resolve(outcome);
    return true;
  }

  private async handleDisconnect(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const bodyResult = await this.readJsonBody(req, res);
    if (!bodyResult.ok) return;
    const sessionId = bodyResult.body.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > 200) {
      this.sendJson(res, 400, { ok: false, reason: 'invalid-body' });
      return;
    }
    const session = this.sessions.get(sessionId);
    if (session) this.closeSession(session);
    this.sendJson(res, 200, { ok: true });
  }

  private async handleRpc(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const bodyResult = await this.readJsonBody(req, res);
    if (!bodyResult.ok) return;
    const body = bodyResult.body;

    if (typeof body.method !== 'string' || body.method.length === 0) {
      this.sendJson(res, 400, { ok: false, reason: 'method-required' });
      return;
    }

    let params: Record<string, unknown> = {};
    if (body.params !== undefined) {
      if (!isRecord(body.params)) {
        this.sendJson(res, 400, { ok: false, reason: 'invalid-params' });
        return;
      }
      params = body.params;
    }

    if (!RPC_METHODS.has(body.method)) {
      this.sendJson(res, 404, { ok: false, reason: 'unknown-method' });
      return;
    }

    try {
      const result = await Promise.resolve(this.options.getRpcResult(body.method, params));
      this.sendJson(res, 200, { ok: true, result: result === undefined ? null : result });
    } catch (err) {
      this.log(`RPC handler failed for ${body.method}: ${errorMessage(err)}`);
      this.sendJson(res, 500, { ok: false, reason: 'internal-error' });
    }
  }

  // ---------------------------------------------------------------------------
  // Candidate selection (spec §9.1)
  // ---------------------------------------------------------------------------

  private selectCandidates(target: BridgeAgent, filePath: string): Session[] {
    const scored: Array<{ session: Session; score: number }> = [];
    for (const session of this.sessions.values()) {
      if (session.closed || session.res.writableEnded || session.res.destroyed) continue;
      if (session.agent !== target) continue;
      if (!session.capabilities.has('insert')) continue;
      let score = 0;
      let matchedRoot = false;
      for (const root of session.workspaceRoots) {
        if (matchesDirectory(filePath, root)) {
          matchedRoot = true;
          const len = normalizePath(root).length;
          if (len > score) score = len;
        }
      }
      if (session.workspacePolicy === 'strict' && !matchedRoot) {
        continue;
      }
      scored.push({ session, score });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.session.connectedAt !== a.session.connectedAt) return b.session.connectedAt - a.session.connectedAt;
      if (a.session.sessionId < b.session.sessionId) return -1;
      if (a.session.sessionId > b.session.sessionId) return 1;
      return 0;
    });
    return scored.map((entry) => entry.session);
  }

  private emitSessionsChanged(): void {
    for (const listener of Array.from(this.sessionListeners)) {
      try {
        listener();
      } catch {
        // Isolate listener exceptions.
      }
    }
  }

  private log(message: string): void {
    if (typeof this.options.logger !== 'function') return;
    try {
      this.options.logger(message);
    } catch {
      // Never let a logging callback failure break the bridge.
    }
  }
}

function validPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 65535;
}

function positiveFinite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toReferenceRange(input: SendReferenceInput): ReferenceRange | undefined {
  if (typeof input.lineStart !== 'number' || typeof input.lineEnd !== 'number') return undefined;
  if (!Number.isFinite(input.lineStart) || !Number.isFinite(input.lineEnd)) return undefined;
  return { startLine: input.lineStart, endLine: input.lineEnd };
}

function parseConnectFields(body: Record<string, unknown>): ConnectBody | undefined {
  if (body.agent !== 'opencode' && body.agent !== 'dsh') return undefined;
  if (typeof body.instanceId !== 'string' || body.instanceId.length < 1 || body.instanceId.length > 200) {
    return undefined;
  }
  if (typeof body.pid !== 'number' || !Number.isInteger(body.pid) || body.pid <= 0) {
    return undefined;
  }
  if (!Array.isArray(body.workspaceRoots) || body.workspaceRoots.length > 32) return undefined;
  for (const root of body.workspaceRoots) {
    if (typeof root !== 'string' || root.length < 1 || root.length > 4096) return undefined;
  }

  let workspacePolicy: WorkspacePolicy = 'any';
  if (body.workspacePolicy !== undefined) {
    if (body.workspacePolicy !== 'strict' && body.workspacePolicy !== 'any') return undefined;
    workspacePolicy = body.workspacePolicy;
  }

  let capabilities: string[] = ['insert'];
  if (body.capabilities !== undefined) {
    if (!Array.isArray(body.capabilities) || body.capabilities.length > 32) return undefined;
    for (const cap of body.capabilities) {
      if (typeof cap !== 'string' || cap.length < 1 || cap.length > 100) return undefined;
    }
    capabilities = body.capabilities.slice();
  }

  let label = '';
  if (body.label !== undefined) {
    if (typeof body.label !== 'string' || body.label.length > 200) return undefined;
    label = body.label;
  }

  return {
    agent: body.agent,
    instanceId: body.instanceId,
    pid: body.pid,
    workspaceRoots: body.workspaceRoots.slice(),
    workspacePolicy,
    capabilities,
    label
  };
}
