import { filterAnnounceList, normalizeSocks5Proxy } from './torrent-network.js';

export const NETWORK_MIGRATION_BLOCKED = 'FROSTBYTE_NETWORK_MIGRATION_REQUIRED';
export const NETWORK_RESTART_REQUIRED = 'FROSTBYTE_NETWORK_RESTART_REQUIRED';

export function networkError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function migrationRequired(settings) {
  return settings?.torrentNetworkMigrationRequired === true;
}

export function activeProxy(engine) {
  const status = engine?.networkStatus;
  if (status?.mode !== 'socks5' || !status.proxyHost || !status.proxyPort) return '';
  const host = status.proxyHost.includes(':') ? `[${status.proxyHost}]` : status.proxyHost;
  return normalizeSocks5Proxy(`socks5://${host}:${status.proxyPort}`);
}

export function savedProxy(settings) {
  return settings?.torrentProxy ? normalizeSocks5Proxy(settings.torrentProxy) : '';
}

export function restartRequired(engine, settings, pending = false) {
  if (pending) return true;
  // With no engine there is no active policy to preserve. A configured proxy
  // must not silently become direct merely because construction has not run.
  if (!engine) return savedProxy(settings) !== '';
  return activeProxy(engine) !== savedProxy(settings);
}

export function assertNetworkActionAllowed({ engine, settings, channel, args = [], starting, restartPending = false }) {
  // One validated operation decision drives both gates. Static channel names
  // never override the payload: only a proven non-starting operation is exempt.
  const networkStarting = starting ?? isNetworkStartChannel(channel, args);
  if (migrationRequired(settings) && networkStarting) {
    throw networkError(NETWORK_MIGRATION_BLOCKED,
      'Torrent network settings require native review before networking can resume. Review the migration notice in Settings; no transfers were started.');
  }
  if ((restartPending || restartRequired(engine, settings)) && networkStarting) {
    throw networkError(NETWORK_RESTART_REQUIRED,
      'The torrent privacy setting changed. Restart FrostByte before starting new network activity; existing transfers retain their previous reviewed policy.');
  }
}

/* ------------------------------------------------------ background work gate */

let activityPolicy = () => ({ migration: false, restart: false });
let transitionEpoch = 0;
let lastTransition = null;
let transitionObservationDirty = true;
let transitionPublishing = false;
const transitionPublicationQueue = [];
const transitionListeners = new Set();

export function setNetworkActivityPolicy(provider) {
  const nextPolicy = typeof provider === 'function' ? provider : () => ({ migration: false, restart: false });
  // A new closure can observe different engine/settings state even when its
  // current boolean result is unchanged. Invalidate the observation, but keep
  // the epoch and subscribers intact; publication remains an explicit action.
  if (activityPolicy !== nextPolicy) transitionObservationDirty = true;
  activityPolicy = nextPolicy;
}
function activityState() {
  try {
    const state = activityPolicy() || {};
    return { migration: state.migration === true, restart: state.restart === true };
  } catch {
    // A settings/recovery failure must not turn into direct networking.
    return { migration: true, restart: false };
  }
}
export function networkWorkBlocked() {
  const state = activityState();
  return state.migration || state.restart;
}
export function assertNetworkWorkAllowed() {
  const state = activityState();
  if (state.migration) {
    throw networkError(NETWORK_MIGRATION_BLOCKED,
      'Torrent network settings require native review before networking can resume. No background transfer was started.');
  }
  if (state.restart) {
    throw networkError(NETWORK_RESTART_REQUIRED,
      'The torrent privacy setting changed. Restart FrostByte before starting new network activity.');
  }
}

/** Subscribe to explicit policy observations, not to provider closure changes.
 * Every call has an independent registration, even for the same callback. */
export function subscribeNetworkWorkTransitions(listener) {
  if (typeof listener !== 'function') throw new TypeError('A transition listener must be a function.');
  const subscription = { listener };
  transitionListeners.add(subscription);
  return () => { transitionListeners.delete(subscription); };
}

/**
 * Publish the current fail-closed observation. An observation change is the
 * first publication, a blocked-state change, or a provider replacement that
 * dirties the last observation. Repeated unchanged observations are idempotent.
 *
 * Reentrant publications allocate their epoch immediately and are delivered
 * FIFO after the current notification, so every listener observes increasing
 * epochs. A reentrant call returns its allocated transition; the outermost call
 * returns its own transition after draining the queue. Listener failures are
 * isolated and unsubscribing during delivery prevents later calls in that turn.
 */
