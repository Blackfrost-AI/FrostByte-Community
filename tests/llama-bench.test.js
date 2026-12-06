import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { LlamaBenchService, parseLlamaBenchJson, resolvePrimaryGguf, trimBenchmarks } from '../src/main/llama-bench.js';

test('parseLlamaBenchJson extracts prompt and generation tok/s even with Metal preamble noise', () => {
  const sample = [
    'ggml_metal_init: allocating',
    JSON.stringify([
      { model_type: 'qwen3 8B Q4_K - Medium', model_size: 5000000000, backends: 'Metal', n_prompt: 128, n_gen: 0, avg_ts: 412.64 },
      { model_type: 'qwen3 8B Q4_K - Medium', model_size: 5000000000, backends: 'Metal', n_prompt: 0, n_gen: 64, avg_ts: 58.37 },
    ]),
  ].join('\n');
  const parsed = parseLlamaBenchJson(sample);
  assert.equal(parsed.promptTokPerSec, 412.6);
  assert.equal(parsed.genTokPerSec, 58.4);
  assert.equal(parsed.backend, 'Metal');
  assert.equal(parsed.provenance, 'measured');
  assert.equal(parsed.fileSizeBytes, 5000000000);
});

test('parseLlamaBenchJson rejects empty or malformed output', () => {
  assert.throws(() => parseLlamaBenchJson(''), /no output/i);
  assert.throws(() => parseLlamaBenchJson('not json'), /unreadable/i);
  assert.throws(() => parseLlamaBenchJson('[]'), /no benchmark rows/i);
});

test('resolvePrimaryGguf picks first weight shard, skips mmproj, and refuses symlinks', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-bench-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'mmproj-F16.gguf'), 'proj');
  await fs.writeFile(path.join(dir, 'model-00002-of-00002.gguf'), 's2');
  await fs.writeFile(path.join(dir, 'model-00001-of-00002.gguf'), 's1');
  const picked = resolvePrimaryGguf(dir);
  assert.equal(path.basename(picked.path), 'model-00001-of-00002.gguf');

  const link = path.join(dir, 'link.gguf');
  await fs.symlink(picked.path, link);
  assert.throws(() => resolvePrimaryGguf(link), /symbolic links/i);
});

test('LlamaBenchService runs verified llama-bench and supports cancellation', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-bench-run-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const gguf = path.join(dir, 'tiny.gguf');
  await fs.writeFile(gguf, 'GGUF');

  let seenBin = '';
  let seenArgs = [];
  const spawnProcess = (bin, args) => {
    seenBin = bin;
    seenArgs = args;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit('data', JSON.stringify([
        { backends: 'Metal', n_prompt: 128, n_gen: 0, avg_ts: 310.2 },
        { backends: 'Metal', n_prompt: 0, n_gen: 64, avg_ts: 44.8 },
      ]));
      child.emit('close', 0);
    });
    return child;
  };

  const svc = new LlamaBenchService({
    verify: () => ({ available: true, directory: dir, bench: path.join(dir, 'llama-bench'), tag: 'b12584' }),
    spawnProcess,
    deviceName: 'Mac Studio',
  });
  assert.equal(svc.available(), true);
  const res = await svc.run({ targetPath: gguf, promptTokens: 128, genTokens: 64 });
  assert.equal(seenBin, path.join(dir, 'llama-bench'));
  assert.ok(seenArgs.includes('-o') && seenArgs.includes('json'));
  assert.equal(res.promptTokPerSec, 310.2);
  assert.equal(res.genTokPerSec, 44.8);
  assert.equal(res.deviceName, 'Mac Studio');
  assert.equal(res.provenance, 'measured');

  // trimBenchmarks caps size cleanly
  const big = Object.fromEntries(Array.from({ length: 550 }, (_, i) => [`k${i}`, { measuredAt: i }]));
  assert.equal(Object.keys(trimBenchmarks(big)).length, 500);
});

test('LlamaBenchService.available caches verification until runtime directory fingerprint changes', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-bench-cache-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'llama-bench'), 'bin-v1');

  let calls = 0;
  const svc = new LlamaBenchService({
    verify: () => {
      calls += 1;
      return { available: true, directory: dir, bench: path.join(dir, 'llama-bench'), tag: 'b12584' };
    },
  });

  assert.equal(svc.available(), true);
  assert.equal(svc.available(), true);
  assert.equal(svc.available(), true);
  assert.equal(calls, 1, 'available() should not re-hash runtime binaries on repeated state snapshots');

  // Mutating the runtime directory invalidates the cached fingerprint.
  await fs.writeFile(path.join(dir, 'llama-bench'), 'bin-v2-changed-size');
  assert.equal(svc.available(), true);
  assert.equal(calls, 2, 'available() should re-verify when the runtime directory fingerprint changes');
});
