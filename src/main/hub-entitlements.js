/**
 * Entitlements — tier cache + grace + gates. Pure: no store, no fetch here.
 * Store + IPC owner persists/entitlements snapshot; this module is the policy.
 */
import { ENTITLEMENT_TIERS, TIER_RANK, PAID_TIERS } from '../shared/hub-protocol.js';

const GRACE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days offline grace
const TTL_MS = 5 * 60 * 1000; // 5 min server-truth TTL
const MAX_DATE_MS = 8.64e15;

function nowMs(now) { return typeof now === 'function' ? now() : (Number.isFinite(now) ? now : Date.now()); }

function periodEndMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim().slice(0, 64);
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) && Math.abs(n) <= MAX_DATE_MS ? n : null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function tierOf(value) {
  return typeof value === 'string' && ENTITLEMENT_TIERS.includes(value) ? value : 'free';
}

/**
 * Grace/expiry policy (S09-02). Paid tiers stay valid through
 * currentPeriodEnd + 7-day grace. A malformed/unparseable period end fails
 * CLOSED (treated as expired) instead of granting a paid tier forever.
 */
export function isEntitlementExpired(snapshot, { now = Date.now(), graceMs = GRACE_MS } = {}) {
  const tier = tierOf(snapshot?.tier);
  if (tier === 'free' || tier === 'offline') return false;
  const rawEnd = snapshot?.currentPeriodEnd;
  if (rawEnd == null || rawEnd === '') return false; // no period end is server-managed
  const end = periodEndMs(rawEnd);
  if (end === null) return true;
  return nowMs(now) > end + graceMs;
}

/** Effective tier for persisted/gate use: expired paid tiers degrade to free. */
export function resolveEffectiveTier(snapshot, { now = Date.now() } = {}) {
  const tier = tierOf(snapshot?.tier);
  if (tier === 'free' || tier === 'offline') return tier;
  return isEntitlementExpired({ ...snapshot, tier }, { now }) ? 'free' : tier;
}

function rankAtLeast(actual, required) {
  // Unknown or misspelled required tiers fail CLOSED (S09-06).
  if (typeof required !== 'string' || !Object.hasOwn(TIER_RANK, required)) return false;
  const have = Object.hasOwn(TIER_RANK, actual) ? TIER_RANK[actual] : 0;
  return have >= TIER_RANK[required];
}

export function createEntitlementCache({ now = Date.now } = {}) {
  let snapshot = {
    tier: 'free',
    status: 'inactive',
    entitlements: {},
    currentPeriodEnd: null,
    fetchedAt: 0,
    source: 'local', // local | hub | cache | grace | offline
  };
  return {
    get() { return { ...snapshot }; },
    set(next) {
      if (!next || typeof next !== 'object') throw new Error('Invalid entitlement snapshot.');
      const tier = tierOf(next.tier);
      snapshot = {
        tier,
        status: typeof next.status === 'string' ? next.status.slice(0, 32) : 'inactive',
        entitlements: next.entitlements && typeof next.entitlements === 'object' ? { ...next.entitlements } : {},
        currentPeriodEnd: next.currentPeriodEnd || null,
        fetchedAt: Number.isFinite(next.fetchedAt) ? next.fetchedAt : nowMs(now),
        source: typeof next.source === 'string' ? next.source.slice(0, 16) : 'local',
      };
      return this.get();
    },
    tier() { return resolveEffectiveTier(snapshot, { now }); },
    isPaid() { return PAID_TIERS.includes(this.tier()); },
    allows(requiredTier) { return rankAtLeast(this.tier(), requiredTier); },
    isStale() {
      if (!snapshot.fetchedAt) return true;
      return (nowMs(now) - snapshot.fetchedAt) > TTL_MS;
    },
    isExpired() { return isEntitlementExpired(snapshot, { now }); },
    offlineTier() {
      // If hub-unreachable but snapshot still within grace, keep paid tier; otherwise free.
      if (this.isExpired()) return 'free';
      return snapshot.tier;
    },
  };
}

export const ENTITLEMENT_GRACE_MS = GRACE_MS;
export const ENTITLEMENT_TTL_MS = TTL_MS;

export function gate({ tier, required }) {
  return rankAtLeast(tierOf(tier), required);
}
