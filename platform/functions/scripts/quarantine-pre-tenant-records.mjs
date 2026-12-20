/**
 * Quarantine pre-tenant records (spec §2.2 File 4).
 *
 * Scans `users` in the `blackfrost-hub` database for documents whose tenantId
 * differs from FROSTBYTE_AUTH_TENANT_ID (pre-tenant dev ghosts from the shared
 * root pool era).
 *
 *   --dry-run (default): prints count, UIDs, and a per-collection diff of all
 *            affected records; writes nothing.
 *   --apply: copies EVERY uid-keyed server record (user, apiKeys, subscriptions,
 *            entitlements, entitlementOverrides, admins, savedModels,
 *            hardwareProfiles, follows, desktopSessions, orgs membership) into
 *            quarantinePreTenant/{uid}, neutralizes them, disables the Firebase
 *            Auth account, then deletes the stale users/{uid} doc.
 *
 * Usage:
 *   FROSTBYTE_AUTH_TENANT_ID=<id> node scripts/quarantine-pre-tenant-records.mjs [--apply]
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const HUB_DATABASE = 'blackfrost-hub';
const TENANT_RE = /^[A-Za-z0-9_-]{4,64}$/;

/** Per-uid collections keyed by the uid itself. */
const UID_KEYED_COLLECTIONS = [
  'subscriptions',
  'entitlements',
  'entitlementOverrides',
  'admins',
  'savedModels',
  'hardwareProfiles',
  'follows',
  'desktopSessions',
];

function fail(message) {
  console.error(message);
  process.exit(2);
}

/** Pure selection logic — exported for unit tests. */
export function selectPreTenantUsers(users, tenantId) {
  return users.filter((user) => (user.tenantId || '') !== tenantId);
}

/** Pure helper — lists the collections and documented cleanup sequence. */
export function quarantineArtifacts() {
  return { uidKeyed: [...UID_KEYED_COLLECTIONS], orgs: 'memberUids', auth: 'disable' };
}

async function collectUidRecords(db, uid) {
  const records = {};
  for (const collection of UID_KEYED_COLLECTIONS) {
    const snapshot = await db.collection(collection).where('uid', '==', uid).get();
    const direct = await db.collection(collection).doc(uid).get();
    if (direct.exists && !snapshot.docs.some((doc) => doc.id === uid)) {
      records[collection] = [{ id: uid, ...direct.data() }];
    } else {
      records[collection] = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    }
  }
  const apiKeysSnapshot = await db.collection('apiKeys').where('uid', '==', uid).get();
  records.apiKeys = apiKeysSnapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  const orgsSnapshot = await db.collection('orgs').where('memberUids', 'array-contains', uid).get();
  records.orgs = orgsSnapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  const usageSnapshot = await db.collection('usage').where('uid', '==', uid).get();
  records.usage = usageSnapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  return records;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const tenantId = (process.env.FROSTBYTE_AUTH_TENANT_ID || '').trim();
  if (!TENANT_RE.test(tenantId)) fail('FROSTBYTE_AUTH_TENANT_ID must match /^[A-Za-z0-9_-]{4,64}$/.');

  const app = getApps().length > 0 ? getApps()[0] : initializeApp({ projectId: process.env.GOOGLE_CLOUD_PROJECT || 'blackfrost-ai-prod' });
  const db = getFirestore(app, HUB_DATABASE);
  const tenantAuth = getAuth(app).tenantManager().authForTenant(tenantId);

  const snapshot = await db.collection('users').get();
  const users = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  const stale = selectPreTenantUsers(users, tenantId);

  const plan = [];
  for (const user of stale) {
    const records = await collectUidRecords(db, user.id);
    plan.push({
      uid: user.id,
      counts: Object.fromEntries(Object.entries(records).map(([key, rows]) => [key, rows.length])),
      records,
    });
  }

  if (!apply) {
    console.log(JSON.stringify({
      dryRun: true,
      tenantId,
      scanned: users.length,
      preTenantCount: stale.length,
      uids: stale.map((user) => user.id),
      diff: plan.map(({ uid, counts }) => ({ uid, counts })),
    }));
    return;
  }

  const nowIso = new Date().toISOString();
  let quarantined = 0;
  for (const { uid, records } of plan) {
    const user = records.user || users.find((entry) => entry.id === uid);
    const quarantineRef = db.collection('quarantinePreTenant').doc(uid);
    const existing = await quarantineRef.get();

    await quarantineRef.set({
      uid,
      originalUser: user,
      apiKeys: (records.apiKeys || []).map((key) => ({
        keyHash: key.id, prefix: key.prefix || '', label: key.label || '', createdAt: key.createdAt || null,
      })),
      records,
      quarantinedAt: nowIso,
      reason: 'pre-tenant root-pool record',
      ...(existing.exists ? { priorQuarantine: existing.data() } : {}),
    }, { merge: false });

    // Neutralize every uid-keyed server record so a re-provisioned uid does not
    // resurrect paid tiers, overrides, admin access, or device sessions.
    for (const key of records.apiKeys || []) {
      await db.collection('apiKeys').doc(key.id).set({ revokedAt: nowIso }, { merge: true });
    }
    for (const collection of UID_KEYED_COLLECTIONS) {
      for (const row of records[collection] || []) {
        await db.collection(collection).doc(row.id).delete().catch(() => {});
      }
      // Also delete a doc keyed directly by uid if present.
      await db.collection(collection).doc(uid).delete().catch(() => {});
    }
    for (const org of records.orgs || []) {
      const memberUids = (org.memberUids || []).filter((entry) => entry !== uid);
      const roles = { ...(org.roles || {}) };
      delete roles[uid];
      await db.collection('orgs').doc(org.id).set({
        memberUids,
        roles,
        updatedAt: nowIso,
      }, { merge: true });
    }
    for (const usage of records.usage || []) {
      await db.collection('usage').doc(usage.id).delete().catch(() => {});
    }

    // Disable the Firebase Auth identity so a quarantined uid cannot sign in
    // and silently re-provision a fresh profile. Pre-tenant ghosts may live in
    // either the FrostByte tenant pool or the legacy shared root pool.
    const rootAuth = getAuth(app);
    let disabled = false;
    for (const auth of [tenantAuth, rootAuth]) {
      try {
        await auth.updateUser(uid, { disabled: true });
        await auth.revokeRefreshTokens(uid);
        disabled = true;
        break;
      } catch (error) {
        if (error?.code !== 'auth/user-not-found') {
          console.warn(`auth disable failed for ${uid}: ${error?.message || error}`);
        }
      }
    }
    if (!disabled) console.warn(`no Auth account found for ${uid} (tenant or root pool)`);

    await db.collection('users').doc(uid).delete();
    quarantined += 1;
    console.log(`quarantined ${uid} (${(records.apiKeys || []).length} keys revoked, ${Object.keys(records).length} collections recorded)`);
  }

  await db.collection('auditLog').add({
    actorUid: 'quarantine-script',
    actorEmail: '',
    action: 'tenant.quarantine_pre_tenant',
    targetType: 'system',
    targetId: 'blackfrost-hub',
    reason: `Quarantined ${quarantined} pre-tenant records for tenant ${tenantId}`,
    at: nowIso,
  });

  console.log(JSON.stringify({ ok: true, applied: true, tenantId, quarantined }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('Quarantine failed:', error.message);
    process.exit(1);
  });
}
