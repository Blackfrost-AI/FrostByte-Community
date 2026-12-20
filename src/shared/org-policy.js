/**
 * Phase 3 Open-Core Supply-Chain Governance & Private Enterprise Swarm Policy.
 *
 * Pure, dependency-free shared module (runs in main, renderer, CLI, and MCP).
 *
 * Open-Core Principle:
 * - ALL public discovery, P2P, PirateFace, Follows, Hardware-Fit, Safety Passport,
 *   Quant Verification, Personal Mesh, and Preservation features are 100% FREE.
 * - Teams, AI Labs & Enterprises get declarative supply-chain governance policies,
 *   tamper-evident compliance audit logs, private LAN/WireGuard org swarms, and
 *   turnkey day-one release seedbox kits.
 */

export const POLICY_SCHEMA = 'frostbyte.policy.v1';

export const OPEN_CORE_FEATURES = Object.freeze({
  freeForever: Object.freeze([
    'Public Hugging Face & PirateFace discovery',
    'BitTorrent + IPFS + Allowlisted HF WebSeed P2P transfers',
    'Geometry-aware VRAM / KV-cache Hardware-Fit & Multi-Device Routing',
    'Local llama-bench measured tok/s & Zero-Copy Ollama / LM Studio bridges',
    'Model Safety Passport (GGUF Jinja2, Zip64 PyTorch, .py check, OpenSSF OMS v1.0)',
    'Extinction Risk badges, Preservation Autopilot & Frost Impact',
    'Personal Mesh pairing (Tailscale / WireGuard / signed QR invites)',
    'Community follows, FrostNet home, CLI & MCP server',
  ]),
  teamEnterprise: Object.freeze([
    'Private LAN / WireGuard / Tailscale Org Swarms (pull once over WAN, blast at 10 Gbps over LAN)',
    'Supply-Chain Governance Policies (require OpenSSF OMS, ban pickle/.py, SPDX license allowlists)',
    'Hash-Chained Tamper-Evident Compliance Audit Logs (JSONL / CSV export)',
    'Managed AI Lab Release Seedbox Kits (day-one canonical BitTorrent + IPFS + WebSeed archival)',
  ]),
});

export const DEFAULT_ORG_POLICY = Object.freeze({
  schema: POLICY_SCHEMA,
  enabled: false,
  orgName: '',
  privateSwarmOnly: false,
  privateCatalogUrl: '',
  requireOmsSignature: false,
  blockPickleFormats: true,
  blockPythonCode: false,
  requireAttestation: false,
  allowedLicenses: [], // empty = allow all licenses; non-empty = strict SPDX allowlist (lowercase)
});

const LICENSE_RE = /^[a-z0-9.+-]{2,64}$/;

export function normalizeLicenseId(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^license:\s*/, '')
    .replace(/\s+/g, '-');
}

export function normalizeOrgPolicy(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const orgName = String(input.orgName || '').trim().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120);
  let privateCatalogUrl = '';
  if (typeof input.privateCatalogUrl === 'string' && input.privateCatalogUrl.trim()) {
    try {
      const u = new URL(input.privateCatalogUrl.trim());
      if (u.protocol === 'https:' && !u.username && !u.password) privateCatalogUrl = u.toString().slice(0, 512);
    } catch { /* ignore invalid URL */ }
  }
  const rawLicenses = Array.isArray(input.allowedLicenses)
    ? input.allowedLicenses
    : typeof input.allowedLicenses === 'string'
      ? input.allowedLicenses.split(/[,\n]/)
      : [];
  const allowedLicenses = [...new Set(
    rawLicenses.map(normalizeLicenseId).filter(id => LICENSE_RE.test(id)),
  )].slice(0, 64);

  return {
    schema: POLICY_SCHEMA,
    enabled: Boolean(input.enabled),
    orgName,
    privateSwarmOnly: Boolean(input.privateSwarmOnly),
    privateCatalogUrl,
    requireOmsSignature: Boolean(input.requireOmsSignature),
    blockPickleFormats: input.blockPickleFormats !== false,
    blockPythonCode: Boolean(input.blockPythonCode),
    requireAttestation: Boolean(input.requireAttestation),
    allowedLicenses,
  };
}

