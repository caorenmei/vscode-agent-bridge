const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  BridgeServer,
  PROTOCOL_SPEC_URL,
  PROTOCOL_VERSION,
  defaultAmbiguous,
  defaultDiscoveryDir,
  pidAlive,
  resolveDiscoveryDir
} = require('../out/server.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-test-'));
}

async function startTestServer(t, options = {}) {
  const dir = options.discoveryDir || makeTempDir();
  const server = new BridgeServer({
    port: 0,
    discoveryDir: dir,
    ...options
  });
  await server.start();
  t.after(async () => {
    await server.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return server;
}

function callApi(server, options = {}) {
  const {
    method = 'GET',
    path: reqPath = '/v1/health',
    token = server.getToken(),
    body,
    rawBody,
    headers = {},
    host
  } = options;
  const payload = rawBody !== undefined ? Buffer.from(rawBody, 'utf8') : body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined;
  const finalHeaders = { ...headers };
  if (token !== null && finalHeaders.authorization === undefined) {
    finalHeaders.authorization = `Bearer ${token}`;
  }
  if (host !== undefined) finalHeaders.host = host;
  if (payload) {
    finalHeaders['content-length'] = payload.length;
    if (!('content-type' in finalHeaders)) finalHeaders['content-type'] = 'application/json';
  }

  return new Promise((resolve, reject) => {
    const url = new URL(server.getOrigin());
    const req = http.request({
      hostname: url.hostname,
      port: Number(url.port),
      method,
      path: reqPath,
      agent: false,
      headers: finalHeaders
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let parsed;
        try { parsed = JSON.parse(text); } catch { parsed = undefined; }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text,
          json: parsed,
          byteLength: buf.length
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('request timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

/** SSE parser following spec §7.1 (TextDecoder stream:true, tail line buffering). */
function createSseParser(onFrame) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName = '';
  let dataLines = [];
  return {
    pushBytes(chunk) {
      this.pushText(decoder.decode(chunk, { stream: true }));
    },
    pushText(text) {
      buffer += text;
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          if (dataLines.length > 0) {
            onFrame({ kind: 'event', type: eventName || 'message', data: dataLines.join('\n') });
          }
          eventName = '';
          dataLines = [];
        } else if (line.startsWith(':')) {
          onFrame({ kind: 'comment', comment: line });
        } else {
          const colon = line.indexOf(':');
          const field = colon === -1 ? line : line.slice(0, colon);
          let value = colon === -1 ? '' : line.slice(colon + 1);
          if (value.startsWith(' ')) value = value.slice(1);
          if (field === 'event') eventName = value;
          else if (field === 'data') dataLines.push(value);
          else if (field === 'retry') onFrame({ kind: 'retry', value });
        }
      }
    }
  };
}

class SseClient {
  constructor(server, connectBody, options = {}) {
    this.server = server;
    this.connectBody = connectBody;
    this.options = options;
    this.frames = [];
    this.events = [];
    this.comments = [];
    this.rawChunks = [];
    this.readyData = null;
    this.status = undefined;
    this.headers = {};
    this.ended = false;
    this.closed = false;
    this.errored = false;
    this.streamError = undefined;
    this.eventCursor = 0;
    this.waiters = new Set();
  }

  _notify() {
    for (const wake of Array.from(this.waiters)) wake();
  }

  connect() {
    return new Promise((resolve, reject) => {
      const origin = new URL(this.server.getOrigin());
      const headers = { accept: 'text/event-stream', ...(this.options.headers || {}) };
      const token = this.options.token === undefined ? this.server.getToken() : this.options.token;
      if (token !== null) headers.authorization = `Bearer ${token}`;
      if (this.options.host) headers.host = this.options.host;
      const payload = this.connectBody === undefined
        ? ''
        : typeof this.connectBody === 'string' ? this.connectBody : JSON.stringify(this.connectBody);
      if (this.options.contentType !== false && payload.length > 0) headers['content-type'] = 'application/json';
      if (payload.length > 0) headers['content-length'] = Buffer.byteLength(payload, 'utf8');

      let settled = false;
      this.req = http.request({
        hostname: origin.hostname,
        port: Number(origin.port),
        path: '/v1/connect',
        method: 'POST',
        agent: false,
        headers
      }, (res) => {
        this.status = res.statusCode;
        this.headers = res.headers;
        const parser = createSseParser((frame) => {
          this.frames.push(frame);
          if (frame.kind === 'comment') this.comments.push(frame);
          if (frame.kind === 'event') {
            this.events.push(frame);
            if (frame.type === 'ready') {
              try { this.readyData = JSON.parse(frame.data); } catch { /* ignore */ }
            }
          }
          this._notify();
        });
        res.on('data', (chunk) => {
          const buf = Buffer.from(chunk);
          this.rawChunks.push(buf);
          parser.pushBytes(buf);
        });
        res.on('end', () => {
          this.ended = true;
          this.closed = true;
          this._notify();
        });
        res.on('close', () => {
          this.closed = true;
          this._notify();
        });
        res.on('error', (err) => {
          this.errored = true;
          this.streamError = err;
          this.closed = true;
          this._notify();
        });
        settled = true;
        resolve(res);
      });
      this.req.on('error', (err) => {
        this.errored = true;
        this.streamError = err;
        this.closed = true;
        this._notify();
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      this.req.setTimeout(0);
      if (payload.length > 0) this.req.write(payload);
      this.req.end();
    });
  }

  async waitFor(predicate, timeoutMs = 3000, label = 'condition') {
    const start = Date.now();
    for (;;) {
      const value = predicate(this);
      if (value) return value;
      const remaining = timeoutMs - (Date.now() - start);
      if (remaining <= 0) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} (events=${JSON.stringify(this.events.map((e) => e.type))}, status=${this.status}, ended=${this.ended}, err=${this.streamError?.message})`);
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.waiters.delete(wake);
          resolve();
        }, Math.min(remaining, 40));
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        this.waiters.add(wake);
      });
    }
  }

  async nextEvent(type, timeoutMs = 3000) {
    const event = await this.waitFor((self) => {
      for (let i = self.eventCursor; i < self.events.length; i += 1) {
        if (self.events[i].type === type) {
          self.eventCursor = i + 1;
          return self.events[i];
        }
      }
      return undefined;
    }, timeoutMs, `SSE event ${type}`);
    return { ...event, json: JSON.parse(event.data) };
  }

  insertEvents() {
    return this.events.filter((e) => e.type === 'insert').map((e) => JSON.parse(e.data));
  }

  close() {
    try { this.res?.destroy(); } catch { /* ignore */ }
    try { this.req?.destroy(); } catch { /* ignore */ }
    this.closed = true;
  }
}

async function connectClient(t, server, overrides = {}, options = {}) {
  const body = {
    protocolVersion: 1,
    agent: 'opencode',
    instanceId: crypto.randomUUID(),
    pid: process.pid,
    workspaceRoots: ['D:\\repo'],
    capabilities: ['insert'],
    ...overrides
  };
  const client = new SseClient(server, body, options);
  const res = await client.connect();
  t.after(() => client.close());
  assert.equal(res.statusCode, 200, `connect failed: status ${res.statusCode}`);
  await client.waitFor((c) => c.readyData !== null, 3000, 'ready event');
  assert.equal(client.readyData.protocolVersion, 1);
  assert.equal(typeof client.readyData.sessionId, 'string');
  assert.ok(client.readyData.sessionId.length > 0);
  assert.equal(client.readyData.heartbeatMs, server.heartbeatMs ?? client.readyData.heartbeatMs);
  return client;
}

async function postAck(server, body) {
  return callApi(server, { method: 'POST', path: '/v1/ack', body });
}

async function pollUntil(fn, timeoutMs = 3000, label = 'condition') {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await sleep(25);
  }
}

// -----------------------------------------------------------------------------

test('module exports and pure helpers match public contract', () => {
  const mod = require('../out/server.js');
  for (const key of ['PROTOCOL_VERSION', 'PROTOCOL_SPEC_URL', 'BridgeServer', 'defaultDiscoveryDir', 'resolveDiscoveryDir', 'defaultAmbiguous', 'pidAlive']) {
    assert.ok(key in mod, `missing export ${key}`);
  }
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(PROTOCOL_SPEC_URL, 'https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md');
  assert.equal(defaultDiscoveryDir(), path.join(os.homedir(), '.vscode-agent-bridge', 'ide'));

  const prevEnv = process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR;
  try {
    delete process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR;
    assert.equal(resolveDiscoveryDir('   '), defaultDiscoveryDir());
    assert.equal(resolveDiscoveryDir(undefined), defaultDiscoveryDir());
    process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR = path.join(os.tmpdir(), 'bridge-env-dir');
    assert.equal(resolveDiscoveryDir(''), path.resolve(process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR));
    assert.equal(resolveDiscoveryDir('  /explicit/override  '.trim()), path.resolve('/explicit/override'));
    assert.equal(resolveDiscoveryDir('   '), path.resolve(process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR));
  } finally {
    if (prevEnv === undefined) delete process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR;
    else process.env.VSCODE_AGENT_BRIDGE_DISCOVERY_DIR = prevEnv;
  }

  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-5), false);
  assert.equal(pidAlive(1.5), false);
  assert.equal(defaultAmbiguous('busy'), false);
  assert.equal(defaultAmbiguous('composer-not-found'), false);
  assert.equal(defaultAmbiguous('timeout'), true);
  assert.equal(defaultAmbiguous('partial-line-text'), true);
});

test('SSE parser handles chunk-split UTF-8, CRLF, comments and multi-line data', () => {
  const received = [];
  const parser = createSseParser((f) => received.push(f));
  const text = 'retry: 1000\r\n\r\nevent: ready\r\ndata: {"label":"你好"}\r\n\r\n: ping\n\n: ping\r\n\ndata: line1\ndata: line2\n\n';
  const bytes = Buffer.from(text, 'utf8');
  // Feed one byte at a time to stress multi-byte UTF-8 and CRLF split boundaries.
  for (let i = 0; i < bytes.length; i += 1) parser.pushBytes(bytes.subarray(i, i + 1));
  assert.deepEqual(received[0], { kind: 'retry', value: '1000' });
  assert.deepEqual(received[1], { kind: 'event', type: 'ready', data: '{"label":"你好"}' });
  assert.equal(received.filter((f) => f.kind === 'comment').length, 2);
  assert.deepEqual(received[received.length - 1], { kind: 'event', type: 'message', data: 'line1\nline2' });
});

test('descriptor written atomically, schema exact, update preserves token/startedAt, safe delete on dispose', async (t) => {
  let folders = ['D:\\ws1'];
  const dir = makeTempDir();
  const server = new BridgeServer({
    port: 0,
    discoveryDir: dir,
    getWorkspaceFolders: () => folders.slice(),
    getRpcResult: () => null,
    ideName: 'VS Code Test',
    extensionVersion: '0.1.0'
  });
  await server.start();
  t.after(async () => {
    await server.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const descPath = server.getDescriptorPath();
  assert.equal(server.getDiscoveryDir(), path.resolve(dir));
  assert.equal(descPath, path.join(path.resolve(dir), `${process.pid}.json`));
  assert.equal(server.getOrigin(), `http://127.0.0.1:${server.getPort()}`);
  assert.ok(server.getPort() > 0);

  const raw1 = fs.readFileSync(descPath, 'utf8');
  const d1 = JSON.parse(raw1);
  assert.deepEqual(Object.keys(d1).sort(), [
    'app', 'extensionVersion', 'ideName', 'origin', 'pid', 'port',
    'protocolVersion', 'startedAt', 'token', 'workspaceFolders'
  ]);
  assert.equal(d1.app, 'vscode-agent-bridge');
  assert.equal(d1.protocolVersion, 1);
  assert.equal(d1.pid, process.pid);
  assert.equal(d1.port, server.getPort());
  assert.equal(d1.origin, server.getOrigin());
  assert.match(d1.token, /^[0-9a-f]{64}$/);
  assert.equal(d1.token, server.getToken());
  assert.deepEqual(d1.workspaceFolders, ['D:\\ws1']);
  assert.equal(d1.ideName, 'VS Code Test');
  assert.equal(d1.extensionVersion, '0.1.0');
  assert.equal(typeof d1.startedAt, 'number');
  assert.ok(fs.readdirSync(dir).every((n) => !n.includes('.tmp-')), 'no leftover temp files');

  await sleep(20);
  folders = ['D:\\ws1', 'D:\\ws2'];
  server.updateWorkspaceFolders();
  const d2 = JSON.parse(fs.readFileSync(descPath, 'utf8'));
  assert.deepEqual(d2.workspaceFolders, ['D:\\ws1', 'D:\\ws2']);
  assert.equal(d2.token, d1.token);
  assert.equal(d2.startedAt, d1.startedAt);
  assert.equal(d2.port, d1.port);
  assert.equal(d2.pid, d1.pid);

  // Also verify explicit custom pid option is used in filename and descriptor.
  const dir2 = makeTempDir();
  const customPid = process.pid + 123456;
  const server2 = new BridgeServer({ port: 0, discoveryDir: dir2, pid: customPid, getWorkspaceFolders: () => [], getRpcResult: () => null });
  await server2.start();
  assert.equal(server2.getDescriptorPath(), path.join(path.resolve(dir2), `${customPid}.json`));
  assert.equal(JSON.parse(fs.readFileSync(server2.getDescriptorPath(), 'utf8')).pid, customPid);
  await server2.dispose();
  assert.equal(fs.existsSync(server2.getDescriptorPath()), false);
  fs.rmSync(dir2, { recursive: true, force: true });

  await server.dispose();
  assert.equal(fs.existsSync(descPath), false, 'dispose deletes own descriptor');
  await server.dispose(); // idempotent
});

test('dispose does NOT delete descriptor replaced with another token', async (t) => {
  const server = await startTestServer(t, {});
  const descPath = server.getDescriptorPath();
  const other = { ...JSON.parse(fs.readFileSync(descPath, 'utf8')), token: 'f'.repeat(64) };
  fs.writeFileSync(descPath, JSON.stringify(other), 'utf8');
  await server.dispose();
  assert.equal(fs.existsSync(descPath), true, 'descriptor with different token must be preserved');
});

test('startup sweeps only dead-PID bridge descriptors and preserves alive/other files', async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Obtain a guaranteed-dead PID by spawning an immediately-exiting child and
  // waiting for both close event and OS handle release (Windows handle semantics).
  const probe = spawn(process.execPath, ['-e', 'process.exit(0)']);
  const deadPid = probe.pid;
  await new Promise((resolve) => probe.once('close', resolve));
  await pollUntil(() => !pidAlive(deadPid), 5000, 'dead child pid to be reported not alive');
  assert.equal(pidAlive(deadPid), false, `expected pid ${deadPid} to be dead`);

  const aliveChild = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)']);
  t.after(() => { try { aliveChild.kill('SIGKILL'); } catch { /* ignore */ } });
  await sleep(150);
  assert.equal(pidAlive(aliveChild.pid), true);
  const alivePid = aliveChild.pid;

  const deadBridgePath = path.join(dir, `${deadPid}.json`);
  fs.writeFileSync(deadBridgePath, JSON.stringify({ app: 'vscode-agent-bridge', pid: deadPid, port: 1 }), 'utf8');
  const aliveBridgePath = path.join(dir, `${alivePid}.json`);
  fs.writeFileSync(aliveBridgePath, JSON.stringify({ app: 'vscode-agent-bridge', pid: alivePid, port: 1 }), 'utf8');
  const nonBridgePath = path.join(dir, '424242.json');
  // 424242 may or may not exist as a pid; content app !== bridge means it must never be swept.
  fs.writeFileSync(nonBridgePath, JSON.stringify({ app: 'other-tool', pid: 424242 }), 'utf8');
  fs.writeFileSync(path.join(dir, 'not-a-pid.json'), '{"app":"vscode-agent-bridge"}', 'utf8');
  fs.writeFileSync(path.join(dir, '99999999.json.tmp-123'), 'tmp', 'utf8');
  fs.mkdirSync(path.join(dir, '77777777.json'), { recursive: true });

  const server = await startTestServer(t, { discoveryDir: dir });
  assert.equal(fs.existsSync(server.getDescriptorPath()), true);
  assert.equal(fs.existsSync(deadBridgePath), false, 'dead bridge descriptor swept');
  assert.equal(fs.existsSync(aliveBridgePath), true, 'alive PID descriptor untouched');
  assert.equal(fs.existsSync(nonBridgePath), true, 'non-bridge JSON untouched');
  assert.equal(fs.existsSync(path.join(dir, 'not-a-pid.json')), true);
  assert.equal(fs.existsSync(path.join(dir, '99999999.json.tmp-123')), true);
  assert.equal(fs.statSync(path.join(dir, '77777777.json')).isDirectory(), true);
});

test('security matrix: Host, Origin, Sec-Fetch-Site, Bearer, /v1/ prefix, 405 allow, no CORS', async (t) => {
  const server = await startTestServer(t, {});
  const port = server.getPort();

  // 1. Host check first (even with wrong auth, wrong Host yields 403 forbidden-host).
  const badHost = await callApi(server, { host: `localhost:${port}`, token: null });
  assert.equal(badHost.status, 403);
  assert.deepEqual(badHost.json, { ok: false, reason: 'forbidden-host' });
  const badHostCaseInsensitive = await callApi(server, { host: `127.0.0.1:${port}`, path: '/v1/health' });
  assert.equal(badHostCaseInsensitive.status, 200);
  // Case-insensitive host comparison
  const upperHost = await callApi(server, { method: 'GET', path: '/v1/health' });
  assert.equal(upperHost.status, 200);
  assert.equal(upperHost.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(upperHost.headers['cache-control'], 'no-store');
  assert.equal(Number(upperHost.headers['content-length']), upperHost.byteLength);
  assert.equal(upperHost.headers['access-control-allow-origin'], undefined);

  // 2. Origin / Sec-Fetch-Site checks (checked before path prefix & auth).
  for (const headers of [{ origin: 'http://evil.example' }, { Origin: 'https://localhost:3000' }, { 'sec-fetch-site': 'cross-site' }]) {
    const res = await callApi(server, { path: '/not-v1', token: null, headers });
    assert.equal(res.status, 403);
    assert.deepEqual(res.json, { ok: false, reason: 'forbidden-origin' });
  }

  // 3. Path prefix /v1/ before auth: non-/v1 without auth gives 404, /v1/unknown without auth gives 401.
  const nonV1 = await callApi(server, { path: '/health', token: null });
  assert.equal(nonV1.status, 404);
  assert.deepEqual(nonV1.json, { ok: false, reason: 'unknown-route' });
  const rootPath = await callApi(server, { path: '/', token: null });
  assert.equal(rootPath.status, 404);
  const bareV1 = await callApi(server, { path: '/v1', token: null });
  assert.equal(bareV1.status, 404);

  // 4. Bearer auth.
  const noToken = await callApi(server, { token: null });
  assert.equal(noToken.status, 401);
  assert.deepEqual(noToken.json, { ok: false, reason: 'unauthorized' });
  assert.equal(noToken.headers['access-control-allow-origin'], undefined);
  const wrongToken = await callApi(server, { token: 'x'.repeat(64) });
  assert.equal(wrongToken.status, 401);
  const shortToken = await callApi(server, { token: 'short' });
  assert.equal(shortToken.status, 401);
  const rawTokenHeader = await callApi(server, { headers: { authorization: server.getToken() } });
  assert.equal(rawTokenHeader.status, 401);
  // Query token is NOT accepted.
  const queryToken = await callApi(server, { path: `/v1/health?token=${encodeURIComponent(server.getToken())}`, token: null });
  assert.equal(queryToken.status, 401);
  const unknownV1NoAuth = await callApi(server, { path: '/v1/unknown', token: null });
  assert.equal(unknownV1NoAuth.status, 401);

  // 5. Route & method checks (405 allow header, OPTIONS also 405, no CORS).
  const optionsHealth = await callApi(server, { method: 'OPTIONS', path: '/v1/health' });
  assert.equal(optionsHealth.status, 405);
  assert.equal(optionsHealth.headers.allow, 'GET');
  assert.deepEqual(optionsHealth.json, { ok: false, reason: 'method-not-allowed' });
  assert.equal(optionsHealth.headers['access-control-allow-origin'], undefined);
  assert.equal(optionsHealth.headers['access-control-allow-methods'], undefined);

  const postHealth = await callApi(server, { method: 'POST', path: '/v1/health', body: {} });
  assert.equal(postHealth.status, 405);
  assert.equal(postHealth.headers.allow, 'GET');

  for (const p of ['/v1/connect', '/v1/ack', '/v1/disconnect', '/v1/rpc']) {
    const getRes = await callApi(server, { method: 'GET', path: p });
    assert.equal(getRes.status, 405, `GET ${p} must be 405`);
    assert.equal(getRes.headers.allow, 'POST');
    const optionsRes = await callApi(server, { method: 'OPTIONS', path: p });
    assert.equal(optionsRes.status, 405);
    assert.equal(optionsRes.headers.allow, 'POST');
  }
  const unknownV1Auth = await callApi(server, { method: 'POST', path: '/v1/unknown', body: {} });
  assert.equal(unknownV1Auth.status, 404);
  assert.deepEqual(unknownV1Auth.json, { ok: false, reason: 'unknown-route' });

  // Invalid JSON & non-object JSON bodies.
  for (const raw of ['{bad json', '', '[1,2]', 'null', '"str"', '42']) {
    const res = await callApi(server, { method: 'POST', path: '/v1/rpc', rawBody: raw });
    assert.equal(res.status, 400, `raw body ${JSON.stringify(raw)} should be 400`);
    assert.deepEqual(res.json, { ok: false, reason: 'invalid-body' });
  }
});

test('64 KiB body limit returns 413 body-too-large and closes socket without hanging', async (t) => {
  const server = await startTestServer(t, {
    getRpcResult: (_method, params) => ({ echoed: params.big ? String(params.big).length : 0 })
  });

  // 70 KiB over limit -> 413.
  const bigText = 'a'.repeat(70 * 1024);
  const over = await callApi(server, { method: 'POST', path: '/v1/rpc', body: { method: 'getWorkspaceFolders', pad: bigText } });
  assert.equal(over.status, 413);
  assert.deepEqual(over.json, { ok: false, reason: 'body-too-large' });

  // Also via Node fetch on the real socket.
  const fetchOver = await fetch(`${server.getOrigin()}/v1/ack`, {
    method: 'POST',
    headers: { authorization: `Bearer ${server.getToken()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ pad: 'b'.repeat(70 * 1024) })
  });
  assert.equal(fetchOver.status, 413);
  assert.deepEqual(await fetchOver.json(), { ok: false, reason: 'body-too-large' });

  // Exactly 65536 bytes is accepted (not > 65536).
  const base = JSON.stringify({ method: 'getOpenEditors', pad: '' });
  const padLen = 65536 - Buffer.byteLength(base, 'utf8');
  assert.ok(padLen > 0);
  const exactPayload = JSON.stringify({ method: 'getOpenEditors', pad: 'x'.repeat(padLen) });
  assert.equal(Buffer.byteLength(exactPayload, 'utf8'), 65536);
  const exact = await callApi(server, { method: 'POST', path: '/v1/rpc', rawBody: exactPayload });
  assert.equal(exact.status, 200);
  assert.deepEqual(exact.json, { ok: true, result: { echoed: 0 } });

  // Server still healthy afterwards.
  const health = await callApi(server);
  assert.equal(health.status, 200);
});

test('/v1/health, insert capability counting and onDidChangeSessions notifications', async (t) => {
  let notifications = 0;
  const server = await startTestServer(t, {
    getWorkspaceFolders: () => ['D:\\repo']
  });
  const unsubscribe = server.onDidChangeSessions(() => { notifications += 1; });

  const h0 = await callApi(server);
  assert.equal(h0.status, 200);
  assert.equal(h0.json.ok, true);
  assert.equal(h0.json.app, 'vscode-agent-bridge');
  assert.equal(h0.json.protocolVersion, 1);
  assert.equal(h0.json.pid, process.pid);
  assert.equal(typeof h0.json.startedAt, 'number');
  assert.deepEqual(h0.json.workspaceFolders, ['D:\\repo']);
  assert.deepEqual(h0.json.agents, {
    opencode: { connected: false, count: 0 },
    dsh: { connected: false, count: 0 }
  });

  await connectClient(t, server, { agent: 'opencode', capabilities: ['insert'] });
  await connectClient(t, server, { agent: 'opencode', capabilities: ['other-cap'] }); // no insert
  await connectClient(t, server, { agent: 'dsh', capabilities: ['insert', 'other'] });

  const h1 = await callApi(server);
  assert.deepEqual(h1.json.agents, {
    opencode: { connected: true, count: 1 },
    dsh: { connected: true, count: 1 }
  });
  assert.deepEqual(server.getConnectionStatus(), h1.json.agents);
  assert.ok(notifications >= 3, `expected >=3 session notifications, got ${notifications}`);

  // Unsubscribe stops future notifications.
  unsubscribe();
  const afterUnsub = notifications;
  await connectClient(t, server, { agent: 'dsh' });
  assert.equal(notifications, afterUnsub);
});

test('/v1/connect validation matrix: 400 invalid-connect, 426 unsupported-protocol-version', async (t) => {
  const server = await startTestServer(t, {});

  async function expectConnectError(overrides, status, reason, rawJsonString) {
    const body = rawJsonString !== undefined
      ? rawJsonString
      : {
          protocolVersion: 1,
          agent: 'opencode',
          instanceId: crypto.randomUUID(),
          pid: process.pid,
          workspaceRoots: ['D:\\repo'],
          ...overrides
        };
    const client = new SseClient(server, body);
    t.after(() => client.close());
    const res = await client.connect();
    assert.equal(res.statusCode, status, `expected status ${status} for ${JSON.stringify(overrides ?? rawJsonString)}`);
    // 'end' may already have fired before connect() resolved; check state via waitFor.
    await client.waitFor((c) => c.ended || c.closed, 2000, 'connect error response end');
    const text = Buffer.concat(client.rawChunks).toString('utf8');
    const parsed = JSON.parse(text);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.reason, reason);
    if (status === 426) assert.deepEqual(parsed.supported, [1]);
    else assert.equal(parsed.supported, undefined);
  }

  await expectConnectError({ protocolVersion: undefined }, 400, 'invalid-connect'); // missing protocolVersion
  await expectConnectError(undefined, 400, 'invalid-connect', '{}'); // literal empty object body
  await expectConnectError({ protocolVersion: 1.5 }, 400, 'invalid-connect');
  await expectConnectError({ protocolVersion: '1' }, 400, 'invalid-connect');
  await expectConnectError({ protocolVersion: null }, 400, 'invalid-connect');
  await expectConnectError({ protocolVersion: 2 }, 426, 'unsupported-protocol-version');
  await expectConnectError({ protocolVersion: 0 }, 426, 'unsupported-protocol-version');
  await expectConnectError({ agent: 'cursor' }, 400, 'invalid-connect');
  await expectConnectError({ instanceId: '' }, 400, 'invalid-connect');
  await expectConnectError({ instanceId: 'x'.repeat(201) }, 400, 'invalid-connect');
  await expectConnectError({ pid: 0 }, 400, 'invalid-connect');
  await expectConnectError({ pid: 1.2 }, 400, 'invalid-connect');
  await expectConnectError({ workspaceRoots: undefined }, 400, 'invalid-connect');
  await expectConnectError({ workspaceRoots: [''] }, 400, 'invalid-connect');
  await expectConnectError({ workspaceRoots: Array.from({ length: 33 }, (_, i) => `/r${i}`) }, 400, 'invalid-connect');
  await expectConnectError({ workspacePolicy: 'loose' }, 400, 'invalid-connect');
  await expectConnectError({ capabilities: 'insert' }, 400, 'invalid-connect');
  await expectConnectError({ capabilities: [''] }, 400, 'invalid-connect');
  await expectConnectError({ capabilities: Array.from({ length: 33 }, (_, i) => `c${i}`) }, 400, 'invalid-connect');
  await expectConnectError({ label: 'x'.repeat(201) }, 400, 'invalid-connect');
  await expectConnectError({ label: 123 }, 400, 'invalid-connect');
  await expectConnectError(undefined, 400, 'invalid-body', '{"not":"json"');
});

test('POST /v1/connect does not require content-type header and streams retry + ready + : ping', async (t) => {
  const server = await startTestServer(t, { heartbeatMs: 60 });
  const body = {
    protocolVersion: 1,
    agent: 'dsh',
    instanceId: crypto.randomUUID(),
    pid: process.pid,
    workspaceRoots: [],
    extraUnknownField: { nested: true } // must be ignored per spec §2
  };
  const cleanHeaders = { accept: 'text/event-stream', authorization: `Bearer ${server.getToken()}` };
  const res = await new Promise((resolve, reject) => {
    const url = new URL(server.getOrigin());
    const req = http.request({
      hostname: url.hostname,
      port: Number(url.port),
      path: '/v1/connect',
      method: 'POST',
      agent: false,
      headers: cleanHeaders // NO content-type at all
    }, resolve);
    req.on('error', reject);
    req.end(JSON.stringify(body));
    t.after(() => req.destroy());
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.ok(res.headers['cache-control'].includes('no-cache'));
  assert.ok(res.headers['cache-control'].includes('no-store'));
  assert.ok(res.headers['cache-control'].includes('no-transform'));
  assert.equal(res.headers['x-accel-buffering'], 'no');
  assert.equal(res.headers['access-control-allow-origin'], undefined);

  const text = await new Promise((resolve) => {
    let acc = '';
    res.on('data', (c) => { acc += c.toString('utf8'); });
    setTimeout(() => resolve(acc), 350);
  });
  assert.ok(text.startsWith('retry: 1000\n\n'), `stream must start with retry frame, got: ${JSON.stringify(text.slice(0, 60))}`);
  assert.ok(text.includes('event: ready\n'));
  assert.ok(text.includes(': ping\n\n'), 'heartbeat : ping must arrive when heartbeatMs=60');
  assert.ok(text.indexOf('retry: 1000') < text.indexOf('event: ready'));

  // Default capabilities when omitted is ["insert"] -> counted.
  const status = server.getConnectionStatus();
  assert.deepEqual(status.dsh, { connected: true, count: 1 });
});

test('full delivery: insert wire shape, ack ok:true settles once, no line fields without range', async (t) => {
  const server = await startTestServer(t, {});
  const client = await connectClient(t, server, { agent: 'opencode', workspaceRoots: ['D:\\my repo'] });

  const pendingPromise = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\my repo\\src\\a.ts',
    relativePath: 'src/a.ts',
    workspaceFolder: 'D:\\my repo',
    lineStart: 12,
    lineEnd: 30
  });
  const insert = (await client.nextEvent('insert')).json;
  assert.equal(insert.filePath, 'D:\\my repo\\src\\a.ts');
  assert.equal(insert.relativePath, 'src/a.ts');
  assert.equal(insert.workspaceFolder, 'D:\\my repo');
  assert.equal(insert.lineStart, 12);
  assert.equal(insert.lineEnd, 30);
  assert.equal(insert.opencodeText, '@src/a.ts#L12-30');
  assert.equal(insert.text, '@"D:\\my repo\\src\\a.ts" (lines 12-30)');
  assert.deepEqual(insert.nativeReference, {
    mention: '@"D:\\my repo\\src\\a.ts"',
    label: 'a.ts',
    lineText: '(lines 12-30)'
  });
  assert.ok(typeof insert.requestId === 'string' && insert.requestId.length >= 1 && insert.requestId.length <= 200);
  assert.ok(typeof insert.deliveryId === 'string' && insert.deliveryId.length >= 1 && insert.deliveryId.length <= 200);
  assert.equal(typeof insert.expiresAt, 'number');
  assert.ok(insert.expiresAt > Date.now() - 1000);
  assert.ok(!JSON.stringify(insert).includes(server.getToken()), 'insert must never contain token');

  const ack = await postAck(server, { deliveryId: insert.deliveryId, requestId: insert.requestId, ok: true });
  assert.equal(ack.status, 200);
  assert.deepEqual(ack.json, { ok: true });
  const result = await pendingPromise;
  assert.deepEqual(result, { delivered: true, attempts: 1 });
  assert.equal('reason' in result, false, 'reason omitted when delivered');

  // Duplicate ack after settled -> 404 unknown-delivery.
  const dup = await postAck(server, { deliveryId: insert.deliveryId, requestId: insert.requestId, ok: true });
  assert.equal(dup.status, 404);
  assert.deepEqual(dup.json, { ok: false, reason: 'unknown-delivery' });

  // Without range: lineStart / lineEnd omitted, unsafe path uses backtick fallback & omits nativeReference.
  const dirUnsafe = 'D:\\repo\\bad"name.ts';
  const p2 = server.sendReference({
    agent: 'opencode',
    filePath: dirUnsafe,
    relativePath: 'src/bad"name.ts',
    workspaceFolder: 'D:\\repo'
  });
  const insert2 = (await client.nextEvent('insert')).json;
  assert.equal('lineStart' in insert2, false, 'lineStart omitted without range');
  assert.equal('lineEnd' in insert2, false, 'lineEnd omitted without range');
  assert.equal(insert2.opencodeText, '@src/bad"name.ts');
  assert.equal(insert2.text, '`src/bad"name.ts`');
  assert.equal('nativeReference' in insert2, false);

  // ok:true ignores reason/ambiguous per §9.4.
  const ack2 = await postAck(server, { deliveryId: insert2.deliveryId, requestId: insert2.requestId, ok: true, reason: 'busy', ambiguous: true });
  assert.equal(ack2.status, 200);
  assert.equal((await p2).delivered, true);

  // Single line range formatting.
  const p3 = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\repo\\x.ts',
    relativePath: 'x.ts',
    workspaceFolder: 'D:\\repo',
    lineStart: 5,
    lineEnd: 5
  });
  const insert3 = (await client.nextEvent('insert')).json;
  assert.equal(insert3.opencodeText, '@x.ts#L5');
  assert.equal(insert3.text, '@D:\\repo\\x.ts (line 5)');
  assert.deepEqual(insert3.nativeReference, { mention: '@D:\\repo\\x.ts', label: 'x.ts', lineText: '(line 5)' });
  await postAck(server, { deliveryId: insert3.deliveryId, requestId: insert3.requestId, ok: true });
  assert.equal((await p3).delivered, true);
});

test('ack validation: 400 invalid-ack keeps pending alive, wrong requestId 404 keeps pending alive', async (t) => {
  const server = await startTestServer(t, {});
  const client = await connectClient(t, server);
  const promise = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\repo\\a.ts',
    relativePath: 'a.ts',
    workspaceFolder: 'D:\\repo'
  });
  const ins = (await client.nextEvent('insert')).json;

  const badAcks = [
    { deliveryId: ins.deliveryId, requestId: ins.requestId, ok: 'yes' },
    { deliveryId: ins.deliveryId, ok: true },
    { requestId: ins.requestId, ok: true },
    { deliveryId: '', requestId: ins.requestId, ok: true },
    { deliveryId: ins.deliveryId, requestId: 'x'.repeat(201), ok: true },
    { deliveryId: ins.deliveryId, requestId: ins.requestId, ok: false, reason: 'Bad Reason\n' },
    { deliveryId: ins.deliveryId, requestId: ins.requestId, ok: false, reason: 'a'.repeat(65) },
    { deliveryId: ins.deliveryId, requestId: ins.requestId, ok: false, reason: 'busy', ambiguous: 'false' }
  ];
  for (const bad of badAcks) {
    const res = await postAck(server, bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.deepEqual(res.json, { ok: false, reason: 'invalid-ack' });
  }

  // Wrong requestId -> 404 and does NOT settle pending.
  const wrongReq = await postAck(server, { deliveryId: ins.deliveryId, requestId: crypto.randomUUID(), ok: true });
  assert.equal(wrongReq.status, 404);
  assert.deepEqual(wrongReq.json, { ok: false, reason: 'unknown-delivery' });
  const unknownDel = await postAck(server, { deliveryId: 'nonexistent', requestId: ins.requestId, ok: true });
  assert.equal(unknownDel.status, 404);

  // Original delivery is STILL pending -> valid ack succeeds.
  const good = await postAck(server, { deliveryId: ins.deliveryId, requestId: ins.requestId, ok: true });
  assert.equal(good.status, 200);
  assert.deepEqual(await promise, { delivered: true, attempts: 1 });
});

test('candidate retries: non-ambiguous nack tries next same-agent candidate with same requestId & new deliveryId', async (t) => {
  const server = await startTestServer(t, {});
  // Connect dsh client to verify it never receives inserts destined for opencode.
  const dshClient = await connectClient(t, server, { agent: 'dsh' });
  // Connected first -> lower connectedAt -> sorted after the session connected later.
  const second = await connectClient(t, server, { agent: 'opencode', instanceId: 'second-instance' });
  await sleep(15);
  const first = await connectClient(t, server, { agent: 'opencode', instanceId: 'first-instance' });

  const pending = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\repo\\src\\app.ts',
    relativePath: 'src/app.ts',
    workspaceFolder: 'D:\\repo',
    lineStart: 3,
    lineEnd: 4
  });

  const ev1 = (await first.nextEvent('insert')).json;
  assert.equal(second.insertEvents().length, 0, 'second candidate not tried before first fails');

  // Non-ambiguous nack without `ambiguous` field (whitelist default derivation -> false).
  const nack = await postAck(server, { deliveryId: ev1.deliveryId, requestId: ev1.requestId, ok: false, reason: 'busy' });
  assert.equal(nack.status, 200);
  assert.deepEqual(nack.json, { ok: true });

  const ev2 = (await second.nextEvent('insert')).json;
  assert.equal(ev2.requestId, ev1.requestId, 'requestId must stay identical across retries');
  assert.notEqual(ev2.deliveryId, ev1.deliveryId, 'deliveryId must be fresh per attempt');
  assert.equal(ev2.expiresAt, ev1.expiresAt, 'overall expiresAt is identical across candidates');
  assert.equal(ev2.opencodeText, ev1.opencodeText);

  await postAck(server, { deliveryId: ev2.deliveryId, requestId: ev2.requestId, ok: true });
  assert.deepEqual(await pending, { delivered: true, attempts: 2 });
  assert.equal(dshClient.insertEvents().length, 0, 'never sends to other agent');
});

test('never cross agent: dsh target with only opencode online returns no-candidates attempts 0', async (t) => {
  const server = await startTestServer(t, {});
  const ocClient = await connectClient(t, server, { agent: 'opencode' });
  const result = await server.sendReference({
    agent: 'dsh',
    filePath: 'D:\\repo\\a.ts',
    relativePath: 'a.ts',
    workspaceFolder: 'D:\\repo'
  });
  assert.deepEqual(result, { delivered: false, reason: 'no-candidates', attempts: 0 });
  await sleep(100);
  assert.equal(ocClient.insertEvents().length, 0);
});

test('ambiguous failure stops immediately and never tries second candidate', async (t) => {
  const server = await startTestServer(t, {});
  const first = await connectClient(t, server, { agent: 'opencode' });
  const second = await connectClient(t, server, { agent: 'opencode' });
  // With equal matchScore=0, connectedAt DESC puts `second` (connected later) first.
  const pending = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\other-ws\\a.ts',
    relativePath: 'a.ts',
    workspaceFolder: 'D:\\other-ws'
  });
  const ev1 = (await second.nextEvent('insert')).json;
  const ack = await postAck(server, {
    deliveryId: ev1.deliveryId,
    requestId: ev1.requestId,
    ok: false,
    reason: 'partial-line-text',
    ambiguous: true
  });
  assert.equal(ack.status, 200);
  assert.deepEqual(await pending, { delivered: false, reason: 'partial-line-text', attempts: 1 });
  await sleep(100);
  assert.equal(first.insertEvents().length, 0, 'second candidate must not be tried after ambiguous failure');

  // Also omitted ambiguous with non-whitelist reason 'timeout' -> derived ambiguous:true.
  const pending2 = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\other-ws\\b.ts',
    relativePath: 'b.ts',
    workspaceFolder: 'D:\\other-ws'
  });
  // Whichever session sorts first gets the insert (second has later connectedAt).
  const ev2 = await second.nextEvent('insert').then((e) => ({ client: second, data: e.json }));
  const otherClient = first;
  const otherBefore = otherClient.insertEvents().length;
  await postAck(server, { deliveryId: ev2.data.deliveryId, requestId: ev2.data.requestId, ok: false, reason: 'timeout' });
  assert.deepEqual(await pending2, { delivered: false, reason: 'timeout', attempts: 1 });
  await sleep(80);
  assert.equal(otherClient.insertEvents().length, otherBefore);
});

