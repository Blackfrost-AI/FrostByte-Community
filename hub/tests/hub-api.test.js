import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHubApp } from '../src/app.js';
import { createAuth } from '../src/auth.js';
import { generateKeypair, signRecipePublish, verifyFeedBody, manifestDigest } from '../src/crypto.js';
import { validateRecipe } from '../../src/shared/recipe-manifest.js';
import { FROSTNET_TERMS } from '../../src/shared/release-manifest.js';

function makeManifest(publisher, overrides = {}) {
  return validateRecipe({
    schema: 'frostbyte.recipe', version: 2, id: 'test-recipe', title: 'Test Recipe', kind: 'native',
    publisher, files: [{ path: 'r.json', size: 10, sha256: 'c'.repeat(64) }],
    license: { id: 'MIT', statement: 'MIT' }, createdAt: new Date().toISOString(), ...overrides,
  });
}

async function startApp(opts = {}) {
  const app = createHubApp({ port: 0, seed: false, ...opts });
  await app.listen();
  const base = app.origin;
  const j = async (p, opt) => {
    const r = await fetch(base + p, opt);
    return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
  };
  return { app, base, j };
}

test('Hub health reports store mode', async () => {
  const { app, j } = await startApp();
  try {
    const { status, body } = await j('/v1/health');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.store, 'memory');
  } finally { await app.close(); }
});

test('Hub search returns models + recipes with a protocol cursor; bad cursor is 400 not a crash', async () => {
  const { app, j } = await startApp({ seed: true });
  try {
    const { status, body } = await j('/v1/search?q=llama&limit=2');
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.items));
    assert.ok(body.items.length <= 2);
    // pagination cursor present when more remain
    const all = await j('/v1/search?limit=2');
    assert.ok(all.body.nextCursor);
    const page2 = await j('/v1/search?limit=2&cursor=' + encodeURIComponent(all.body.nextCursor));
    assert.equal(page2.status, 200);
    // malformed cursor must not crash the process
    const bad = await j('/v1/search?cursor=abc');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'bad_cursor');
    // still alive afterwards
    const alive = await j('/v1/health');
    assert.equal(alive.status, 200);
  } finally { await app.close(); }
});

test('Hub publish requires auth, valid terms, and a valid ed25519 signature', async () => {
  const { app, j } = await startApp();
  const tok = app.auth.devToken;
  const kp = generateKeypair();
  const manifest = makeManifest(kp.publicKeyHex);
  const signature = signRecipePublish(manifest, kp.privateKeyHex);
  const payload = { manifest, digest: manifestDigest(manifest), terms: FROSTNET_TERMS, signature };
  const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: JSON.stringify(body) });
  try {
    // no auth -> 401
    const noauth = await j('/v1/recipes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    assert.equal(noauth.status, 401);
    // any-bearer is NOT enough: unknown token -> 401
    const fake = await j('/v1/recipes', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer x' }, body: JSON.stringify(payload) });
    assert.equal(fake.status, 401);
    // bad terms -> 400
    const badTerms = await j('/v1/recipes', post({ ...payload, terms: 'wrong' }));
    assert.equal(badTerms.status, 400);
    assert.equal(badTerms.body.error.code, 'bad_terms');
    // tampered signature -> 400
    const badSig = await j('/v1/recipes', post({ ...payload, signature: 'A'.repeat(86) }));
    assert.equal(badSig.status, 400);
    assert.equal(badSig.body.error.code, 'bad_signature');
    // signature from a DIFFERENT key -> 400
    const otherKp = generateKeypair();
    const wrongKeySig = signRecipePublish(manifest, otherKp.privateKeyHex);
    const wrongKey = await j('/v1/recipes', post({ ...payload, signature: wrongKeySig }));
    assert.equal(wrongKey.status, 400);
    // valid -> 201 with the REAL digest
    const ok = await j('/v1/recipes', post(payload));
    assert.equal(ok.status, 201);
    assert.equal(ok.body.digest, manifestDigest(manifest));
    assert.equal(ok.body.status, 'published');
  } finally { await app.close(); }
});

