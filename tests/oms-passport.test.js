import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { analyzeFileSafety, inspectJinjaChatTemplate } from '../src/main/format-safety.js';
import { analyzeFileSafetyInWorker, shutdownFormatSafetyWorker } from '../src/main/format-safety-worker.js';
import { dssePae, verifyOmsBundle } from '../src/main/oms-verify.js';
import { buildSafetyPassport } from '../src/shared/safety-passport.js';

function writeGgufString(s) {
  const b = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(b.length), 0);
  return Buffer.concat([len, b]);
}

function buildGgufWithTemplate(template) {
  const head = Buffer.alloc(24);
  head.write('GGUF', 0, 'ascii');
  head.writeUInt32LE(3, 4);
  head.writeBigUInt64LE(1n, 8);
  head.writeBigUInt64LE(2n, 16);
  const typeStr = Buffer.alloc(4);
  typeStr.writeUInt32LE(8, 0);
  return Buffer.concat([
    head,
    writeGgufString('general.architecture'), typeStr, writeGgufString('llama'),
    writeGgufString('tokenizer.chat_template'), typeStr, writeGgufString(template),
  ]);
}

function buildZip64Single(entryName, payload) {
  const nameBuf = Buffer.from(entryName, 'utf8');
  // Local header with Zip64 extra field (0x0001) carrying 64-bit usize & csize
  const lExtra = Buffer.alloc(20);
  lExtra.writeUInt16LE(0x0001, 0);
  lExtra.writeUInt16LE(16, 2);
  lExtra.writeBigUInt64LE(BigInt(payload.length), 4);
  lExtra.writeBigUInt64LE(BigInt(payload.length), 12);

  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(45, 4); // version needed 4.5 (Zip64)
  lh.writeUInt16LE(0, 6);
  lh.writeUInt16LE(0, 8); // stored
  lh.writeUInt32LE(0xffffffff, 18); // csize sentinel
  lh.writeUInt32LE(0xffffffff, 22); // usize sentinel
  lh.writeUInt16LE(nameBuf.length, 26);
  lh.writeUInt16LE(lExtra.length, 28);

  const cdOffset = lh.length + nameBuf.length + lExtra.length + payload.length;

  // Central directory with Zip64 extra field (usize, csize, localOffset)
  const cExtra = Buffer.alloc(28);
  cExtra.writeUInt16LE(0x0001, 0);
  cExtra.writeUInt16LE(24, 2);
  cExtra.writeBigUInt64LE(BigInt(payload.length), 4);
  cExtra.writeBigUInt64LE(BigInt(payload.length), 12);
  cExtra.writeBigUInt64LE(0n, 20);

  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(45, 4);
  cd.writeUInt16LE(45, 6);
  cd.writeUInt16LE(0, 8);
  cd.writeUInt16LE(0, 10);
  cd.writeUInt32LE(0xffffffff, 20);
  cd.writeUInt32LE(0xffffffff, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt16LE(cExtra.length, 30);
  cd.writeUInt32LE(0xffffffff, 42);

  const cdFull = Buffer.concat([cd, nameBuf, cExtra]);
  const z64EocdOffset = cdOffset + cdFull.length;

  const z64Eocd = Buffer.alloc(56);
  z64Eocd.writeUInt32LE(0x06064b50, 0);
  z64Eocd.writeBigUInt64LE(44n, 4); // size of remaining record
  z64Eocd.writeUInt16LE(45, 12);
  z64Eocd.writeUInt16LE(45, 14);
  z64Eocd.writeUInt32LE(0, 16);
  z64Eocd.writeUInt32LE(0, 20);
  z64Eocd.writeBigUInt64LE(1n, 24);
  z64Eocd.writeBigUInt64LE(1n, 32);
  z64Eocd.writeBigUInt64LE(BigInt(cdFull.length), 40);
  z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);

  const z64Loc = Buffer.alloc(20);
  z64Loc.writeUInt32LE(0x07064b50, 0);
  z64Loc.writeUInt32LE(0, 4);
  z64Loc.writeBigUInt64LE(BigInt(z64EocdOffset), 8);
  z64Loc.writeUInt32LE(1, 16);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0xffff, 8);
  eocd.writeUInt16LE(0xffff, 10);
  eocd.writeUInt32LE(0xffffffff, 12);
  eocd.writeUInt32LE(0xffffffff, 16);

  return Buffer.concat([lh, nameBuf, lExtra, payload, cdFull, z64Eocd, z64Loc, eocd]);
}