test('per-attempt ack timeout settles timeout and late ack returns 404', async (t) => {
  const server = await startTestServer(t, { candidateAckTimeoutMs: 200, deliveryTimeoutMs: 4000 });
  const client = await connectClient(t, server);
  const start = Date.now();
  const pending = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\repo\\slow.ts',
    relativePath: 'slow.ts',
    workspaceFolder: 'D:\\repo'
  });
  const ins = (await client.nextEvent('insert')).json;
  const result = await pending;
  const elapsed = Date.now() - start;
  assert.deepEqual(result, { delivered: false, reason: 'timeout', attempts: 1 });
  assert.ok(elapsed >= 150 && elapsed < 1500, `timeout elapsed ${elapsed}ms not in expected window`);

  const late = await postAck(server, { deliveryId: ins.deliveryId, requestId: ins.requestId, ok: true });
  assert.equal(late.status, 404);
  assert.deepEqual(late.json, { ok: false, reason: 'unknown-delivery' });
});

test('overall budget clamps second candidate timer to remaining expiresAt', async (t) => {
  const server = await startTestServer(t, { candidateAckTimeoutMs: 1500, deliveryTimeoutMs: 400 });
  const secondCandidate = await connectClient(t, server, { agent: 'opencode' });
  await sleep(15);
  const firstCandidate = await connectClient(t, server, { agent: 'opencode' });

  const start = Date.now();
  const pending = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\repo\\budget.ts',
    relativePath: 'budget.ts',
    workspaceFolder: 'D:\\repo'
  });
  const ins1 = (await firstCandidate.nextEvent('insert')).json;
  await sleep(250);
  await postAck(server, { deliveryId: ins1.deliveryId, requestId: ins1.requestId, ok: false, reason: 'busy', ambiguous: false });

  // Second attempt gets remaining budget (~150ms), NOT candidateAckTimeoutMs (1500ms).
  const ins2 = (await secondCandidate.nextEvent('insert')).json;
  assert.equal(ins2.requestId, ins1.requestId);
  assert.equal(ins2.expiresAt, ins1.expiresAt);
  const r = await pending;
  const elapsed = Date.now() - start;
  assert.deepEqual(r, { delivered: false, reason: 'timeout', attempts: 2 });
  assert.ok(elapsed < 1200, `overall budget should cap total elapsed below 1200ms, got ${elapsed}ms`);
});

