import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  evaluateModelAgainstPolicy,
  isOrgPrivatePeerAddress,
  normalizeOrgPolicy,
  OPEN_CORE_FEATURES,
} from '../src/shared/org-policy.js';
import { GovernanceService } from '../src/main/governance-service.js';
import { prepareLabSeedboxKit } from '../src/main/seedbox-kit.js';

test('isOrgPrivatePeerAddress permits RFC1918, Tailscale CGNAT, and loopback only', () => {
  for (const ok of ['10.1.2.3', '172.16.0.5', '192.168.10.20', '100.64.1.9', '100.127.0.1', '127.0.0.1', '::ffff:10.0.0.2']) {
    assert.equal(isOrgPrivatePeerAddress(ok), true, ok);
  }
  for (const bad of ['8.8.8.8', '1.1.1.1', '100.63.0.1', '100.128.0.1', '203.0.113.5']) {
    assert.equal(isOrgPrivatePeerAddress(bad), false, bad);
  }
  assert.ok(OPEN_CORE_FEATURES.freeForever.length >= 6);
  assert.ok(OPEN_CORE_FEATURES.teamEnterprise.length >= 3);
});

test('evaluateModelAgainstPolicy enforces OMS, pickle ban, .py ban, attestation, and license allowlist', () => {
  const strict = normalizeOrgPolicy({
    enabled: true,
    orgName: 'Acme AI',
    privateSwarmOnly: true,
    requireOmsSignature: true,
    blockPickleFormats: true,
    blockPythonCode: true,
    requireAttestation: true,
    allowedLicenses: 'apache-2.0, MIT',
  });
  assert.deepEqual(strict.allowedLicenses, ['apache-2.0', 'mit']);

  const compliant = evaluateModelAgainstPolicy({
    modelName: 'Qwen3-8B',
    integrity: { format: 'safe-format', pythonFiles: [] },
    oms: { verdict: 'verified-key' },
    attestation: { templateOk: true, smokeEvalPass: true, sha256: 'a'.repeat(64) },
    expectedSha256: 'a'.repeat(64),
    license: 'Apache-2.0',
    policy: strict,
  });
  assert.equal(compliant.allowed, true);
  assert.equal(compliant.violations.length, 0);

  const nonCompliant = evaluateModelAgainstPolicy({
    modelName: 'Untrusted-Model',
    integrity: { format: 'risky-format', pythonFiles: ['modeling_x.py'] },
    oms: { verdict: 'unsigned' },
    attestation: null,
    license: 'llama3.1',
    policy: strict,
  });
  assert.equal(nonCompliant.allowed, false);
  const rules = nonCompliant.violations.map(v => v.rule);
  assert.ok(rules.includes('blockPickleFormats'));
  assert.ok(rules.includes('blockPythonCode'));
  assert.ok(rules.includes('requireOmsSignature'));
  assert.ok(rules.includes('requireAttestation'));
  assert.ok(rules.includes('allowedLicenses'));

  // Fail-closed attestation: only an explicit templateOk === true AND
  // smokeEvalPass === true satisfies requireAttestation. Empty, partial, or
  // null-flag objects must not pass.
  const baseAttestationInput = { modelName: 'Qwen3-8B', integrity: { format: 'safe-format', pythonFiles: [] },
    oms: { verdict: 'verified-key' }, license: 'Apache-2.0', policy: strict };
  for (const attestation of [{}, { signed: true }, { templateOk: true, smokeEvalPass: null },
    { templateOk: null, smokeEvalPass: true }, { templateOk: false, smokeEvalPass: true }, { templateOk: true, smokeEvalPass: false }]) {
    const result = evaluateModelAgainstPolicy({ ...baseAttestationInput, attestation });
    assert.equal(result.allowed, false, JSON.stringify(attestation));
    assert.ok(result.violations.some(v => v.rule === 'requireAttestation'), JSON.stringify(attestation));
  }
});