test('GGUF Jinja2 chat template check flags SSTI gadgets and allows clean templates', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-jinja-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const cleanTpl = '{% for message in messages %}<|im_start|>{{ message.role }}\n{{ message.content }}<|im_end|>\n{% endfor %}';
  const cleanFile = path.join(dir, 'clean.gguf');
  await fs.writeFile(cleanFile, buildGgufWithTemplate(cleanTpl));
  assert.equal((await analyzeFileSafety(cleanFile)).verdict, 'safe-format');

  const evilTpl = "{{ ''.__class__.__mro__[1].__subclasses__()[40]('/etc/passwd').read() }}";
  const evilFile = path.join(dir, 'evil.gguf');
  await fs.writeFile(evilFile, buildGgufWithTemplate(evilTpl));
  const evilRes = await analyzeFileSafety(evilFile);
  assert.equal(evilRes.verdict, 'risky-format');
  assert.ok(evilRes.findings.some(f => f.kind === 'template'));
  assert.ok(inspectJinjaChatTemplate("{{ cycler.__init__.__globals__.os.popen('id').read() }}").length > 0);
});

test('streaming Zip64 archive scanner handles Zip64 headers for both benign and malicious PyTorch checkpoints', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-z64-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const benignPickle = Buffer.from('\x80\x04ccollections\nOrderedDict\n.', 'latin1');
  const maliciousPickle = Buffer.from('\x80\x04cos\nsystem\n.', 'latin1');

  const okZip = path.join(dir, 'ok-zip64.pt');
  await fs.writeFile(okZip, buildZip64Single('archive/data.pkl', benignPickle));
  const okRes = await analyzeFileSafety(okZip);
  assert.equal(okRes.verdict, 'safe-format');

  const badZip = path.join(dir, 'bad-zip64.pt');
  await fs.writeFile(badZip, buildZip64Single('archive/data.pkl', maliciousPickle));
  const badRes = await analyzeFileSafety(badZip);
  assert.equal(badRes.verdict, 'risky-format');
  assert.ok(badRes.findings.some(f => /os\.system/.test(f.detail)));
});

test('.py custom code files are classified as python remote-code warnings and worker scan matches direct scan', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-py-worker-'));
  t.after(async () => {
    await shutdownFormatSafetyWorker();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const pyFile = path.join(dir, 'modeling_custom.py');
  await fs.writeFile(pyFile, 'import torch\nclass CustomModel: pass\n');
  const direct = await analyzeFileSafety(pyFile);
  assert.equal(direct.verdict, 'unknown');
  assert.equal(direct.format, 'python');
  assert.ok(direct.findings.some(f => f.kind === 'remote-code'));

  const workerRes = await analyzeFileSafetyInWorker(pyFile);
  assert.deepEqual(workerRes, direct);
});

test('OpenSSF Model Signing (OMS v1.0 / Sigstore DSSE) verifies valid bundles and catches tampering', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-oms-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const weightBytes = Buffer.from('synthetic-open-weights-payload-v1');
  await fs.writeFile(path.join(dir, 'model.safetensors'), weightBytes);
  const weightHash = createHash('sha256').update(weightBytes).digest('hex');

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name: 'model.safetensors', digest: { sha256: weightHash } }],
    predicateType: 'https://model_signing/signature/v1.0',
    predicate: {
      serialization: { method: 'files' },
      resources: [{ algorithm: 'sha256', digest: weightHash, name: 'model.safetensors' }],
    },
  };
  const payloadBytes = Buffer.from(JSON.stringify(statement), 'utf8');
  const payloadType = 'application/vnd.in-toto+json';
  const sig = cryptoSign(null, dssePae(payloadType, payloadBytes), privateKey);

  const bundle = {
    mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
    verificationMaterial: {
      publicKey: { hint: 'nvidia-open-weights' },
      tlogEntries: [{ logIndex: '12345678' }],
    },
    dsseEnvelope: {
      payloadType,
      payload: payloadBytes.toString('base64'),
      signatures: [{ sig: sig.toString('base64') }],
    },
  };
  await fs.writeFile(path.join(dir, 'model.sig'), JSON.stringify(bundle));

  const verified = await verifyOmsBundle(dir, { trustedPublicKeyPem: pubPem });
  assert.equal(verified.present, true);
  assert.equal(verified.verdict, 'verified-key');
  assert.equal(verified.checkedFiles, 1);
  assert.equal(verified.rekorLogIndex, '12345678');

  // Wrong public key fails signature verification
  const otherPub = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const badKey = await verifyOmsBundle(dir, { trustedPublicKeyPem: otherPub });
  assert.equal(badKey.verdict, 'invalid-signature');

  // Mutating model weights after signing causes hash mismatch
  await fs.writeFile(path.join(dir, 'model.safetensors'), Buffer.from('tampered-bytes'));
  const tampered = await verifyOmsBundle(dir, { trustedPublicKeyPem: pubPem });
  assert.equal(tampered.verdict, 'mismatch');
  assert.deepEqual(tampered.mismatchedFiles, ['model.safetensors']);
});