test('workspacePolicy strict/any filtering and longest matching root ranking', async (t) => {
  const server = await startTestServer(t, {});
  const repoRoot = 'D:\\work\\repo';
  const subRoot = 'D:\\work\\repo\\packages\\deep';

  // Connect in scrambled order; score must dominate connectedAt.
  const anySession = await connectClient(t, server, {
    agent: 'opencode',
    instanceId: 'any-sess',
    workspaceRoots: ['D:\\elsewhere'],
    workspacePolicy: 'any'
  });
  await sleep(5);
  const parentStrict = await connectClient(t, server, {
    agent: 'opencode',
    instanceId: 'parent-strict',
    workspaceRoots: [repoRoot],
    workspacePolicy: 'strict'
  });
  await sleep(5);
  const deepStrict = await connectClient(t, server, {
    agent: 'opencode',
    instanceId: 'deep-strict',
    workspaceRoots: [subRoot],
    workspacePolicy: 'strict'
  });
  const siblingStrict = await connectClient(t, server, {
    agent: 'opencode',
    instanceId: 'sibling-strict',
    workspaceRoots: ['D:\\work\\repo2'],
    workspacePolicy: 'strict'
  });
  const emptyStrict = await connectClient(t, server, {
    agent: 'opencode',
    instanceId: 'empty-strict',
    workspaceRoots: [],
    workspacePolicy: 'strict'
  });

  const filePath = 'D:\\work\\repo\\packages\\deep\\src\\index.ts';
  const promise = server.sendReference({
    agent: 'opencode',
    filePath,
    relativePath: 'packages/deep/src/index.ts',
    workspaceFolder: repoRoot,
    lineStart: 1,
    lineEnd: 2
  });

  // Expected order: deepStrict (score len(subRoot)) -> parentStrict (score len(repoRoot)) -> anySession (score 0).
  for (const expectedClient of [deepStrict, parentStrict, anySession]) {
    const ins = (await expectedClient.nextEvent('insert')).json;
    assert.equal(ins.filePath, filePath);
    if (expectedClient !== anySession) {
      const nack = await postAck(server, { deliveryId: ins.deliveryId, requestId: ins.requestId, ok: false, reason: 'busy', ambiguous: false });
      assert.equal(nack.status, 200);
    } else {
      await postAck(server, { deliveryId: ins.deliveryId, requestId: ins.requestId, ok: true });
    }
  }
  assert.deepEqual(await promise, { delivered: true, attempts: 3 });
  await sleep(50);
  assert.equal(siblingStrict.insertEvents().length, 0, 'segment boundary /repo2 must not match strict /repo');
  assert.equal(emptyStrict.insertEvents().length, 0, 'strict with empty workspaceRoots never matches');

  // File outside all strict roots only matches workspacePolicy 'any'.
  const crossPromise = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\completely\\outside.ts',
    relativePath: 'outside.ts',
    workspaceFolder: 'D:\\completely'
  });
  const crossIns = (await anySession.nextEvent('insert')).json;
  assert.equal(crossIns.filePath, 'D:\\completely\\outside.ts');
  await postAck(server, { deliveryId: crossIns.deliveryId, requestId: crossIns.requestId, ok: true });
  const crossResult = await crossPromise;
  assert.equal(crossResult.delivered, true);
  assert.equal(crossResult.attempts, 1);
});