test('Hub digest addressing is real: fetch by digest binds content; unknown digest is 404', async () => {
  const { app, j } = await startApp();
  const tok = app.auth.devToken;
  const kp = generateKeypair();
  const manifest = makeManifest(kp.publicKeyHex);
  const signature = signRecipePublish(manifest, kp.privateKeyHex);
  try {
    const pub = await j('/v1/recipes', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: JSON.stringify({ manifest, terms: FROSTNET_TERMS, signature }) });
    const digest = pub.body.digest;
    const got = await j('/v1/manifests/' + digest);
    assert.equal(got.status, 200);
    assert.equal(got.body.digest, digest);
    assert.equal(manifestDigest(got.body.manifest), digest, 'returned manifest must hash to the requested digest');
    // a different digest must NOT return this content
    const wrong = await j('/v1/manifests/' + 'f'.repeat(64));
    assert.equal(wrong.status, 404);
    // recipe by id
    const byId = await j('/v1/recipes/test-recipe');
    assert.equal(byId.status, 200);
    assert.equal(byId.body.manifest.id, 'test-recipe');
    assert.equal(byId.body.head.currentVersion, 1);
    // ETag -> 304
    const r304 = await fetch(app.origin + '/v1/recipes/test-recipe', { headers: { 'If-None-Match': '"sha256:' + digest + '"' } });
    assert.equal(r304.status, 304);
    // unknown recipe -> 404
    const missing = await j('/v1/recipes/does-not-exist');
    assert.equal(missing.status, 404);
  } finally { await app.close(); }
});

test('Hub update feed requires Plus/Pro and is cryptographically signed', async () => {
  const { app, j } = await startApp({ seed: true });
  const tok = app.auth.devToken;
  try {
    const noauth = await j('/v1/updates');
    assert.equal(noauth.status, 401);
    const fake = await j('/v1/updates', { headers: { Authorization: 'Bearer x' } });
    assert.equal(fake.status, 401);
    const paid = await j('/v1/updates', { headers: { Authorization: 'Bearer ' + tok } });
    assert.equal(paid.status, 200);
    const feed = paid.body;
    for (const key of ['version', 'engines', 'recipes', 'configs', 'containers', 'signature', 'feedPubKey']) {
      assert.ok(key in feed, 'feed must contain ' + key);
    }
    assert.ok(Array.isArray(feed.recipes));
    const { signature, feedPubKey, ...body } = feed;
    assert.equal(verifyFeedBody(body, signature, feedPubKey), true, 'feed signature must verify against the hub feed key');
    // tampering invalidates the signature
    const tampered = { ...body, version: body.version + 1 };
    assert.equal(verifyFeedBody(tampered, signature, feedPubKey), false);
  } finally { await app.close(); }
});

test('Hub entitlement is server-resolved, never client-asserted', async () => {
  const { app, j } = await startApp({ tokens: { 'plus-token': { uid: 'u1', tier: 'plus' }, 'free-token': { uid: 'u2', tier: 'free' } } });
  try {
    const noauth = await j('/v1/me/entitlement');
    assert.equal(noauth.status, 401);
    const plus = await j('/v1/me/entitlement', { headers: { Authorization: 'Bearer plus-token' } });
    assert.equal(plus.status, 200);
    assert.equal(plus.body.tier, 'plus');
    assert.equal(plus.body.source, 'server');
    assert.equal(plus.body.entitlements.liveUpdates, true);
    const free = await j('/v1/me/entitlement', { headers: { Authorization: 'Bearer free-token' } });
    assert.equal(free.body.tier, 'free');
    assert.equal(free.body.entitlements.liveUpdates, false);
    // free token cannot reach paid updates
    const freeUpdates = await j('/v1/updates', { headers: { Authorization: 'Bearer free-token' } });
    assert.equal(freeUpdates.status, 403);
  } finally { await app.close(); }
});

