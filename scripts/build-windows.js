import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { assertWindowsNativeDependencies } = require('../build/windows-native.cjs');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rawArgs = process.argv.slice(2);
const forwarded = [];
let prepackaged = null;
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--prepackaged') {
    const value = rawArgs[i + 1];
    if (!value || value.startsWith('--')) throw new Error('--prepackaged requires a directory argument.');
    prepackaged = value;
    i += 1;
    continue;
  }
  forwarded.push(rawArgs[i]);
}
const nativeRoot = prepackaged !== null
  ? path.join(path.resolve(prepackaged), 'resources/app.asar.unpacked')
  : root;
assertWindowsNativeDependencies(nativeRoot);
const cli = require.resolve('electron-builder/out/cli/cli.js');
const args = [cli, '--win', '--x64', ...forwarded, '--publish', 'never'];
const result = spawnSync(process.execPath, args, {
  env: { ...process.env, ELECTRON_BUILDER_7Z_FILTER: 'BCJ' },
  stdio: 'inherit',
  windowsHide: true,
});

if (result.error) throw result.error;
if (result.signal) {
  const signalNumber = os.constants.signals[result.signal];
  process.exitCode = signalNumber ? 128 + signalNumber : 1;
} else {
  process.exitCode = result.status ?? 1;
}
