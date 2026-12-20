/**
 * Stripe billing webhook.
 *
 * This module is written and tested but **not activated**: without
 * `STRIPE_HUB_WEBHOOK_SECRET` in the environment every request is refused 503,
 * so deploying it cannot silently start mutating entitlements from unsigned
 * input.
 *
 * Signature verification is implemented here rather than pulled from the Stripe
 * SDK so the exact bytes that are signed are obvious and testable. The scheme is
 * Stripe's documented `t=<ts>,v1=<hex hmac-sha256>` over `<ts>.<raw body>`.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { HubError, readJsonBody, unauthorized, unavailable, badRequest } from './http.js';

const GRANTING_STATUSES = new Set(['active', 'trialing', 'past_due']);

const MAX_BODY_BYTES = 256 * 1024;
const TOLERANCE_SECONDS = 300;

/** Build the signed payload Stripe uses. Exported for tests. */
export function signedPayload(timestamp, rawBody) {
  return `${timestamp}.${rawBody}`;
}

/** Compute the expected v1 signature. */
export function computeSignature(secret, timestamp, rawBody) {
  return createHmac('sha256', secret).update(signedPayload(timestamp, rawBody), 'utf8').digest('hex');
}

/**
 * Verify a Stripe-Signature header.
 *
 * @returns {{ok: true, timestamp: number} | {ok: false, reason: string}}
 */
export function verifySignature({ header, rawBody, secret, nowMs = Date.now(), toleranceSeconds = TOLERANCE_SECONDS }) {
  if (typeof header !== 'string' || header === '') return { ok: false, reason: 'missing_signature' };
  if (typeof secret !== 'string' || secret === '') return { ok: false, reason: 'missing_secret' };

  const parts = header.split(',').map((entry) => entry.trim());
  let timestamp = null;
  const signatures = [];

  for (const part of parts) {
    const [key, value] = part.split('=');
    if (key === 't' && /^\d{1,12}$/.test(value || '')) timestamp = Number(value);
    if (key === 'v1' && /^[0-9a-f]{64}$/i.test(value || '')) signatures.push(value.toLowerCase());
  }

  if (timestamp === null) return { ok: false, reason: 'missing_timestamp' };
  if (signatures.length === 0) return { ok: false, reason: 'missing_v1_signature' };

  const ageSeconds = Math.abs(nowMs / 1000 - timestamp);
  if (ageSeconds > toleranceSeconds) return { ok: false, reason: 'timestamp_out_of_tolerance' };

  const expected = computeSignature(secret, timestamp, rawBody);
  const expectedBuffer = Buffer.from(expected, 'hex');

  for (const candidate of signatures) {
    const candidateBuffer = Buffer.from(candidate, 'hex');
    if (candidateBuffer.length === expectedBuffer.length && timingSafeEqual(candidateBuffer, expectedBuffer)) {
      return { ok: true, timestamp };
    }
  }

  return { ok: false, reason: 'signature_mismatch' };
}

/**
 * Map a Stripe subscription object onto our internal subscription record.
 * Pure — no I/O — so the mapping is directly testable.
 */
export function mapStripeSubscription(stripeSubscription, { nowMs = Date.now() } = {}) {
  if (!stripeSubscription || typeof stripeSubscription !== 'object') {
    throw badRequest('Malformed subscription object.');
  }

  const status = typeof stripeSubscription.status === 'string' ? stripeSubscription.status : 'incomplete';
  const tier = tierFromSubscription(stripeSubscription);
  // Stripe API >= 2025-03-31 (basil) moved current_period_end onto the
  // subscription items. Read the legacy top-level field first, then the
  // items-level shape (max across items for multi-item subscriptions).
  const periodEnd = stripePeriodEndMs(stripeSubscription);

  return {
    provider: 'stripe',
    providerSubscriptionId: String(stripeSubscription.id || ''),
    providerCustomerId: String(stripeSubscription.customer || ''),
    tier,
    status,
    currentPeriodEnd: periodEnd !== null ? new Date(periodEnd).toISOString() : null,
    cancelAtPeriodEnd: stripeSubscription.cancel_at_period_end === true,
    priceId: stripeSubscription.items?.data?.[0]?.price?.id || '',
    updatedAt: new Date(nowMs).toISOString(),
  };
}

