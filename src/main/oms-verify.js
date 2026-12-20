/**
 * OpenSSF Model Signing (OMS v1.0 / Sigstore Bundle) offline verifier.
 *
 * Parses Sigstore bundles (`model.sig`, `model.sig.json`, `*.oms.sig`) containing
 * a DSSE envelope wrapping an in-toto v1 statement with predicateType
 * `https://model_signing/signature/v1.0` (or `.../v1`), as produced by OpenSSF
 * `model-signing` (used by NVIDIA NGC, Kaggle, and open-weight labs).
 *
 * Security & honesty invariants:
 * - Zero external dependencies; uses Node `node:crypto` (`X509Certificate`, `verify`).
 * - Strictly bounded bundle reads (<= 2 MiB) and streaming SHA-256 hashing of model files.
 * - Verifies exact DSSE PAE (`DSSEv1 <len> <type> <len> <payload>`).
 * - Never overclaims: `verified-key` only when signed by a pinned public key or a
 *   certificate that chains to a supplied trust root CA. An unanchored embedded
 *   certificate is reported as `self-signed-bundle` / `untrusted-bundle`, never
 *   promoted to a verified signature.
 */
import { createHash, createPublicKey, verify as cryptoVerify, X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256File as hashFile } from './file-hash.js';

export const MAX_OMS_BUNDLE_BYTES = 2 * 1024 * 1024;
export const MAX_OMS_RESOURCES = 5000;
const OMS_CANDIDATE_NAMES = ['model.sig', 'model.sig.json', 'model.oms.sig'];
const OMS_PREDICATE_PREFIX = 'https://model_signing/signature/v1';