test('Hub changes feed reflects real publishes with a cursor', async () => {
  const { app, j } = await startApp();
  const tok = app.auth.devToken;
  const kp = generateKeypair();
  const manifest = makeManifest(kp.publicKeyHex);
  const signature = signRecipePublish(manifest, kp.privateKeyHex);
  try {
    await j('/v1/recipes', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: JSON.stringify({ manifest, terms: FROSTNET_TERMS, signature }) });
    const changes = await j('/v1/changes?cursor=0&limit=10');
    assert.equal(changes.status, 200);
    assert.ok(Array.isArray(changes.body.changes));
    assert.ok(changes.body.changes.some(c => c.type === 'recipe.published'));
    const bad = await j('/v1/changes?cursor=abc');
    assert.equal(bad.status, 400);
  } finally { await app.close(); }
});

test('Hub bundle latest is content-addressed and digest-bound', async () => {
  const { app, j } = await startApp({ seed: true });
  try {
    const latest = await j('/v1/bundle/latest');
    assert.equal(latest.status, 200);
    assert.ok(latest.body.digest);
    assert.equal(manifestDigest(latest.body.manifest), latest.body.digest);
    const byDigest = await j('/v1/bundle/' + latest.body.digest);
    assert.equal(byDigest.status, 200);
    const wrong = await j('/v1/bundle/' + 'f'.repeat(64));
    assert.equal(wrong.status, 404);
  } finally { await app.close(); }
});

test('Hub rejects publish bodies over 1 MiB with 413 and stays alive', async () => {
  const { app } = await startApp();
  const port = app.server.address().port;
  try {
    const result = await new Promise(resolve => {
      const req = http.request({ port, path: '/v1/recipes', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + app.auth.devToken } }, res => {
        res.resume(); res.on('end', () => resolve({ status: res.statusCode }));
      });
      req.on('error', e => resolve({ error: e.code }));
      req.write('x'.repeat(1024 * 1024 + 100));
      req.end();
    });
    assert.equal(result.status, 413);
    const alive = await fetch(app.origin + '/v1/health');
    assert.equal(alive.status, 200);
  } finally { await app.close(); }
});

test('Hub malformed path and unknown routes return JSON errors, never crash', async () => {
  const { app, j } = await startApp();
  try {
    const malformed = await j('/v1/recipes/%');
    assert.equal(malformed.status, 400);
    const unknown = await j('/v1/nope');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, 'not_found');
    const alive = await j('/v1/health');
    assert.equal(alive.status, 200);
  } finally { await app.close(); }
});

test('Hub creator lookup returns published recipes', async () => {
  const { app, j } = await startApp();
  const tok = app.auth.devToken;
  const kp = generateKeypair();
  const manifest = makeManifest(kp.publicKeyHex);
  const signature = signRecipePublish(manifest, kp.privateKeyHex);
  try {
    await j('/v1/recipes', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: JSON.stringify({ manifest, terms: FROSTNET_TERMS, signature }) });
    const creator = await j('/v1/creators/' + kp.publicKeyHex);
    assert.equal(creator.status, 200);
    assert.equal(creator.body.creator.pubkey, kp.publicKeyHex);
    assert.ok(creator.body.recipes.some(r => r.id === 'test-recipe'));
  } finally { await app.close(); }
});

function postJson(tok, body) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