export function publishNetworkWorkTransition() {
  const state = activityState();
  const blocked = state.migration || state.restart;
  if (lastTransition && !transitionObservationDirty && lastTransition.blocked === blocked) {
    return lastTransition;
  }
  const transition = Object.freeze({ blocked, epoch: ++transitionEpoch });
  lastTransition = transition;
  transitionObservationDirty = false;
  if (transitionPublishing) {
    transitionPublicationQueue.push(transition);
    return transition;
  }

  transitionPublishing = true;
  try {
    let current = transition;
    while (current) {
      for (const subscription of [...transitionListeners]) {
        if (!transitionListeners.has(subscription)) continue;
        try { subscription.listener(current); } catch { /* isolate consumer failures */ }
      }
      current = transitionPublicationQueue.shift();
    }
  } finally {
    transitionPublishing = false;
  }
  return transition;
}

/** Build the only authorized announce list for every torrent entry path.
 * extraTrackers is consent-gated too: it is not a bypass around publicTrackers. */
export function authorizedAnnounce(settings, parseExtraTrackers, publicTrackers, proxy = '') {
  if (settings?.publicTrackers !== true || settings?.publicTrackersConsent !== true) return [];
  const list = [
    ...parseExtraTrackers(settings.extraTrackers || ''),
    ...publicTrackers,
  ];
  return filterAnnounceList([...new Set(list)], { anonymous: Boolean(proxy) });
}

const trackerDestructions = new WeakMap();
const retireTracker = () => {};
const TRACKER_RETIREMENT_METHODS = [
  'announce', '_announce', 'start', 'stop', 'complete', 'update', 'scrape',
  'setInterval', '_request', '_openSocket', '_startReconnectTimer', '_send', 'emit',
];

/** Share each destroy initiation so reentrant rebuilds cannot call a tracker
 * client's destroy twice (its second call does not invoke the callback). */
function destroyRetiredTracker(tracker, errors) {
  const existing = trackerDestructions.get(tracker);
  if (existing) return existing;
  if (tracker.destroyed) return null;
  let resolve;
  let reject;
  const destruction = new Promise((res, rej) => { resolve = res; reject = rej; });
  trackerDestructions.set(tracker, destruction);
  destruction.catch(() => {});
  let settled = false;
  const done = error => {
    if (settled) return;
    settled = true;
    if (error) {
      errors.push(error);
      reject(error);
    } else resolve();
  };
  try { tracker.destroy(done); } catch (error) { done(error); }
  return destruction;
}

/** Synchronously cancel every current and retained tracker request before any
 * destroy callback can run. torrent.js retains detached parents in its own
 * module-local symbol; exact own-symbol matching lets this policy boundary
 * include them without changing that module. The returned destruction is the
 * one already initiated for previous, never a second destroy call. */
export function retireDiscoveryTrackers(torrent, previous) {
  const errors = [];
  const attempt = operation => {
    try { operation(); } catch (error) { errors.push(error); }
  };
  const queue = [previous];
  if (torrent && (typeof torrent === 'object' || typeof torrent === 'function')) {
    attempt(() => {
      for (const symbol of Object.getOwnPropertySymbols(torrent)) {
        if (symbol.description !== 'frostbyte.discoveryTrackers') continue;
        const retained = torrent[symbol];
        if (retained instanceof Set) queue.push(...retained);
      }
    });
  }
  const trackers = new Set();
  for (let index = 0; index < queue.length; index++) {
    const tracker = queue[index];
    if (!tracker || (typeof tracker !== 'object' && typeof tracker !== 'function') || trackers.has(tracker)) continue;
    trackers.add(tracker);
    attempt(() => { queue.push(...(tracker._trackers || [])); });
  }

  // Neutralize the whole graph before running any cleanup: cleanup may invoke
  // maybeDestroyCleanup synchronously and reenter tracker/discovery callbacks.
  for (const tracker of trackers) {
    for (const method of TRACKER_RETIREMENT_METHODS) {
      attempt(() => { tracker[method] = retireTracker; });
    }
    attempt(() => clearInterval(tracker.interval));
    attempt(() => clearTimeout(tracker.reconnectTimer));
  }
  const cleanups = [];
  for (const tracker of trackers) {
    attempt(() => {
      if (Array.isArray(tracker.cleanupFns)) cleanups.push(...tracker.cleanupFns.splice(0));
    });
  }
  for (const cleanup of cleanups) attempt(cleanup);

  let destruction = null;
  for (const tracker of trackers) {
    const current = destroyRetiredTracker(tracker, errors);
    if (tracker === previous) destruction = current;
  }
  return { destruction, error: errors[0] || null };
}

