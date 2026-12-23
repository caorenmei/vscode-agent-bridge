const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  AGENT_TARGETS,
  EMPTY_CONNECTION_STATUS,
  buildDshReference,
  formatClipboardReferences,
  formatDshReference,
  formatOpencodeReference,
  isAgentTarget,
  matchesDirectory,
  normalizePath,
  parseAgentTarget,
  targetAfterClick,
  toPosix
} = require('../out/targets.js');
const { computeLegacyTargetMigration } = require('../out/migration.js');

const root = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('opencode references keep the existing relative path and line format', () => {
  assert.equal(formatOpencodeReference('src/app.ts'), '@src/app.ts');
  assert.equal(formatOpencodeReference('src\\app.ts', { startLine: 12, endLine: 12 }), '@src/app.ts#L12');
  assert.equal(formatOpencodeReference('src\\app.ts', { startLine: 12, endLine: 20 }), '@src/app.ts#L12-20');
  assert.equal(toPosix('a\\b\\c'), 'a/b/c');
});

test('clipboard references always use the standard relative format with trailing space', () => {
  const single = formatOpencodeReference('src/app.ts', { startLine: 7, endLine: 7 });
  const range = formatOpencodeReference('src/app.ts', { startLine: 7, endLine: 12 });
  const plain = formatOpencodeReference('README.md');
  assert.equal(formatClipboardReferences([single]), '@src/app.ts#L7 ');
  assert.equal(formatClipboardReferences([range, plain]), '@src/app.ts#L7-12 @README.md ');
  assert.equal(formatClipboardReferences([]), '');
});

test('DSH references use a native absolute mention plus separate line text', () => {
  assert.equal(formatDshReference('D:\\repo\\src\\app.ts', 'src/app.ts'), '@D:\\repo\\src\\app.ts');
  assert.equal(
    formatDshReference('D:\\repo\\src\\app.ts', 'src/app.ts', { startLine: 7, endLine: 7 }),
    '@D:\\repo\\src\\app.ts (line 7)'
  );
  assert.equal(
    formatDshReference('D:\\repo\\src\\app.ts', 'src/app.ts', { startLine: 7, endLine: 12 }),
    '@D:\\repo\\src\\app.ts (lines 7-12)'
  );
});

test('DSH native reference parts keep a short label and a separate line suffix', () => {
  assert.deepEqual(
    buildDshReference('d:/repo/src/app.ts', 'src/app.ts', { startLine: 7, endLine: 12 }),
    {
      text: '@D:\\repo\\src\\app.ts (lines 7-12)',
      mention: '@D:\\repo\\src\\app.ts',
      label: 'app.ts',
      lineText: '(lines 7-12)'
    }
  );
  assert.deepEqual(
    buildDshReference('D:\\repo\\README.md', 'README.md'),
    {
      text: '@D:\\repo\\README.md',
      mention: '@D:\\repo\\README.md',
      label: 'README.md',
      lineText: ''
    }
  );
});

test('DSH references quote whitespace and fall back when the mention grammar cannot carry a path', () => {
  assert.equal(
    formatDshReference('D:\\repo\\my file.ts', 'my file.ts', { startLine: 3, endLine: 4 }),
    '@"D:\\repo\\my file.ts" (lines 3-4)'
  );
  assert.equal(
    formatDshReference('D:\\repo\\bad"name.ts', 'bad"name.ts', { startLine: 3, endLine: 3 }),
    '`bad"name.ts` (line 3)'
  );
  assert.equal(
    formatDshReference('D:\\repo\\tick`name.ts', 'tick`name.ts'),
    '@D:\\repo\\tick`name.ts'
  );
  assert.deepEqual(
    buildDshReference('D:\\repo\\bad"name.ts', 'dir/bad`tick.ts', { startLine: 5, endLine: 8 }),
    { text: '`dir/bad\\`tick.ts` (lines 5-8)', lineText: '(lines 5-8)' }
  );
  const controlPart = buildDshReference('D:\\repo\\bad\u0001name.ts', 'bad.ts');
  assert.equal(controlPart.mention, undefined);
  assert.equal(controlPart.label, undefined);
  assert.equal(controlPart.lineText, '');
});

test('path matching uses normalized segment boundaries and case-insensitive paths', () => {
  assert.equal(normalizePath('D:\\Repo\\Folder\\'), 'd:/repo/folder');
  assert.equal(normalizePath(''), '');
  assert.equal(matchesDirectory('D:\\Repo\\src\\a.ts', 'd:/repo'), true);
  assert.equal(matchesDirectory('/repo/src/a.ts', '/repo/'), true);
  assert.equal(matchesDirectory('/repo2/a.ts', '/repo'), false);
  assert.equal(matchesDirectory('/repo/a.ts', '/repo/a.ts'), true);
  assert.equal(matchesDirectory('/repo/a.ts', ''), false);
  assert.equal(matchesDirectory('', '/repo'), false);
});

test('agent selection is a single toggleable value with none as a real state', () => {
  assert.equal(isAgentTarget('opencode'), true);
  assert.equal(isAgentTarget('dsh'), true);
  assert.equal(isAgentTarget('none'), true);
  assert.equal(isAgentTarget('other'), false);
  assert.deepEqual(AGENT_TARGETS, ['opencode', 'dsh', 'none']);
  assert.equal(parseAgentTarget('dsh'), 'dsh');
  assert.equal(parseAgentTarget('none'), 'none');
  assert.equal(parseAgentTarget('unexpected'), 'opencode');
  assert.equal(parseAgentTarget(undefined), 'opencode');
  assert.equal(targetAfterClick('opencode', 'dsh'), 'dsh');
  assert.equal(targetAfterClick('dsh', 'dsh'), 'none');
  assert.equal(targetAfterClick('none', 'opencode'), 'opencode');
  assert.deepEqual(EMPTY_CONNECTION_STATUS, {
    opencode: { connected: false, count: 0 },
    dsh: { connected: false, count: 0 }
  });
});