test('GovernanceService maintains tamper-evident hash-chained compliance audit log and exports JSONL/CSV', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-gov-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // Mirror production Store._commitStateFields (store.js) and deliberately omit
  // the dead saveState() fallback so a regression to it fails persistence.
  const fakeStore = {
    state: {}, appDir: dir, commits: [], flushes: 0,
    _commitStateFields(patch) { this.commits.push(Object.keys(patch).sort()); Object.assign(this.state, patch); this._flush(); },
    _flush() { this.flushes += 1; },
  };
  const gov = new GovernanceService(fakeStore, { auditDir: dir });

  gov.setPolicy({ enabled: true, orgName: 'Blackfrost Lab', allowedLicenses: ['apache-2.0'] });
  assert.deepEqual(fakeStore.commits, [['governance']]);
  assert.equal(fakeStore.flushes, 1);
  // A fresh service loaded from the same persisted state sees the saved policy.
  const reloaded = new GovernanceService({ state: fakeStore.state, appDir: dir }, { auditDir: dir });
  assert.equal(reloaded.getPolicy().enabled, true);
  assert.equal(reloaded.getPolicy().orgName, 'Blackfrost Lab');
  assert.deepEqual(reloaded.getPolicy().allowedLicenses, ['apache-2.0']);
  assert.equal(fakeStore.state.governance.policy.orgName, 'Blackfrost Lab');
  gov.evaluate({ modelName: 'SafeModel', integrity: { format: 'safe-format' }, license: 'apache-2.0' });
  gov.evaluate({ modelName: 'BadLicense', integrity: { format: 'safe-format' }, license: 'proprietary' });

  const check = gov.verifyAuditChain();
  assert.equal(check.valid, true);
  assert.equal(check.count, 3);

  const csv = gov.exportAuditLog({ format: 'csv' });
  assert.match(csv, /^seq,at,event,actor,subject,verdict,detail,prevHash,entryHash/);
  assert.match(csv, /BadLicense,blocked/);

  // Tampering a single byte in the audit log breaks chain verification
  const raw = await fs.readFile(gov.auditFile, 'utf8');
  await fs.writeFile(gov.auditFile, raw.replace('BadLicense', 'GoodLicense'), 'utf8');
  const tampered = gov.verifyAuditChain();
  assert.equal(tampered.valid, false);
  assert.equal(tampered.brokenAt, 3);
});

test('prepareLabSeedboxKit creates SHA256SUMS, canonical swarm manifest, and docker-compose seedbox', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-seedbox-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const modelDir = path.join(dir, 'model');
  const outDir = path.join(dir, 'out');
  await fs.mkdir(modelDir, { recursive: true });
  // Minimal valid safetensors file
  const hdr = Buffer.from(JSON.stringify({ w: { dtype: 'F16', shape: [2], data_offsets: [0, 4] } }));
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(hdr.length), 0);
  await fs.writeFile(path.join(modelDir, 'model.safetensors'), Buffer.concat([len, hdr, Buffer.alloc(4)]));
  await fs.writeFile(path.join(modelDir, 'config.json'), JSON.stringify({ model_type: 'qwen2' }));

  const kit = await prepareLabSeedboxKit({
    targetDir: modelDir,
    repoId: 'blackfrost/Demo-8B',
    revision: 'a'.repeat(40),
    orgName: 'Blackfrost Research',
    license: 'apache-2.0',
    outDir,
  });
  assert.equal(kit.manifest.swarm.canonicalName, 'Demo-8B');
  assert.equal(kit.manifest.swarm.fileCount, 2);
  assert.equal(kit.manifest.swarm.hfWebSeedEligible, true);
  assert.equal(kit.manifest.safety.readyForPublicSwarm, true);
  assert.equal(kit.written.length, 4);
  const compose = await fs.readFile(path.join(outDir, 'docker-compose.seedbox.yml'), 'utf8');
  assert.match(compose, /ipfs\/kubo:v0\.43\.0/);
  assert.match(compose, /webtorrent-cli/);
});
