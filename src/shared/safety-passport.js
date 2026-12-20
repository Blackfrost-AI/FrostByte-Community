/**
 * Model Safety Passport — unified 5-pillar safety & provenance verdict for a local model.
 *
 * Pure shared module (runs identically in Electron main, renderer, CLI, and MCP).
 * Never collapses `unknown` into `safe`.
 *
 * Pillars:
 *   1. Format Safety (GGUF / Safetensors / Zip64 PyTorch / Pickle opcode & Jinja2 check)
 *   2. Remote Code (`trust_remote_code` `.py` files alongside weights)
 *   3. OpenSSF Model Signing (OMS v1.0 / Sigstore DSSE + SHA-256 resource bundle)
 *   4. Upstream Anchor (Hugging Face SHA-256 match / mismatch / Rescued 404)
 *   5. Community Quant Attestation (hash-pinned Ed25519 micro-benchmark & smoke check)
 */

const SHA256_RE = /^[a-f0-9]{64}$/;

function modelHashes(integrity) {
  const out = new Set();
  const add = value => {
    const hash = String(value || '').trim().toLowerCase();
    if (SHA256_RE.test(hash)) out.add(hash);
  };
  if (Array.isArray(integrity?.hashes)) integrity.hashes.forEach(add);
  if (Array.isArray(integrity?.files)) {
    for (const f of integrity.files) {
      if (typeof f === 'string') add(f);
      else { add(f?.sha256); add(f?.hash); }
    }
  }
  return out;
}

