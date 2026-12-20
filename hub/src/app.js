/**
 * FrostByte local Hub — real backend (replaces the earlier prototype).
 *
 * Honors the desktop client contracts in src/main/hub-client.js + src/shared/hub-protocol.js:
 *   - Content-addressed recipes: digest = sha256(canonicalJson(manifest)), always recomputed.
 *   - Publish requires a valid ed25519 signature (frostbyte-recipe/2) from manifest.publisher
 *     plus accepted terms; identity is the pubkey, authorization is a resolved bearer token.
 *   - Paid endpoints (/v1/updates, /v1/events/subscribe) require a resolved plus/pro token.
 *   - Update feed is signed (frostbyte-bundle/1) with the hub feed key; clients verify before
 *     emitting nudges. Feed shape: {version, engines, recipes, configs, containers, signature,
 *     feedPubKey}.
 *   - Every handler is wrapped: bad input returns a status-bearing JSON error, never a crash.
 *
 * Local-first: in-memory store with optional atomic JSON persistence (HUB_DATA_DIR). The
 * Prisma schema in hub/prisma is the production reference; this server does not require
 * Postgres. The deployed Firebase platform backend is separate and untouched.
 */
import { createServer } from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createStore } from './store.js';
import { createAuth, parseTokensEnv } from './auth.js';
import { createSearch, MODEL_CATALOG } from './search.js';
import { buildSeeds } from './seed.js';
import { loadOrCreateFeedKey, buildFeedBody, signFeed } from './feed.js';
import { verifyRecipePublish, generateKeypair, manifestDigest } from './crypto.js';
import { validateRecipe, canonicalJson } from '../../src/shared/recipe-manifest.js';
import { FROSTNET_TERMS } from '../../src/shared/release-manifest.js';
import { encodeCursor, decodeCursor, PAGINATION, FOLLOW_CAP, FEED_DEFAULT_LIMIT, FEED_MAX_LIMIT } from '../../src/shared/hub-protocol.js';

const MAX_BODY = 64 * 1024;
const MAX_RECIPE_BODY = 1024 * 1024;
const SPKI_ED25519_PREFIX = '302a300506032b6570032100';
const PUBLISHER_CHALLENGE_TTL_MS = 10 * 60 * 1000;

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

