import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkChatTemplateQuality, detectDegenerateOutput } from '../src/shared/attestation.js';
import { inspectGgufQuality, verifyAndBenchmarkQuant, verifyAttestationEnvelope } from '../src/main/quant-verify.js';
import { createPublisherAccount, unlockPublisherAccount, signAttestation } from '../src/main/publisher.js';

function ggufStr(s) {
  const b = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(b.length), 0);
  return Buffer.concat([len, b]);
}
function ggufU32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

function buildTestGguf({ name = 'Test-8B-Q4_K_M', arch = 'qwen2', fileType = 15, template = '', bos = 1, eos = 2 } = {}) {
  const kvs = [
    [ggufStr('general.architecture'), ggufU32(8), ggufStr(arch)],
    [ggufStr('general.name'), ggufU32(8), ggufStr(name)],
    [ggufStr('general.file_type'), ggufU32(4), ggufU32(fileType)],
    [ggufStr('tokenizer.ggml.bos_token_id'), ggufU32(4), ggufU32(bos)],
    [ggufStr('tokenizer.ggml.eos_token_id'), ggufU32(4), ggufU32(eos)],
  ];
  if (template) kvs.push([ggufStr('tokenizer.chat_template'), ggufU32(8), ggufStr(template)]);
  const head = Buffer.alloc(24);
  head.write('GGUF', 0, 'ascii');
  head.writeUInt32LE(3, 4);
  head.writeBigUInt64LE(10n, 8);
  head.writeBigUInt64LE(BigInt(kvs.length), 16);
  return Buffer.concat([head, ...kvs.flat()]);
}

test('checkChatTemplateQuality and detectDegenerateOutput catch broken quants and templates', () => {
  assert.equal(checkChatTemplateQuality('{% for m in messages %}{{ m.content }}{% endfor %}').ok, true);
  assert.equal(checkChatTemplateQuality('{% if messages %}{{ m.content }').ok, false);
  assert.equal(checkChatTemplateQuality('{% for m in items %}{{ m }}{% endfor %}').ok, false);
  assert.equal(checkChatTemplateQuality("{{ ''.__class__.__mro__ }}").ok, false);

  assert.equal(detectDegenerateOutput('Red, blue, yellow.').degenerate, false);
  assert.equal(detectDegenerateOutput('').degenerate, true);
  assert.equal(detectDegenerateOutput('hello \uFFFD\uFFFD\uFFFD broken').degenerate, true);
  assert.equal(detectDegenerateOutput('the the the the the the the the').degenerate, true);
  assert.equal(detectDegenerateOutput('abc123abc123abc123abc123abc123abc123').degenerate, true);
});

test('inspectGgufQuality detects colliding BOS/EOS and broken Jinja templates', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-qv-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const badPath = path.join(dir, 'broken.gguf');
  await fs.writeFile(badPath, buildTestGguf({ template: '{% if messages %}{{ x }}', bos: 2, eos: 2 }));
  const bad = await inspectGgufQuality(badPath);
  assert.equal(bad.templateOk, false);
  assert.ok(bad.checks.some(c => c.id === 'tokenizer-eos' && !c.pass));
});

test('verifyAndBenchmarkQuant signs hash-pinned Ed25519 attestation and offline verifier detects tampering', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-att-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const ggufPath = path.join(dir, 'Qwen3-8B-Q4_K_M.gguf');
  await fs.writeFile(ggufPath, buildTestGguf({
    name: 'Qwen3-8B',
    template: '{% for m in messages %}<|im_start|>{{ m.role }}\n{{ m.content }}<|im_end|>{% endfor %}',
  }));

  const { account } = createPublisherAccount({ petname: 'tester', password: 'correct-horse-battery' });
  const unlocked = unlockPublisherAccount(account, 'correct-horse-battery');
  const publisherManager = {
    status: () => ({ unlocked: true, pubKey: unlocked.pubKey }),
    signAttestation: payload => signAttestation(unlocked, payload),
  };

  const att = await verifyAndBenchmarkQuant({
    targetPath: ggufPath,
    hardwareLabel: 'Apple M4',
    publisherManager,
    runtimeVerify: () => ({ available: true, server: '/fake/llama-server', bench: '/fake/llama-bench', directory: dir, tag: 'b12584' }),
    llamaBench: {
      run: async () => ({ promptTokPerSec: 420.5, genTokPerSec: 61.2, backend: 'Metal' }),
    },
    smokeRunner: async () => ({
      ran: true,
      pass: true,
      checks: [
        { id: 'smoke-math', pass: true, detail: '42 ok' },
        { id: 'smoke-json', pass: true, detail: 'json ok' },
        { id: 'smoke-coherence', pass: true, detail: 'coherent' },
      ],
    }),
  });

  assert.equal(att.signed, true);
  assert.equal(att.publisherPubKey, unlocked.pubKey);
  assert.equal(att.smokeEvalPass, true);
  assert.equal(att.genTokPerSec, 61.2);
  assert.equal(att.quant, 'Q4_K_M');

  const okVerify = verifyAttestationEnvelope(att, { expectedSha256: att.sha256 });
  assert.equal(okVerify.valid, true);
  assert.equal(okVerify.signed, true);

  // Tampering tok/s breaks the Ed25519 signature
  const tampered = verifyAttestationEnvelope({ ...att, genTokPerSec: 999.9 });
  assert.equal(tampered.valid, false);

  // Wrong file SHA-256 rejected
  const wrongHash = verifyAttestationEnvelope(att, { expectedSha256: '0'.repeat(64) });
  assert.equal(wrongHash.valid, false);
});

test('verifyAndBenchmarkQuant reports smokeEvalPass false when smoke evaluation fails', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-att-fail-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const ggufPath = path.join(dir, 'Qwen3-8B-Q4_K_M.gguf');
  await fs.writeFile(ggufPath, buildTestGguf({
    name: 'Qwen3-8B',
    template: '{% for m in messages %}<|im_start|>{{ m.role }}\n{{ m.content }}<|im_end|>{% endfor %}',
  }));
  const att = await verifyAndBenchmarkQuant({
    targetPath: ggufPath,
    hardwareLabel: 'Apple M4',
    runtimeVerify: () => ({ available: true, server: '/fake/llama-server', bench: '/fake/llama-bench', directory: dir, tag: 'b12584' }),
    smokeRunner: async () => ({
      ran: true,
      pass: false,
      checks: [
        { id: 'smoke-math', pass: false, detail: 'wrong answer' },
        { id: 'smoke-json', pass: true, detail: 'json ok' },
        { id: 'smoke-coherence', pass: true, detail: 'coherent' },
      ],
    }),
  });
  assert.equal(att.smokeEvalPass, false);
  assert.equal(att.signed, false);
  assert.match(att.summary, /flagged template or smoke issues/i);
  assert.equal(att.checks.find(check => check.id === 'smoke-math').pass, false);
});