export function buildSafetyPassport({
  integrity = null,
  oms = null,
  origin = null,
  attestation = null,
  pythonFiles = [],
  license = '',
  expectedSha256 = '',
} = {}) {
  const checks = [];

  // 1. Format Safety
  if (!integrity) {
    checks.push({ id: 'format', label: 'Format safety', status: 'unscanned', tone: 'neutral', detail: 'Not yet scanned — run Scan integrity to inspect binary headers and pickle opcodes.' });
  } else if (integrity.status === 'failed') {
    checks.push({ id: 'format', label: 'Format safety', status: 'failed', tone: 'warn', detail: integrity.error || 'Format scan failed.' });
  } else if (integrity.format === 'risky-format') {
    checks.push({ id: 'format', label: 'Format safety', status: 'risky', tone: 'danger', detail: `${integrity.risky?.length || 1} risky file(s) can execute code on load — sharing blocked.` });
  } else if (integrity.format === 'safe-format') {
    checks.push({ id: 'format', label: 'Format safety', status: 'safe', tone: 'ok', detail: 'Data-only weights & safe templates verified (no unsafe pickle imports or Jinja2 escapes).' });
  } else {
    checks.push({ id: 'format', label: 'Format safety', status: 'unknown', tone: 'neutral', detail: `${integrity.unknown?.length || 0} file(s) could not be classified as data-only.` });
  }

  // 2. Remote Code (.py files / trust_remote_code)
  const pyList = Array.isArray(pythonFiles) ? pythonFiles.filter(Boolean) : [];
  if (pyList.length > 0) {
    checks.push({
      id: 'remote-code',
      label: 'Python code (trust_remote_code)',
      status: 'warning',
      tone: 'warn',
      detail: `Contains ${pyList.length} Python file${pyList.length === 1 ? '' : 's'} (${pyList.slice(0, 3).join(', ')}${pyList.length > 3 ? '…' : ''}) — executes only if your runner enables trust_remote_code=True.`,
      files: pyList.slice(0, 20),
    });
  } else {
    checks.push({
      id: 'remote-code',
      label: 'Python code (trust_remote_code)',
      status: 'none',
      tone: 'ok',
      detail: 'No .py custom model code shipped with these weights.',
    });
  }

  // 3. OpenSSF Model Signing (OMS v1.0)
  if (!oms || !oms.present || oms.verdict === 'unsigned') {
    checks.push({ id: 'oms', label: 'OpenSSF Model Signing', status: 'unsigned', tone: 'neutral', detail: 'No OMS v1.0 / Sigstore bundle (model.sig) attached.' });
  } else if (oms.verdict === 'verified-key' || oms.verdict === 'verified-bundle') {
    checks.push({
      id: 'oms',
      label: oms.verdict === 'verified-key' ? 'Lab Cryptographically Signed (OMS)' : 'Signed OMS Bundle',
      status: oms.verdict,
      tone: 'ok',
      detail: oms.detail || `Signed by ${oms.signer || 'verified signer'} (${oms.checkedFiles} files verified).`,
      signer: oms.signer || '',
      rekorLogIndex: oms.rekorLogIndex || null,
    });
  } else {
    checks.push({
      id: 'oms',
      label: 'OpenSSF Model Signing',
      status: oms.verdict || 'invalid',
      tone: 'danger',
      detail: oms.detail || 'OpenSSF Model Signing verification failed.',
    });
  }

  // 4. Upstream Hugging Face Anchor
  const up = integrity?.upstream || null;
  if (!up) {
    checks.push({ id: 'upstream', label: 'Upstream HF anchor', status: 'unchecked', tone: 'neutral', detail: 'No upstream hash comparison recorded yet.' });
  } else if (up.verdict === 'matches-upstream') {
    checks.push({ id: 'upstream', label: 'Upstream HF anchor', status: 'matches', tone: 'ok', detail: `Matches Hugging Face${up.repoId ? ` (${up.repoId})` : ''} · ${up.compared} file${up.compared === 1 ? '' : 's'} verified.` });
  } else if (up.verdict === 'differs') {
    checks.push({ id: 'upstream', label: 'Upstream HF anchor', status: 'differs', tone: 'danger', detail: `Differs from Hugging Face (${up.mismatches?.length || 1} mismatch).` });
  } else if (up.upstreamGone) {
    checks.push({ id: 'upstream', label: 'Upstream HF anchor', status: 'rescued', tone: 'warn', detail: `Upstream repo${up.repoId ? ` (${up.repoId})` : ''} returned 404 — this local copy is Rescued.` });
  } else {
    checks.push({ id: 'upstream', label: 'Upstream HF anchor', status: 'unknown', tone: 'neutral', detail: 'Upstream hashes unavailable (offline, gated, or non-HF source).' });
  }

  // 5. Quant Verification & Signed Attestation
  let attWarn = false;
  const att = attestation && typeof attestation === 'object' ? attestation : null;
  if (!att) {
    checks.push({ id: 'attestation', label: 'Quant smoke verification', status: 'unverified', tone: 'neutral', detail: 'Run "Verify & Benchmark" to test chat template, coherence, and tok/s.' });
  } else {
    const attSha = String(att.sha256 || '').trim().toLowerCase();
    const expected = String(expectedSha256 || '').trim().toLowerCase();
    const hashes = modelHashes(integrity);
    let bound = true;
    if (expected) bound = Boolean(attSha) && attSha === expected;
    else if (hashes.size) bound = Boolean(attSha) && hashes.has(attSha);
    if (att.smokeEvalPass === false || att.templateOk === false) {
      attWarn = true;
      checks.push({
        id: 'attestation',
        label: 'Quant smoke verification',
        status: 'failed',
        tone: 'warn',
        detail: att.summary || 'Smoke check flagged a broken template or degenerate output.',
      });
    } else if (!bound) {
      attWarn = true;
      checks.push({
        id: 'attestation',
        label: 'Quant smoke verification',
        status: 'mismatched',
        tone: 'warn',
        detail: `Attestation SHA-256 does not match the expected model hash${attSha ? ` (${attSha.slice(0, 12)}…)` : ''}.`,
      });
    } else if (att.smokeEvalPass === true && att.templateOk === true) {
      const sigPart = att.signed ? `signed by ${String(att.publisherPubKey || '').slice(0, 10)}…` : 'local receipt';
      const speedPart = att.genTokPerSec != null ? ` · ${att.genTokPerSec} tok/s` : '';
      checks.push({
        id: 'attestation',
        label: 'Quant smoke verification',
        status: 'passed',
        tone: 'ok',
        detail: `Template & coherence OK${speedPart} (${sigPart}).`,
      });
    } else {
      checks.push({
        id: 'attestation',
        label: 'Quant smoke verification',
        status: 'unknown',
        tone: 'neutral',
        detail: 'Quant smoke verification is incomplete (template or smoke evaluation not run).',
      });
    }
  }

  // Aggregate headline badge (strict fail-closed priority: danger > ok-verified > warn > neutral)
  let grade = 'unverified';
  let tone = 'neutral';
  let badge = 'Unscanned';
  const dangerCheck = checks.find(c => c.tone === 'danger');
  if (dangerCheck) {
    grade = 'blocked';
    tone = 'danger';
    badge = dangerCheck.id === 'format'
      ? 'Risky · Sharing Blocked'
      : dangerCheck.id === 'oms'
        ? 'OMS Signature Failed'
        : dangerCheck.id === 'upstream'
          ? 'Upstream Hash Mismatch'
          : 'Safety Check Failed';
  } else if (oms?.verdict === 'verified-key' && integrity?.format === 'safe-format') {
    grade = 'verified';
    tone = 'ok';
    badge = 'Lab Signed · Verified Safe';
  } else if (oms?.verdict === 'verified-bundle' && integrity?.format === 'safe-format') {
    grade = 'verified';
    tone = 'ok';
    badge = pyList.length ? 'OMS Signed · Includes .py' : 'OMS Signed · Safe Format';
  } else if (integrity?.format === 'safe-format' && up?.verdict === 'matches-upstream') {
    grade = 'verified';
    tone = pyList.length ? 'warn' : 'ok';
    badge = pyList.length ? 'HF Match · Includes .py' : 'Verified · Matches HF';
  } else if (integrity?.format === 'safe-format') {
    grade = 'safe-format';
    tone = pyList.length ? 'warn' : 'ok';
    badge = pyList.length ? 'Safe Weights · Includes .py' : 'Safe Format';
    if (attWarn) badge = 'Quant Verification Issue';
  } else if (pyList.length) {
    grade = 'caution';
    tone = 'warn';
    badge = 'Includes .py (trust_remote_code)';
  } else if (checks.some(c => c.tone === 'warn')) {
    grade = 'caution';
    tone = 'warn';
    badge = attWarn ? 'Quant Verification Issue' : 'Review Warnings';
  } else if (origin?.tone === 'ok') {
    grade = 'signed-origin';
    tone = 'ok';
    badge = origin.label || 'Verified Origin';
  }
  if (attWarn && tone === 'ok') tone = 'warn';

  return {
    grade,
    tone,
    badge,
    license: license || '',
    hasPythonCode: pyList.length > 0,
    omsVerified: oms?.verdict === 'verified-key' || oms?.verdict === 'verified-bundle',
    upstreamGone: Boolean(up?.upstreamGone),
    checks,
  };
}