test('manifest exposes only vscodeAgentBridge IDs and expected defaults (no legacy keys)', () => {
  const props = manifest.contributes.configuration.properties;
  assert.deepEqual(Object.keys(props).sort(), [
    'vscodeAgentBridge.agentTarget',
    'vscodeAgentBridge.candidateAckTimeoutMs',
    'vscodeAgentBridge.copyToClipboard',
    'vscodeAgentBridge.deliveryTimeoutMs',
    'vscodeAgentBridge.discoveryDir',
    'vscodeAgentBridge.port'
  ]);
  assert.ok(!Object.keys(props).some((k) => k.startsWith('opencodeBridge.') || k.endsWith('sendToTui')));

  assert.equal(props['vscodeAgentBridge.agentTarget'].type, 'string');
  assert.deepEqual(props['vscodeAgentBridge.agentTarget'].enum, ['opencode', 'dsh', 'none']);
  assert.equal(props['vscodeAgentBridge.agentTarget'].default, 'opencode');

  assert.equal(props['vscodeAgentBridge.copyToClipboard'].type, 'boolean');
  assert.equal(props['vscodeAgentBridge.copyToClipboard'].default, true);

  assert.deepEqual(
    [props['vscodeAgentBridge.port'].type, props['vscodeAgentBridge.port'].minimum, props['vscodeAgentBridge.port'].maximum, props['vscodeAgentBridge.port'].default],
    ['integer', 0, 65535, 0]
  );
  assert.deepEqual(
    [props['vscodeAgentBridge.deliveryTimeoutMs'].type, props['vscodeAgentBridge.deliveryTimeoutMs'].minimum, props['vscodeAgentBridge.deliveryTimeoutMs'].maximum, props['vscodeAgentBridge.deliveryTimeoutMs'].default],
    ['integer', 500, 30000, 4000]
  );
  assert.deepEqual(
    [props['vscodeAgentBridge.candidateAckTimeoutMs'].type, props['vscodeAgentBridge.candidateAckTimeoutMs'].minimum, props['vscodeAgentBridge.candidateAckTimeoutMs'].maximum, props['vscodeAgentBridge.candidateAckTimeoutMs'].default],
    ['integer', 200, 30000, 2000]
  );
  assert.equal(props['vscodeAgentBridge.discoveryDir'].type, 'string');
  assert.equal(props['vscodeAgentBridge.discoveryDir'].default, '');
});

test('legacy migration migrates explicit agentTarget and respects explicit new settings', () => {
  assert.deepEqual(
    computeLegacyTargetMigration({
      newAgentTarget: { globalValue: undefined, workspaceValue: undefined },
      legacyAgentTarget: { globalValue: 'dsh' },
      legacySendToTui: { globalValue: false }
    }),
    { agentTarget: { value: 'dsh', level: 'global' } }
  );
  // Workspace-scoped explicit value is preserved with its level.
  assert.deepEqual(
    computeLegacyTargetMigration({
      legacyAgentTarget: { workspaceValue: 'opencode' }
    }).agentTarget,
    { value: 'opencode', level: 'workspace' }
  );
  // Explicit new value at any scope blocks legacy migration for that key.
  for (const scope of ['globalValue', 'workspaceValue', 'workspaceFolderValue']) {
    const plan = computeLegacyTargetMigration({
      newAgentTarget: { [scope]: 'none' },
      legacyAgentTarget: { globalValue: 'dsh' },
      legacySendToTui: { globalValue: false }
    });
    assert.equal(plan.agentTarget, undefined);
  }
});

test('legacy sendToTui=false migrates to none only when explicit', () => {
  assert.deepEqual(
    computeLegacyTargetMigration({
      legacySendToTui: { globalValue: false }
    }).agentTarget,
    { value: 'none', level: 'global' }
  );
  assert.deepEqual(
    computeLegacyTargetMigration({
      legacyAgentTarget: { globalValue: 'invalid-agent' },
      legacySendToTui: { workspaceValue: false }
    }).agentTarget,
    { value: 'none', level: 'workspace' }
  );
  // Non-explicit sendToTui (inspect returns undefined values) is NOT migrated.
  assert.deepEqual(
    computeLegacyTargetMigration({
      legacySendToTui: { globalValue: undefined, workspaceValue: undefined }
    }),
    {}
  );
});

test('legacy copyToClipboard migrates independently of agentTarget', () => {
  assert.deepEqual(
    computeLegacyTargetMigration({
      legacyCopyToClipboard: { globalValue: false }
    }),
    { copyToClipboard: { value: false, level: 'global' } }
  );
  assert.deepEqual(
    computeLegacyTargetMigration({
      newCopyToClipboard: { workspaceValue: true },
      legacyCopyToClipboard: { globalValue: false }
    }),
    {}
  );
  assert.deepEqual(
    computeLegacyTargetMigration({
      legacyCopyToClipboard: { globalValue: 'not-a-boolean' }
    }),
    {}
  );
});