test('connectedAt tie-break prefers more recently connected session', async (t) => {
  const server = await startTestServer(t, {});
  const older = await connectClient(t, server, { agent: 'opencode', workspaceRoots: ['D:\\repo'] });
  await sleep(20);
  const newer = await connectClient(t, server, { agent: 'opencode', workspaceRoots: ['D:\\repo'] });
  const pending = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\repo\\newer.ts',
    relativePath: 'newer.ts',
    workspaceFolder: 'D:\\repo'
  });
  const ins = (await newer.nextEvent('insert')).json;
  await postAck(server, { deliveryId: ins.deliveryId, requestId: ins.requestId, ok: true });
  assert.equal((await pending).delivered, true);
  assert.equal(older.insertEvents().length, 0);
});

test('closing client SSE stream mid-delivery resolves sendReference immediately with connection-lost and updates health', async (t) => {
  const server = await startTestServer(t, { deliveryTimeoutMs: 8000 });
  let sessionEvents = 0;
  server.onDidChangeSessions(() => { sessionEvents += 1; });
  const client = await connectClient(t, server);
  const beforeEvents = sessionEvents;

  const start = Date.now();
  const pending = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\repo\\abort.ts',
    relativePath: 'abort.ts',
    workspaceFolder: 'D:\\repo'
  });
  await client.nextEvent('insert');
  client.close(); // abrupt TCP close mid-delivery without ack

  const result = await pending;
  const elapsed = Date.now() - start;
  assert.equal(result.delivered, false);
  assert.equal(result.reason, 'connection-lost');
  assert.equal(result.attempts, 1);
  assert.ok(elapsed < 2500, `disconnect should settle immediately without waiting full timeout, took ${elapsed}ms`);

  await pollUntil(() => server.getConnectionStatus().opencode.count === 0, 3000, 'health count drop to 0');
  const health = await callApi(server);
  assert.deepEqual(health.json.agents.opencode, { connected: false, count: 0 });
  assert.ok(sessionEvents > beforeEvents, 'onDidChangeSessions fired on disconnect');
});

