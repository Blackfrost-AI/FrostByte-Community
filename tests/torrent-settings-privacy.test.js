import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fb-torrent-settings-privacy-')));
const originalEnvironment = {
  FROSTBYTE_HOME: process.env.FROSTBYTE_HOME,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
};
let moduleSequence = 0;

after(() => {
  for (const [key, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

async function loadStore(home) {
  const previous = {
    FROSTBYTE_HOME: process.env.FROSTBYTE_HOME,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };
  process.env.FROSTBYTE_HOME = home;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  try {
    return await import(`../src/main/store.js?settings-privacy=${moduleSequence++}`);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function profile(name, content) {
  const home = path.join(root, name, 'config');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (content !== undefined) writeSettings(home, content);
  return home;
}

function writeSettings(home, content) {
  const file = path.join(home, 'settings.json');
  const body = Buffer.isBuffer(content) || typeof content === 'string'
    ? content : JSON.stringify(content);
  fs.writeFileSync(file, body, { mode: 0o600 });
  return file;
}

function ordinarySettings(home, extra = {}) {
  return {
    downloadDir: path.join(root, 'downloads', path.basename(path.dirname(home))),
    confirmBigPull: false,
    ...extra,
  };
}

function backups(home, reason) {
  return fs.readdirSync(home)
    .filter(name => name.startsWith(`settings.json.${reason}-`))
    .sort();
}

function settingsArtifacts(home) {
  return fs.readdirSync(home)
    .filter(name => name.startsWith('settings.json'))
    .sort()
    .map(name => ({ name, file: path.join(home, name) }));
}

function assertNoRawSecrets(home, secrets) {
  for (const { name, file } of settingsArtifacts(home)) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() && !stat.isSymbolicLink()) continue;
    const content = fs.readFileSync(file, 'utf8');
    for (const secret of secrets) {
      assert.equal(content.includes(secret), false, `${name} leaked a fixture secret`);
    }
  }
}

function assertMigration(store, secrets = []) {
  const settings = store.getSettings();
  assert.equal(settings.torrentNetworkMigrationRequired, true);
  assert.equal(settings.torrentNetworkBlockReason, 'Torrent network settings require native review before networking can resume.');
  assert.equal(settings.torrentProxy, '');
  assert.equal(settings.torrentBindInterface, '');
  assert.equal(settings.publicTrackers, false);
  assert.equal(settings.publicTrackersConsent, false);
  assert.equal(settings.extraTrackers, '');
  for (const secret of secrets) {
    assert.equal(JSON.stringify(settings).includes(secret), false);
  }
  return settings;
}

function assertRecoveryMarker(home, reason) {
  const names = backups(home, reason);
  assert.equal(names.length, 1, `expected one ${reason} recovery file`);
  const body = fs.readFileSync(path.join(home, names[0]), 'utf8');
  assert.deepEqual(JSON.parse(body), { recovery: 'uninspectable-settings-content-withheld' });
  assert.equal(body, '{"recovery":"uninspectable-settings-content-withheld"}');
}

const TRACKER = 'udp://tracker.opentrackr.org:1337/announce';
const HTTPS_TRACKER = 'http://tracker.opentrackr.org:1337/announce';

test('fresh defaults, proxy validation, legacy rejection, and native-reviewed opt-in', async () => {
  const home = profile('defaults');
  const { Store } = await loadStore(home);
  const store = new Store();
  const initial = store.getSettings();
  assert.equal(initial.torrentProxy, '');
  assert.equal(initial.torrentBindInterface, '');
  assert.equal(initial.publicTrackers, false);
  assert.equal(initial.publicTrackersConsent, false);
  assert.equal(initial.torrentNetworkMigrationRequired, false);
  assert.equal(initial.torrentNetworkBlockReason, '');
  assert.equal(initial.extraTrackers, '');

  assert.throws(() => store.setSettings({ torrentBindInterface: '' }), /unsupported/i);
  assert.throws(() => store.setSettings({ torrentBindInterface: 'utun4' }), /unsupported/i);
  assert.throws(
    () => store.setSettings({ torrentProxy: 'socks5://fixture-user:fixture-password@127.0.0.1:9050' }),
    error => error.code === 'FROSTBYTE_PROXY_CREDENTIALS',
  );
  assert.equal(store.setSettings({ torrentProxy: '127.0.0.1:9050' }).torrentProxy, 'socks5://127.0.0.1:9050');
  const remoteDns = store.setSettings({ torrentProxy: 'socks5h://localhost:9051' }).torrentProxy;
  assert.equal(new URL(remoteDns).hostname, 'localhost');
  assert.equal(new URL(remoteDns).port, '9051');

  assert.throws(() => store.setSettings({ publicTrackersConsent: true }), /consent/i);
  assert.throws(() => store.setSettings({ publicTrackers: true }), /native review/i);
  assert.throws(
    () => store.setSettings({ publicTrackers: true, publicTrackersConsent: true }, { reviewed: true }),
    /prior native-reviewed consent/i,
  );
  assert.throws(
    () => store.setSettings({ publicTrackers: false, publicTrackersConsent: true }, { reviewed: true }),
    /prior native-reviewed consent/i,
  );
  const optedIn = store.setSettings(
    { publicTrackers: true, publicTrackersConsent: false },
    { reviewed: true },
  );
  assert.equal(optedIn.publicTrackers, true);
  assert.equal(optedIn.publicTrackersConsent, true);
  assert.equal(optedIn.torrentNetworkMigrationRequired, false);
  const reloaded = new Store().getSettings();
  assert.equal(reloaded.publicTrackers, true);
  assert.equal(reloaded.publicTrackersConsent, true);
  assert.equal(reloaded.torrentNetworkMigrationRequired, false);
});

test('complete next-state consent invariant and unconditional withdrawal', async () => {
  const home = profile('consent-invariant');
  const { Store } = await loadStore(home);
  const store = new Store();
  assert.throws(() => store.setSettings({ extraTrackers: TRACKER }, { reviewed: true }), /public trackers/i);
  assert.throws(() => store.setSettings({ publicTrackers: true, extraTrackers: TRACKER }), /native review/i);

  const enabled = store.setSettings(
    { publicTrackers: true, extraTrackers: TRACKER },
    { reviewed: true },
  );
  assert.equal(enabled.publicTrackersConsent, true);
  assert.equal(enabled.extraTrackers, TRACKER);
  assert.throws(() => store.setSettings({ extraTrackers: HTTPS_TRACKER }), /native review/i);
  assert.throws(() => store.setSettings({ publicTrackersConsent: false }), /consent/i);

  // Simulate an unreviewed opt-in already present in memory: an unrelated
  // write must revalidate the complete state rather than preserve it.
  store.settings.publicTrackersConsent = false;
  assert.throws(() => store.setSettings({ bigPullGB: 72 }), /consent/i);
  store.settings.publicTrackersConsent = true;

  const withdrawn = store.setSettings({ publicTrackers: false });
  assert.equal(withdrawn.publicTrackers, false);
  assert.equal(withdrawn.publicTrackersConsent, false);
  assert.equal(withdrawn.extraTrackers, '');
  assert.doesNotThrow(() => store.setSettings({ publicTrackers: false }));
});

test('parseable legacy and unsafe network states migrate closed without losing unrelated settings', async t => {
  const cases = [
    {
      name: 'credentialed-proxy',
      extra: { torrentProxy: 'socks5://fixture-user:fixture-password@127.0.0.1:9050' },
      secrets: ['fixture-user', 'fixture-password', 'socks5://fixture-user:fixture-password@127.0.0.1:9050'],
    },
    {
      name: 'invalid-proxy',
      extra: { torrentProxy: 'http://fixture-invalid-proxy:8080' },
      secrets: ['fixture-invalid-proxy', 'http://fixture-invalid-proxy:8080'],
    },
    {
      name: 'legacy-interface',
      extra: { torrentBindInterface: 'fixture-interface-secret' },
      secrets: ['fixture-interface-secret'],
    },
    {
      name: 'legacy-public-opt-in',
      extra: { publicTrackers: true, publicTrackersConsent: false },
      secrets: [],
    },
    {
      name: 'legacy-extra-trackers',
      extra: { extraTrackers: TRACKER, publicTrackersConsent: false },
      secrets: [TRACKER],
    },
    {
      name: 'extra-trackers-without-public-trackers',
      extra: { extraTrackers: TRACKER, publicTrackers: false, publicTrackersConsent: true },
      secrets: [TRACKER],
    },
    {
      name: 'whitespace-only-legacy-extra-trackers',
      extra: { extraTrackers: '   ', publicTrackersConsent: false },
      secrets: [],
    },
    {
      name: 'invalid-consent-control-type',
      extra: { publicTrackersConsent: 'true' },
      secrets: [],
    },
  ];

  for (const fixture of cases) {
    await t.test(fixture.name, async () => {
      const home = profile(fixture.name);
      writeSettings(home, ordinarySettings(home, fixture.extra));
      const { Store } = await loadStore(home);
      const store = new Store();
      const settings = assertMigration(store, fixture.secrets);
      assert.equal(settings.confirmBigPull, false, 'unrelated valid settings survive migration');
      assert.equal(backups(home, 'invalid').length, 1);
      assertNoRawSecrets(home, fixture.secrets);
      const persisted = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
      assert.equal(persisted.torrentNetworkMigrationRequired, true);
      assertNoRawSecrets(home, fixture.secrets);
    });
  }
});

test('corrupt JSON persists a one-shot migration gate and main-controlled clearing', async () => {
  const home = profile('corrupt-json');
  const secrets = ['fixture-corrupt-user', 'fixture-corrupt-password'];
  writeSettings(home, '{"torrentProxy":"socks5://fixture-corrupt-user:fixture-corrupt-password@127.0.0.1:9050","downloadDir":');
  const { Store } = await loadStore(home);
  const store = new Store();
  assertMigration(store, secrets);
  assertRecoveryMarker(home, 'corrupt');
  assertNoRawSecrets(home, secrets);

  const count = backups(home, 'corrupt').length;
  assertMigration(new Store(), secrets);
  assert.equal(backups(home, 'corrupt').length, count, 'recovery is one-shot');
  assert.doesNotThrow(() => store.setSettings({ bigPullGB: 61 }));
  assert.throws(
    () => store.setSettings({ torrentNetworkMigrationRequired: false, torrentNetworkBlockReason: '' }),
    /native review/i,
  );
  assert.throws(() => store.setSettings({ torrentNetworkBlockReason: '' }), /native review/i);
  const stagedProxy = store.setSettings({ torrentProxy: '127.0.0.1:9050' });
  assert.equal(stagedProxy.torrentNetworkMigrationRequired, true);
  assert.equal(stagedProxy.torrentProxy, 'socks5://127.0.0.1:9050');
  const stagedOptIn = store.setSettings(
    { publicTrackers: true, publicTrackersConsent: false },
    { reviewed: true },
  );
  assert.equal(stagedOptIn.torrentNetworkMigrationRequired, true);
  assert.equal(stagedOptIn.publicTrackers, true);
  assert.equal(stagedOptIn.publicTrackersConsent, true);
  const cleared = store.setSettings(
    { torrentNetworkMigrationRequired: false, torrentNetworkBlockReason: '' },
    { reviewed: true },
  );
  assert.equal(cleared.torrentNetworkMigrationRequired, false);
  assert.equal(cleared.torrentNetworkBlockReason, '');
  assert.equal(cleared.torrentProxy, 'socks5://127.0.0.1:9050');
  assert.equal(cleared.publicTrackers, true);
  assert.equal(cleared.publicTrackersConsent, true);
  assertNoRawSecrets(home, secrets);
});

test('invalid backup recursively redacts escaped, nested, array, and case-variant keys', async () => {
  const home = profile('recursive-redaction');
  const secrets = [
    'fixture-escaped-user', 'fixture-escaped-password', 'fixture-authorization',
    'fixture-api-token', 'fixture-client-secret', 'fixture-proto-token',
    'fixture-interface-secret', TRACKER,
  ];
  const raw = String.raw`{
    "downloadDir": 42,
    "confirmBigPull": false,
    "torrent\u0050roxy": "socks5://fixture-escaped-user:fixture-escaped-password@127.0.0.1:9050",
    "torrentBindInterface": "fixture-interface-secret",
    "extraTrackers": "udp://tracker.opentrackr.org:1337/announce",
    "PUBLICTRACKERS": true,
    "publicTrackersConsent": true,
    "nested": {
      "Authorization": "Bearer fixture-authorization",
      "array": [
        { "apiToken": "fixture-api-token", "ordinary": "keep" },
        [{ "clientSecret": "fixture-client-secret" }]
      ]
    },
    "__proto__": { "polluted": "yes", "token": "fixture-proto-token" },
    "unrelated": { "safe": "preserved" }
  }`;
  writeSettings(home, raw);
  const { Store } = await loadStore(home);
  const store = new Store();
  assertMigration(store, secrets);
  assert.equal(store.getSettings().confirmBigPull, false);
  assert.equal(backups(home, 'invalid').length, 1);
  const backup = JSON.parse(fs.readFileSync(path.join(home, backups(home, 'invalid')[0]), 'utf8'));
  assert.equal(backup.downloadDir, 42);
  assert.equal(backup.confirmBigPull, false);
  assert.equal(backup.torrentProxy, '[REDACTED]');
  assert.equal(backup.torrentBindInterface, '[REDACTED]');
  assert.equal(backup.extraTrackers, '[REDACTED]');
  assert.equal(backup.PUBLICTRACKERS, '[REDACTED]');
  assert.equal(backup.publicTrackersConsent, '[REDACTED]');
  assert.equal(backup.nested.Authorization, '[REDACTED]');
  assert.equal(backup.nested.array[0].apiToken, '[REDACTED]');
  assert.equal(backup.nested.array[0].ordinary, 'keep');
  assert.equal(backup.nested.array[1][0].clientSecret, '[REDACTED]');
  assert.equal(backup.__proto__.token, '[REDACTED]');
  assert.equal(backup.__proto__.polluted, 'yes');
  assert.equal(backup.unrelated.safe, 'preserved');
  assert.equal({}.polluted, undefined);
  assertNoRawSecrets(home, secrets);
});

test('an unrelated invalid value is sanitized without inventing a torrent migration trigger', async () => {
  const home = profile('unrelated-invalid');
  const secret = 'fixture-unrelated-invalid-token';
  writeSettings(home, {
    downloadDir: 42,
    confirmBigPull: false,
    nested: { token: secret, ordinary: 'preserved' },
  });
  const { Store } = await loadStore(home);
  const store = new Store();
  const settings = store.getSettings();
  assert.equal(settings.torrentNetworkMigrationRequired, false);
  assert.equal(settings.torrentNetworkBlockReason, '');
  assert.equal(settings.confirmBigPull, false);
  assert.equal(settings.downloadDir, path.join(root, 'FrostByte'));
  const backup = JSON.parse(fs.readFileSync(path.join(home, backups(home, 'invalid')[0]), 'utf8'));
  assert.equal(backup.downloadDir, 42);
  assert.equal(backup.nested.token, '[REDACTED]');
  assert.equal(backup.nested.ordinary, 'preserved');
  assertNoRawSecrets(home, [secret]);
});

test('oversized settings produce a marker without descriptor body reads', async () => {
  const home = profile('oversized');
  const secret = 'fixture-oversized-password';
  const body = Buffer.alloc(1024 * 1024 + 1, 0x20);
  body.write(`{"password":"${secret}"}`, 0, 'utf8');
  const file = writeSettings(home, body);
  const { Store } = await loadStore(home);
  const readSync = fs.readSync;
  let reads = 0;
  fs.readSync = function (...args) { reads++; return readSync.apply(this, args); };
  let store;
  try { store = new Store(); } finally { fs.readSync = readSync; }
  assertMigration(store, [secret]);
  assert.equal(reads, 0, 'oversized original and staging bodies are never read');
  assertRecoveryMarker(home, 'corrupt');
  assertNoRawSecrets(home, [secret]);
  assert.equal(fs.statSync(file).size < body.length, true);
});

test('unsafe symlink quarantine never copies or modifies its credentialed target', { skip: process.platform === 'win32' }, async () => {
  const home = profile('unsafe-symlink');
  const secret = 'fixture-symlink-password';
  const target = path.join(root, 'unsafe-symlink', 'outside.json');
  const raw = JSON.stringify({ password: secret, nested: { token: 'fixture-symlink-token' }, ordinary: 'target-unchanged' });
  fs.writeFileSync(target, raw, { mode: 0o600 });
  const file = path.join(home, 'settings.json');
  fs.symlinkSync(target, file);
  const { Store } = await loadStore(home);
  const store = new Store();
  assertMigration(store, [secret, 'fixture-symlink-token']);
  assertRecoveryMarker(home, 'unsafe');
  assert.equal(fs.readFileSync(target, 'utf8'), raw);
  assertNoRawSecrets(home, [secret, 'fixture-symlink-token']);
});

test('unsafe hard-link quarantine sanitizes parseable content and preserves the other link', async () => {
  const home = profile('unsafe-hardlink');
  const secrets = ['fixture-hardlink-password', 'fixture-hardlink-token'];
  const target = path.join(root, 'unsafe-hardlink', 'outside.json');
  const rawObject = ordinarySettings(home, {
    password: secrets[0],
    nested: { authToken: secrets[1], ordinary: 'preserved' },
  });
  const raw = JSON.stringify(rawObject);
  fs.writeFileSync(target, raw, { mode: 0o600 });
  fs.linkSync(target, path.join(home, 'settings.json'));
  const { Store } = await loadStore(home);
  const store = new Store();
  const settings = assertMigration(store, secrets);
  assert.equal(settings.confirmBigPull, false);
  assert.equal(backups(home, 'unsafe').length, 1);
  const backup = JSON.parse(fs.readFileSync(path.join(home, backups(home, 'unsafe')[0]), 'utf8'));
  assert.equal(backup.password, '[REDACTED]');
  assert.equal(backup.nested.authToken, '[REDACTED]');
  assert.equal(backup.nested.ordinary, 'preserved');
  assert.equal(backup.confirmBigPull, false);
  assert.equal(fs.readFileSync(target, 'utf8'), raw);
  assertNoRawSecrets(home, secrets);
});

test('uninspectable read failures produce a fixed marker and migration gate', async () => {
  const home = profile('unreadable');
  const secrets = ['fixture-unreadable-user', 'fixture-unreadable-password'];
  const file = writeSettings(home, ordinarySettings(home, {
    torrentProxy: `socks5://${secrets[0]}:${secrets[1]}@127.0.0.1:9050`,
  }));
  const { Store } = await loadStore(home);
  const openSync = fs.openSync;
  fs.openSync = function (target, ...args) {
    if (target === file || (typeof target === 'string' && path.basename(target).startsWith('.frostbyte-recovery-'))) {
      const error = new Error('fixture unreadable settings');
      error.code = 'EACCES';
      throw error;
    }
    return openSync.call(this, target, ...args);
  };
  let store;
  try { store = new Store(); } finally { fs.openSync = openSync; }
  assertMigration(store, secrets);
  assertRecoveryMarker(home, 'unreadable');
  assertNoRawSecrets(home, secrets);
});

test('invalid UTF-8 receives the same non-sensitive recovery marker', async () => {
  const home = profile('invalid-utf8');
  const secret = 'fixture-invalid-utf8-password';
  const body = Buffer.concat([
    Buffer.from(`{"password":"${secret}","broken":"`),
    Buffer.from([0xff, 0xfe]),
    Buffer.from('"}'),
  ]);
  writeSettings(home, body);
  const { Store } = await loadStore(home);
  const store = new Store();
  assertMigration(store, [secret]);
  assertRecoveryMarker(home, 'corrupt');
  assertNoRawSecrets(home, [secret]);
});

test('failed safe replacement throws, leaves no raw settings artifact, and blocks the next launch', async () => {
  const home = profile('interrupted-recovery');
  const secrets = ['fixture-interrupted-user', 'fixture-interrupted-password'];
  const file = writeSettings(home, ordinarySettings(home, {
    downloadDir: 42,
    torrentProxy: `socks5://${secrets[0]}:${secrets[1]}@127.0.0.1:9050`,
  }));
  const { Store } = await loadStore(home);
  const linkSync = fs.linkSync;
  fs.linkSync = function (source, target) {
    if (target === file) {
      const error = new Error('fixture replacement failure');
      error.code = 'EIO';
      throw error;
    }
    return linkSync.call(this, source, target);
  };
  let failure;
  try { new Store(); } catch (error) { failure = error; } finally { fs.linkSync = linkSync; }
  assert.equal(failure?.code, 'EIO');
  assert.equal(fs.existsSync(file), false);
  const staging = fs.readdirSync(home).filter(name => name.startsWith('.frostbyte-recovery-'));
  assert.equal(staging.length, 1, 'raw original remains recoverable outside settings.json.*');
  assert.equal(backups(home, 'invalid').length, 1);
  assertNoRawSecrets(home, secrets);
  assert.throws(() => new Store(), error => error.code === 'FROSTBYTE_SETTINGS_RECOVERY_PENDING');
});

test('failure before staging throws instead of loading direct defaults', async () => {
  const home = profile('staging-failure');
  const secret = 'fixture-staging-failure-password';
  const file = writeSettings(home, { password: secret, downloadDir: 42 });
  const original = fs.readFileSync(file, 'utf8');
  const { Store } = await loadStore(home);
  const renameSync = fs.renameSync;
  fs.renameSync = function (source, target) {
    if (source === file && typeof target === 'string' && path.basename(target).startsWith('.frostbyte-recovery-')) {
      const error = new Error('fixture staging failure');
      error.code = 'EIO';
      throw error;
    }
    return renameSync.call(this, source, target);
  };
  try {
    assert.throws(() => new Store(), /fixture staging failure/);
  } finally { fs.renameSync = renameSync; }
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(backups(home, 'invalid').length, 0);
});

test('a malformed root array receives a marker instead of copying credentialed strings', async () => {
  const home = profile('root-array');
  const secrets = ['fixture-array-user', 'fixture-array-password', 'fixture-array-token'];
  writeSettings(home, JSON.stringify([
    `socks5://${secrets[0]}:${secrets[1]}@127.0.0.1:9050`,
    { nested: { token: secrets[2] } },
  ]));
  const { Store } = await loadStore(home);
  const store = new Store();
  assertMigration(store, secrets);
  assertRecoveryMarker(home, 'corrupt');
  assertNoRawSecrets(home, secrets);
});

test('a reviewed patch can atomically clear the migration gate and opt in', async () => {
  const home = profile('atomic-reviewed-clear');
  writeSettings(home, ordinarySettings(home, { publicTrackers: true, publicTrackersConsent: false }));
  const { Store } = await loadStore(home);
  const store = new Store();
  assertMigration(store);
  assert.throws(() => store.setSettings({
    torrentNetworkMigrationRequired: false,
    torrentNetworkBlockReason: '',
    publicTrackers: true,
    publicTrackersConsent: false,
  }), /native review/i);
  const next = store.setSettings({
    torrentNetworkMigrationRequired: false,
    torrentNetworkBlockReason: '',
    publicTrackers: true,
    publicTrackersConsent: false,
  }, { reviewed: true });
  assert.equal(next.torrentNetworkMigrationRequired, false);
  assert.equal(next.torrentNetworkBlockReason, '');
  assert.equal(next.publicTrackers, true);
  assert.equal(next.publicTrackersConsent, true);
  const reloaded = new Store().getSettings();
  assert.equal(reloaded.publicTrackers, true);
  assert.equal(reloaded.publicTrackersConsent, true);
  assert.equal(reloaded.torrentNetworkMigrationRequired, false);
});

test('stale instances cannot resurrect withdrawn announces or erase a newer migration gate', async () => {
  const withdrawalHome = profile('stale-withdrawal');
  const { Store } = await loadStore(withdrawalHome);
  const writer = new Store();
  writer.setSettings({ publicTrackers: true, extraTrackers: TRACKER }, { reviewed: true });
  const staleEnabled = new Store();
  writer.setSettings({ publicTrackers: false });
  assert.throws(
    () => staleEnabled.setSettings({ bigPullGB: 70 }),
    error => error.code === 'FROSTBYTE_SETTINGS_CHANGED',
  );
  const persisted = JSON.parse(fs.readFileSync(path.join(withdrawalHome, 'settings.json'), 'utf8'));
  assert.equal(persisted.publicTrackers, false);
  assert.equal(persisted.publicTrackersConsent, false);
  assert.equal(persisted.extraTrackers, '');
  assert.equal(persisted.bigPullGB, 50);
  assert.doesNotThrow(() => staleEnabled.setSettings({ publicTrackers: false }),
    'withdrawal remains allowed even from a stale instance');

  const gateHome = profile('stale-gate');
  const gateModule = await loadStore(gateHome);
  const staleDefaults = new gateModule.Store();
  writeSettings(gateHome, '{"password":"fixture-stale-gate-password","broken":');
  const recovered = new gateModule.Store();
  assertMigration(recovered, ['fixture-stale-gate-password']);
  assert.throws(
    () => staleDefaults.setSettings({ bigPullGB: 71 }),
    error => error.code === 'FROSTBYTE_SETTINGS_CHANGED',
  );
  assertMigration(new gateModule.Store(), ['fixture-stale-gate-password']);
  assertNoRawSecrets(gateHome, ['fixture-stale-gate-password']);
});

test('a persistent staged read failure still produces the fixed marker', async () => {
  const home = profile('staged-read-failure');
  const secrets = ['fixture-staged-read-user', 'fixture-staged-read-password'];
  const file = writeSettings(home, ordinarySettings(home, {
    torrentProxy: `socks5://${secrets[0]}:${secrets[1]}@127.0.0.1:9050`,
  }));
  const { Store } = await loadStore(home);
  const openSync = fs.openSync;
  const readSync = fs.readSync;
  let stagedFd;
  fs.openSync = function (target, ...args) {
    if (target === file) {
      const error = new Error('fixture initial read failure');
      error.code = 'EACCES';
      throw error;
    }
    const fd = openSync.call(this, target, ...args);
    if (typeof target === 'string' && path.basename(target).startsWith('.frostbyte-recovery-')) stagedFd = fd;
    return fd;
  };
  fs.readSync = function (fd, ...args) {
    if (fd === stagedFd) {
      const error = new Error('fixture persistent staged read failure');
      error.code = 'EIO';
      throw error;
    }
    return readSync.call(this, fd, ...args);
  };
  let store;
  try { store = new Store(); } finally { fs.openSync = openSync; fs.readSync = readSync; }
  assertMigration(store, secrets);
  assertRecoveryMarker(home, 'unreadable');
  assertNoRawSecrets(home, secrets);
});

test('directory sync failure retains pending recovery instead of deleting the original', async () => {
  const home = profile('directory-sync-failure');
  const secrets = ['fixture-directory-sync-user', 'fixture-directory-sync-password'];
  const file = writeSettings(home, ordinarySettings(home, {
    downloadDir: 42,
    torrentProxy: `socks5://${secrets[0]}:${secrets[1]}@127.0.0.1:9050`,
  }));
  const { Store } = await loadStore(home);
  const openSync = fs.openSync;
  const fsyncSync = fs.fsyncSync;
  let directoryFd;
  fs.openSync = function (target, ...args) {
    const fd = openSync.call(this, target, ...args);
    if (target === home) directoryFd = fd;
    return fd;
  };
  fs.fsyncSync = function (fd) {
    if (fd === directoryFd) {
      const error = new Error('fixture directory sync failure');
      error.code = 'EIO';
      throw error;
    }
    return fsyncSync.call(this, fd);
  };
  let failure;
  try { new Store(); } catch (error) { failure = error; } finally { fs.openSync = openSync; fs.fsyncSync = fsyncSync; }
  assert.equal(failure?.code, 'EIO');
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readdirSync(home).filter(name => name.startsWith('.frostbyte-recovery-')).length, 1);
  assert.throws(() => new Store(), error => error.code === 'FROSTBYTE_SETTINGS_RECOVERY_PENDING');
  assertMigration({
    getSettings: () => JSON.parse(fs.readFileSync(file, 'utf8')),
  }, secrets);
  assertNoRawSecrets(home, secrets);
});

test('initial settings publication never overwrites a racing creator', async () => {
  const home = profile('initial-publication-race');
  const file = path.join(home, 'settings.json');
  const { Store } = await loadStore(home);
  const linkSync = fs.linkSync;
  let injected = false;
  fs.linkSync = function (source, target) {
    if (target === file && !injected) {
      injected = true;
      writeSettings(home, ordinarySettings(home, { confirmBigPull: false }));
    }
    return linkSync.call(this, source, target);
  };
  let store;
  try { store = new Store(); } finally { fs.linkSync = linkSync; }
  assert.equal(injected, true);
  assert.equal(store.getSettings().confirmBigPull, false);
  assert.equal(store.getSettings().torrentNetworkMigrationRequired, false);
});

test('recovery can publish safely on filesystems without hardlinks', async () => {
  const home = profile('no-hardlink-recovery');
  const secrets = ['fixture-no-hardlink-user', 'fixture-no-hardlink-password'];
  const file = writeSettings(home, '{"torrentProxy":"socks5://fixture-no-hardlink-user:fixture-no-hardlink-password@127.0.0.1:9050","broken":');
  const { Store } = await loadStore(home);
  const linkSync = fs.linkSync;
  fs.linkSync = function (source, target) {
    if (target === file) {
      const error = new Error('fixture hardlinks unavailable');
      error.code = 'EPERM';
      throw error;
    }
    return linkSync.call(this, source, target);
  };
  let store;
  try { store = new Store(); } finally { fs.linkSync = linkSync; }
  assertMigration(store, secrets);
  assertRecoveryMarker(home, 'corrupt');
  assertNoRawSecrets(home, secrets);
});

test('the interprocess transaction excludes a writer paused during validation and publication', async () => {
  const home = profile('transaction-interleaving');
  const { Store } = await loadStore(home);
  const store = new Store();
  const writeFileSync = fs.writeFileSync;
  let probed = false;
  fs.writeFileSync = function (target, body, ...args) {
    if (!probed && typeof target === 'number' && typeof body === 'string' && body.includes('"bigPullGB": 88')) {
      probed = true;
      assert.throws(() => new Store(), error => error.code === 'FROSTBYTE_SETTINGS_TRANSACTION_PENDING');
      assert.throws(
        () => store.setSettings({ bigPullGB: 89 }),
        error => error.code === 'FROSTBYTE_SETTINGS_TRANSACTION_PENDING',
      );
    }
    return writeFileSync.call(this, target, body, ...args);
  };
  try { store.setSettings({ bigPullGB: 88 }); } finally { fs.writeFileSync = writeFileSync; }
  assert.equal(probed, true);
  assert.equal(fs.existsSync(path.join(home, '.frostbyte-settings-transaction')), false);
  assert.equal(new Store().getSettings().bigPullGB, 88);
});
