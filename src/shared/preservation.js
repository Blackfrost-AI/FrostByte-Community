/**
 * "Keep Open AI Alive" — Extinction Risk, Preservation Autopilot & Non-Transferable
 * Seeder Impact calculations.
 *
 * Pure, dependency-free shared module. Every stat is verifiable from local bytes,
 * peer counts, and upstream 404 checks — zero fabricated metrics, zero crypto tokens.
 */

const GIB = 1024 ** 3;

export const PRESERVATION_TAGS = Object.freeze([
  'endangered',
  'rescued',
  'sub-8b',
  'coding',
  'classics',
  'reasoning',
  'multimodal',
]);

export const DEFAULT_PRESERVATION_POLICY = Object.freeze({
  enabled: false,
  budgetGB: 50,
  maxUploadKBs: 0, // 0 = inherit global / ALT limit
  scheduleOnly: true,
  autoPauseAbundant: false,
  focusTags: ['endangered', 'rescued'],
});

export function normalizePreservationPolicy(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const budgetGB = Math.max(1, Math.min(50_000, Math.round(Number(input.budgetGB) || DEFAULT_PRESERVATION_POLICY.budgetGB)));
  const maxUploadKBs = Math.max(0, Math.min(1_000_000, Math.round(Number(input.maxUploadKBs) || 0)));
  const validTags = new Set(PRESERVATION_TAGS);
  const rawTags = Array.isArray(input.focusTags) ? input.focusTags : DEFAULT_PRESERVATION_POLICY.focusTags;
  const focusTags = [...new Set(rawTags.map(t => String(t).toLowerCase()).filter(t => validTags.has(t)))];
  return {
    enabled: Boolean(input.enabled),
    budgetGB,
    maxUploadKBs,
    scheduleOnly: input.scheduleOnly !== false,
    autoPauseAbundant: Boolean(input.autoPauseAbundant),
    focusTags: focusTags.length ? focusTags : [...DEFAULT_PRESERVATION_POLICY.focusTags],
  };
}

/** Infer honest preservation tags from model name, repoId, and size. */
export function inferModelTags(item = {}) {
  const text = `${item.name || ''} ${item.repoId || ''}`.toLowerCase();
  const size = Number(item.size) || 0;
  const tags = new Set();
  if ((size > 0 && size <= 6.5 * GIB) || /(?:^|[-_/ ])(?:0\.5|1|1\.5|2|3|4|6|7|8)b(?:$|[-_. /])/i.test(text)) {
    tags.add('sub-8b');
  }
  if (/(?:coder|codellama|starcoder|devstral|deepseek-coder|codegemma|codestral|opencoder)/i.test(text)) {
    tags.add('coding');
  }
  if (/(?:deepseek-r1|qwq|reason|think|r1-distill|openthinker|o1-)/i.test(text)) {
    tags.add('reasoning');
  }
  if (/(?:llama-2|llama-3(?:\.1)?-|mistral-7b|mixtral|falcon-|mpt-|pythia-|gpt-j|gpt-neox|bloom-|phi-2|gemma-2|yi-)/i.test(text)) {
    tags.add('classics');
  }
  if (/(?:vision|-vl|llava|pixtral|qwen2\.5-vl|whisper|flux|sdxl|stable-diffusion|kokoro|bark|musicgen)/i.test(text)) {
    tags.add('multimodal');
  }
  return [...tags];
}

/**
 * Classify extinction risk & swarm health for a single model.
 *
 * Tiers (priority descending):
 *   rescued    — upstream Hugging Face returned 404 (deleted upstream!)
 *   endangered — < 3 active seeders / single point of failure
 *   vulnerable — 3–4 active seeders
 *   healthy    — 5–9 active seeders
 *   abundant   — >= 10 active seeders (safe to pause if reclaiming bandwidth)
 *   unseeded   — local copy not currently shared
 */