test('same instanceId reconnect supersedes old stream, object-identity close guard protects new session', async (t) => {
  const server = await startTestServer(t, {});
  const instanceId = 'stable-instance-uuid';
  const firstClient = await connectClient(t, server, { agent: 'opencode', instanceId });
  const firstSessionId = firstClient.readyData.sessionId;

  // Reconnect with SAME instanceId and agent.
  const secondClient = await connectClient(t, server, { agent: 'opencode', instanceId });
  const secondSessionId = secondClient.readyData.sessionId;
  assert.notEqual(secondSessionId, firstSessionId, 'new sessionId generated per connect');

  // Old SSE stream was ended by server without client aborting.
  await firstClient.waitFor((c) => c.ended || c.closed, 3000, 'old stream ended after supersede');
  assert.equal(server.getConnectionStatus().opencode.count, 1, 'exactly one active session after supersede');

  // Wait past old socket close events to prove late close of old socket does not remove new session.
  await sleep(80);
  assert.equal(server.getConnectionStatus().opencode.count, 1);

  // Delivery goes to the NEW stream and can be acked.
  const pending = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\repo\\reconnected.ts',
    relativePath: 'reconnected.ts',
    workspaceFolder: 'D:\\repo'
  });
  const ins = (await secondClient.nextEvent('insert')).json;
  assert.equal(firstClient.insertEvents().length, 0);
  await postAck(server, { deliveryId: ins.deliveryId, requestId: ins.requestId, ok: true });
  assert.equal((await pending).delivered, true);

  // Same instanceId under DIFFERENT agent does NOT supersede.
  const dshSameInstance = await connectClient(t, server, { agent: 'dsh', instanceId });
  await sleep(50);
  assert.equal(server.getConnectionStatus().opencode.count, 1);
  assert.equal(server.getConnectionStatus().dsh.count, 1);
  assert.equal(secondClient.ended, false, 'different agent session unaffected');
  void dshSameInstance;
});