test('S15-01 logout revocation covers base64url variants and persists across restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-revocation-'));
  try {
    const secret = 's'.repeat(64);
    const auth1 = createAuth({ devMode: true, secret, dataDir: dir, devPassword: 'correct-horse-battery' });
    const session = auth1.login({ email: 'dev@blackfrostai.com', password: 'correct-horse-battery' }, 1000);
    assert.equal(auth1.resolve('Bearer ' + session.token, 1001)?.uid, 'dev');
    // Non-canonical suffixes are rejected by strict base64url validation.
    assert.equal(auth1.resolve('Bearer ' + session.token + '=', 1001), null);
    assert.equal(auth1.resolve('Bearer ' + session.token + '!', 1001), null);
    assert.equal(auth1.revoke('Bearer ' + session.token, 1001), true);
    for (const suffix of ['', '=', '==', '!']) {
      assert.equal(auth1.resolve('Bearer ' + session.token + suffix, 1001), null, 'variant rejected: ' + JSON.stringify(suffix));
    }
    // Revocation survives creating a new auth instance over the same data dir.
    const auth2 = createAuth({ devMode: true, secret, dataDir: dir, devPassword: 'correct-horse-battery' });
    assert.equal(auth2.resolve('Bearer ' + session.token, 1002), null);
    const fresh = auth2.login({ email: 'dev@blackfrostai.com', password: 'correct-horse-battery' }, 1002);
    assert.equal(auth2.resolve('Bearer ' + fresh.token, 1003)?.uid, 'dev');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S15-02 a second publisher cannot hijack an existing recipe id', async () => {
  const { app, j } = await startApp();
  const tok = app.auth.devToken;
  const a = generateKeypair(), b = generateKeypair();
  const manifestA = makeManifest(a.publicKeyHex, { id: 'owned-recipe', title: 'Owner A' });
  const manifestB = makeManifest(b.publicKeyHex, { id: 'owned-recipe', title: 'Hijacker B' });
  try {
    const first = await j('/v1/recipes', postJson(tok, { manifest: manifestA, terms: FROSTNET_TERMS, signature: signRecipePublish(manifestA, a.privateKeyHex) }));
    assert.equal(first.status, 201);
    const hijack = await j('/v1/recipes', postJson(tok, { manifest: manifestB, terms: FROSTNET_TERMS, signature: signRecipePublish(manifestB, b.privateKeyHex) }));
    assert.equal(hijack.status, 409);
    assert.equal(hijack.body.error.code, 'id_owned_by_other_publisher');
    const head = await j('/v1/recipes/owned-recipe');
    assert.equal(head.body.manifest.publisher, a.publicKeyHex);
    const creatorB = await j('/v1/creators/' + b.publicKeyHex);
    assert.equal(creatorB.body.recipes.length, 0);
    // Same publisher may advance its own id.
    const nextA = makeManifest(a.publicKeyHex, { id: 'owned-recipe', title: 'Owner A v2' });
    const advanced = await j('/v1/recipes', postJson(tok, { manifest: nextA, terms: FROSTNET_TERMS, signature: signRecipePublish(nextA, a.privateKeyHex) }));
    assert.equal(advanced.status, 201);
    const head2 = await j('/v1/recipes/owned-recipe');
    assert.equal(head2.body.head.currentVersion, 2);
  } finally { await app.close(); }
});

test('S15-06 catalog model digest is the digest of the returned manifest', async () => {
  const { app, j } = await startApp();
  try {
    const detail = await j('/v1/recipes/' + encodeURIComponent('Qwen/Qwen2.5-7B-Instruct'));
    assert.equal(detail.status, 200);
    assert.equal(detail.body.status, 'catalog');
    assert.equal(manifestDigest(detail.body.manifest), detail.body.digest);
    const byDigest = await j('/v1/manifests/' + detail.body.digest);
    assert.equal(byDigest.status, 200);
    assert.equal(manifestDigest(byDigest.body.manifest), detail.body.digest);
  } finally { await app.close(); }
});

test('S15-10 fractional changes limit is rejected and integer pages paginate correctly', async () => {
  const { app, j } = await startApp();
  const tok = app.auth.devToken;
  const kp = generateKeypair();
  try {
    for (let i = 0; i < 4; i += 1) {
      const manifest = makeManifest(kp.publicKeyHex, { id: 'page-recipe-' + i });
      const r = await j('/v1/recipes', postJson(tok, { manifest, terms: FROSTNET_TERMS, signature: signRecipePublish(manifest, kp.privateKeyHex) }));
      assert.equal(r.status, 201);
    }
    const frac = await j('/v1/changes?limit=2.5');
    assert.equal(frac.status, 400);
    assert.equal(frac.body.error.code, 'bad_limit');
    const page1 = await j('/v1/changes?limit=2');
    assert.equal(page1.status, 200);
    assert.equal(page1.body.changes.length, 2);
    assert.ok(page1.body.nextCursor);
    const page2 = await j('/v1/changes?limit=2&cursor=' + page1.body.nextCursor);
    assert.equal(page2.status, 200);
    assert.equal(page2.body.changes.length, 2);
  } finally { await app.close(); }
});

