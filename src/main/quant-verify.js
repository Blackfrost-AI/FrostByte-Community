/**
 * Hash-pinned local GGUF quant verification & signed micro-benchmarking.
 *
 * 1. Inspects GGUF metadata (architecture, quant file_type, chat_template syntax/safety,
 *    BOS/EOS token sanity) without loading multi-GB tensors.
 * 2. Streams exact SHA-256 of the primary GGUF file.
 * 3. Runs bundled `llama-bench` for real measured prompt/gen tok/s when available.
 * 4. Optionally launches a short-lived loopback `llama-server` (random API key,
 *    strict timeout) to execute 3 deterministic smoke prompts detecting broken
 *    chat templates, arithmetic collapse, JSON collapse, or repetition loops.
 * 5. Signs the canonical `frostbyte.attestation.v1` payload with the user's
 *    unlocked Ed25519 Publisher identity (or returns an honest unsigned local receipt).
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { createPublicKey, randomBytes, verify as cryptoVerify } from 'node:crypto';
import { spawn } from 'node:child_process';
import { sha256File } from './file-hash.js';
import { resolvePrimaryGguf } from './llama-bench.js';
import { verifyLlamaRuntime, llamaManifestRoot } from './llama-runtime.js';
import {
  ATTESTATION_SCHEMA,
  attestationSigningMessage,
  checkChatTemplateQuality,
  detectDegenerateOutput,
  normalizeAttestationPayload,
} from '../shared/attestation.js';

const MAX_HEADER_READ = 8 * 1024 * 1024;
const GGUF_SCALAR_BYTES = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
const GGUF_FILE_TYPES = {
  0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 7: 'Q8_0', 8: 'Q5_0', 9: 'Q5_1',
  10: 'Q2_K', 11: 'Q3_K_S', 12: 'Q3_K_M', 13: 'Q3_K_L', 14: 'Q4_K_S', 15: 'Q4_K_M',
  16: 'Q5_K_S', 17: 'Q5_K_M', 18: 'Q6_K', 19: 'IQ2_XXS', 20: 'IQ2_XS', 21: 'Q2_K_S',
  22: 'IQ3_XS', 23: 'IQ3_XXS', 24: 'IQ1_S', 25: 'IQ4_NL', 26: 'IQ3_S', 27: 'IQ3_M',
  28: 'IQ2_S', 29: 'IQ2_M', 30: 'IQ4_XS', 31: 'IQ1_M', 32: 'BF16', 36: 'TQ1_0', 37: 'TQ2_0',
};

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Read key quality/template metadata directly from a GGUF file header (bounded <= 8 MiB). */
export async function inspectGgufQuality(filePath) {
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    const readLen = Math.min(stat.size, MAX_HEADER_READ);
    if (readLen < 24) throw new Error('File is too small to be a valid GGUF model.');
    const buf = Buffer.alloc(readLen);
    // A single read may return fewer bytes than requested (network/FUSE files,
    // interrupted syscalls). Loop until the bounded header is fully read.
    let offset = 0;
    while (offset < readLen) {
      const { bytesRead } = await handle.read(buf, offset, readLen - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const data = buf.subarray(0, offset);
    if (data.toString('ascii', 0, 4) !== 'GGUF') throw new Error('File does not start with GGUF magic.');
    const version = data.readUInt32LE(4);
    const wide = version >= 2;
    const tensorCount = Number(data.readBigUInt64LE(8));
    const kvCount = Number(data.readBigUInt64LE(16));
    let pos = 24;
    const readLenField = () => {
      const sz = wide ? 8 : 4;
      if (pos + sz > data.length) throw new Error('truncated');
      const n = wide ? Number(data.readBigUInt64LE(pos)) : data.readUInt32LE(pos);
      pos += sz;
      return n;
    };
    const readStrInfo = (capture = false) => {
      const n = readLenField();
      if (n < 0 || pos + n > data.length) throw new Error('truncated');
      const truncated = capture && n > 256 * 1024;
      const s = capture && !truncated ? data.toString('utf8', pos, pos + n) : '';
      pos += n;
      return { s, truncated };
    };
    const readStr = (capture = false) => readStrInfo(capture).s;
    const meta = {};
    let templateOversized = false;
    const wanted = new Set([
      'general.architecture', 'general.name', 'general.file_type', 'general.quantization_version',
      'tokenizer.chat_template', 'tokenizer.ggml.bos_token_id', 'tokenizer.ggml.eos_token_id',
      'tokenizer.ggml.model',
    ]);
    try {
      for (let i = 0; i < Math.min(kvCount, 20000); i++) {
        const key = readStr(true);
        if (pos + 4 > data.length) break;
        const type = data.readUInt32LE(pos);
        pos += 4;
        const keep = wanted.has(key);
        if (type === 8) {
          const info = readStrInfo(keep);
          if (keep) {
            if (info.truncated && (key === 'tokenizer.chat_template' || key.startsWith('tokenizer.chat_template.'))) {
              templateOversized = true;
              meta[key] = '';
            } else {
              meta[key] = info.s;
            }
          }
        } else if (type === 9) {
          if (pos + 4 > data.length) break;
          const elem = data.readUInt32LE(pos); pos += 4;
          const count = readLenField();
          if (key === 'tokenizer.ggml.tokens') meta.vocabSize = count;
          if (elem === 8) {
            for (let j = 0; j < count; j++) readStr(false);
          } else {
            const w = GGUF_SCALAR_BYTES[elem];
            if (!w || pos + count * w > data.length) break;
            pos += count * w;
          }
        } else {
          const w = GGUF_SCALAR_BYTES[type];
          if (!w || pos + w > data.length) break;
          if (keep) {
            if (type === 4) meta[key] = data.readUInt32LE(pos);
            else if (type === 5) meta[key] = data.readInt32LE(pos);
            else if (type === 7) meta[key] = data[pos] !== 0;
            else if (type === 10) meta[key] = Number(data.readBigUInt64LE(pos));
          }
          pos += w;
        }
      }
    } catch { /* partial capture beyond 8 MiB header is fine — chat_template & general.* appear first */ }

    const template = templateOversized
      ? {
          present: true,
          ok: false,
          issues: ['Chat template exceeds the 256 KiB static inspection bound; content was not inspected.'],
        }
      : checkChatTemplateQuality(meta['tokenizer.chat_template'] || '');
    const bos = meta['tokenizer.ggml.bos_token_id'];
    const eos = meta['tokenizer.ggml.eos_token_id'];
    const checks = [
      {
        id: 'gguf-header',
        pass: tensorCount > 0,
        detail: `GGUF v${version} · ${tensorCount} tensors · ${meta['general.architecture'] || 'unknown arch'}`,
      },
      {
        id: 'chat-template',
        pass: template.ok,
        detail: template.ok
          ? (template.present ? 'Chat template syntax & safety OK.' : 'No embedded chat template (base model).')
          : template.issues.join(' '),
      },
    ];
    if (bos !== undefined && eos !== undefined && bos === eos) {
      checks.push({
        id: 'tokenizer-eos',
        pass: false,
        detail: `BOS and EOS token IDs collide (${bos}) — may cause premature stop or runaway generation.`,
      });
    } else if (eos !== undefined) {
      checks.push({ id: 'tokenizer-eos', pass: true, detail: `Tokenizer EOS=${eos}${bos !== undefined ? `, BOS=${bos}` : ''}.` });
    }

    const quantFromFile = path.basename(filePath).match(/\b((?:I?Q\d_[A-Z0-9_]+)|(?:BF16|F16|F32|MXFP4|TQ\d_0))\b/i)?.[1]?.toUpperCase() || '';
    const quant = GGUF_FILE_TYPES[meta['general.file_type']] || quantFromFile || 'GGUF';

    return {
      architecture: String(meta['general.architecture'] || ''),
      modelName: String(meta['general.name'] || path.basename(filePath, '.gguf')),
      quant,
      fileSizeBytes: stat.size,
      templateOk: template.ok,
      templatePresent: template.present,
      templateIssues: template.issues,
      checks,
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function runLiveSmokePrompts({ serverBin, serverDir, ggufPath, signal, timeoutMs = 45_000 }) {
  const port = await allocateLoopbackPort();
  const apiKey = randomBytes(24).toString('hex');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-quant-smoke-'));
  const keyFile = path.join(tmpDir, 'api.key');
  await fs.writeFile(keyFile, apiKey, { mode: 0o600 });

  const child = spawn(serverBin, [
    '--model', ggufPath,
    '--host', '127.0.0.1',
    '--port', String(port),
    '--api-key-file', keyFile,
    '--no-webui',
    '--ctx-size', '2048',
    '--n-gpu-layers', '99',
  ], {
    cwd: serverDir,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  // Drain stderr so verbose llama-server logging cannot fill the pipe buffer
  // and stall model load; keep a short tail for diagnostics.
  let stderrTail = '';
  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on?.('data', chunk => {
    stderrTail = `${stderrTail}${chunk}`.slice(-2000);
  });
  child.stderr?.on?.('error', () => {});
  child.on?.('error', () => {});

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const onOuterAbort = () => controller.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // Poll /health until ready
    const deadline = Date.now() + Math.min(25_000, timeoutMs - 5_000);
    let ready = false;
    while (Date.now() < deadline && !controller.signal.aborted && child.exitCode === null) {
      try {
        const res = await fetch(`${baseUrl}/health`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(1000),
        });
        if (res.ok) { ready = true; break; }
      } catch { /* retry */ }
      await new Promise(r => setTimeout(r, 300));
    }
    if (!ready) {
      return {
        ran: false,
        pass: null,
        checks: [{
          id: 'smoke-boot',
          pass: false,
          detail: `Bundled llama-server did not become ready within timeout.${stderrTail.trim() ? ` stderr: ${stderrTail.trim().slice(-200)}` : ''}`,
        }],
      };
    }

    const ask = async prompt => {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: 'smoke',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0,
          max_tokens: 48,
        }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      return String(json?.choices?.[0]?.message?.content || '');
    };

    const checks = [];
    // 1. Arithmetic coherence
    const r1 = await ask('Reply with ONLY the number: 17 + 25 =');
    const d1 = detectDegenerateOutput(r1);
    const mathOk = !d1.degenerate && /\b42\b/.test(r1);
    checks.push({
      id: 'smoke-math',
      pass: mathOk,
      detail: mathOk ? 'Arithmetic check (17+25=42) passed.' : (d1.degenerate ? d1.reason : `Unexpected answer: "${r1.slice(0, 60)}"`),
    });

    // 2. Structured JSON adherence
    const r2 = await ask('Reply with ONLY valid JSON and no markdown: {"ok": true, "n": 3}');
    const d2 = detectDegenerateOutput(r2);
    let jsonOk = false;
    if (!d2.degenerate) {
      const start = r2.indexOf('{');
      const end = r2.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          const parsed = JSON.parse(r2.slice(start, end + 1));
          jsonOk = parsed?.ok === true && Number(parsed?.n) === 3;
        } catch { /* invalid JSON */ }
      }
    }
    checks.push({
      id: 'smoke-json',
      pass: jsonOk,
      detail: jsonOk ? 'Structured JSON output check passed.' : (d2.degenerate ? d2.reason : 'Model failed to emit valid structured JSON.'),
    });

    // 3. Natural language coherence & repetition-loop check
    const r3 = await ask('List three primary colors separated by commas.');
    const d3 = detectDegenerateOutput(r3);
    const cohOk = !d3.degenerate && r3.trim().length >= 6;
    checks.push({
      id: 'smoke-coherence',
      pass: cohOk,
      detail: cohOk ? 'Coherence and EOS stop check passed (no repetition loops).' : d3.reason,
    });

    const passCount = checks.filter(c => c.pass).length;
    return {
      ran: true,
      pass: passCount >= 2 && checks[2].pass, // require coherence + at least one of math/JSON
      checks,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onOuterAbort);
    try { child.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 300));
    try { if (child.exitCode === null) child.kill('SIGKILL'); } catch {}
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Run end-to-end "Verify & Benchmark" on a local GGUF model and produce a
 * hash-pinned (and Ed25519-signed when publisher key is unlocked) attestation.
 */
export async function verifyAndBenchmarkQuant({
  targetPath,
  allowedFiles = null,
  llamaBench = null,
  runtimeVerify = () => verifyLlamaRuntime({ root: llamaManifestRoot(process.resourcesPath), resourcesPath: process.resourcesPath }),
  hardwareLabel = '',
  publisherManager = null,
  runLiveSmoke = true,
  smokeRunner = runLiveSmokePrompts,
  signal,
} = {}) {
  const { path: ggufPath } = resolvePrimaryGguf(targetPath, allowedFiles);
  const [quality, digest] = await Promise.all([
    inspectGgufQuality(ggufPath),
    sha256File(ggufPath, { signal }),
  ]);

  let bench = null;
  let runtime = null;
  try { runtime = runtimeVerify(); } catch { runtime = null; }

  if (llamaBench && runtime?.available && runtime?.bench) {
    try {
      bench = await llamaBench.run({ targetPath: ggufPath, promptTokens: 128, genTokens: 64 });
    } catch { /* benchmark is best-effort if model exceeds RAM */ }
  }

  const checks = [...quality.checks];
  let smokeEvalPass = quality.templateOk && checks.every(c => c.pass);

  if (runLiveSmoke && runtime?.available && runtime?.server) {
    try {
      const smoke = await smokeRunner({
        serverBin: runtime.server,
        serverDir: runtime.directory,
        ggufPath,
        signal,
      });
      checks.push(...smoke.checks);
      if (smoke.ran) {
        smokeEvalPass = Boolean(quality.templateOk && smoke.pass && checks.every(c => c.pass === true));
      } else {
        // Ran=false (e.g. boot timeout) is appended as a failing check above;
        // never leave smokeEvalPass true from the static header checks.
        smokeEvalPass = false;
      }
    } catch (err) {
      checks.push({ id: 'smoke-error', pass: false, detail: `Live smoke error: ${err.message}` });
      smokeEvalPass = false;
    }
  }

  const payload = normalizeAttestationPayload({
    sha256: digest,
    fileName: path.basename(ggufPath),
    fileSizeBytes: quality.fileSizeBytes,
    modelName: quality.modelName,
    quant: quality.quant,
    architecture: quality.architecture,
    hardware: hardwareLabel || `${os.platform()}-${os.arch()}`,
    backend: bench?.backend || (runtime?.available ? 'llama.cpp' : 'static-header'),
    runtimeTag: runtime?.tag || '',
    promptTokPerSec: bench?.promptTokPerSec ?? null,
    genTokPerSec: bench?.genTokPerSec ?? null,
    templateOk: quality.templateOk,
    templatePresent: quality.templatePresent,
    smokeEvalPass,
    checks,
    createdAt: new Date().toISOString(),
  });

  if (publisherManager?.status?.()?.unlocked && typeof publisherManager.signAttestation === 'function') {
    const signed = publisherManager.signAttestation(payload);
    return {
      ...payload,
      signed: true,
      publisherPubKey: signed.pubKey,
      signature: signed.signature,
      summary: smokeEvalPass
        ? `Verified quant (${payload.quant})${payload.genTokPerSec ? ` · ${payload.genTokPerSec} tok/s` : ''} · Ed25519 signed`
        : 'Quant verification flagged template or smoke issues.',
    };
  }

  return {
    ...payload,
    signed: false,
    publisherPubKey: '',
    signature: '',
    summary: smokeEvalPass
      ? `Verified quant (${payload.quant})${payload.genTokPerSec ? ` · ${payload.genTokPerSec} tok/s` : ''} · local receipt`
      : 'Quant verification flagged template or smoke issues.',
  };
}

/** Offline cryptographic verifier for an imported/exported `frostbyte.attestation.v1` envelope. */
export function verifyAttestationEnvelope(envelope, { expectedSha256 = '' } = {}) {
  if (!envelope || typeof envelope !== 'object' || envelope.schema !== ATTESTATION_SCHEMA) {
    return { valid: false, signed: false, reason: 'Not a valid frostbyte.attestation.v1 record.' };
  }
  let payload;
  try { payload = normalizeAttestationPayload(envelope); }
  catch (err) { return { valid: false, signed: false, reason: err.message }; }

  if (expectedSha256 && payload.sha256 !== String(expectedSha256).toLowerCase()) {
    return { valid: false, signed: Boolean(envelope.signature), reason: 'Attestation SHA-256 does not match this model file.' };
  }

  if (!envelope.signature || !envelope.publisherPubKey) {
    return { valid: true, signed: false, payload, reason: 'Valid unsigned local attestation receipt.' };
  }
  const pubKey = String(envelope.publisherPubKey).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(pubKey)) {
    return { valid: false, signed: true, reason: 'Invalid Ed25519 publisher public key.' };
  }
  try {
    const spki = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pubKey, 'hex')]);
    const keyObj = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    const sig = Buffer.from(String(envelope.signature), 'base64');
    if (sig.length !== 64) return { valid: false, signed: true, reason: 'Invalid Ed25519 signature length.' };
    const msg = Buffer.from(attestationSigningMessage(pubKey, payload), 'utf8');
    const ok = cryptoVerify(null, msg, keyObj, sig);
    return ok
      ? { valid: true, signed: true, publisherPubKey: pubKey, payload, reason: 'Cryptographically valid Ed25519 attestation.' }
      : { valid: false, signed: true, reason: 'Ed25519 attestation signature verification failed.' };
  } catch (err) {
    return { valid: false, signed: true, reason: `Signature check error: ${err.message}` };
  }
}