/** Period end (ms) from either the legacy top-level field or items[]. */
function stripePeriodEndMs(stripeSubscription) {
  const finite = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;
  if (finite(stripeSubscription?.current_period_end)) {
    return stripeSubscription.current_period_end * 1000;
  }
  const items = Array.isArray(stripeSubscription?.items?.data) ? stripeSubscription.items.data : [];
  let maxEnd = null;
  for (const item of items) {
    if (finite(item?.current_period_end)) {
      const ms = item.current_period_end * 1000;
      if (maxEnd === null || ms > maxEnd) maxEnd = ms;
    }
  }
  return maxEnd;
}

/**
 * Determine the tier from a Stripe subscription.
 *
 * The price ID is authoritative (server-configured price map) — metadata.tier
 * is a checkout-time snapshot that goes stale after a portal plan switch or
 * dashboard edit. `metadata.tier` is only a fallback when the price ID is not
 * in the configured map. Anything unrecognized resolves to `free` — never
 * guess upward.
 */
export function tierFromSubscription(stripeSubscription, priceMap = defaultPriceMap()) {
  const priceId = stripeSubscription?.items?.data?.[0]?.price?.id;
  if (typeof priceId === 'string' && priceMap[priceId]) return priceMap[priceId];

  const metadataTier = stripeSubscription?.metadata?.tier;
  if (metadataTier === 'plus' || metadataTier === 'pro') return metadataTier;

  return 'free';
}

function defaultPriceMap() {
  const map = {};
  if (process.env.STRIPE_PRICE_PLUS_MONTHLY) map[process.env.STRIPE_PRICE_PLUS_MONTHLY] = 'plus';
  if (process.env.STRIPE_PRICE_PLUS_YEARLY) map[process.env.STRIPE_PRICE_PLUS_YEARLY] = 'plus';
  if (process.env.STRIPE_PRICE_PRO_MONTHLY) map[process.env.STRIPE_PRICE_PRO_MONTHLY] = 'pro';
  if (process.env.STRIPE_PRICE_PRO_YEARLY) map[process.env.STRIPE_PRICE_PRO_YEARLY] = 'pro';
  return map;
}

/** Stripe webhook secrets are always `whsec_…`. Anything else is inert. */
const STRIPE_SECRET_PATTERN = /^whsec_[A-Za-z0-9]{8,}$/;

/**
 * Handle a webhook delivery.
 *
 * Idempotency: Stripe retries. Each event id is recorded in `auditLog` before
 * the mutation is applied, so a replay is a no-op rather than a double-apply.
 */