test('S15-11/S15-12 large valid recipes publish and JSON null is a 400', async () => {
  const { app, j } = await startApp();
  const tok = app.auth.devToken;
  const kp = generateKeypair();
  try {
    const files = Array.from({ length: 1200 }, (_, i) => ({ path: `payload-${i}.bin`, size: 10 + i, sha256: 'a'.repeat(64) }));
    const manifest = makeManifest(kp.publicKeyHex, { id: 'large-recipe', files });
    const pub = await j('/v1/recipes', postJson(tok, { manifest, terms: FROSTNET_TERMS, signature: signRecipePublish(manifest, kp.privateKeyHex) }));
    assert.equal(pub.status, 201, JSON.stringify(pub.body));
    const nullBody = await j('/v1/recipes', postJson(tok, 'null'));
    assert.equal(nullBody.status, 400);
    assert.equal(nullBody.body.error.code, 'bad_request');
  } finally { await app.close(); }
});

test('S15-13 default dev accounts use a generated password instead of a fixed default', () => {
  const auth = createAuth({});
  assert.equal(auth.devAccountsEnabled, true);
  assert.ok(typeof auth.devPassword === 'string' && auth.devPassword.length >= 16);
  assert.throws(() => auth.login({ email: 'dev@blackfrostai.com', password: 'frostbyte-dev' }), err => err.status === 401);
  const session = auth.login({ email: 'dev@blackfrostai.com', password: auth.devPassword });
  assert.equal(session.user.uid, 'dev');
  assert.equal(session.entitlement.tier, 'pro');
});

test('S15-14 follows are capped at 256, listed, removable, and rate limited', async () => {
  const { app, j } = await startApp({ tokens: { 'pro-token': { uid: 'pro', tier: 'pro' }, 'free-token': { uid: 'free', tier: 'free' } } });
  const key = i => i.toString(16).padStart(64, '0');
  try {
    for (let i = 1; i <= 256; i += 1) {
      const r = await j('/v1/follows/' + key(i), { method: 'POST', headers: { Authorization: 'Bearer pro-token' } });
      assert.equal(r.status, 200, 'follow ' + i);
    }
    const cap = await j('/v1/follows/' + key(257), { method: 'POST', headers: { Authorization: 'Bearer pro-token' } });
    assert.equal(cap.status, 409);
    assert.equal(cap.body.error.code, 'follow_cap');
    const list = await j('/v1/me/follows', { headers: { Authorization: 'Bearer pro-token' } });
    assert.equal(list.status, 200);
    assert.equal(list.body.limit, 256);
    assert.equal(list.body.follows.length, 256);
    const remove = await j('/v1/follows/' + key(1), { method: 'DELETE', headers: { Authorization: 'Bearer pro-token' } });
    assert.equal(remove.body.removed, true);
    const again = await j('/v1/follows/' + key(1), { method: 'DELETE', headers: { Authorization: 'Bearer pro-token' } });
    assert.equal(again.body.removed, false);
    // Free tier write bucket is 10/min; the 11th follow write is rate limited.
    for (let i = 300; i < 310; i += 1) {
      const r = await j('/v1/follows/' + key(i), { method: 'POST', headers: { Authorization: 'Bearer free-token' } });
      assert.equal(r.status, 200);
    }
    const limited = await j('/v1/follows/' + key(310), { method: 'POST', headers: { Authorization: 'Bearer free-token' } });
    assert.equal(limited.status, 429);
  } finally { await app.close(); }
});

