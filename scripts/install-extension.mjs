// Copies the built standalone extension into a VS Code extensions directory as a
// real directory laid out with out/ intact:
//   <extensionsDir>/<publisher>.<name>-<version>/package.json
//   <extensionsDir>/<publisher>.<name>-<version>/out/extension.js
//
// Usage:
//   node scripts/install-extension.mjs [--remove-legacy] [--extensions-dir <dir>]
// Environment:
//   VSCODE_EXTENSIONS_DIR  Overrides the default ~/.vscode/extensions directory.
// Flags:
//   --remove-legacy  Also remove legacy local.my-vscode-agent-bridge-*, local.opencode-bridge-*
//                    and local.cao-agent-bridge-* folders (never removed without this flag).

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const options = { removeLegacy: false, extensionsDir: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--remove-legacy') {
      options.removeLegacy = true;
    } else if (arg === '--extensions-dir') {
      const value = argv[i + 1];
      if (!value) {
        console.error('Missing value for --extensions-dir');
        process.exit(1);
      }
      options.extensionsDir = value;
      i += 1;
    } else if (arg.startsWith('--extensions-dir=')) {
      options.extensionsDir = arg.slice('--extensions-dir='.length);
      if (!options.extensionsDir) {
        console.error('Missing value for --extensions-dir');
        process.exit(1);
      }
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }
  return options;
}

function removeExisting(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    // Unlink only the link itself, never its target directory.
    try {
      fs.unlinkSync(target);
    } catch {
      fs.rmdirSync(target);
    }
    return;
  }
  if (stat.isDirectory()) {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

const options = parseArgs(process.argv.slice(2));

const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
if (
  typeof manifest.publisher !== 'string'
  || typeof manifest.name !== 'string'
  || typeof manifest.version !== 'string'
) {
  console.error('package.json must define publisher, name and version');
  process.exit(1);
}

const sourceOut = path.join(repoRoot, 'out');
const requiredOutputs = ['extension.js', 'server.js', 'targets.js'];
for (const file of requiredOutputs) {
  if (!fs.existsSync(path.join(sourceOut, file))) {
    console.error(`Missing build output out/${file}; run "npm run build" first.`);
    process.exit(1);
  }
}

const extensionId = `${manifest.publisher}.${manifest.name}`;
const targetName = `${extensionId}-${manifest.version}`;

const rawExtensionsDir = options.extensionsDir
  || process.env.VSCODE_EXTENSIONS_DIR
  || path.join(os.homedir(), '.vscode', 'extensions');
const extensionsDir = path.resolve(rawExtensionsDir);
if (extensionsDir === path.parse(extensionsDir).root) {
  console.error(`Refusing to use filesystem root as extensions directory: ${extensionsDir}`);
  process.exit(1);
}
const targetDir = path.join(extensionsDir, targetName);

fs.mkdirSync(extensionsDir, { recursive: true });

// Remove older versions of this extension (every <publisher>.<name>-* except target).
for (const entry of fs.readdirSync(extensionsDir)) {
  if (!entry.startsWith(`${extensionId}-`)) continue;
  const fullPath = path.join(extensionsDir, entry);
  if (path.resolve(fullPath) === path.resolve(targetDir)) continue;
  removeExisting(fullPath);
}

// Replace target directory (or unlink symlink if one exists).
removeExisting(targetDir);

// Optional legacy cleanup: only when --remove-legacy is explicitly passed.
if (options.removeLegacy) {
  const legacyPrefixes = [
    'local.my-vscode-agent-bridge-',
    'local.opencode-bridge-',
    'local.cao-agent-bridge-'
  ];
  for (const entry of fs.readdirSync(extensionsDir)) {
    if (legacyPrefixes.some((prefix) => entry.startsWith(prefix))) {
      removeExisting(path.join(extensionsDir, entry));
    }
  }
}

fs.mkdirSync(targetDir, { recursive: true });

for (const name of ['package.json', 'README.md', 'README.en.md', 'LICENSE']) {
  const source = path.join(repoRoot, name);
  if (fs.existsSync(source)) {
    fs.copyFileSync(source, path.join(targetDir, name));
  }
}
const sourceImages = path.join(repoRoot, 'images');
if (fs.existsSync(sourceImages)) {
  fs.cpSync(sourceImages, path.join(targetDir, 'images'), { recursive: true });
}
// Preserve out/ subfolder layout to match package.json "main": "./out/extension.js".
fs.cpSync(sourceOut, path.join(targetDir, 'out'), { recursive: true });

console.log(`Installed ${extensionId}@${manifest.version} to ${targetDir}`);
console.log('Reload VS Code windows (Developer: Reload Window) to pick up the new version.');
