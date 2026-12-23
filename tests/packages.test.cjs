const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PROTOCOL_SPEC_URL, PROTOCOL_VERSION, defaultAmbiguous } = require('../out/server.js');

const root = path.resolve(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const json = (relative) => JSON.parse(read(relative));
const installScript = path.join(root, 'scripts', 'install-extension.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('standalone VS Code extension manifest has the new identity, layout and commands', () => {
  const manifest = json('package.json');
  assert.equal(manifest.name, 'vscode-agent-bridge');
  assert.equal(manifest.displayName, 'Agent Bridge');
  assert.equal(manifest.description, 'Send file and line references from VS Code to OpenCode or DSH over one local bridge protocol.');
  assert.equal(manifest.publisher, 'local');
  assert.equal(manifest.version, '0.1.1');
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.icon, 'images/icon.png');
  assert.deepEqual(manifest.keywords, ['vscode', 'opencode', 'dsh', 'agent-bridge', 'ai']);
  assert.deepEqual(manifest.categories, ['Other']);
  assert.deepEqual(manifest.engines, { vscode: '^1.85.0' });
  assert.equal(manifest.main, './out/extension.js');
  assert.deepEqual(manifest.activationEvents, ['onStartupFinished']);
  assert.equal(manifest.type, undefined, 'package must stay CommonJS (no type field)');

  assert.deepEqual(manifest.contributes.commands, [
    { command: 'vscodeAgentBridge.insertFileReference', title: 'Agent Bridge: Insert File Reference' },
    { command: 'vscodeAgentBridge.showHistory', title: 'Agent Bridge: Show Insert History' }
  ]);
  assert.deepEqual(manifest.contributes.keybindings, [
    { command: 'vscodeAgentBridge.insertFileReference', key: 'ctrl+alt+k', mac: 'cmd+alt+k' }
  ]);
  assert.deepEqual(manifest.contributes.viewsContainers.panel, [
    { id: 'vscodeAgentBridgePanel', title: 'Agent Bridge', icon: '$(history)' }
  ]);
  assert.deepEqual(manifest.contributes.views.vscodeAgentBridgePanel, [
    { type: 'webview', id: 'vscodeAgentBridge.history', name: 'Agent Bridge' }
  ]);
  assert.equal(manifest.contributes.configuration.title, 'Agent Bridge');

  assert.equal(manifest.scripts.build, 'tsc -p tsconfig.json');
  assert.equal(manifest.scripts.check, 'tsc -p tsconfig.json --noEmit');
  assert.ok(manifest.scripts.test.startsWith('npm run build && node --test'));
  for (const file of ['tests/targets.test.cjs', 'tests/server.test.cjs', 'tests/packages.test.cjs']) {
    assert.ok(manifest.scripts.test.includes(file), `test script must explicitly include ${file}`);
    assert.ok(fs.existsSync(path.join(root, file)), `missing ${file}`);
  }
  assert.equal(manifest.scripts['install-extension'], 'npm run build && node scripts/install-extension.mjs');
});

test('tsconfig is standalone, .gitignore and build outputs are in place', () => {
  const tsconfig = json('tsconfig.json');
  assert.equal(tsconfig.extends, undefined, 'tsconfig.json must not extend parent paths');
  assert.equal(tsconfig.compilerOptions.rootDir, 'src');
  assert.equal(tsconfig.compilerOptions.outDir, 'out');
  assert.equal(tsconfig.compilerOptions.module, 'commonjs');
  assert.equal(tsconfig.compilerOptions.target, 'ES2022');
  assert.equal(tsconfig.compilerOptions.strict, true);
  assert.equal(tsconfig.compilerOptions.noUncheckedIndexedAccess, true);

  const gitignore = read('.gitignore');
  for (const entry of ['node_modules/', 'out/', '*.vsix', '*.log']) {
    assert.ok(gitignore.split(/\r?\n/).includes(entry), `.gitignore must list ${entry}`);
  }
  assert.ok(!gitignore.includes('package-lock.json'), 'package-lock.json must not be ignored');
  assert.ok(fs.existsSync(path.join(root, 'package-lock.json')), 'package-lock.json must exist');

  for (const file of ['out/extension.js', 'out/server.js', 'out/targets.js', 'out/history.js', 'out/historyPanel.js', 'images/icon.png', 'LICENSE', 'README.md', 'README.en.md']) {
    assert.ok(fs.existsSync(path.join(root, file)), `expected built/present file ${file}`);
  }

  const extensionSrc = read('src/extension.ts');
  const serverSrc = read('src/server.ts');
  assert.ok(!serverSrc.includes("from 'vscode'") && !serverSrc.includes('require(\'vscode\')'), 'server.ts must not import vscode');
  assert.ok(!serverSrc.includes("from './dshClient'") && !extensionSrc.includes('mcp-shim'), 'legacy modules must not be referenced');
  assert.ok(extensionSrc.includes('vscodeAgentBridge.insertFileReference'));
  assert.ok(extensionSrc.includes('vscodeAgentBridge.history.focus'));
  assert.ok(extensionSrc.includes("'Agent Bridge: no active editor / file not in workspace'") || extensionSrc.includes('"Agent Bridge: no active editor / file not in workspace"'));

  const historySrc = read('src/history.ts');
  assert.ok(historySrc.includes('vscodeAgentBridge.history'));
  assert.ok(historySrc.includes('MAX_ITEMS = 500'));
  const panelSrc = read('src/historyPanel.ts');
  for (const needle of ['.radio-mark', '.agent-dot', 'vscodeAgentBridge.agentTarget', 'copySelected', 'moveItem', 'nonce-', '3000']) {
    assert.ok(panelSrc.includes(needle), `historyPanel.ts must contain ${needle}`);
  }
});