export function classifySwarmHealth({
  seeders = null,
  peers = 0,
  sharing = false,
  upstreamGone = false,
  ipfsProviders = 0,
} = {}) {
  const knownSeeders = Number.isFinite(seeders) && seeders >= 0 ? Math.floor(seeders) : null;
  const peerCount = Math.max(0, Math.floor(Number(peers) || 0));
  const ipfsCount = Math.max(0, Math.floor(Number(ipfsProviders) || 0));
  const effectiveSeeders = knownSeeders !== null
    ? knownSeeders + ipfsCount
    : (sharing ? Math.max(1, peerCount + 1) + ipfsCount : null);

  if (upstreamGone) {
    return {
      tier: 'rescued',
      label: 'Rescued · Upstream Gone',
      tone: 'rescued',
      priority: 100,
      safeToPause: false,
      seeders: effectiveSeeders,
      detail: 'Upstream repository returned 404 — keeping this copy seeded preserves deleted open weights.',
    };
  }

  if (!sharing && effectiveSeeders === null) {
    return {
      tier: 'unseeded',
      label: 'Local Only',
      tone: 'neutral',
      priority: 30,
      safeToPause: false,
      seeders: null,
      detail: 'Stored locally and not currently seeding to peers.',
    };
  }

  const count = effectiveSeeders ?? 1;
  if (count < 3) {
    return {
      tier: 'endangered',
      label: count <= 1 ? 'Endangered · Last Known Seed' : `Endangered · ${count} seeds`,
      tone: 'danger',
      priority: 85,
      safeToPause: false,
      seeders: count,
      detail: count <= 1
        ? 'Single point of failure (<3 seeders). Keep seeding to protect open availability.'
        : `Only ${count} known seeders (<3). High preservation priority.`,
    };
  }
  if (count <= 4) {
    return {
      tier: 'vulnerable',
      label: `Vulnerable · ${count} seeds`,
      tone: 'warn',
      priority: 55,
      safeToPause: false,
      seeders: count,
      detail: `${count} active seeders. Extra redundancy still helps this swarm.`,
    };
  }
  if (count <= 9) {
    return {
      tier: 'healthy',
      label: `Healthy · ${count} seeds`,
      tone: 'ok',
      priority: 25,
      safeToPause: false,
      seeders: count,
      detail: `${count} active seeders across the swarm.`,
    };
  }
  return {
    tier: 'abundant',
    label: `Abundant (${count} seeds) · Safe to Pause`,
    tone: 'neutral',
    priority: 5,
    safeToPause: true,
    seeders: count,
    detail: `${count} active seeders — well-replicated and safe to pause if you want bandwidth for endangered models.`,
  };
}

/**
 * Plan which local safe models Preservation Autopilot should prioritize within
 * the user's configured storage budget and focus tags.
 *
 * Safety invariant: NEVER selects items flagged `risky-format` or unavailable items.
 */
