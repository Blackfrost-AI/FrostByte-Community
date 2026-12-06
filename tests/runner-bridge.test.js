import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  exportToLmStudio,
  exportToOllama,
  findOllamaBinary,
  sanitizeOllamaTag,
  unlinkLmStudioExport,
  zeroCopyLinkFile,
} from '../src/main/runner-bridge.js';

test('sanitizeOllamaTag produces clean, injection-free model tags', () => {
  assert.equal(sanitizeOllamaTag('Qwen/Qwen3-8B-Q4_K_M'), 'qwen-qwen3-8b-q4_k_m');
  assert.equal(sanitizeOllamaTag('my-model:q4_k_m'), 'my-model:q4_k_m');
  assert.equal(sanitizeOllamaTag('../../../evil; rm -rf /'), 'evil-rm-rf');
});

test('zeroCopyLinkFile creates a 0-extra-byte hardlink and preserves original bytes', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-zc-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const src = path.join(dir, 'model.gguf');
  const dst = path.join(dir, 'linked.gguf');
  await fs.writeFile(src, 'GGUF-TEST-DATA');

  const res = await zeroCopyLinkFile(src, dst);
  assert.equal(res.method, 'hardlink');
  assert.equal(res.extraBytes, 0);
  assert.equal(res.savedBytes, 14);
  const [stSrc, stDst] = await Promise.all([fs.stat(src), fs.stat(dst)]);
  assert.equal(stSrc.ino, stDst.ino);

  // Idempotent when re-linking the same inode
  const again = await zeroCopyLinkFile(src, dst);
  assert.equal(again.existed, true);
  assert.equal(again.extraBytes, 0);
});

test('exportToLmStudio zero-copy links a model folder and unlinkLmStudioExport leaves originals intact', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-lms-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const modelDir = path.join(dir, 'downloads', 'qwen');
  const lmsDir = path.join(dir, 'lmstudio-models');
  await fs.mkdir(modelDir, { recursive: true });
  await fs.writeFile(path.join(modelDir, 'qwen3-Q4_K_M.gguf'), 'WEIGHTS-123456');
  await fs.writeFile(path.join(modelDir, 'config.json'), '{}');

  const rec = await exportToLmStudio({
    targetPath: modelDir,
    repoId: 'Qwen/Qwen3-8B-GGUF',
    lmStudioModelsDir: lmsDir,
  });
  assert.equal(rec.fileCount, 2);
  assert.equal(rec.extraBytes, 0);
  assert.equal(rec.savedBytes, 16);
  assert.equal(rec.targetDir, path.join(lmsDir, 'Qwen', 'Qwen3-8B-GGUF'));

  const unlinked = unlinkLmStudioExport(rec);
  assert.equal(unlinked.removed, 2);
  // Original seeding files remain untouched
  assert.equal(await fs.readFile(path.join(modelDir, 'qwen3-Q4_K_M.gguf'), 'utf8'), 'WEIGHTS-123456');
});

test('exportToOllama builds a safe Modelfile and executes pinned binary when available', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-ollama-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const gguf = path.join(dir, 'Qwen3-8B-Q4_K_M.gguf');
  await fs.writeFile(gguf, 'GGUF');

  const preview = await exportToOllama({ targetPath: gguf, modelTag: 'qwen3:q4', execute: false });
  assert.equal(preview.imported, false);
  assert.equal(preview.tag, 'qwen3:q4');
  assert.match(preview.modelfile, /^FROM "/);

  const calls = [];
  const imported = await exportToOllama({
    targetPath: gguf,
    modelTag: 'qwen3:q4',
    execute: true,
    ollamaBin: '/opt/homebrew/bin/ollama',
    run: async (bin, args) => {
      calls.push({ bin, args });
      return { stdout: 'success\n', stderr: '' };
    },
  });
  assert.equal(imported.imported, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, '/opt/homebrew/bin/ollama');
  assert.equal(calls[0].args[0], 'create');
  assert.equal(calls[0].args[1], 'qwen3:q4');
  assert.equal(findOllamaBinary({ platform: 'darwin', existsSync: p => p === '/opt/homebrew/bin/ollama' }), '/opt/homebrew/bin/ollama');
});