/** Destroy the old tracker immediately, then replace it if the new policy has
 * announces. bittorrent-tracker.stop() emits a real event=stopped request, so
 * withdrawal must use destroy(), which clears the interval without announcing.
 * A generation check prevents an older asynchronous destroy from installing a
 * stale tracker after a newer settings transaction. */
export async function rebuildDiscoveryAnnounce(torrent, announce, { teardownOnly = false } = {}) {
  const discovery = torrent?.discovery;
  const list = Array.isArray(announce) ? [...new Set(announce)] : [];
  if (torrent) torrent.announce = list;
  if (!discovery || typeof discovery._createTracker !== 'function') return;

  const generation = (discovery.__frostbyteTrackerGeneration || 0) + 1;
  discovery.__frostbyteTrackerGeneration = generation;
  discovery._announce = list;
  const previous = discovery.tracker;
  discovery.tracker = null;
  const retirement = retireDiscoveryTrackers(torrent, previous);
  if (retirement.destruction) {
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => done(networkError(NETWORK_RESTART_REQUIRED,
        'The previous tracker did not stop cleanly. Restart FrostByte before changing tracker announcements.')), 1000);
      timer.unref?.();
      retirement.destruction.then(() => done(), done);
    });
  }
  if (retirement.error) throw retirement.error;
  if (discovery.destroyed || discovery.__frostbyteTrackerGeneration !== generation) return;
  discovery._announce = list;
  // Empty withdrawal and gated subset withdrawal are teardown-only. Creating a
  // replacement calls tracker.start(), which would announce the remaining list.
  // Recheck at the construction boundary: the gate may flip while destroy waits.
  if (!teardownOnly && list.length && !networkWorkBlocked()) {
    discovery.tracker = discovery._createTracker();
  }
}

export async function rebuildEngineTrackers(engine, announce, options = {}) {
  if (!engine?.client) return;
  await Promise.all((engine.client.torrents || []).map(torrent => rebuildDiscoveryAnnounce(torrent, announce, options)));
}

/** Pure settings transition plan shared by the live applier and regression tests.
 * A gate permits only strict tracker withdrawal and false-only service teardown;
 * every enable, new announce, queue drain, or replacement start remains deferred. */
export function planSettingsNetworkTransition(prev, next, {
  engine, restartPending = false, parseExtraTrackers = () => [], publicTrackers = [],
} = {}) {
  const trackersChanged = prev?.extraTrackers !== next?.extraTrackers
    || prev?.publicTrackers !== next?.publicTrackers || prev?.publicTrackersConsent !== next?.publicTrackersConsent;
  const proxyChanged = prev?.torrentProxy !== next?.torrentProxy;
  // No engine by itself is not a privacy transition: ordinary local settings
  // must still apply before runtime startup. A configured proxy with no active
  // engine is fail-closed through restartRequired(), and an explicit pending
  // restart remains a gate even when the saved values match the old engine.
  const gateActive = migrationRequired(next) || restartPending
    || restartRequired(engine, next, restartPending);
  const before = authorizedAnnounce(prev, parseExtraTrackers, publicTrackers, activeProxy(engine));
  const after = authorizedAnnounce(next, parseExtraTrackers, publicTrackers, activeProxy(engine));
  const withdrawalOnly = trackersChanged && after.length < before.length
    && after.every(tracker => before.includes(tracker));
  return {
    gateActive, trackersChanged, proxyChanged, before, after, withdrawalOnly,
    trackerTeardownOnly: gateActive && withdrawalOnly,
    disableListening: prev?.modelShareListen === true && next?.modelShareListen !== true,
    disableAnnouncing: prev?.modelShareAnnounce === true && next?.modelShareAnnounce !== true,
    disableUpnp: prev?.upnpEnabled === true && next?.upnpEnabled !== true,
  };
}

/* Channels proven to be local UI, settings, file, or cryptographic operations.
 * Everything not explicitly listed here or in NETWORK_STOP_CHANNELS starts (or
 * may start) network activity and is blocked while a gate is active. */
