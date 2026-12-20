/**
 * Update plane — deterministic checker for engines/containers/configs/recipes.
 * Pure: takes installed snapshot + hub update feed; returns nudges.
 * No Electron, no fetch; caller supplies both sides.
 */

const SEVERITY_RANK = Object.freeze({ info: 0, recommended: 1, security: 2 });

function parseVersion(v) {
  // simple alphanumeric compare without external dep (e.g. llama.cpp b5000)
  const parts = String(v || '').split(/[^0-9A-Za-z]+/).filter(Boolean);
  return parts;
}

function parseSemver(value) {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const numeric = [match[1], match[2], match[3], match[4]].map(part => (part == null || part === '' ? 0 : Number(part)));
  if (numeric.some(n => !Number.isSafeInteger(n))) return null;
  const prerelease = match[5] ? match[5].split('.').filter(Boolean) : [];
  return { numeric, prerelease };
}

function comparePrerelease(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1; // release ranks above a pre-release
  if (!b.length) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    const av = a[i], bv = b[i];
    const an = /^\d+$/.test(av) ? Number(av) : null;
    const bn = /^\d+$/.test(bv) ? Number(bv) : null;
    if (an !== null && bn !== null) { if (an !== bn) return an - bn; }
    else if (an !== null) return -1; // numeric identifiers rank below alphanumeric
    else if (bn !== null) return 1;
    else if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}

function compareVersions(a, b) {
  const sa = parseSemver(a), sb = parseSemver(b);
  if (sa && sb) {
    for (let i = 0; i < 4; i++) {
      if (sa.numeric[i] !== sb.numeric[i]) return sa.numeric[i] - sb.numeric[i];
    }
    return comparePrerelease(sa.prerelease, sb.prerelease);
  }
  const pa = parseVersion(a), pb = parseVersion(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const av = pa[i] ?? '', bv = pb[i] ?? '';
    const an = Number(av), bn = Number(bv);
    const aNum = av !== '' && String(an) === av && Number.isFinite(an);
    const bNum = bv !== '' && String(bn) === bv && Number.isFinite(bn);
    if (aNum && bNum) { if (an !== bn) return an - bn; }
    else { if (av !== bv) return av < bv ? -1 : 1; }
  }
  return 0;
}

export function checkUpdates({ installed, feed }) {
  // installed: { engines:[{name,version,digest?}], recipes:[{id,digest}], configs:[{repoId,revision}] }
  // feed: { engines:[{name,version,digest,severity,notes}], recipes:[{id,digest,notes}], configs:[{repoId,revision,notes}] }
  const nudges = [];
  const byEngine = new Map((installed?.engines || []).map(e => [String(e.name), e]));
  for (const next of (feed?.engines || [])) {
    const cur = byEngine.get(String(next.name));
    if (!cur) continue;
    // Never recommend a downgrade; only nudge on a newer version or a digest
    // change at the same version (labelled explicitly as a digest change).
    const cmp = compareVersions(next.version, cur.version);
    if (cmp < 0) continue;
    const sameDigest = Boolean(next.digest && cur.digest && next.digest === cur.digest);
    if (sameDigest && cmp === 0) continue;
    if (cmp === 0 && !next.digest) continue;
    nudges.push({
      kind: 'engine',
      name: next.name,
      from: cur.version,
      to: next.version,
      ...(cmp === 0 ? { change: 'digest' } : {}),
      severity: SEVERITY_RANK[next.severity] != null ? next.severity : (next.security ? 'security' : 'recommended'),
      notes: String(next.notes || '').slice(0, 1000),
      digest: next.digest || '',
    });
  }

  const byRecipe = new Map((installed?.recipes || []).map(r => [String(r.id), r]));
  for (const next of (feed?.recipes || [])) {
    const cur = byRecipe.get(String(next.id));
    if (!cur) continue;
    if (next.digest && cur.digest && next.digest === cur.digest) continue;
    nudges.push({ kind: 'recipe', id: next.id, from: cur.digest || '', to: next.digest || '', severity: next.severity || 'recommended', notes: String(next.notes || '').slice(0, 1000) });
  }

  // Config revisions (HF)
  const byConfig = new Map((installed?.configs || []).map(c => [String(c.repoId), c]));
  for (const next of (feed?.configs || [])) {
    const cur = byConfig.get(String(next.repoId));
    if (!cur) continue;
    if (next.revision && cur.revision && String(next.revision).toLowerCase() === String(cur.revision).toLowerCase()) continue;
    nudges.push({ kind: 'config', repoId: next.repoId, from: cur.revision || '', to: next.revision || '', severity: next.severity || 'info', notes: String(next.notes || '').slice(0, 1000) });
  }

  // Container image digests (OCI). A changed digest means a new image even when
  // the tag is unchanged, so compare on digest like the engine/recipe paths.
  const byContainer = new Map((installed?.containers || []).map(c => [String(c.name), c]));
  for (const next of (feed?.containers || [])) {
    const cur = byContainer.get(String(next.name));
    if (!cur) continue;
    if (next.digest && cur.digest && next.digest === cur.digest) continue;
    nudges.push({
      kind: 'container', name: next.name,
      from: cur.tag || cur.digest || '', to: next.tag || next.digest || '',
      severity: next.severity || 'info', notes: String(next.notes || '').slice(0, 1000), digest: next.digest || '',
    });
  }

  // Highest severity first
  nudges.sort((a, b) => (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0));
  return nudges;
}

export { compareVersions, SEVERITY_RANK };