export async function handleStripeWebhook({ req, store, now = () => Date.now() }) {
  const secret = process.env.STRIPE_HUB_WEBHOOK_SECRET;
  // Billing is deliberately closed until a real Stripe signing secret is
  // installed. A placeholder value in Secret Manager keeps the deployment valid
  // without ever accepting unsigned input.
  if (!secret || !STRIPE_SECRET_PATTERN.test(secret)) {
    throw unavailable('Billing is not configured on this deployment.');
  }

  const rawBody = await readRawBody(req, MAX_BODY_BYTES);
  const header = req.headers?.['stripe-signature'] || req.headers?.['Stripe-Signature'] || '';

  const verification = verifySignature({ header, rawBody, secret, nowMs: now() });
  if (!verification.ok) {
    // Log the precise reason server-side; return a uniform message so a caller
    // cannot use the response to probe which part of the signature check failed.
    console.warn(JSON.stringify({ severity: 'WARNING', message: 'stripe_signature_rejected', reason: verification.reason }));
    throw unauthorized('Webhook signature rejected.');
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    throw badRequest('Webhook body is not valid JSON.');
  }

  const eventId = typeof event?.id === 'string' ? event.id : '';
  const eventType = typeof event?.type === 'string' ? event.type : '';
  if (!eventId || !eventType) throw badRequest('Webhook event is missing an id or type.');

  // Atomic claim-first idempotency. A dedicated create-if-absent claim doc
  // (or a transactional usage claim) closes the read-then-claim race: exactly
  // one concurrent delivery wins. A failed apply releases the claim so Stripe's
  // retry can re-attempt instead of being silently dropped.
  let claimed = false;
  if (typeof store.claimStripeEvent === 'function') {
    claimed = await store.claimStripeEvent(eventId, new Date(now()).toISOString());
  } else {
    const seen = await store.getUsage(`stripeEvent:${eventId}`, 'seen');
    if (!seen) {
      await store.incrementUsage(`stripeEvent:${eventId}`, 'seen', 'count');
      claimed = true;
    }
  }
  if (!claimed) return { ok: true, duplicate: true, eventId };

  const object = event.data?.object || {};
  const uid = resolveUid(object);

  // Operator-facing billing ledger (spec §5.5): every claimed event lands in
  // stripeEvents exactly once, with enough context for support triage. The
  // raw payload never enters the ledger — only identifiers and outcomes.
  const recordEvent = (fields) =>
    store.recordStripeEvent({
      eventId,
      type: eventType,
      uid: uid || '',
      customerId: typeof object.customer === 'string' ? object.customer : '',
      processedAt: new Date(now()).toISOString(),
      ...fields,
    });

  try {
  switch (eventType) {
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      if (!uid) throw badRequest('Subscription event has no resolvable user.');
      const record = mapStripeSubscription(object, { nowMs: now() });
      // Event creation time (seconds → ISO) gives a secondary ordering key
      // when period ends are equal (deleted vs delayed updated) or absent.
      record.eventCreatedAt = Number.isFinite(event.created) && event.created > 0
        ? new Date(event.created * 1000).toISOString()
        : null;

      // A signed paid/trialing subscription event with no period end in either
      // Stripe shape must not overwrite a live record with null (which would
      // resolve the paying user to free). Fall back to the existing period end
      // when one is known; otherwise reject malformed payloads on granting
      // statuses so Stripe retries or an operator can replay.
      if (record.currentPeriodEnd === null && existingPeriodEnd(await store.getSubscription(uid)) === null
        && GRANTING_STATUSES.has(record.status)) {
        throw badRequest('Subscription event has no period end.', 'subscription_missing_period_end');
      }

      // Out-of-order protection. Stripe does not guarantee delivery order, and
      // it retries. Without this, a delayed `deleted` (canceled, period ended
      // long ago) can clobber a fresh `created` and silently drop a paying
      // user to free until their next event.
      //
      // Compare our record's period end against the stored one: an event
      // describing an *older* period is stale. Equal period ends are ordered
      // by event.created so a delayed `updated` cannot resurrect a deleted
      // subscription; a null period end never overwrites a stored non-null one.
      const existing = await store.getSubscription(uid);
      if (existing && isStaleEvent(record, existing)) {
        await recordEvent({ tier: record.tier, status: 'stale_skipped' });
        await store.appendAudit({
          action: 'billing.stale_skipped',
          actorUid: 'system',
          actorEmail: 'stripe-webhook',
          targetType: 'billing',
          targetId: uid || eventId,
          reason: `Stale Stripe event skipped: ${eventType} (${eventId})`,
          uid,
          eventType,
          eventId,
          storedPeriodEnd: existing.currentPeriodEnd ?? null,
          eventPeriodEnd: record.currentPeriodEnd,
        });
        return { ok: true, eventId, applied: null, stale: true };
      }

      if (record.currentPeriodEnd === null && existing?.currentPeriodEnd) {
        record.currentPeriodEnd = existing.currentPeriodEnd;
      }
      await store.setSubscription(uid, record);
      await recordEvent({ tier: record.tier, status: record.status || 'active' });
      await store.appendAudit({
        action: 'billing.subscription',
        actorUid: 'system',
        actorEmail: 'stripe-webhook',
        targetType: 'billing',
        targetId: uid || eventId,
        reason: `Stripe ${eventType} applied (${eventId})`,
        uid,
        eventType,
        eventId,
        tier: record.tier,
      });
      return { ok: true, eventId, applied: eventType, tier: record.tier };
    }

    default:
      await recordEvent({ tier: '', status: 'ignored' });
      await store.appendAudit({
        action: 'billing.ignored',
        actorUid: 'system',
        actorEmail: 'stripe-webhook',
        targetType: 'billing',
        targetId: eventId,
        reason: `Stripe event ignored: ${eventType} (${eventId})`,
        eventType,
        eventId,
      });
      return { ok: true, eventId, applied: null };
  }
  } catch (error) {
    // Release the claim so Stripe's retry is not silently swallowed.
    if (typeof store.releaseStripeEventClaim === 'function') {
      await store.releaseStripeEventClaim(eventId).catch(() => {});
    }
    throw error;
  }
}