/** DSSE Pre-Authentication Encoding (PAE) per the DSSE v1 specification. */
export function dssePae(payloadType, payloadBytes) {
  const typeBuf = Buffer.from(String(payloadType), 'utf8');
  const bodyBuf = Buffer.isBuffer(payloadBytes) ? payloadBytes : Buffer.from(payloadBytes);
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${typeBuf.length} `, 'ascii'),
    typeBuf,
    Buffer.from(` ${bodyBuf.length} `, 'ascii'),
    bodyBuf,
  ]);
}

function extractCertMetadata(x509) {
  const san = typeof x509.subjectAltName === 'string' ? x509.subjectAltName : '';
  const uriMatch = san.match(/URI:([^,\s]+)/i);
  const emailMatch = san.match(/email:([^,\s]+)/i);
  const dnsMatch = san.match(/DNS:([^,\s]+)/i);
  const subjectCn = (x509.subject || '').match(/(?:^|\n)CN=([^\n]+)/)?.[1]?.trim() || '';
  const issuerCn = (x509.issuer || '').match(/(?:^|\n)CN=([^\n]+)/)?.[1]?.trim() || '';
  const identity = uriMatch?.[1] || emailMatch?.[1] || dnsMatch?.[1] || subjectCn || 'unknown-signer';
  return {
    identity: identity.slice(0, 240),
    issuer: issuerCn.slice(0, 160),
    validFrom: x509.validFrom || '',
    validTo: x509.validTo || '',
    fingerprint256: x509.fingerprint256 || '',
  };
}

function verifyDsseSignature(pae, sigBytes, publicKey) {
  const keyType = publicKey.asymmetricKeyType;
  if (keyType === 'ed25519' || keyType === 'ed448') {
    return cryptoVerify(null, pae, publicKey, sigBytes);
  }
  if (keyType === 'ec') {
    const curve = publicKey.asymmetricKeyDetails?.namedCurve || '';
    const alg = curve === 'secp384r1' ? 'sha384' : curve === 'secp521r1' ? 'sha512' : 'sha256';
    return cryptoVerify(alg, pae, publicKey, sigBytes);
  }
  if (keyType === 'rsa' || keyType === 'rsa-pss') {
    return cryptoVerify('sha256', pae, publicKey, sigBytes)
      || cryptoVerify('sha384', pae, publicKey, sigBytes);
  }
  return false;
}

function parseResources(statement) {
  const list = [];
  const predicateResources = statement?.predicate?.resources;
  if (Array.isArray(predicateResources)) {
    for (const r of predicateResources) {
      if (!r || typeof r !== 'object') continue;
      const name = typeof r.name === 'string' ? r.name : '';
      const digest = typeof r.digest === 'string' ? r.digest.toLowerCase() : '';
      const algo = String(r.algorithm || 'sha256').toLowerCase();
      if (name && algo === 'sha256' && /^[a-f0-9]{64}$/.test(digest)) {
        list.push({ name, sha256: digest });
      }
    }
  }
  if (!list.length && Array.isArray(statement?.subject)) {
    for (const s of statement.subject) {
      if (!s || typeof s !== 'object') continue;
      const name = typeof s.name === 'string' ? s.name : '';
      const digest = typeof s.digest?.sha256 === 'string' ? s.digest.sha256.toLowerCase() : '';
      if (name && /^[a-f0-9]{64}$/.test(digest)) {
        list.push({ name, sha256: digest });
      }
    }
  }
  return list;
}

/** Find a Sigstore/OMS signature bundle file inside a model directory. */
export async function findOmsBundle(modelRoot) {
  if (!modelRoot) return null;
  for (const name of OMS_CANDIDATE_NAMES) {
    const candidate = path.join(modelRoot, name);
    try {
      const stat = await fs.lstat(candidate);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= MAX_OMS_BUNDLE_BYTES) {
        return candidate;
      }
    } catch { /* try next */ }
  }
  return null;
}

/**
 * Verify an OpenSSF Model Signing (OMS v1.0) Sigstore bundle against files in `modelRoot`.
 *
 * Returns:
 *   {
 *     present: boolean,
 *     verdict: 'verified-key' | 'verified-bundle' | 'self-signed-bundle' | 'untrusted-bundle' | 'mismatch' | 'invalid-signature' | 'malformed' | 'unsigned',
 *     bundleFile: string,
 *     signer: string,
 *     issuer: string,
 *     certFingerprint: string,
 *     rekorLogIndex: string | null,
 *     checkedFiles: number,
 *     missingFiles: string[],
 *     mismatchedFiles: string[],
 *     predicateType: string,
 *     detail: string,
 *   }
 */
export async function verifyOmsBundle(modelRoot, {
  bundlePath = null,
  trustedPublicKeyPem = null,
  trustedRootCertPems = [],
  sha256File = hashFile,
  signal,
} = {}) {
  const base = {
    present: false,
    verdict: 'unsigned',
    bundleFile: '',
    signer: '',
    issuer: '',
    certFingerprint: '',
    rekorLogIndex: null,
    checkedFiles: 0,
    missingFiles: [],
    mismatchedFiles: [],
    predicateType: '',
    detail: 'No OpenSSF Model Signing (model.sig) bundle found.',
  };

  if (!modelRoot) return base;
  const targetBundle = bundlePath || await findOmsBundle(modelRoot);
  if (!targetBundle) return base;

  const bundleRel = path.relative(modelRoot, targetBundle);
  let rawText;
  try {
    const stat = await fs.lstat(targetBundle);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { ...base, present: true, bundleFile: bundleRel, verdict: 'malformed', detail: 'Signature bundle is not a regular file.' };
    }
    if (stat.size > MAX_OMS_BUNDLE_BYTES) {
      return { ...base, present: true, bundleFile: bundleRel, verdict: 'malformed', detail: 'Signature bundle exceeds the 2 MiB safety cap.' };
    }
    rawText = await fs.readFile(targetBundle, 'utf8');
  } catch (err) {
    return { ...base, present: true, bundleFile: bundleRel, verdict: 'malformed', detail: `Could not read signature bundle: ${err.message}` };
  }

  let bundle;
  try { bundle = JSON.parse(rawText); }
  catch { return { ...base, present: true, bundleFile: bundleRel, verdict: 'malformed', detail: 'Signature bundle is not valid JSON.' }; }

  const mediaType = String(bundle?.mediaType || '');
  if (!mediaType.startsWith('application/vnd.dev.sigstore.bundle')) {
    return { ...base, present: true, bundleFile: bundleRel, verdict: 'malformed', detail: 'Bundle is not a recognized Sigstore/OMS mediaType.' };
  }

  const envelope = bundle?.dsseEnvelope;
  if (!envelope || typeof envelope.payload !== 'string' || typeof envelope.payloadType !== 'string' || !Array.isArray(envelope.signatures) || !envelope.signatures.length) {
    return { ...base, present: true, bundleFile: bundleRel, verdict: 'malformed', detail: 'Sigstore bundle is missing a DSSE envelope or signatures.' };
  }

  let payloadBytes;
  let statement;
  try {
    payloadBytes = Buffer.from(envelope.payload, 'base64');
    statement = JSON.parse(payloadBytes.toString('utf8'));
  } catch {
    return { ...base, present: true, bundleFile: bundleRel, verdict: 'malformed', detail: 'DSSE payload is not valid in-toto JSON.' };
  }

  const predicateType = String(statement?.predicateType || '');
  if (!predicateType.startsWith(OMS_PREDICATE_PREFIX)) {
    return { ...base, present: true, bundleFile: bundleRel, predicateType, verdict: 'malformed', detail: `Unexpected in-toto predicateType: ${predicateType || 'none'}.` };
  }

  // Extract verification key material (certificate chain, single cert, or explicit trusted public key).
  const vm = bundle?.verificationMaterial || {};
  const certB64 = vm.certificate?.rawBytes
    || vm.x509CertificateChain?.certificates?.[0]?.rawBytes
    || '';
  const tlog = Array.isArray(vm.tlogEntries) && vm.tlogEntries.length ? vm.tlogEntries[0] : null;
  const rekorLogIndex = tlog?.logIndex != null ? String(tlog.logIndex) : null;

  let publicKey = null;
  let certMeta = { identity: '', issuer: '', fingerprint256: '' };
  let trustMatched = false;
  let certSelfSigned = false;
  let certAnchored = false;
  let trustNote = '';
  const rootsSupplied = Array.isArray(trustedRootCertPems) && trustedRootCertPems.length > 0;

  if (trustedPublicKeyPem) {
    try {
      publicKey = createPublicKey(trustedPublicKeyPem);
      certMeta.identity = vm.publicKey?.hint ? `key:${String(vm.publicKey.hint).slice(0, 120)}` : 'pinned-public-key';
      trustMatched = true;
      certAnchored = true;
    } catch {
      return { ...base, present: true, bundleFile: bundleRel, predicateType, verdict: 'malformed', detail: 'Supplied trusted public key is invalid.' };
    }
  } else if (certB64) {
    try {
      const der = Buffer.from(certB64, 'base64');
      const x509 = new X509Certificate(der);
      publicKey = x509.publicKey;
      certMeta = extractCertMetadata(x509);
      // Reject certificates outside their validity window before trusting them.
      const now = Date.now();
      const validFrom = x509.validFromDate instanceof Date ? x509.validFromDate.getTime() : Date.parse(x509.validFrom);
      const validTo = x509.validToDate instanceof Date ? x509.validToDate.getTime() : Date.parse(x509.validTo);
      if (Number.isFinite(validFrom) && now < validFrom) {
        return { ...base, present: true, bundleFile: bundleRel, predicateType, signer: certMeta.identity, verdict: 'malformed', detail: 'Embedded X.509 certificate is not valid yet.' };
      }
      if (Number.isFinite(validTo) && now > validTo) {
        return { ...base, present: true, bundleFile: bundleRel, predicateType, signer: certMeta.identity, verdict: 'malformed', detail: 'Embedded X.509 certificate has expired.' };
      }
      // Self-signed means issuer == subject AND the certificate verifies under
      // its own key — not merely a matching subject/issuer string.
      try {
        certSelfSigned = x509.subject === x509.issuer && Boolean(x509.verify(x509.publicKey));
      } catch { certSelfSigned = false; }
      if (rootsSupplied) {
        for (const rootPem of trustedRootCertPems) {
          try {
            const rootCert = new X509Certificate(rootPem);
            if (rootCert.ca !== true) continue;
            const rootTo = rootCert.validToDate instanceof Date ? rootCert.validToDate.getTime() : Date.parse(rootCert.validTo);
            if (Number.isFinite(rootTo) && now > rootTo) continue;
            if (!x509.checkIssued(rootCert)) continue;
            if (x509.verify(rootCert.publicKey)) { trustMatched = true; certAnchored = true; break; }
          } catch { /* skip bad root */ }
        }
        if (!trustMatched) trustNote = 'certificate does not chain to any supplied trust root CA';
      } else if (certSelfSigned) {
        trustNote = 'self-signed certificate (no trust root supplied)';
      } else {
        trustNote = 'issuer certificate is not present (no trust root supplied)';
      }
    } catch {
      return { ...base, present: true, bundleFile: bundleRel, predicateType, verdict: 'malformed', detail: 'Embedded X.509 certificate could not be parsed.' };
    }
  } else {
    return { ...base, present: true, bundleFile: bundleRel, predicateType, verdict: 'malformed', detail: 'Signature bundle carries no X.509 certificate and no trusted public key was provided.' };
  }

  // Cryptographically verify DSSE signature over canonical PAE.
  const pae = dssePae(envelope.payloadType, payloadBytes);
  let sigValid = false;
  for (const sigObj of envelope.signatures.slice(0, 8)) {
    if (typeof sigObj?.sig !== 'string' || !sigObj.sig) continue;
    try {
      const sigBytes = Buffer.from(sigObj.sig, 'base64');
      if (verifyDsseSignature(pae, sigBytes, publicKey)) { sigValid = true; break; }
    } catch { /* try next */ }
  }
  if (!sigValid) {
    return {
      ...base,
      present: true,
      bundleFile: bundleRel,
      predicateType,
      signer: certMeta.identity,
      issuer: certMeta.issuer,
      certFingerprint: certMeta.fingerprint256,
      rekorLogIndex,
      verdict: 'invalid-signature',
      detail: 'OpenSSF Model Signing cryptographic signature verification failed.',
    };
  }

  // Verify every signed resource hash against disk files inside modelRoot.
  const resources = parseResources(statement);
  if (!resources.length) {
    return { ...base, present: true, bundleFile: bundleRel, predicateType, signer: certMeta.identity, verdict: 'malformed', detail: 'Signed in-toto statement lists no SHA-256 model resources.' };
  }
  if (resources.length > MAX_OMS_RESOURCES) {
    return { ...base, present: true, bundleFile: bundleRel, predicateType, signer: certMeta.identity, verdict: 'malformed', detail: `Signed statement lists too many resources (${resources.length}).` };
  }

  const rootResolved = path.resolve(modelRoot);
  const missingFiles = [];
  const mismatchedFiles = [];
  let checkedFiles = 0;

  for (const resource of resources) {
    if (signal?.aborted) throw new Error('OMS verification cancelled.');
    // Prevent path traversal out of modelRoot
    const rel = resource.name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel || rel.split('/').some(seg => seg === '..' || seg === '.')) {
      mismatchedFiles.push(resource.name.slice(0, 200));
      continue;
    }
    const abs = path.resolve(rootResolved, rel);
    if (!abs.startsWith(rootResolved + path.sep)) {
      mismatchedFiles.push(resource.name.slice(0, 200));
      continue;
    }
    let stat;
    try { stat = await fs.lstat(abs); } catch {
      if (missingFiles.length < 20) missingFiles.push(rel.slice(0, 200));
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      if (mismatchedFiles.length < 20) mismatchedFiles.push(rel.slice(0, 200));
      continue;
    }
    const actual = (await sha256File(abs, { signal })).toLowerCase();
    checkedFiles += 1;
    if (actual !== resource.sha256 && mismatchedFiles.length < 20) {
      mismatchedFiles.push(rel.slice(0, 200));
    }
  }

  if (mismatchedFiles.length || missingFiles.length) {
    return {
      ...base,
      present: true,
      bundleFile: bundleRel,
      predicateType,
      signer: certMeta.identity,
      issuer: certMeta.issuer,
      certFingerprint: certMeta.fingerprint256,
      rekorLogIndex,
      checkedFiles,
      missingFiles,
      mismatchedFiles,
      verdict: 'mismatch',
      detail: mismatchedFiles.length
        ? `${mismatchedFiles.length} file(s) failed SHA-256 verification against the OMS signature.`
        : `${missingFiles.length} signed file(s) are missing from disk.`,
    };
  }

  let verdict = 'verified-key';
  let detail = '';
  if (trustMatched) {
    verdict = 'verified-key';
    detail = `Verified OpenSSF OMS signature (${certMeta.identity}) · ${checkedFiles} file${checkedFiles === 1 ? '' : 's'} matched.`;
  } else if (certAnchored) {
    verdict = 'verified-bundle';
    detail = `Valid OMS signature bundle (${certMeta.identity}) · ${checkedFiles} file${checkedFiles === 1 ? '' : 's'} matched.`;
  } else if (rootsSupplied) {
    verdict = 'untrusted-bundle';
    detail = `Cryptographically valid OMS bundle (${certMeta.identity}) · ${checkedFiles} file${checkedFiles === 1 ? '' : 's'} matched, but ${trustNote || 'signer is not anchored to a supplied trust root'}.`;
  } else if (certSelfSigned) {
    verdict = 'self-signed-bundle';
    detail = `Cryptographically valid OMS bundle signed with a self-signed certificate (${certMeta.identity}) · ${checkedFiles} file${checkedFiles === 1 ? '' : 's'} matched, but signer is NOT anchored to a trust root.`;
  } else {
    verdict = 'untrusted-bundle';
    detail = `Cryptographically valid OMS bundle (${certMeta.identity}) · ${checkedFiles} file${checkedFiles === 1 ? '' : 's'} matched, but ${trustNote || 'signer is not anchored to a trust root'}.`;
  }
  return {
    ...base,
    present: true,
    bundleFile: bundleRel,
    predicateType,
    signer: certMeta.identity,
    issuer: certMeta.issuer,
    certFingerprint: certMeta.fingerprint256,
    rekorLogIndex,
    checkedFiles,
    missingFiles: [],
    mismatchedFiles: [],
    verdict,
    detail,
    trustAnchored: trustMatched,
    selfSigned: certSelfSigned,
  };
}

/** Utility helper to hash a bundle digest consistently for caching. */
export function omsBundleFingerprint(bundleBytes) {
  return createHash('sha256').update(bundleBytes).digest('hex');
}