test('POST /v1/disconnect is idempotent, validates sessionId, settles pending on disconnect', async (t) => {
  const server = await startTestServer(t, { deliveryTimeoutMs: 8000 });
  const client = await connectClient(t, server);
  const sessionId = client.readyData.sessionId;

  const pending = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\repo\\dc.ts',
    relativePath: 'dc.ts',
    workspaceFolder: 'D:\\repo'
  });
  await client.nextEvent('insert');

  const r1 = await callApi(server, { method: 'POST', path: '/v1/disconnect', body: { sessionId } });
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.json, { ok: true });
  assert.deepEqual(await pending, { delivered: false, reason: 'connection-lost', attempts: 1 });

  // Second call for same sessionId -> 200 idempotent; unknown sessionId -> 200.
  const r2 = await callApi(server, { method: 'POST', path: '/v1/disconnect', body: { sessionId } });
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.json, { ok: true });
  const r3 = await callApi(server, { method: 'POST', path: '/v1/disconnect', body: { sessionId: 'unknown-session-id' } });
  assert.equal(r3.status, 200);
  assert.deepEqual(r3.json, { ok: true });

  assert.equal(server.getConnectionStatus().opencode.count, 0);

  for (const badBody of [{}, { sessionId: '' }, { sessionId: 123 }, { sessionId: 'x'.repeat(201) }]) {
    const bad = await callApi(server, { method: 'POST', path: '/v1/disconnect', body: badBody });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json, { ok: false, reason: 'invalid-body' });
  }
});