test('buildSafetyPassport aggregates OMS, .py trust_remote_code, rescued upstream, and attestations honestly', () => {
  const labSigned = buildSafetyPassport({
    integrity: { status: 'done', format: 'safe-format', risky: [], unknown: [], upstream: { verdict: 'matches-upstream', compared: 2, missing: 0, mismatches: [], repoId: 'nvidia/Nemotron' } },
    oms: { present: true, verdict: 'verified-key', signer: 'https://github.com/nvidia', checkedFiles: 2 },
    attestation: { signed: true, publisherPubKey: 'a'.repeat(64), templateOk: true, smokeEvalPass: true, genTokPerSec: 64.2 },
    pythonFiles: [],
  });
  assert.equal(labSigned.grade, 'verified');
  assert.equal(labSigned.tone, 'ok');
  assert.equal(labSigned.omsVerified, true);
  assert.match(labSigned.badge, /Lab Signed/i);

  const rescuedWithPy = buildSafetyPassport({
    integrity: { status: 'done', format: 'safe-format', risky: [], unknown: [], upstream: { verdict: 'unknown', compared: 0, missing: 0, mismatches: [], repoId: 'deleted/model', upstreamGone: true } },
    pythonFiles: ['modeling_custom.py'],
  });
  assert.equal(rescuedWithPy.upstreamGone, true);
  assert.equal(rescuedWithPy.hasPythonCode, true);
  assert.equal(rescuedWithPy.tone, 'warn');
  assert.match(rescuedWithPy.badge, /\.py/);

  const blocked = buildSafetyPassport({
    integrity: { status: 'done', format: 'risky-format', risky: ['evil.pt'], unknown: [], upstream: null },
  });
  assert.equal(blocked.grade, 'blocked');
  assert.equal(blocked.tone, 'danger');
});

test('buildSafetyPassport fails closed on empty, partial, and null-flag attestations', () => {
  const base = {
    integrity: { status: 'done', format: 'safe-format', risky: [], unknown: [],
      upstream: { verdict: 'matches-upstream', compared: 1, missing: 0, mismatches: [], repoId: 'fixture/model' } },
    pythonFiles: [],
  };
  // {} and partial objects must not be reported as passed/ok; null flags are incomplete.
  for (const attestation of [{}, { signed: true }, { templateOk: null, smokeEvalPass: true }, { templateOk: true, smokeEvalPass: null }]) {
    const passport = buildSafetyPassport({ ...base, attestation });
    const check = passport.checks.find(c => c.id === 'attestation');
    assert.ok(check, 'attestation check present');
    assert.notEqual(check.status, 'passed', JSON.stringify(attestation));
    assert.notEqual(check.tone, 'ok', JSON.stringify(attestation));
  }
  // Explicit false flags are reported as failed/warn and mark the local badge.
  for (const attestation of [{ templateOk: false, smokeEvalPass: true }, { templateOk: true, smokeEvalPass: false }]) {
    const local = { integrity: { status: 'done', format: 'safe-format', risky: [], unknown: [], upstream: null }, pythonFiles: [] };
    const passport = buildSafetyPassport({ ...local, attestation });
    const check = passport.checks.find(c => c.id === 'attestation');
    assert.equal(check.status, 'failed');
    assert.equal(check.tone, 'warn');
    assert.equal(passport.tone, 'warn');
    assert.equal(passport.badge, 'Quant Verification Issue');
  }
});
