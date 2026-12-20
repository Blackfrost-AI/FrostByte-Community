/**
 * Measured local GGUF throughput benchmarking via the hash-verified bundled
 * `llama-bench` binary. Never guesses or extrapolates speeds — every reported
 * tok/s figure comes from an actual local run and carries `provenance: 'measured'`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { verifyLlamaRuntime, llamaManifestRoot } from './llama-runtime.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_BENCH_RECORDS = 500;
const AVAILABILITY_CACHE_TTL_MS = 30_000;

function directoryFingerprint(directory) {
  if (!directory) return '';
  try {
    return fs.readdirSync(directory).map(name => {
      const stat = fs.lstatSync(path.join(directory, name));
      return `${name}:${stat.size}:${stat.mtimeMs}:${stat.mode}`;
    }).sort().join('|');
  } catch {
    return '';
  }
}

export function benchmarkKey(filePath, stat) {
  return `${path.resolve(filePath)}|${stat.size}|${Math.trunc(stat.mtimeMs)}`;
}

/** Parse JSON array emitted by `llama-bench -o json`. */
export function parseLlamaBenchJson(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('llama-bench returned no output.');
  // llama-bench may print Metal init notes before the JSON array; isolate the outermost array safely.
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) throw new Error('llama-bench returned unreadable output.');
  const rows = JSON.parse(text.slice(start, end + 1));
  if (!Array.isArray(rows) || !rows.length) throw new Error('llama-bench reported no benchmark rows.');

  let promptTokPerSec = null;
  let genTokPerSec = null;
  let backend = '';
  let modelType = '';
  let fileSizeBytes = 0;

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const avgTs = Number(row.avg_ts);
    const nPrompt = Number(row.n_prompt) || 0;
    const nGen = Number(row.n_gen) || 0;
    if (Number.isFinite(avgTs) && avgTs > 0) {
      if (nPrompt > 0 && nGen === 0) promptTokPerSec = Math.round(avgTs * 10) / 10;
      else if (nGen > 0 && nPrompt === 0) genTokPerSec = Math.round(avgTs * 10) / 10;
    }
    if (!backend && typeof row.backends === 'string') backend = row.backends.slice(0, 80);
    if (!modelType && typeof row.model_type === 'string') modelType = row.model_type.slice(0, 120);
    if (!fileSizeBytes && Number.isSafeInteger(row.model_size) && row.model_size > 0) fileSizeBytes = row.model_size;
  }

  if (promptTokPerSec === null && genTokPerSec === null) {
    throw new Error('llama-bench did not produce measurable token throughput.');
  }

  return {
    promptTokPerSec,
    genTokPerSec,
    backend: backend || 'llama.cpp',
    modelType,
    fileSizeBytes,
    provenance: 'measured',
  };
}

/** Resolve the primary `.gguf` file from a local folder or single file path. */
export function resolvePrimaryGguf(targetPath, allowedFiles = null) {
  const resolved = path.resolve(targetPath);
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink()) throw new Error('Benchmarking refuses symbolic links.');
  if (stat.isFile()) {
    if (!/\.gguf$/i.test(resolved)) throw new Error('Only GGUF model files can be benchmarked with llama-bench.');
    return { path: resolved, stat };
  }
  if (!stat.isDirectory()) throw new Error('Model path is unavailable.');

  let candidates = [];
  if (Array.isArray(allowedFiles) && allowedFiles.length) {
    for (const file of allowedFiles) {
      const rel = typeof file === 'string' ? file : (file?.relative || file?.path || '');
      if (!/\.gguf$/i.test(rel)) continue;
      const abs = path.resolve(resolved, rel);
      if (!abs.startsWith(resolved + path.sep)) continue;
      candidates.push(abs);
    }
  } else {
    for (const entry of fs.readdirSync(resolved, { withFileTypes: true }).slice(0, 512)) {
      if (entry.isFile() && /\.gguf$/i.test(entry.name)) {
        candidates.push(path.join(resolved, entry.name));
      }
    }
  }
  // Exclude mmproj auxiliary files when real weights exist
  const weightCandidates = candidates.filter(file => !/(?:^|[/\\])mmproj/i.test(file));
  const pool = weightCandidates.length ? weightCandidates : candidates;
  if (!pool.length) throw new Error('No GGUF weight file found in this model folder.');

  // Prefer non-sharded or first shard (-00001-of-...)
  const primary = pool.find(file => !/-\d{5}-of-\d{5}\.gguf$/i.test(file))
    || pool.sort((a, b) => a.localeCompare(b))[0];
  const fileStat = fs.lstatSync(primary);
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) throw new Error('Model GGUF file is not a regular file.');
  return { path: primary, stat: fileStat };
}

export class LlamaBenchService {
  constructor({
    verify = () => verifyLlamaRuntime({ root: llamaManifestRoot(process.resourcesPath), resourcesPath: process.resourcesPath }),
    spawnProcess = spawn,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    deviceName = '',
    killEscalationMs = 5000,
    closeDeadlineMs = 2000,
  } = {}) {
    this.verify = verify;
    this.spawnProcess = spawnProcess;
    this.timeoutMs = timeoutMs;
    this.deviceName = deviceName;
    this.killEscalationMs = killEscalationMs;
    this.closeDeadlineMs = closeDeadlineMs;
    this.active = null;
    this._availabilityCache = null;
  }