test('dispose resolves in-flight sendReference as disposed and closes SSE readers cleanly', async (t) => {
  const dir = makeTempDir();
  const server = new BridgeServer({
    port: 0,
    discoveryDir: dir,
    deliveryTimeoutMs: 20000,
    getWorkspaceFolders: () => [],
    getRpcResult: () => null
  });
  await server.start();
  t.after(async () => {
    await server.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const client = await connectClient(t, server);
  const pending = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\repo\\d.ts',
    relativePath: 'd.ts',
    workspaceFolder: 'D:\\repo'
  });
  await client.nextEvent('insert');
  const start = Date.now();
  await server.dispose();
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1500, `dispose took too long: ${elapsed}ms`);
  assert.deepEqual(await pending, { delivered: false, reason: 'disposed', attempts: 1 });
  await client.waitFor((c) => c.ended || c.closed || c.errored, 3000, 'SSE stream closed on dispose');
  assert.equal(server.getConnectionStatus().opencode.count, 0);
  assert.equal(fs.existsSync(server.getDescriptorPath()), false);
  // Port no longer listening.
  await assert.rejects(callApi(server), /ECONNREFUSED|socket hang up/);
});

test('/v1/rpc routes known methods with params, validates errors, never calls handler for unknown method', async (t) => {
  const calls = [];
  let folders = ['D:\\alpha', 'D:\\beta'];
  const server = await startTestServer(t, {
    getWorkspaceFolders: () => folders.slice(),
    getRpcResult: (method, params) => {
      calls.push({ method, params });
      if (method === 'getCurrentSelection') {
        if (params.boom === 'sync') throw new Error('selection boom');
        if (params.boom === 'async') return Promise.reject(new Error('async selection boom'));
        return {
          file: 'src/a.ts',
          absolutePath: 'D:\\repo\\src\\a.ts',
          startLine: 2,
          endLine: 4,
          isEmpty: false,
          text: 'hello'
        };
      }
      if (method === 'getOpenEditors') return [{ file: 'src/a.ts', isActive: true }];
      if (method === 'getWorkspaceFolders') return folders.slice();
      return null;
    }
  });

  const ws = await callApi(server, { method: 'POST', path: '/v1/rpc', body: { method: 'getWorkspaceFolders' } });
  assert.equal(ws.status, 200);
  assert.deepEqual(ws.json, { ok: true, result: ['D:\\alpha', 'D:\\beta'] });

  const sel = await callApi(server, { method: 'POST', path: '/v1/rpc', body: { method: 'getCurrentSelection', params: { extra: 42 } } });
  assert.equal(sel.status, 200);
  assert.equal(sel.json.ok, true);
  assert.deepEqual(sel.json.result, {
    file: 'src/a.ts',
    absolutePath: 'D:\\repo\\src\\a.ts',
    startLine: 2,
    endLine: 4,
    isEmpty: false,
    text: 'hello'
  });
  const lastSelCall = calls[calls.length - 1];
  assert.equal(lastSelCall.method, 'getCurrentSelection');
  assert.deepEqual(lastSelCall.params, { extra: 42 });

  const open = await callApi(server, { method: 'POST', path: '/v1/rpc', body: { method: 'getOpenEditors', params: {} } });
  assert.equal(open.status, 200);
  assert.deepEqual(open.json, { ok: true, result: [{ file: 'src/a.ts', isActive: true }] });

  const beforeUnknown = calls.length;
  const unknown = await callApi(server, { method: 'POST', path: '/v1/rpc', body: { method: 'formatDocument' } });
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.json, { ok: false, reason: 'unknown-method' });
  assert.equal(calls.length, beforeUnknown, 'getRpcResult must NOT be called for unknown methods');

  for (const badMethodBody of [{}, { method: '' }, { method: 42 }, { method: null }]) {
    const res = await callApi(server, { method: 'POST', path: '/v1/rpc', body: badMethodBody });
    assert.equal(res.status, 400);
    assert.deepEqual(res.json, { ok: false, reason: 'method-required' });
  }

  for (const badParams of [[], null, 'str', 123]) {
    const res = await callApi(server, { method: 'POST', path: '/v1/rpc', body: { method: 'getWorkspaceFolders', params: badParams } });
    assert.equal(res.status, 400);
    assert.deepEqual(res.json, { ok: false, reason: 'invalid-params' });
  }
  assert.equal(calls.length, beforeUnknown, 'getRpcResult must NOT be called for invalid params');

  const boomSync = await callApi(server, { method: 'POST', path: '/v1/rpc', body: { method: 'getCurrentSelection', params: { boom: 'sync' } } });
  assert.equal(boomSync.status, 500);
  assert.deepEqual(boomSync.json, { ok: false, reason: 'internal-error' });

  const boomAsync = await callApi(server, { method: 'POST', path: '/v1/rpc', body: { method: 'getCurrentSelection', params: { boom: 'async' } } });
  assert.equal(boomAsync.status, 500);
  assert.deepEqual(boomAsync.json, { ok: false, reason: 'internal-error' });

  // Changing workspaceFolders is reflected in subsequent RPC results.
  folders = ['D:\\gamma'];
  const ws2 = await callApi(server, { method: 'POST', path: '/v1/rpc', body: { method: 'getWorkspaceFolders' } });
  assert.deepEqual(ws2.json.result, ['D:\\gamma']);
});