// Read a request body with an incremental cap — never accumulate past MAX_BODY.
function readBody(req, maxBytes = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let aborted = false;
    const chunks = [];
    req.on('data', chunk => {
      if (aborted) return;
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        // Stop reading; the caller sends 413 and closes the connection cleanly.
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        reject(httpError(413, 'too_large', 'Payload too large.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!aborted) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', err => { if (!aborted) reject(err); });
  });
}

function parseAccountsEnv(raw) {
  if (!raw || typeof raw !== 'string') return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function createHubApp({
  port = Number(process.env.HUB_PORT || 8787),
  dataDir = process.env.HUB_DATA_DIR || null,
  tokens = parseTokensEnv(process.env.HUB_TOKENS),
  devTier = process.env.HUB_DEV_TIER || 'pro',
  authSecret = process.env.HUB_AUTH_SECRET || process.env.HUB_SESSION_SECRET || '',
  devAuth,
  accounts = parseAccountsEnv(process.env.HUB_ACCOUNTS || process.env.HUB_ACCOUNTS_JSON),
  devPassword = process.env.HUB_DEV_PASSWORD,
  sessionTtlSeconds,
  corsOrigins = (process.env.HUB_CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
  seed = true,
  // Retirement freeze (P2.3): read-only legacy. Content writes (recipe publish,
  // follow/unfollow) return 410 legacy_frozen with a pointer to the new plane;
  // reads and auth/session routes stay live so existing clients and the
  // migration tool can keep enumerating. Set FROSTNET_FROZEN=1 in the legacy
  // deployment ONLY after the import is verified complete.
  frozen = process.env.FROSTNET_FROZEN === '1',
} = {}) {
  const store = createStore({ dataDir });
  const auth = createAuth({
    tokens,
    devTier,
    secret: authSecret,
    devMode: devAuth,
    accounts,
    devPassword,
    sessionTtlSeconds,
    dataDir,
  });
  const search = createSearch({ store });
  const feedKey = loadOrCreateFeedKey(dataDir);

  // Stable dev publisher key so seed digests survive restarts (persisted alongside the store).
  if (seed && store.stats().recipes === 0) {
    const seedKey = loadSeedKey(dataDir);
    const { records } = buildSeeds(seedKey);
    for (const record of records) store.publish(record);
  }

  // Per-identity follow sets (persisted alongside the store when dataDir is set).
  const follows = new Map(); // uid -> Map(pubkey -> followedAt)
  const followsFile = dataDir ? path.join(dataDir, 'follows.json') : null;
  function loadFollows() {
    if (!followsFile || !fs.existsSync(followsFile)) return;
    try {
      const saved = JSON.parse(fs.readFileSync(followsFile, 'utf8'));
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
      for (const [uid, rows] of Object.entries(saved)) {
        if (!Array.isArray(rows)) continue;
        const map = new Map();
        for (const row of rows) {
          if (row && typeof row.pubkey === 'string' && /^[a-f0-9]{64}$/.test(row.pubkey)) {
            map.set(row.pubkey, typeof row.followedAt === 'string' ? row.followedAt : new Date().toISOString());
          }
        }
        if (map.size) follows.set(uid, map);
      }
    } catch { /* corrupt follows file starts empty */ }
  }
  function persistFollows() {
    if (!followsFile) return;
    try {
      fs.mkdirSync(path.dirname(followsFile), { recursive: true });
      const snapshot = {};
      for (const [uid, map] of follows) {
        snapshot[uid] = [...map.entries()].map(([pubkey, followedAt]) => ({ pubkey, followedAt }));
      }
      const tmp = `${followsFile}.${process.pid}.tmp`;
      const fd = fs.openSync(tmp, 'w', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(snapshot)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, followsFile);
    } catch { /* best-effort persistence */ }
  }
  loadFollows();

  // Simple per-identity write rate limiting (fixture ceiling matching docs tiers).
  const writeRate = new Map(); // uid -> { windowStart, count }
  function consumeWrite(identity, capOverride = null) {
    const now = Date.now();
    const cap = capOverride || (identity.tier === 'pro' ? 120 : identity.tier === 'plus' ? 30 : 10);
    const bucket = writeRate.get(identity.uid);
    if (!bucket || now - bucket.windowStart >= 60000) {
      writeRate.set(identity.uid, { windowStart: now, count: 1 });
      return;
    }
    if (bucket.count >= cap) throw httpError(429, 'rate_limited', 'Too many writes. Retry shortly.');
    bucket.count += 1;
  }

  // Publisher-key bindings (ADR 003): challenges are single-use, bindings persisted.
  const publisherBindings = new Map(); // pubKey -> { pubKey, uid, boundAt, unboundAt }
  const publisherChallenges = new Map(); // challengeId -> { uid, pubKey, nonce, expiresAt }
  const publisherFile = dataDir ? path.join(dataDir, 'publisher-keys.json') : null;
  function loadPublisherBindings() {
    if (!publisherFile || !fs.existsSync(publisherFile)) return;
    try {
      const saved = JSON.parse(fs.readFileSync(publisherFile, 'utf8'));
      const rows = Array.isArray(saved?.bindings) ? saved.bindings : [];
      for (const row of rows) {
        if (row && typeof row.pubKey === 'string' && /^[a-f0-9]{64}$/.test(row.pubKey)
          && typeof row.uid === 'string' && row.uid && typeof row.boundAt === 'string') {
          publisherBindings.set(row.pubKey, {
            pubKey: row.pubKey,
            uid: row.uid,
            boundAt: row.boundAt,
            unboundAt: typeof row.unboundAt === 'string' ? row.unboundAt : null,
          });
        }
      }
    } catch { /* corrupt bindings file starts empty */ }
  }
  function persistPublisherBindings() {
    if (!publisherFile) return;
    try {
      fs.mkdirSync(path.dirname(publisherFile), { recursive: true });
      const tmp = `${publisherFile}.${process.pid}.tmp`;
      const fd = fs.openSync(tmp, 'w', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ bindings: [...publisherBindings.values()] })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, publisherFile);
    } catch { /* best-effort persistence */ }
  }
  loadPublisherBindings();

  function corsHeaders(req) {
    const origin = req.headers.origin;
    const headers = { Vary: 'Origin' };
    if (origin && corsOrigins.includes(origin)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type, If-None-Match';
      headers['Access-Control-Allow-Methods'] = 'GET,POST,DELETE,OPTIONS';
    }
    return headers;
  }

  function send(res, status, body, extraHeaders = {}, req = null) {
    const headers = { 'Content-Type': 'application/json', ...(req ? corsHeaders(req) : {}), ...extraHeaders };
    if (body != null) {
      const text = JSON.stringify(body);
      res.writeHead(status, { ...headers, 'Content-Length': Buffer.byteLength(text) });
      res.end(text);
    } else {
      res.writeHead(status, headers);
      res.end();
    }
  }

  function fail(res, req, err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    const code = err?.code || (status === 500 ? 'internal' : 'error');
    const message = status === 500 ? 'Internal Hub error.' : (err?.message || 'Request failed.');
    // On an oversized body the client may still be sending; signal close after responding.
    const extra = status === 413 ? { Connection: 'close' } : {};
    send(res, status, { error: { code, message } }, extra, req);
    if (status === 413) res.on('finish', () => req.destroy());
  }

  function requirePaid(req) {
    const identity = auth.resolve(req.headers.authorization);
    if (!identity) throw httpError(401, 'unauthorized', 'Sign in to the Hub to use live updates.');
    if (!auth.isPaid(identity)) throw httpError(403, 'upgrade_required', 'Plus or Pro is needed for live updates.');
    return identity;
  }

  function etagForDigest(digest) { return `"sha256:${digest}"`; }

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders(req));
        return res.end();
      }
      let url;
      try { url = new URL(req.url, 'http://localhost'); }
      catch { throw httpError(400, 'bad_request', 'Malformed request target.'); }
      const pathname = url.pathname;
      const q = Object.fromEntries(url.searchParams.entries());

      if (pathname === '/health' || pathname === '/v1/health') {
        return send(res, 200, { ok: true, store: store.mode, stats: store.stats(), frozen: frozen === true }, {}, req);
      }

      // Authenticated user profile + server-resolved entitlement (flat shape matching platform/functions).
      if (req.method === 'GET' && pathname === '/v1/me') {
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to view your Hub account.');
        return send(res, 200, auth.mePayload(identity), { 'Cache-Control': 'no-store' }, req);
      }

      // Session sign-in — strict 4 KB body cap, timing-safe check, returns signed session JWT + profile.
      if (req.method === 'POST' && pathname === '/v1/auth/login') {
        const body = await readBody(req, 4096);
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch { throw httpError(400, 'bad_json', 'Invalid JSON.'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw httpError(400, 'bad_request', 'Login payload must be a JSON object.');
        }
        const session = auth.login({ email: parsed.email, password: parsed.password });
        return send(res, 200, session, { 'Cache-Control': 'no-store' }, req);
      }

      // Session sign-out — revokes bearer token immediately.
      if (req.method === 'POST' && pathname === '/v1/auth/logout') {
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in before revoking a session.');
        auth.revoke(req.headers.authorization);
        return send(res, 200, { ok: true, revoked: true }, { 'Cache-Control': 'no-store' }, req);
      }

      // Search — unified models + recipes, protocol cursor.
      if (req.method === 'GET' && pathname === '/v1/search') {
        const limit = q.limit != null ? Number(q.limit) : PAGINATION.DEFAULT_LIMIT;
        if (q.limit != null && (!Number.isInteger(limit) || limit < 1)) throw httpError(400, 'bad_limit', 'Invalid limit.');
        const result = search({ q: q.q || q.query || '', cursor: q.cursor || null, limit, kind: q.kind, task: q.task, license: q.license, publisher: q.publisher });
        return send(res, 200, result, {}, req);
      }

      // Publish — verified signature + terms + schema. Identity = manifest.publisher.
      if (req.method === 'POST' && pathname === '/v1/recipes') {
        if (frozen) throw httpError(410, 'legacy_frozen', 'This legacy FrostNet hub is retired for writes. Publish on the new FrostNet plane in the FrostByte app.');
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to the Hub to publish.');
        consumeWrite(identity);
        const body = await readBody(req, MAX_RECIPE_BODY);
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch { throw httpError(400, 'bad_json', 'Invalid JSON.'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw httpError(400, 'bad_request', 'Publish payload must be a JSON object.');
        }
        if (parsed.terms !== FROSTNET_TERMS) throw httpError(400, 'bad_terms', 'Publishing terms changed. Review and re-accept.');
        let manifest;
        try { manifest = validateRecipe(parsed.manifest); }
        catch (e) { throw httpError(400, 'bad_manifest', e.message || 'Invalid recipe manifest.'); }
        if (Buffer.byteLength(canonicalJson(manifest), 'utf8') > MAX_RECIPE_BODY) {
          throw httpError(400, 'manifest_too_large', 'Recipe metadata exceeds the 1 MiB byte limit.');
        }
        if (!verifyRecipePublish({ manifest, signature: parsed.signature })) {
          throw httpError(400, 'bad_signature', 'Recipe signature is missing or invalid.');
        }
        const { digest } = store.publish({ manifest, signature: parsed.signature, terms: parsed.terms, ownerUid: identity.uid });
        return send(res, 201, { ok: true, digest, status: 'published' }, {}, req);
      }

      // Manifest by digest — content-addressed, real digest binding.
      if (req.method === 'GET' && /^\/v1\/manifests\/[a-f0-9]{64}$/.test(pathname)) {
        const digest = pathname.split('/').pop();
        const record = store.byDigest(digest);
        if (!record) {
          for (const entry of MODEL_CATALOG) {
            const model = catalogModelDetail(entry.id);
            if (model && model.digest === digest) {
              const etag = etagForDigest(digest);
              if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, ...corsHeaders(req) }); return res.end(); }
              return send(res, 200, { digest, manifest: model.manifest, signature: null, catalog: true }, { ETag: etag }, req);
            }
          }
          throw httpError(404, 'not_found', 'No manifest for that digest.');
        }
        const etag = etagForDigest(digest);
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, ...corsHeaders(req) }); return res.end(); }
        return send(res, 200, { digest, manifest: record.manifest, signature: record.signature }, { ETag: etag }, req);
      }

      // Recipe manifest alias /v1/recipes/{id}/manifest (must precede the bare-id route).
      if (req.method === 'GET' && /^\/v1\/recipes\/[^/]+\/manifest$/.test(pathname)) {
        const id = safeDecode(pathname.split('/')[3]);
        const found = store.recipeById(id);
        if (found) {
          if (found.head.withdrawnAt) {
            return send(res, 410, { error: { code: 'withdrawn', message: 'This recipe was withdrawn by its publisher.' } }, { 'X-Recipe-Status': 'withdrawn', 'X-Recipe-Withdrawn-At': found.head.withdrawnAt }, req);
          }
          const etag = etagForDigest(found.head.digest);
          if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, ...corsHeaders(req) }); return res.end(); }
          return send(res, 200, { digest: found.head.digest, manifest: found.manifest, signature: found.signature }, { ETag: etag }, req);
        }
        const model = catalogModelDetail(id);
        if (model) return send(res, 200, model, {}, req);
        throw httpError(404, 'not_found', 'Recipe is not listed.');
      }

      // Recipe by id, or a catalog model detail (HF repo) when the id is a known model.
      if (req.method === 'GET' && /^\/v1\/recipes\/[^/]+$/.test(pathname)) {
        const id = safeDecode(pathname.split('/').pop());
        const found = store.recipeById(id);
        if (found) {
          if (found.head.withdrawnAt) {
            return send(res, 410, { error: { code: 'withdrawn', message: 'This recipe was withdrawn by its publisher.' } }, { 'X-Recipe-Status': 'withdrawn', 'X-Recipe-Withdrawn-At': found.head.withdrawnAt }, req);
          }
          const etag = etagForDigest(found.head.digest);
          if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, ...corsHeaders(req) }); return res.end(); }
          return send(res, 200, {
            head: { id: found.head.id, currentVersion: found.head.currentVersion },
            digest: found.head.digest, manifest: found.manifest, signature: found.signature, status: 'published',
          }, { ETag: etag }, req);
        }
        const model = catalogModelDetail(id);
        if (model) return send(res, 200, { ...model, head: { id, currentVersion: 1 }, status: 'catalog' }, {}, req);
        throw httpError(404, 'not_found', 'Recipe is not listed.');
      }

      // Withdraw — owner-only tombstone (idempotent).
      if (req.method === 'DELETE' && /^\/v1\/recipes\/[^/]+$/.test(pathname)) {
        if (frozen) throw httpError(410, 'legacy_frozen', 'This legacy FrostNet hub is retired for writes. Withdraw recipes on the new FrostNet plane in the FrostByte app.');
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to withdraw a recipe.');
        consumeWrite(identity);
        const id = safeDecode(pathname.split('/').pop());
        const result = store.withdraw(id, { ownerUid: identity.uid });
        return send(res, 200, { ok: true, id, status: 'withdrawn', already: result.already }, {}, req);
      }

      // Creator.
      if (req.method === 'GET' && /^\/v1\/creators\/[a-f0-9]{64}$/i.test(pathname)) {
        const pubkey = pathname.split('/').pop().toLowerCase();
        const found = store.creator(pubkey);
        if (!found) return send(res, 200, { creator: { pubkey, username: 'unknown', verified: false }, recipes: [] }, {}, req);
        return send(res, 200, { creator: found.creator, recipes: found.recipes, stats: { recipeCount: found.recipes.length } }, {}, req);
      }

      // Follow / unfollow (authenticated).
      if ((req.method === 'POST' || req.method === 'DELETE') && /^\/v1\/follows\/[a-f0-9]{64}$/i.test(pathname)) {
        if (frozen) throw httpError(410, 'legacy_frozen', 'This legacy FrostNet hub is retired for writes. Follow creators on the new FrostNet plane in the FrostByte app.');
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to the Hub to follow creators.');
        const pubkey = pathname.split('/').pop().toLowerCase();
        consumeWrite(identity, identity.tier === 'pro' ? 300 : null); // pro can reach the 256-follow cap
        if (req.method === 'POST') {
          const map = follows.get(identity.uid) || new Map();
          if (!map.has(pubkey)) {
            if (map.size >= FOLLOW_CAP) throw httpError(409, 'follow_cap', `Follow limit reached (${FOLLOW_CAP}).`);
            map.set(pubkey, new Date().toISOString());
            follows.set(identity.uid, map);
            persistFollows();
          }
          return send(res, 200, { ok: true, already: false, pubkey, follows: [...map.keys()] }, {}, req);
        }
        const map = follows.get(identity.uid) || new Map();
        const removed = map.delete(pubkey);
        if (removed) { follows.set(identity.uid, map); persistFollows(); }
        return send(res, 200, { ok: true, removed, pubkey }, {}, req);
      }

      // Caller's private follow graph.
      if (req.method === 'GET' && pathname === '/v1/me/follows') {
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to list your follows.');
        const map = follows.get(identity.uid) || new Map();
        const rows = [...map.entries()].slice(0, FOLLOW_CAP).map(([pubkey, followedAt]) => ({ pubkey, followedAt }));
        return send(res, 200, { follows: rows, limit: FOLLOW_CAP }, { 'Cache-Control': 'no-store' }, req);
      }

      // Publisher-key bindings (ADR 003).
      if (req.method === 'GET' && pathname === '/v1/me/publisher-keys') {
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to list publisher keys.');
        const keys = [...publisherBindings.values()]
          .filter(binding => binding.uid === identity.uid)
          .map(binding => ({ pubKey: binding.pubKey, boundAt: binding.boundAt, unboundAt: binding.unboundAt || null }));
        return send(res, 200, { ok: true, keys }, { 'Cache-Control': 'no-store' }, req);
      }
      if (req.method === 'POST' && pathname === '/v1/me/publisher-key/challenge') {
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to bind a publisher key.');
        const body = await readBody(req, 4096);
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch { throw httpError(400, 'bad_json', 'Invalid JSON.'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw httpError(400, 'bad_request', 'Body must be a JSON object.');
        if (typeof parsed.pubKey !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.pubKey)) {
          throw httpError(400, 'pubkey_invalid', 'Publisher key must be 64 lowercase hex characters.');
        }
        const existing = publisherBindings.get(parsed.pubKey);
        if (existing && existing.uid !== identity.uid && !existing.unboundAt) {
          throw httpError(409, 'key_bound_elsewhere', 'That publisher key is bound to another account.');
        }
        const nowMs = Date.now();
        for (const [id, ch] of publisherChallenges) { if (ch.expiresAt <= nowMs) publisherChallenges.delete(id); }
        const challengeId = crypto.randomBytes(16).toString('hex');
        const nonce = crypto.randomBytes(32).toString('hex');
        const expiresAt = nowMs + PUBLISHER_CHALLENGE_TTL_MS;
        publisherChallenges.set(challengeId, { uid: identity.uid, pubKey: parsed.pubKey, nonce, expiresAt });
        return send(res, 200, { ok: true, challengeId, nonce, expiresAt: new Date(expiresAt).toISOString() }, { 'Cache-Control': 'no-store' }, req);
      }
      if (req.method === 'POST' && pathname === '/v1/me/publisher-key') {
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to bind a publisher key.');
        const body = await readBody(req, 4096);
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch { throw httpError(400, 'bad_json', 'Invalid JSON.'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw httpError(400, 'bad_request', 'Body must be a JSON object.');
        if (typeof parsed.pubKey !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.pubKey)) {
          throw httpError(400, 'pubkey_invalid', 'Publisher key must be 64 lowercase hex characters.');
        }
        if (typeof parsed.challengeId !== 'string' || !parsed.challengeId || typeof parsed.signature !== 'string' || !/^[a-f0-9]{128}$/.test(parsed.signature)) {
          throw httpError(400, 'signature_invalid', 'Signature must be 128 lowercase hex characters (Ed25519).');
        }
        const challenge = publisherChallenges.get(parsed.challengeId);
        publisherChallenges.delete(parsed.challengeId); // single-use burn before verify
        if (!challenge || challenge.expiresAt <= Date.now() || challenge.uid !== identity.uid || challenge.pubKey !== parsed.pubKey) {
          throw httpError(400, 'challenge_invalid', 'Challenge is missing, expired, already used, or for a different key.');
        }
        let verified = false;
        try {
          const publicKey = crypto.createPublicKey({
            key: Buffer.concat([Buffer.from(SPKI_ED25519_PREFIX, 'hex'), Buffer.from(parsed.pubKey, 'hex')]),
            format: 'der', type: 'spki',
          });
          const message = `frostbyte-bind/1\n${parsed.pubKey}\n${challenge.nonce}`;
          verified = crypto.verify(null, Buffer.from(message, 'utf8'), publicKey, Buffer.from(parsed.signature, 'hex'));
        } catch { verified = false; }
        if (!verified) throw httpError(400, 'signature_invalid', 'Signature does not verify against that publisher key.');
        const existing = publisherBindings.get(parsed.pubKey);
        if (existing && existing.uid !== identity.uid && !existing.unboundAt) {
          throw httpError(409, 'key_bound_elsewhere', 'That publisher key is bound to another account.');
        }
        const boundAt = new Date().toISOString();
        publisherBindings.set(parsed.pubKey, { pubKey: parsed.pubKey, uid: identity.uid, boundAt, unboundAt: null });
        persistPublisherBindings();
        return send(res, 200, { ok: true, pubKey: parsed.pubKey, boundAt }, {}, req);
      }
      if (req.method === 'DELETE' && /^\/v1\/me\/publisher-key\/[a-f0-9]{64}$/i.test(pathname)) {
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to unbind a publisher key.');
        const pubKey = pathname.split('/').pop().toLowerCase();
        const existing = publisherBindings.get(pubKey);
        if (!existing || existing.uid !== identity.uid || existing.unboundAt) {
          throw httpError(403, 'not_owner', 'That publisher key is not bound to your account.');
        }
        publisherBindings.set(pubKey, { ...existing, unboundAt: new Date().toISOString() });
        persistPublisherBindings();
        return send(res, 200, { ok: true, pubKey, unboundAt: publisherBindings.get(pubKey).unboundAt }, {}, req);
      }
      if (req.method === 'POST' && pathname === '/v1/me/handle') {
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to set a handle.');
        if (frozen) throw httpError(410, 'legacy_frozen', 'This legacy FrostNet hub is retired for writes. Update handles on the new FrostNet plane in the FrostByte app.');
        const body = await readBody(req, 4096);
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch { throw httpError(400, 'bad_json', 'Invalid JSON.'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw httpError(400, 'bad_request', 'Body must be a JSON object.');
        if (typeof parsed.handle !== 'string' || !/^[a-zA-Z0-9_]{3,24}$/.test(parsed.handle)) {
          throw httpError(400, 'handle_invalid', 'Handle must be 3–24 letters, numbers, or underscores.');
        }
        return send(res, 200, { ok: true, handle: parsed.handle }, {}, req);
      }
      if (req.method === 'DELETE' && pathname === '/v1/me/handle') {
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to release a handle.');
        if (frozen) throw httpError(410, 'legacy_frozen', 'This legacy FrostNet hub is retired for writes. Update handles on the new FrostNet plane in the FrostByte app.');
        return send(res, 200, { ok: true, released: true }, {}, req);
      }
      if (req.method === 'PATCH' && pathname === '/v1/me') {
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to update your profile.');
        if (frozen) throw httpError(410, 'legacy_frozen', 'This legacy FrostNet hub is retired for writes. Update your profile on the new FrostNet plane in the FrostByte app.');
        const body = await readBody(req, 4096);
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch { throw httpError(400, 'bad_json', 'Invalid JSON.'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw httpError(400, 'bad_request', 'Body must be a JSON object.');
        const allowed = ['displayName', 'bio', 'photoUrl', 'locale', 'timezone', 'preferences'];
        const patch = {};
        for (const key of allowed) if (key in parsed) patch[key] = parsed[key];
        return send(res, 200, { ...auth.mePayload(identity), ...patch }, { 'Cache-Control': 'no-store' }, req);
      }

      // Community home feed: announcements + recent recipe heads (no release notes fixture).
      if (req.method === 'GET' && pathname === '/v1/announcements') {
        return send(res, 200, { items: [] }, {}, req);
      }
      if (req.method === 'GET' && pathname === '/v1/feed') {
        const limit = q.limit != null ? Number(q.limit) : FEED_DEFAULT_LIMIT;
        if (q.limit != null && (!Number.isInteger(limit) || limit < 1)) throw httpError(400, 'bad_limit', 'Invalid limit.');
        const maxLimit = Math.min(FEED_MAX_LIMIT, limit);
        let cursor = null;
        if (q.cursor) {
          try { cursor = decodeCursor(q.cursor); }
          catch { throw httpError(400, 'bad_cursor', 'Invalid cursor.'); }
        }
        const followingRequested = q.following === '1';
        let followSet = null;
        if (followingRequested) {
          const identity = auth.resolve(req.headers.authorization);
          if (!identity) throw httpError(401, 'unauthorized', 'Sign in to view your following feed.');
          followSet = new Set((follows.get(identity.uid) || new Map()).keys());
        }
        const heads = store.headsList()
          .filter(h => !h.withdrawnAt)
          .filter(h => !followSet || followSet.has(h.publisher))
          .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || String(a.id).localeCompare(String(b.id)));
        const start = cursor && Number.isInteger(cursor.seq) && cursor.seq >= 0 ? cursor.seq : 0;
        const page = heads.slice(start, start + maxLimit);
        const nextSeq = start + page.length;
        const nextCursor = nextSeq < heads.length ? encodeCursor({ seq: nextSeq }) : null;
        const recipes = page.map(h => {
          const record = store.byDigest(h.digest);
          const totalBytes = record && Array.isArray(record.manifest.files)
            ? record.manifest.files.reduce((sum, f) => sum + (Number.isSafeInteger(f.size) ? f.size : 0), 0)
            : 0;
          const binding = publisherBindings.get(h.publisher);
          const creatorEntry = store.creator(h.publisher)?.creator;
          return {
            id: h.id, title: h.title || h.id, kind: 'recipe', publisher: h.publisher,
            license: h.license, digest: h.digest, totalBytes,
            creator: {
              pubkey: h.publisher,
              handle: '',
              displayName: creatorEntry?.username || '',
              photoUrl: '',
              verified: Boolean(binding && !binding.unboundAt),
            },
          };
        });
        return send(res, 200, {
          generatedAt: new Date().toISOString(),
          pinned: [], announcements: [], releases: [], recipes,
          following: followingRequested, nextCursor,
        }, {}, req);
      }

      // Updates (Plus/Pro) — signed feed, correct shape.
      if (req.method === 'GET' && pathname === '/v1/updates') {
        requirePaid(req);
        const body = buildFeedBody(store);
        return send(res, 200, signFeed(body, feedKey), {}, req);
      }

      // Entitlement (authenticated) — server-resolved tier, never client-asserted.
      if (req.method === 'GET' && pathname === '/v1/me/entitlement') {
        const identity = auth.resolve(req.headers.authorization);
        if (!identity) throw httpError(401, 'unauthorized', 'Sign in to the Hub.');
        const tier = identity.tier;
        const paid = auth.isPaid(identity);
        return send(res, 200, {
          tier,
          status: paid ? 'active' : 'free',
          currentPeriodEnd: paid ? new Date(Date.now() + 30 * 86400000).toISOString() : null,
          entitlements: { liveUpdates: paid, bundleSync: paid, publishing: true },
          source: 'server',
        }, {}, req);
      }

      // Bundle latest / by digest. The bundle manifest is deterministic: its timestamp is
      // derived from the newest head update, NOT the clock, so the digest is stable and a
      // client can fetch /v1/bundle/{digest} and get the same content.
      function currentBundle() {
        const heads = store.headsList().filter(h => !h.withdrawnAt);
        const entries = heads.map(h => ({ id: h.id, digest: h.digest })).sort((a, b) => a.id.localeCompare(b.id));
        const newest = heads.reduce((acc, h) => (h.updatedAt > acc ? h.updatedAt : acc), '1970-01-01T00:00:00.000Z');
        const bundleManifest = { schema: 'frostbyte.bundle', version: 1, entries, createdAt: newest };
        return { digest: manifestDigest(bundleManifest), manifest: bundleManifest, entries };
      }
      if (req.method === 'GET' && pathname === '/v1/bundle/latest') {
        const bundle = currentBundle();
        const etag = etagForDigest(bundle.digest);
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, ...corsHeaders(req) }); return res.end(); }
        return send(res, 200, bundle, { ETag: etag }, req);
      }
      if (req.method === 'GET' && /^\/v1\/bundle\/[a-f0-9]{64}$/.test(pathname)) {
        const digest = pathname.split('/').pop();
        const bundle = currentBundle();
        if (bundle.digest !== digest) throw httpError(404, 'not_found', 'No bundle for that digest.');
        return send(res, 200, bundle, {}, req);
      }

      // Changes (offline sync) — real change log from the store.
      if (req.method === 'GET' && pathname === '/v1/changes') {
        let afterSeq = 0;
        if (q.cursor) {
          const n = Number(q.cursor);
          if (!Number.isSafeInteger(n) || n < 0) throw httpError(400, 'bad_cursor', 'Invalid cursor.');
          afterSeq = n;
        }
        const rawLimit = q.limit != null ? Number(q.limit) : PAGINATION.DEFAULT_LIMIT;
        if (q.limit != null && (!Number.isInteger(rawLimit) || rawLimit < 1)) throw httpError(400, 'bad_limit', 'Invalid limit.');
        const limit = Math.min(PAGINATION.MAX_LIMIT, rawLimit);
        return send(res, 200, store.changes({ afterSeq, limit }), {}, req);
      }

      // SSE live highway (Plus/Pro).
      if (req.method === 'GET' && pathname === '/v1/events/subscribe') {
        requirePaid(req);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', ...corsHeaders(req) });
        res.write(':ok\n\n');
        const t = setInterval(() => { try { res.write(':ping\n\n'); } catch { /* closed */ } }, 15000);
        req.on('close', () => clearInterval(t));
        return;
      }

      throw httpError(404, 'not_found', 'No route: ' + pathname);
    } catch (err) {
      fail(res, req, err);
    }
  });

  return {
    server,
    store,
    auth,
    feedPubKey: feedKey.publicKeyHex,
    listen() { return new Promise((resolve, reject) => { server.listen(port, '127.0.0.1', () => resolve(server)); server.on('error', reject); }); },
    close() { return new Promise((resolve) => server.close(resolve)); },
    get origin() {
      const address = server.address();
      const bound = address && typeof address === 'object' ? address.port : port;
      return `http://localhost:${bound}`;
    },
  };
}