test('install script copies out/ layout to temp extensions dir and cleans versions safely', (t) => {
  const extensionsDir = makeTempDir('agent-bridge-ext-');
  t.after(() => fs.rmSync(extensionsDir, { recursive: true, force: true }));

  const targetDir = path.join(extensionsDir, 'local.vscode-agent-bridge-0.1.1');
  const olderDir = path.join(extensionsDir, 'local.vscode-agent-bridge-0.0.5');
  const legacyMine = path.join(extensionsDir, 'local.my-vscode-agent-bridge-0.0.1');
  const legacyOpencode = path.join(extensionsDir, 'local.opencode-bridge-0.0.1');
  const legacyCao = path.join(extensionsDir, 'local.cao-agent-bridge-0.0.1');
  const unrelated = path.join(extensionsDir, 'someone.else-9.9.9');

  for (const dir of [olderDir, legacyMine, legacyOpencode, legacyCao, unrelated]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'marker.txt'), 'keep', 'utf8');
  }
  // Pre-existing target with a stale file that must be cleaned on replace.
  fs.mkdirSync(path.join(targetDir, 'out'), { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'out', 'stale.js'), 'stale', 'utf8');

  // Run 1: default flags -> cleans own older/target versions, leaves legacy & unrelated alone.
  const run1 = spawnSync(process.execPath, [installScript, '--extensions-dir', extensionsDir], {
    cwd: root,
    encoding: 'utf8'
  });
  assert.equal(run1.status, 0, `install failed: ${run1.stderr}`);
  assert.ok(run1.stdout.includes(targetDir), 'stdout prints target directory');
  assert.ok(run1.stdout.includes('Reload VS Code'), 'stdout prints reload reminder');

  assert.equal(fs.existsSync(olderDir), false, 'older version of same extension removed');
  assert.equal(fs.existsSync(path.join(targetDir, 'out', 'stale.js')), false, 'old target dir replaced');
  assert.equal(fs.existsSync(path.join(targetDir, 'out', 'extension.js')), true, 'out/extension.js preserved under out/');
  assert.equal(fs.existsSync(path.join(targetDir, 'out', 'server.js')), true, 'out/server.js copied');
  assert.equal(fs.existsSync(path.join(targetDir, 'out', 'targets.js')), true, 'out/targets.js copied');
  assert.equal(fs.existsSync(path.join(targetDir, 'extension.js')), false, 'no flattened root extension.js');
  const installedManifest = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8'));
  assert.equal(installedManifest.main, './out/extension.js');
  assert.ok(fs.existsSync(path.join(targetDir, 'README.md')));
  assert.ok(fs.existsSync(path.join(targetDir, 'README.en.md')));
  assert.ok(fs.existsSync(path.join(targetDir, 'LICENSE')));
  assert.ok(fs.existsSync(path.join(targetDir, 'images', 'icon.png')));

  for (const dir of [legacyMine, legacyOpencode, legacyCao, unrelated]) {
    assert.equal(fs.existsSync(path.join(dir, 'marker.txt')), true, `without --remove-legacy must not touch ${path.basename(dir)}`);
  }

  // Run 2: --remove-legacy removes only the legacy prefixes and still leaves unrelated alone.
  const run2 = spawnSync(process.execPath, [installScript, '--extensions-dir', extensionsDir, '--remove-legacy'], {
    cwd: root,
    encoding: 'utf8'
  });
  assert.equal(run2.status, 0, `install --remove-legacy failed: ${run2.stderr}`);
  for (const dir of [legacyMine, legacyOpencode, legacyCao]) {
    assert.equal(fs.existsSync(dir), false, `legacy dir removed: ${path.basename(dir)}`);
  }
  assert.equal(fs.existsSync(path.join(unrelated, 'marker.txt')), true, 'unrelated extension still untouched');
  assert.equal(fs.existsSync(path.join(targetDir, 'out', 'extension.js')), true);

  // Run 3: VSCODE_EXTENSIONS_DIR env override works.
  const envDir = makeTempDir('agent-bridge-env-ext-');
  t.after(() => fs.rmSync(envDir, { recursive: true, force: true }));
  const run3 = spawnSync(process.execPath, [installScript], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, VSCODE_EXTENSIONS_DIR: envDir }
  });
  assert.equal(run3.status, 0, `env override install failed: ${run3.stderr}`);
  assert.ok(fs.existsSync(path.join(envDir, 'local.vscode-agent-bridge-0.1.1', 'out', 'extension.js')));

  // Run 4: missing build output produces a clear failure telling user to build.
  const fakeRepo = makeTempDir('agent-bridge-fake-repo-');
  t.after(() => fs.rmSync(fakeRepo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(fakeRepo, 'scripts'), { recursive: true });
  fs.copyFileSync(installScript, path.join(fakeRepo, 'scripts', 'install-extension.mjs'));
  fs.copyFileSync(path.join(root, 'package.json'), path.join(fakeRepo, 'package.json'));
  const fakeExtDir = path.join(fakeRepo, 'ext-target');
  const run4 = spawnSync(process.execPath, [path.join(fakeRepo, 'scripts', 'install-extension.mjs'), '--extensions-dir', fakeExtDir], {
    encoding: 'utf8'
  });
  assert.notEqual(run4.status, 0, 'missing out/ must exit non-zero');
  assert.match(run4.stderr, /npm run build/);
  assert.equal(fs.existsSync(fakeExtDir), false, 'must fail before modifying extensions dir');
});

