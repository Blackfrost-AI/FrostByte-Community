import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeWindowState, readWindowState, saveWindowState } from '../src/main/window-state.js';

const display = { x: 0, y: 0, width: 1920, height: 1080 };
const fallback = { width: 1400, height: 900 };

test('invalid or missing window state falls back to a usable default', () => {
  assert.deepEqual(normalizeWindowState(null, { displays: [display], fallback }), { width: 1400, height: 900, maximized: false });
  assert.deepEqual(normalizeWindowState({ width: -10, height: 1.5 }, { displays: [display], fallback }), { width: 1400, height: 900, maximized: false });
  assert.deepEqual(normalizeWindowState([], { displays: [display], fallback }), { width: 1400, height: 900, maximized: false });
});

test('window state clamps oversized dimensions and preserves a valid on-screen position', () => {
  assert.deepEqual(normalizeWindowState({ width: 1600, height: 1000, x: 40, y: 50, maximized: true }, { displays: [display], fallback }), {
    width: 1600, height: 1000, x: 40, y: 50, maximized: true,
  });
  assert.deepEqual(normalizeWindowState({ width: 999999, height: 999999 }, { displays: [display], fallback }), {
    width: 1400, height: 900, maximized: false,
  });
});

test('an off-screen saved position is discarded instead of opening an invisible window', () => {
  assert.deepEqual(normalizeWindowState({ width: 1200, height: 800, x: 5000, y: 5000 }, { displays: [display], fallback }), {
    width: 1200, height: 800, maximized: false,
  });
  assert.deepEqual(normalizeWindowState({ width: 1200, height: 800, x: -1000, y: 0 }, { displays: [display], fallback }), {
    width: 1200, height: 800, x: -1000, y: 0, maximized: false,
  });
});

test('window state round-trips through disk and tolerates corruption', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-window-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'window-state.json');
  saveWindowState(file, { width: 1280, height: 720, x: 10, y: 20, maximized: true }, { displays: [display], fallback });
  assert.deepEqual(readWindowState(file, { displays: [display], fallback }), { width: 1280, height: 720, x: 10, y: 20, maximized: true });
  fs.writeFileSync(file, '{not json');
  assert.deepEqual(readWindowState(file, { displays: [display], fallback }), { width: 1400, height: 900, maximized: false });
});