export const MIGRATION_SAFE_CHANNELS = new Set([
  'app:state', 'app:sources', 'privacy:status', 'privacy:documents', 'privacy:accept', 'privacy:quit',
  'privacy:preview', 'privacy:diagnostics', 'settings:set', 'confirmations:reset', 'clipboard:write',
  'feedback:prepare', 'feedback:discard', 'hub:logout',
  'dialog:pickFolder', 'dialog:pickSaveDir', 'dialog:pickTorrentFile', 'dialog:pickModelFolder',
  'dialog:pickCompletedDir', 'dialog:registerDroppedTorrent',
  'governance:audit-export', 'governance:audit-verify', 'governance:set-policy',
  'publisher:acknowledge-backup', 'publisher:clear', 'publisher:close-reveal', 'publisher:create',
  'publisher:export-mnemonic', 'publisher:import', 'publisher:lock', 'publisher:unlock',
  'model:benchmark:cancel',
  'runner:unlink',
  'seedbox:prepare', 'attestation:import', 'rates:turtle', 'preservation:configure',
  'publishing:disconnect', 'publishing:cancel', 'publishing:export', 'publishing:import',
  'item:hide', 'item:restore', 'devices:forget-local', 'devices:select', 'devices:configure', 'library:reveal',
  'hf:reveal', 'torrent:cancel-inspect', 'app:source-ack',
  'runtime:conversations', 'runtime:new', 'runtime:history',
  'links:preview', 'links:export', 'links:import', 'mesh:verify-invite',
  'publishing:preview',
]);

/* Explicit local stop/cancel operations. Remote operations are classified by
 * their arguments below and by the companion's independent fail-closed guard. */
export const NETWORK_STOP_CHANNELS = new Set([
  'torrent:pause', 'torrent:remove', 'torrent:cancel-inspect',
  'hf:pause', 'hf:cancel', 'hf:remove', 'hf:clear',
  'publishing:cancel', 'library:scan-cancel', 'network-devices:cancel',
  'spark:setup-cancel', 'model:benchmark:cancel',
]);

/** Default-deny classification. Unknown channels and unknown operations start
 * network work. Only proven local operations and validated stop actions are
 * exempt; the companion applies a second independent action guard. */
export function isNetworkStartChannel(channel, args = []) {
  // Payload-sensitive operations must be classified before any unconditional
  // local allowlist return; otherwise refresh/execute/remote variants fail open.
  // Cancellation is locally reachable so abort/transport teardown always works;
  // RemoteChatStream independently suppresses its remote cancel RPC while gated.
  if (channel === 'chat:cancel') return false;
  if (channel === 'model:passport') return args[0]?.refresh === true;
  if (channel === 'runner:export:ollama') return args[0]?.execute !== false;
  if (channel === 'item:kind') return args[0]?.device !== 'local';
  if (channel === 'item:remove') {
    if (args[0]?.device === 'local') return false;
    return args[0]?.device !== 'spark' || args[0]?.deleteFiles !== false;
  }
  if (channel === 'spark:control') {
    // Remote pause/remove still performs SSH and status/inventory RPCs. During
    // a gate, local records may be hidden, but remote work must wait.
    return true;
  }
  if (channel === 'ipfs:control' || channel === 'ipfs:sharing') {
    const request = args[0] || {};
    // A deviceId selects the remote companion. Local pause/cancel/clear and
    // sharing-off are teardown only; every enable/resume/restore starts work.
    if (request.deviceId) return true;
    if (channel === 'ipfs:sharing') return request.enabled !== false;
    // The handler calls this field `action`, not `operation`.
    return !['pause', 'cancel', 'clear', 'kind', 'remove'].includes(request.action);
  }
  if (channel === 'item:mirror') {
    // The renderer sends only {id, enabled}; this handler is local-only. A
    // non-IPFS mirror-off reaches the guarded local Kubo teardown. IPFS twin
    // withdrawal also mutates torrent intent, so keep it denied until that
    // path's rollback/teardown boundary is independently proven safe.
    return args[0]?.enabled !== false || String(args[0]?.id || '').startsWith('ipfs:');
  }
  if (channel === 'item:sharing' || channel === 'library:scan-sharing') {
    return args[0]?.device !== 'local' || args[0]?.enabled !== false;
  }
  if (channel === 'library:unseed') return false;
  if (channel === 'links:control') return args[0]?.action !== 'pause' && args[0]?.action !== 'clear';
  if (channel === 'mesh:status') return true; // probes local tailscale/wireguard services
  if (channel === 'items:batch') {
    const request = args[0] || {};
    if (request.action === 'hide') return false;
    return !( ['stop', 'remove'].includes(request.action)
      && Array.isArray(request.items) && request.items.length > 0
      && request.items.every(item => item?.device === 'local' && !String(item?.id || '').startsWith('scan:') && !String(item?.id || '').startsWith('ipfs:') && !String(item?.id || '').startsWith('transfer:')) );
  }
  if (MIGRATION_SAFE_CHANNELS.has(channel) || NETWORK_STOP_CHANNELS.has(channel)) return false;
  // Unknown channels, including future additions, are network-starting until a
  // maintainer proves and allowlists them local. Event/channel names that happen
  // to be registered outside this wrapper are not authority to bypass the gate.
  return true;
}