test('spec sync: PROTOCOL.md §6 endpoints, URL, version and ambiguous table match server', () => {
  const spec = read('docs/PROTOCOL.md');
  const serverSrc = read('src/server.ts');

  // Parse §6 endpoint headings: `### 6.x \`METHOD /v1/path\``
  const endpointRegex = /^###\s+6\.\d+\s+`([A-Z]+)\s+(\/v1\/[a-z]+)`/gm;
  const specEndpoints = [];
  let match;
  while ((match = endpointRegex.exec(spec)) !== null) {
    specEndpoints.push({ method: match[1], path: match[2] });
  }
  assert.deepEqual(specEndpoints, [
    { method: 'GET', path: '/v1/health' },
    { method: 'POST', path: '/v1/connect' },
    { method: 'POST', path: '/v1/ack' },
    { method: 'POST', path: '/v1/disconnect' },
    { method: 'POST', path: '/v1/rpc' }
  ]);
  assert.ok(spec.includes('共 **5 个端点**'));

  // Parse server case labels and method checks.
  const caseBlocks = serverSrc.split(/\n\s*case '/).slice(1).map((chunk) => "case '" + chunk);
  const serverRoutes = [];
  for (const block of caseBlocks) {
    const caseMatch = /^case '(\/v1\/[a-z]+)':/.exec(block);
    if (!caseMatch) continue;
    const methodMatch = /if \(method !== '(GET|POST)'\)/.exec(block);
    assert.ok(methodMatch, `route ${caseMatch[1]} must check allowed method`);
    serverRoutes.push({ method: methodMatch[1], path: caseMatch[1] });
  }
  assert.deepEqual(serverRoutes, specEndpoints, 'server routes must match spec §6 endpoints exactly (same paths & methods)');

  assert.ok(spec.includes('https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md'));
  assert.equal(PROTOCOL_SPEC_URL, 'https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md');
  assert.equal(PROTOCOL_VERSION, 1);
  assert.ok(spec.includes('`protocolVersion`'));
  assert.ok(spec.includes('VSCODE_AGENT_BRIDGE_DISCOVERY_DIR'));

  const section94 = spec.slice(spec.indexOf('### 9.4'), spec.indexOf('## 10.'));
  assert.ok(section94.length > 0, 'spec must contain §9.4 ambiguous section');
  const whitelistReasons = [
    'busy', 'no-input', 'composer-not-found', 'stale-session', 'draft-changed',
    'no-native-input', 'native-error', 'no-subscriber', 'expired', 'refused', 'unavailable'
  ];
  for (const reason of whitelistReasons) {
    assert.ok(section94.includes(`\`${reason}\``), `whitelist reason ${reason} must appear in spec §9.4`);
    assert.equal(defaultAmbiguous(reason), false, `defaultAmbiguous('${reason}') must be false`);
  }
  for (const reason of ['timeout', 'connection-lost', 'partial-line-text', 'client-error', 'disposed', 'composer-insert-failed', 'some-unknown-reason']) {
    assert.equal(defaultAmbiguous(reason), true, `defaultAmbiguous('${reason}') must default to true`);
  }
  assert.ok(section94.includes('`partial-line-text`') && section94.includes('`composer-insert-failed`'));

  for (const reason of [
    'forbidden-host', 'forbidden-origin', 'unauthorized', 'unknown-route', 'method-not-allowed',
    'body-too-large', 'invalid-body', 'invalid-connect', 'unsupported-protocol-version', 'invalid-ack',
    'unknown-delivery', 'method-required', 'invalid-params', 'unknown-method', 'internal-error',
    'server-disposed', 'no-candidates', 'connection-lost', 'disposed', 'timeout', 'refused'
  ]) {
    assert.ok(spec.includes(reason), `spec must mention reason '${reason}'`);
    assert.ok(serverSrc.includes(`'${reason}'`), `server.ts must emit/use reason '${reason}'`);
  }
});