function existingPeriodEnd(stored) {
  return stored ? parsePeriodEnd(stored.currentPeriodEnd) : null;
}

/**
 * True when `incoming` describes an older billing period than `stored`.
 *
 * A subscription's `current_period_end` only moves forward as it renews, so it
 * is a reliable ordering key. An event with a strictly earlier period end, or
 * one that has no period end at all while the stored record does, is stale.
 * Records without a period end are not comparable and are never treated as
 * stale — better to apply a real event than to silently drop it.
 */
function isStaleEvent(incoming, stored) {
  const incomingEnd = parsePeriodEnd(incoming.currentPeriodEnd);
  const storedEnd = parsePeriodEnd(stored.currentPeriodEnd);

  if (incomingEnd !== null && storedEnd !== null) {
    if (incomingEnd < storedEnd) return true;
    if (incomingEnd === storedEnd) {
      // Equal period: the normal created → updated sequence applies, but a
      // delayed granting `updated` whose event.created predates the `deleted`
      // that canceled this period must not resurrect the subscription.
      const incomingStatus = typeof incoming.status === 'string' ? incoming.status : '';
      const storedStatus = typeof stored.status === 'string' ? stored.status : '';
      if (storedStatus === 'canceled' && GRANTING_STATUSES.has(incomingStatus)) {
        const incomingCreated = parsePeriodEnd(incoming.eventCreatedAt);
        const storedCreated = parsePeriodEnd(stored.eventCreatedAt);
        if (incomingCreated !== null && storedCreated !== null) {
          return incomingCreated < storedCreated;
        }
        // No timestamps to order by: a granting update at the same period must
        // not resurrect a canceled/deleted subscription.
        return true;
      }
      return false;
    }
    return false;
  }

  // No period end on the incoming event while the stored record has one: the
  // event cannot be ordered against the stored period, so treat it as stale
  // rather than clobbering a live paid record with null.
  if (incomingEnd === null && storedEnd !== null) return true;

  // Neither side has a period end: fall back to event creation ordering when
  // both are known.
  if (incomingEnd === null && storedEnd === null) {
    const incomingCreated = parsePeriodEnd(incoming.eventCreatedAt);
    const storedCreated = parsePeriodEnd(stored.eventCreatedAt);
    if (incomingCreated !== null && storedCreated !== null) return incomingCreated < storedCreated;
    return false;
  }

  return false;
}

function parsePeriodEnd(value) {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function resolveUid(object) {
  const fromMetadata = object?.metadata?.uid;
  if (typeof fromMetadata === 'string' && fromMetadata) return fromMetadata;
  const fromClientRef = object?.client_reference_id;
  if (typeof fromClientRef === 'string' && fromClientRef) return fromClientRef;
  return '';
}

async function readRawBody(req, maxBytes) {
  if (Buffer.isBuffer(req.rawBody)) {
    if (req.rawBody.length > maxBytes) throw new HubError(413, 'payload_too_large', 'Body too large.');
    return req.rawBody.toString('utf8');
  }
  if (typeof req.rawBody === 'string') return req.rawBody;
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new HubError(413, 'payload_too_large', 'Body too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export { readJsonBody };