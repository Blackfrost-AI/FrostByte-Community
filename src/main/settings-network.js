import {
  NETWORK_MIGRATION_BLOCKED, NETWORK_RESTART_REQUIRED,
  networkWorkBlocked, planSettingsNetworkTransition, publishNetworkWorkTransition, rebuildEngineTrackers,
} from './torrent-policy.js';

function reportRecoveryError(note, error) {
  if (error?.code === NETWORK_MIGRATION_BLOCKED || error?.code === NETWORK_RESTART_REQUIRED) return;
  try { note?.(`Could not reconcile the AEON Model Share network: ${error?.message || error}`, 'warn'); }
  catch { /* recovery reporting must not re-enter the settings transaction */ }
}

/** Publish the current gate and reconcile the worker's latest durable intent.
 * Recovery is deliberately outside the settings transaction: ordinary background
 * failures are reported without rolling back saved settings or masking apply errors. */
export async function reconcileModelShareNetworkIntent({ modelShare, publishTransition = null, note } = {}) {
  if (typeof publishTransition === 'function') {
    try { publishTransition(); } catch (error) { reportRecoveryError(note, error); }
  }
  if (typeof modelShare?.syncNetworkIntent !== 'function') return;
  try { await modelShare.syncNetworkIntent(); }
  catch (error) { reportRecoveryError(note, error); }
}

/**
 * Apply runtime network settings through explicit side-effect boundaries.
 *
 * A migration/restart gate is not a general settings lock: durable local intent
 * is already saved by the caller. Only proven withdrawal teardown may run, and
 * router RPCs, replacement announces, service starts, and queue drains defer.
 * Keeping this function separate from Electron makes the production transition
 * directly executable in regression tests.
 */
export async function applySettingsNetworkTransition({
  prev, next, engine, restartPending = false,
  parseExtraTrackers, publicTrackers, getAnnounce,
  rebuildTrackers = rebuildEngineTrackers,
  modelShare, upnp, mapUpnp, applyRates, enforceQueue, pumpHf, note,
  publishTransition = publishNetworkWorkTransition,
}) {
  const plan = planSettingsNetworkTransition(prev, next, {
    engine, restartPending, parseExtraTrackers, publicTrackers,
  });
  const reconcile = () => reconcileModelShareNetworkIntent({ modelShare, publishTransition, note });

  // A gate that is already active must interrupt existing work before the first
  // settings await. Publication also lets the worker reconcile saved true intent
  // without using public enable/disable setters as a recovery mechanism.
  if (plan.gateActive || networkWorkBlocked()) await reconcile();

  try {
    if (plan.gateActive) {
      if (plan.trackerTeardownOnly) {
        await rebuildTrackers(engine, plan.after, { teardownOnly: true });
      }
      // These are local intent/transport transitions. Their implementations must
      // independently suppress Kubo RPCs and publisher restarts while gated.
      if (plan.disableListening) await modelShare.setListening(false);
      if (plan.disableAnnouncing) await modelShare.setAnnouncing(false);
      // upnp.disable() performs router unmap RPCs, so it is deliberately deferred
      // even for a false-only settings transition. The saved false intent remains
      // durable and is applied after restart/when networking is allowed.
      if (plan.proxyChanged) note?.('The anonymous torrent connection setting takes effect after a restart.', 'warn');
      return plan;
    }

    // Settings are already durable. If a gate opens during any awaited effect,
    // defer the remaining work without throwing into the caller's rollback path.
    if (plan.trackersChanged && !networkWorkBlocked()) await rebuildTrackers(engine, getAnnounce());
    if (prev.modelShareListen !== next.modelShareListen) {
      // False-only withdrawal remains available if a gate opened during an earlier await.
      if (next.modelShareListen !== true) await modelShare.setListening(false);
      else if (!networkWorkBlocked()) await modelShare.setListening(true);
    }
    if (prev.modelShareAnnounce !== next.modelShareAnnounce) {
      if (next.modelShareAnnounce !== true) await modelShare.setAnnouncing(false);
      else if (!networkWorkBlocked()) await modelShare.setAnnouncing(true);
    }
    if (networkWorkBlocked()) return plan;

    // Preserve the original startup behavior: Model Share settings can be
    // changed before an engine exists; engine-only work is skipped until then.
    if (!engine) return plan;
    engine.setMaxConns(next.maxConns);
    applyRates();
    if (prev.maxActiveDownloads !== next.maxActiveDownloads) {
      // Match the existing fire-and-forget queue behavior while retaining a
      // rejection handler in the main process.
      if (!networkWorkBlocked()) {
        Promise.resolve(enforceQueue()).catch(error => note?.(`Could not apply the download queue setting yet: ${error.message}`, 'warn'));
        pumpHf();
      }
    }

    if (networkWorkBlocked()) return plan;
    if (prev.upnpEnabled !== next.upnpEnabled) {
      if (next.upnpEnabled) await mapUpnp();
      else if (!networkWorkBlocked()) await upnp.disable();
    }
    if (next.dhtEnabled !== prev.dhtEnabled) {
      note?.('The DHT setting takes effect after a restart.', 'warn');
    }
    if (plan.proxyChanged) {
      note?.('The anonymous torrent connection setting takes effect after a restart.', 'warn');
    }
    return plan;
  } catch (error) {
    // Transport boundaries may win the race just after a precheck. Only their
    // coded policy refusals defer; ordinary failures still trigger rollback.
    if (error?.code === NETWORK_MIGRATION_BLOCKED || error?.code === NETWORK_RESTART_REQUIRED) return plan;
    throw error;
  } finally {
    // A gate may open during any awaited side effect or coded refusal. Publish
    // and reconcile on that exit without allowing recovery errors to replace the
    // original result/error. Unblocked successful applies retain their old order.
    if (networkWorkBlocked()) await reconcile();
  }
}