test('S15-15 feed, announcements, withdraw tombstone and publisher-key binding routes exist', async () => {
  const { app, j } = await startApp();
  const tok = app.auth.devToken;
  const kp = generateKeypair();
  const manifest = makeManifest(kp.publicKeyHex, { id: 'withdraw-me' });
  const authHeaders = { Authorization: 'Bearer ' + tok };
  try {
    const pub = await j('/v1/recipes', postJson(tok, { manifest, terms: FROSTNET_TERMS, signature: signRecipePublish(manifest, kp.privateKeyHex) }));
    assert.equal(pub.status, 201);
    const feed = await j('/v1/feed?limit=5');
    assert.equal(feed.status, 200);
    assert.ok(Array.isArray(feed.body.recipes));
    assert.ok(feed.body.recipes.some(r => r.id === 'withdraw-me'));
    const ann = await j('/v1/announcements');
    assert.equal(ann.status, 200);
    assert.deepEqual(ann.body.items, []);
    const del = await j('/v1/recipes/withdraw-me', { method: 'DELETE', headers: authHeaders });
    assert.equal(del.status, 200);
    assert.equal(del.body.status, 'withdrawn');
    assert.equal(del.body.already, false);
    const gone = await j('/v1/recipes/withdraw-me');
    assert.equal(gone.status, 410);
    assert.equal(gone.body.error.code, 'withdrawn');
    const del2 = await j('/v1/recipes/withdraw-me', { method: 'DELETE', headers: authHeaders });
    assert.equal(del2.status, 200);
    assert.equal(del2.body.already, true);
    const manifestResp = await j('/v1/manifests/' + pub.body.digest);
    assert.equal(manifestResp.status, 200);
    const feed2 = await j('/v1/feed');
    assert.equal(feed2.body.recipes.some(r => r.id === 'withdraw-me'), false);

    // Publisher-key bind + list + unbind (real Ed25519 challenge signature).
    const key = generateKeypair();
    const challenge = await j('/v1/me/publisher-key/challenge', postJson(tok, { pubKey: key.publicKeyHex }));
    assert.equal(challenge.status, 200);
    const message = `frostbyte-bind/1\n${key.publicKeyHex}\n${challenge.body.nonce}`;
    const priv = crypto.createPrivateKey({
      key: Buffer.from('302e020100300506032b657004220420' + key.privateKeyHex, 'hex'),
      format: 'der', type: 'pkcs8',
    });
    const signature = crypto.sign(null, Buffer.from(message, 'utf8'), priv).toString('hex');
    const bind = await j('/v1/me/publisher-key', postJson(tok, { pubKey: key.publicKeyHex, challengeId: challenge.body.challengeId, signature }));
    assert.equal(bind.status, 200);
    const replay = await j('/v1/me/publisher-key', postJson(tok, { pubKey: key.publicKeyHex, challengeId: challenge.body.challengeId, signature }));
    assert.equal(replay.status, 400);
    const keys = await j('/v1/me/publisher-keys', { headers: authHeaders });
    assert.equal(keys.status, 200);
    assert.ok(keys.body.keys.some(k => k.pubKey === key.publicKeyHex && !k.unboundAt));
    const unbind = await j('/v1/me/publisher-key/' + key.publicKeyHex, { method: 'DELETE', headers: authHeaders });
    assert.equal(unbind.status, 200);
    assert.ok(unbind.body.unboundAt);
    const notOwner = await j('/v1/me/publisher-key/' + key.publicKeyHex, { method: 'DELETE', headers: authHeaders });
    assert.equal(notOwner.status, 403);
  } finally { await app.close(); }
});

test('S15-17 corrupt hub store is preserved before a new empty store can overwrite it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-corrupt-'));
  try {
    const storeFile = path.join(dir, 'hub-store.json');
    fs.writeFileSync(storeFile, '{not-json');
    const app = createHubApp({ port: 0, seed: false, dataDir: dir });
    const backups = fs.readdirSync(dir).filter(name => name.startsWith('hub-store.json.corrupt-'));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), '{not-json');
    await app.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});