function safeDecode(segment) {
  try { return decodeURIComponent(segment); }
  catch { throw httpError(400, 'bad_request', 'Malformed path segment.'); }
}

// Catalog models are index pointers at public HuggingFace repos, not hosted weight
// manifests. Their detail describes the repo and routes the user to the real HF file
// picker (the normal download review applies there). We never fabricate file sizes or
// hashes the hub does not have — the single row states plainly that the file list is
// fetched from HuggingFace at the pinned revision.
function catalogModelDetail(id) {
  const entry = MODEL_CATALOG.find(m => m.id === id);
  if (!entry) return null;
  const manifest = {
    schema: 'frostbyte.catalog-model',
    version: 1,
    kind: 'model',
    id: entry.id,
    title: entry.title,
    task: entry.task,
    license: entry.license,
    models: [{ repoId: entry.id, revision: 'main' }],
    files: [{ path: `${entry.id} — browse and verify files on Hugging Face`, size: 0, sha256: '0'.repeat(64), catalogPlaceholder: true }],
  };
  return { digest: manifestDigest(manifest), manifest };
}

// Dedicated seed publisher key (separate from the feed key) persisted 0600.
function loadSeedKey(dataDir) {
  if (!dataDir) return generateKeypair();
  const file = path.join(dataDir, 'seed-key.json');
  try {
    if (fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (/^[a-f0-9]{64}$/.test(saved.publicKeyHex) && /^[a-f0-9]{64}$/.test(saved.privateKeyHex)) return saved;
    }
  } catch { /* regenerate */ }
  const key = generateKeypair();
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(key)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  return key;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const app = createHubApp();
  app.listen().then(() => {
    console.log(`FrostByte local Hub listening on ${app.origin} (store: ${app.store.mode})`);
    if (app.auth.devToken) console.log(`Dev token (plus/pro): ${app.auth.devToken}`);
    if (app.auth.devAccountsEnabled) {
      console.log('Dev password accounts enabled: dev@blackfrostai.com (pro), plus@blackfrostai.com, free@blackfrostai.com');
      if (app.auth.devPassword) console.log(`Generated dev password: ${app.auth.devPassword}`);
    }
    console.log(`Feed public key: ${app.feedPubKey}`);
  }).catch(err => { console.error('Hub failed to start:', err.message); process.exit(1); });
}