test('ack omitted reason defaults to refused (non-ambiguous) and token never leaks to logs or wire errors', async (t) => {
  const logs = [];
  const server = await startTestServer(t, { logger: (m) => logs.push(m) });
  assert.equal(server.server.timeout, 0, 'http.Server timeout must be 0 for SSE');
  const token = server.getToken();
  const client = await connectClient(t, server);

  // Two sequential deliveries over the same SSE connection.
  const p1 = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\repo\\one.ts',
    relativePath: 'one.ts',
    workspaceFolder: 'D:\\repo'
  });
  const ins1 = (await client.nextEvent('insert')).json;
  await postAck(server, { deliveryId: ins1.deliveryId, requestId: ins1.requestId, ok: true });
  assert.equal((await p1).delivered, true);

  // ok:false with omitted reason defaults to 'refused' (whitelist -> ambiguous false -> loop exhausts with 'refused').
  const p2 = server.sendReference({
    agent: 'opencode',
    filePath: 'D:\\repo\\two.ts',
    relativePath: 'two.ts',
    workspaceFolder: 'D:\\repo'
  });
  const ins2 = (await client.nextEvent('insert')).json;
  assert.notEqual(ins2.requestId, ins1.requestId);
  assert.notEqual(ins2.deliveryId, ins1.deliveryId);
  const extraFieldAck = await postAck(server, {
    deliveryId: ins2.deliveryId,
    requestId: ins2.requestId,
    ok: false,
    unknownExtra: 'ignored'
  });
  assert.equal(extraFieldAck.status, 200);
  assert.deepEqual(await p2, { delivered: false, reason: 'refused', attempts: 1 });

  // Trigger a range of error responses and confirm none echo the token and headers stay non-CORS.
  for (const reqOpts of [
    { token: null },
    { token: 'wrong' },
    { path: '/nope' },
    { method: 'OPTIONS', path: '/v1/health' },
    { method: 'POST', path: '/v1/ack', body: { ok: 'bad' } }
  ]) {
    const res = await callApi(server, reqOpts);
    assert.ok(res.status >= 400);
    assert.ok(!res.text.includes(token), `error body leaked token: ${res.text}`);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
  await server.dispose();
  assert.ok(!logs.join('\n').includes(token), 'logger output must never contain token');
  assert.ok(!logs.some((l) => l.toLowerCase().includes('authorization')), 'logger output must not include authorization header');
});

test('preferred port EADDRINUSE falls back to ephemeral port and writes actual port descriptor', async (t) => {
  const occupied = net.createServer((sock) => sock.destroy());
  await new Promise((resolve, reject) => {
    occupied.once('error', reject);
    occupied.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => occupied.close(resolve)));
  const busyPort = occupied.address().port;

  const logs = [];
  const server = await startTestServer(t, { port: busyPort, logger: (m) => logs.push(m) });
  assert.notEqual(server.getPort(), busyPort);
  assert.ok(server.getPort() >= 1 && server.getPort() <= 65535);
  assert.equal(server.getOrigin(), `http://127.0.0.1:${server.getPort()}`);
  const descriptor = JSON.parse(fs.readFileSync(server.getDescriptorPath(), 'utf8'));
  assert.equal(descriptor.port, server.getPort());
  assert.equal(descriptor.origin, server.getOrigin());
  assert.ok(logs.some((line) => /falling back|ephemeral|in use/i.test(line)), 'logger warned about fallback');

  const health = await callApi(server);
  assert.equal(health.status, 200);
  assert.equal(health.json.port, undefined); // health spec keys exact: ok, app, protocolVersion, pid, startedAt, workspaceFolders, agents
  assert.deepEqual(Object.keys(health.json).sort(), ['agents', 'app', 'ok', 'pid', 'protocolVersion', 'startedAt', 'workspaceFolders']);
});