/** True only for RFC1918 LAN, Tailscale CGNAT (100.64.0.0/10), or loopback addresses. */
export function isOrgPrivatePeerAddress(ip) {
  const host = String(ip || '').trim().replace(/^::ffff:/i, '');
  if (host === '::1' || host === '127.0.0.1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some(v => v < 0 || v > 255)) return false;
  return o[0] === 10
    || (o[0] === 172 && o[1] >= 16 && o[1] <= 31)
    || (o[0] === 192 && o[1] === 168)
    || (o[0] === 100 && o[1] >= 64 && o[1] <= 127);
}

/**
 * Evaluate a model's Safety Passport, format verdict, license, and attestation
 * against the active Supply-Chain Governance Policy.
 */
const VERIFIED_OMS_VERDICTS = new Set(['verified-key', 'verified-bundle']);
const SHA256_RE = /^[a-f0-9]{64}$/;

/** Collect any verified file SHA-256 digests carried by an integrity result. */
function integrityHashes(integrity) {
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

/** True only when the attestation is positively passing AND bound to the model
 * bytes (expectedSha256, or one of the model's verified integrity hashes). */
export function attestationBindsModel(attestation, { expectedSha256 = '', integrity = null } = {}) {
  if (!attestation || typeof attestation !== 'object') return false;
  const sha = String(attestation.sha256 || '').trim().toLowerCase();
  if (sha && !SHA256_RE.test(sha)) return false;
  const expected = String(expectedSha256 || '').trim().toLowerCase();
  if (expected) return SHA256_RE.test(expected) && sha === expected;
  const modelHashes = integrityHashes(integrity);
  if (modelHashes.size) return Boolean(sha) && modelHashes.has(sha);
  return Boolean(sha) && SHA256_RE.test(sha);
}

export function evaluateModelAgainstPolicy({
  modelName = '',
  passport = null,
  integrity = null,
  oms = null,
  attestation = null,
  license = '',
  expectedSha256 = '',
  policy = DEFAULT_ORG_POLICY,
} = {}) {
  const norm = normalizeOrgPolicy(policy);
  const violations = [];

  if (!norm.enabled) {
    return {
      enforced: false,
      allowed: true,
      violations: [],
      orgName: norm.orgName,
      summary: 'Governance policy enforcement is off.',
    };
  }

  const formatVerdict = integrity?.format || passport?.checks?.find(c => c.id === 'format')?.status || 'unscanned';
  const hasPickleRisk = formatVerdict === 'risky-format' || formatVerdict === 'risky';
  if (norm.blockPickleFormats && hasPickleRisk) {
    violations.push({
      rule: 'blockPickleFormats',
      severity: 'block',
      detail: 'Model contains unsafe pickle/code-executing format blocked by organization policy.',
    });
  }

  const hasPython = Boolean(passport?.hasPythonCode || (Array.isArray(integrity?.pythonFiles) && integrity.pythonFiles.length > 0));
  if (norm.blockPythonCode && hasPython) {
    violations.push({
      rule: 'blockPythonCode',
      severity: 'block',
      detail: 'Model ships custom .py files (trust_remote_code), disallowed by organization policy.',
    });
  }

  const omsVerified = Boolean(passport?.omsVerified || VERIFIED_OMS_VERDICTS.has(oms?.verdict));
  if (norm.requireOmsSignature && !omsVerified) {
    violations.push({
      rule: 'requireOmsSignature',
      severity: 'block',
      detail: 'Organization policy requires a verified OpenSSF Model Signing (OMS v1.0) signature.',
    });
  }

  const attPassed = Boolean(
    attestation &&
    typeof attestation === 'object' &&
    attestation.templateOk === true &&
    attestation.smokeEvalPass === true &&
    attestationBindsModel(attestation, { expectedSha256, integrity })
  );
  if (norm.requireAttestation && !attPassed) {
    violations.push({
      rule: 'requireAttestation',
      severity: 'block',
      detail: attestation && typeof attestation === 'object' && attestation.smokeEvalPass === true && attestation.templateOk === true
        ? 'Attestation SHA-256 is not bound to this model\'s expected hash.'
        : 'Organization policy requires a passing hash-pinned quant verification attestation (templateOk and smokeEvalPass must both be true).',
    });
  }

  if (norm.allowedLicenses.length > 0) {
    const lic = normalizeLicenseId(license || passport?.license || '');
    if (!lic || !norm.allowedLicenses.includes(lic)) {
      violations.push({
        rule: 'allowedLicenses',
        severity: 'block',
        detail: lic
          ? `License "${lic}" is not in the organization allowlist (${norm.allowedLicenses.join(', ')}).`
          : `Model license is unknown; organization policy requires one of: ${norm.allowedLicenses.join(', ')}.`,
      });
    }
  }

  const allowed = violations.length === 0;
  return {
    enforced: true,
    allowed,
    violations,
    orgName: norm.orgName,
    modelName,
    summary: allowed
      ? `Compliant with ${norm.orgName || 'organization'} governance policy.`
      : `Blocked by ${norm.orgName || 'organization'} policy (${violations.length} violation${violations.length === 1 ? '' : 's'}).`,
  };
}
