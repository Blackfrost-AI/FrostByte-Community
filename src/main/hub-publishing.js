/**
 * Hub publishing — generalizes src/main/publishing-service.js for Hub's v1 API.
 * Uses release-manifest + recipe-manifest digests; supports publish + withdraw.
 * Pure: inject store + providers; mirrors PublicationQueue semantics.
 */
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { canonicalJson as canonicalReleaseJson, validateRelease, FROSTNET_TERMS } from '../shared/release-manifest.js';
import { canonicalJson as canonicalRecipeJson, validateRecipe, RECIPE_ID_RE, verifyRecipeSignature } from '../shared/recipe-manifest.js';

export const HUB_PUBLISH_TERMS = FROSTNET_TERMS; // single terms anchor; rotate via ADR 004

const SPKI_ED25519 = '302a300506032b6570032100';

function edVerify(bytes, sigBuf, pubKeyHex) {
  try {
    if (!/^[a-f0-9]{64}$/.test(pubKeyHex || '') || sigBuf.length !== 64) return false;
    const key = createPublicKey({ key: Buffer.from(SPKI_ED25519 + pubKeyHex, 'hex'), format: 'der', type: 'spki' });
    return cryptoVerify(null, bytes, key, sigBuf);
  } catch { return false; }
}

function normalized(record) {
  // The validators return the normalized manifest the server hashes and
  // accepts (defaults applied, unknown fields dropped). Canonicalizing the raw
  // input would compute a different digest than the server (S09-01).
  try { return { kind: 'recipe', value: validateRecipe(record) }; } catch {}
  return { kind: 'release', value: validateRelease(record) };
}

function canonicalFor(record) {
  const { kind, value } = normalized(record);
  return kind === 'recipe' ? canonicalRecipeJson(value) : canonicalReleaseJson(value);
}

export function hubManifestDigest(manifest) {
  return createHash('sha256').update(canonicalFor(manifest)).digest('hex');
}

export function hubPublishId({ digest, destination, accountId, operation }) {
  if (!/^[a-f0-9]{64}$/.test(digest || '')) throw new Error('Invalid publish digest.');
  if (!destination || typeof destination !== 'string') throw new Error('Destination required.');
  return createHash('sha256').update([digest, destination, accountId || '', operation, HUB_PUBLISH_TERMS].join('\0')).digest('hex');
}

export function validateHubPublishPayload({ manifest, digest, terms, signature, pubkey }) {
  if (terms !== HUB_PUBLISH_TERMS) throw new Error('Publishing terms changed. Review and re-accept.');
  // Validate + normalize first; digest binds the normalized manifest.
  const { kind, value } = normalized(manifest);
  const canonical = kind === 'recipe' ? canonicalRecipeJson(value) : canonicalReleaseJson(value);
  const computed = createHash('sha256').update(canonical).digest('hex');
  if (digest != null && digest !== computed) throw new Error('Digest does not match manifest.');
  if (kind === 'recipe' && value.id && !RECIPE_ID_RE.test(value.id)) throw new Error('Invalid recipe id.');
  if (signature != null) {
    if (typeof signature !== 'string') throw new Error('Invalid signature.');
    const sigBuf = Buffer.from(signature, 'base64');
    if (sigBuf.length !== 64) throw new Error('Invalid signature.');
    if (kind === 'recipe') {
      // Server domain: frostbyte-recipe/2 over normalized digest, publisher key
      // and createdAt, flat base64 Ed25519 (platform/functions/src/recipes.js).
      let ok = false;
      try {
        ok = verifyRecipeSignature({ digest: computed, pubkey: value.publisher, timestamp: value.createdAt, signature, verify: edVerify });
      } catch { ok = false; }
      if (!ok) throw new Error('Signature does not verify against the manifest publisher key.');
    } else if (pubkey != null) {
      // Release v1 manifests carry no publisher key in the document; when a
      // caller supplies one, verify the domain-separated release digest frame.
      const normalizedKey = String(pubkey || '').toLowerCase();
      const bytes = Buffer.from(`frostbyte-release/1\n${computed}\n${normalizedKey}\n${value.verified_at}`, 'utf8');
      if (!edVerify(bytes, sigBuf, normalizedKey)) throw new Error('Signature does not verify against the manifest publisher key.');
    }
  }
  return { computedDigest: computed, canonical, kind, manifest: value };
}