  available() {
    const now = Date.now();
    const cached = this._availabilityCache;
    if (cached) {
      if (cached.directory) {
        const fp = directoryFingerprint(cached.directory);
        if (fp && fp === cached.fingerprint) return cached.available;
      } else if (now - cached.checkedAt < AVAILABILITY_CACHE_TTL_MS) {
        return cached.available;
      }
    }
    try {
      const check = this.verify();
      const ok = Boolean(check?.available && check?.bench);
      const directory = ok && typeof check.directory === 'string' ? check.directory : '';
      this._availabilityCache = {
        available: ok,
        directory,
        fingerprint: directory ? directoryFingerprint(directory) : '',
        checkedAt: now,
      };
      return ok;
    } catch {
      this._availabilityCache = { available: false, directory: '', fingerprint: '', checkedAt: now };
      return false;
    }
  }

  cancel() {
    if (!this.active) return false;
    this.active.controller.abort();
    return true;
  }

  async run({ targetPath, allowedFiles = null, promptTokens = 128, genTokens = 64, gpuLayers = 99 } = {}) {
    if (this.active) throw new Error('Another model benchmark is already running. Cancel it first.');
    const runtime = this.verify();
    if (!runtime?.available || !runtime?.bench) {
      throw new Error('Bundled llama-bench is not available on this platform.');
    }

    const { path: ggufPath, stat } = resolvePrimaryGguf(targetPath, allowedFiles);
    const pTokens = Math.max(16, Math.min(2048, Number.parseInt(promptTokens, 10) || 128));
    const gTokens = Math.max(16, Math.min(512, Number.parseInt(genTokens, 10) || 64));
    const ngl = Math.max(0, Math.min(999, Number.parseInt(gpuLayers, 10) || 99));

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();

    const argv = [
      '-m', ggufPath,
      '-p', String(pTokens),
      '-n', String(gTokens),
      '-ngl', String(ngl),
      '-r', '1',
      '-o', 'json',
    ];

    const startedAt = Date.now();
    const child = this.spawnProcess(runtime.bench, argv, {
      cwd: runtime.directory,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.active = { child, controller, ggufPath };

    let forceReject = null;
    let escalationTimer = null, deadlineTimer = null;
    const abortFailure = () => new Error('Benchmark cancelled or timed out.');
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch {}
      if (escalationTimer || deadlineTimer) return;
      // A child that ignores SIGTERM must not block every later benchmark:
      // escalate to SIGKILL, then settle on a bounded deadline even if the
      // process never emits 'close'.
      escalationTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        deadlineTimer = setTimeout(() => { try { forceReject?.(abortFailure()); } catch {} }, this.closeDeadlineMs);
      }, this.killEscalationMs);
      child.once('exit', () => { if (controller.signal.aborted) { try { forceReject?.(abortFailure()); } catch {} } });
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    if (controller.signal.aborted) onAbort();

    try {
      const { stdout, stderr, code } = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, value) => { if (settled) return; settled = true; error ? reject(error) : resolve(value); };
        forceReject = error => finish(error);
        const out = [];
        const err = [];
        let outBytes = 0;
        let errBytes = 0;
        child.stdout?.on('data', chunk => {
          outBytes += chunk.length;
          if (outBytes <= MAX_OUTPUT_BYTES) out.push(Buffer.from(chunk));
        });
        child.stderr?.on('data', chunk => {
          errBytes += chunk.length;
          if (errBytes <= MAX_OUTPUT_BYTES) err.push(Buffer.from(chunk));
        });
        child.once('error', error => finish(error));
        child.once('close', exitCode => finish(null, {
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
          code: exitCode,
        }));
      });

      if (controller.signal.aborted) throw new Error('Benchmark cancelled or timed out.');
      if (code !== 0) {
        const hint = stderr.trim().split('\n').slice(-2).join(' ').slice(0, 240);
        throw new Error(`llama-bench failed (exit ${code})${hint ? `: ${hint}` : ''}`);
      }

      const parsed = parseLlamaBenchJson(stdout);
      return {
        ...parsed,
        key: benchmarkKey(ggufPath, stat),
        filePath: ggufPath,
        fileSizeBytes: parsed.fileSizeBytes || stat.size,
        promptTokens: pTokens,
        genTokens: gTokens,
        gpuLayers: ngl,
        deviceName: this.deviceName,
        durationMs: Date.now() - startedAt,
        measuredAt: Date.now(),
        runtimeTag: runtime.tag || '',
      };
    } finally {
      clearTimeout(timer);
      clearTimeout(escalationTimer);
      clearTimeout(deadlineTimer);
      controller.signal.removeEventListener('abort', onAbort);
      if (this.active?.child === child) this.active = null;
    }
  }
}

export function trimBenchmarks(map) {
  const entries = Object.entries(map || {});
  if (entries.length <= MAX_BENCH_RECORDS) return map;
  entries.sort((a, b) => (Number(b[1]?.measuredAt) || 0) - (Number(a[1]?.measuredAt) || 0));
  return Object.fromEntries(entries.slice(0, MAX_BENCH_RECORDS));
}