export function planPreservationAutopilot({
  items = [],
  healthById = {},
  policy = DEFAULT_PRESERVATION_POLICY,
  inScheduleWindow = true,
} = {}) {
  const norm = normalizePreservationPolicy(policy);
  const budgetBytes = norm.budgetGB * GIB;

  if (!norm.enabled) {
    return {
      active: false,
      reason: 'disabled',
      budgetBytes,
      allocatedBytes: 0,
      prioritized: [],
      safeToPause: [],
      summary: 'Preservation Autopilot is off.',
    };
  }

  if (norm.scheduleOnly && !inScheduleWindow) {
    return {
      active: false,
      reason: 'outside-schedule',
      budgetBytes,
      allocatedBytes: 0,
      prioritized: [],
      safeToPause: [],
      summary: 'Preservation Autopilot is waiting for your scheduled off-peak window.',
    };
  }

  const focus = new Set(norm.focusTags);
  const candidates = [];
  const safeToPause = [];

  for (const item of items) {
    if (!item || item.device === 'spark' || item.available === false || item.pending) continue;
    if (item.riskyFormat === true) continue; // never preserve risky-format files
    const health = healthById[item.id] || classifySwarmHealth({ sharing: Boolean(item.sharing) });
    if (health.safeToPause) {
      safeToPause.push({ id: item.id, name: item.name, size: Number(item.size) || 0, tier: health.tier });
      continue;
    }
    const tags = new Set([...inferModelTags(item), health.tier]);
    const matchedTags = [...tags].filter(t => focus.has(t));
    // Rescued & Endangered always qualify if those tags are focused or as top-priority fallback
    if (!matchedTags.length && health.tier !== 'rescued') continue;
    const score = health.priority + matchedTags.length * 10;
    candidates.push({
      id: item.id,
      name: item.name || item.id,
      size: Math.max(0, Number(item.size) || 0),
      tier: health.tier,
      matchedTags,
      score,
      sharing: Boolean(item.sharing),
    });
  }

  // Highest preservation urgency first; tie-break by smaller size to preserve more unique models within budget.
  candidates.sort((a, b) => (b.score - a.score) || (a.size - b.size) || a.name.localeCompare(b.name));

  let allocatedBytes = 0;
  const prioritized = [];
  for (const c of candidates) {
    if (c.size > 0 && allocatedBytes + c.size > budgetBytes) continue;
    allocatedBytes += c.size;
    prioritized.push(c);
  }

  return {
    active: true,
    reason: 'active',
    budgetBytes,
    allocatedBytes,
    prioritized,
    safeToPause: norm.autoPauseAbundant ? safeToPause : [],
    summary: prioritized.length
      ? `Prioritizing ${prioritized.length} open model${prioritized.length === 1 ? '' : 's'} within ${norm.budgetGB} GiB budget.`
      : `Autopilot active (${norm.budgetGB} GiB budget) — no matching local models under threshold.`,
  };
}

function formatImpactBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const val = n / 1024 ** i;
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

/**
 * Compute non-transferable local Seeder Impact ("Frost Impact").
 * Zero crypto tokens, zero paywalled weights — purely verifiable preservation contribution.
 */
export function computeSeederImpact({
  healthById = {},
  history = {},
  activeSharingCount = 0,
  sessionUploadedBytes = 0,
} = {}) {
  const baseServed = Math.max(0, Number(history.totalBytesServed) || 0);
  const totalBytesServed = baseServed + Math.max(0, Number(sessionUploadedBytes) || 0);
  const healthList = Object.values(healthById);
  const endangeredKeptAlive = healthList.filter(h => h.tier === 'endangered' || h.tier === 'rescued').length;
  const rescuedCount = healthList.filter(h => h.tier === 'rescued').length;
  const modelsKeptAlive = Math.max(activeSharingCount, 0);

  // Rarity-weighted impact score (drives local swarm queue priority & Steward title — non-transferable).
  const gbServed = totalBytesServed / GIB;
  const score = Math.round(gbServed * 2 + modelsKeptAlive * 15 + endangeredKeptAlive * 40 + rescuedCount * 100);
  const rank = score >= 1000 ? 'Archivist'
    : score >= 350 ? 'Guardian'
      : score >= 100 ? 'Keeper'
        : score >= 25 ? 'Steward'
          : 'Seedling';
  const queuePriorityBoost = score >= 350 ? 2 : score >= 100 ? 1 : 0;

  const shareableLine = `Kept ${modelsKeptAlive} open-AI model${modelsKeptAlive === 1 ? '' : 's'} alive`
    + (endangeredKeptAlive ? ` (${endangeredKeptAlive} endangered${rescuedCount ? `, ${rescuedCount} rescued` : ''})` : '')
    + ` · ${formatImpactBytes(totalBytesServed)} served · ${rank} on FrostByte`;

  return {
    totalBytesServed,
    totalBytesServedFormatted: formatImpactBytes(totalBytesServed),
    modelsKeptAlive,
    endangeredKeptAlive,
    rescuedCount,
    score,
    rank,
    queuePriorityBoost,
    shareableLine,
  };
}
