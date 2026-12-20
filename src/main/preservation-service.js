/**
 * Main-process Preservation & "Fresh on the Wire" live swarm feed service.
 *
 * Persists user Preservation Autopilot policy and cumulative local bytes served
 * (with per-infoHash high-water marks so restarts never lose or double-count).
 * Never sends telemetry anywhere; everything is derived from local swarm state.
 */
import {
  classifySwarmHealth,
  computeSeederImpact,
  DEFAULT_PRESERVATION_POLICY,
  normalizePreservationPolicy,
  planPreservationAutopilot,
} from '../shared/preservation.js';

const MAX_WIRE_EVENTS = 60;
const MAX_HIGHWATER_KEYS = 2000;

export class PreservationService {
  constructor(store) {
    this.store = store;
    this.wireEvents = [];
    const saved = store?.state?.preservation && typeof store.state.preservation === 'object'
      ? store.state.preservation
      : {};
    this.policy = normalizePreservationPolicy(saved.policy || DEFAULT_PRESERVATION_POLICY);
    this.totalBytesServed = Math.max(0, Number(saved.totalBytesServed) || 0);
    // Track per-session uploaded bytes per torrent infoHash so monotonic deltas add cleanly.
    this._sessionMarks = new Map();
    this._lastPersistAt = 0;
  }

  getPolicy() {
    return { ...this.policy, focusTags: [...this.policy.focusTags] };
  }

  setPolicy(patch = {}) {
    this.policy = normalizePreservationPolicy({ ...this.policy, ...patch });
    this.#persist(true);
    return this.getPolicy();
  }

  /** Record a live event onto the LimeWire-style "Fresh on the Wire" ticker. */
  recordWireEvent({ kind = 'swarm', title, detail = '', repoId = '', infoHash = '', tier = 'neutral', size = 0 } = {}) {
    if (!title) return;
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      at: Date.now(),
      kind: String(kind).slice(0, 32),
      title: String(title).slice(0, 140),
      detail: String(detail).slice(0, 220),
      repoId: String(repoId || '').slice(0, 140),
      infoHash: String(infoHash || '').slice(0, 64),
      tier: String(tier || 'neutral').slice(0, 24),
      size: Math.max(0, Number(size) || 0),
    };
    // Deduplicate identical consecutive title+kind within 60s
    const head = this.wireEvents[0];
    if (head && head.title === entry.title && head.kind === entry.kind && entry.at - head.at < 60_000) {
      this.wireEvents[0] = entry;
    } else {
      this.wireEvents.unshift(entry);
      if (this.wireEvents.length > MAX_WIRE_EVENTS) this.wireEvents.length = MAX_WIRE_EVENTS;
    }
  }

  /** Absorb live upload byte counters from active WebTorrent transfers into durable impact history. */
  absorbTorrentStats(torrents = []) {
    let deltaTotal = 0;
    for (const t of torrents) {
      const hash = String(t?.infoHash || '').toLowerCase();
      if (!hash) continue;
      const uploaded = Math.max(0, Number(t.uploaded) || 0);
      const prev = this._sessionMarks.get(hash) ?? 0;
      if (uploaded > prev) {
        deltaTotal += uploaded - prev;
      } else if (uploaded < prev) {
        // Torrent was restarted in-session; reset mark without losing prior counted bytes.
        deltaTotal += uploaded;
      }
      // Refresh recency (delete + set) so eviction drops genuinely inactive
      // torrents rather than an active one whose high-water mark would then
      // be re-counted from zero as a full-cumulative double count.
      this._sessionMarks.delete(hash);
      this._sessionMarks.set(hash, uploaded);
    }
    while (this._sessionMarks.size > MAX_HIGHWATER_KEYS) {
      const oldestKey = this._sessionMarks.keys().next().value;
      this._sessionMarks.delete(oldestKey);
    }
    if (deltaTotal > 0) {
      this.totalBytesServed += deltaTotal;
      this.#persist(false);
    }
    return deltaTotal;
  }

  /**
   * Build the complete live preservation snapshot:
   *  - per-item extinction risk & swarm health badges (`healthById`)
   *  - non-transferable Seeder Impact profile (`impact`)
   *  - Autopilot plan (`plan`)
   *  - "Fresh on the Wire" live swarm feed (`wireFeed`)
   */
  snapshot({
    torrents = [],
    library = [],
    inventory = [],
    integritySnapshot = {},
    ipfsSnapshot = null,
    modelShareEntries = [],
    inScheduleWindow = true,
  } = {}) {
    this.absorbTorrentStats(torrents);

    const torrentByHash = new Map();
    const torrentByPath = new Map();
    for (const t of torrents) {
      const h = String(t.infoHash || '').toLowerCase();
      if (h) torrentByHash.set(h, t);
      if (t.path) torrentByPath.set(String(t.path), t);
      if (t.dataPath) torrentByPath.set(String(t.dataPath), t);
    }
    const libByPath = new Map();
    for (const l of library) {
      if (l?.path && l?.infohash) libByPath.set(String(l.path), String(l.infohash).toLowerCase());
    }

    const healthById = Object.create(null);
    const autopilotItems = [];
    let activeSharingCount = 0;

    for (const item of inventory) {
      if (!item || !item.id || item.device === 'spark') continue;
      const hash = String(item.infoHash || item.infohash || libByPath.get(String(item.path)) || '').toLowerCase();
      const liveTorrent = (hash && torrentByHash.get(hash)) || (item.path && torrentByPath.get(String(item.path))) || null;
      const sharing = Boolean(liveTorrent && !liveTorrent.paused) || Boolean(item.shareCid);
      if (sharing) activeSharingCount += 1;

      const integ = integritySnapshot?.[item.id] || null;
      const upstreamGone = Boolean(integ?.upstream?.upstreamGone);
      const peers = liveTorrent ? (Number(liveTorrent.numPeers) || 0) : 0;
      const trackerSeeders = Number.isFinite(liveTorrent?.seeders) ? liveTorrent.seeders : null;
      const ipfsProviders = item.shareCid ? 1 : 0;

      const health = classifySwarmHealth({
        seeders: trackerSeeders,
        peers,
        sharing,
        upstreamGone,
        ipfsProviders,
      });
      healthById[item.id] = health;
      autopilotItems.push({
        id: item.id,
        name: item.name || item.repoId || item.id,
        repoId: item.repoId || '',
        size: Number(item.size) || 0,
        device: item.device || 'local',
        available: item.available !== false,
        pending: Boolean(item.pending),
        sharing,
        riskyFormat: integ?.format === 'risky-format',
      });
    }

    // Also evaluate library-only shared folders not already in inventory
    for (const row of library) {
      const id = 'shared:' + row.infohash;
      if (healthById[id]) continue;
      const liveTorrent = torrentByHash.get(String(row.infohash || '').toLowerCase()) || null;
      const sharing = Boolean(liveTorrent && !liveTorrent.paused);
      if (sharing) activeSharingCount += 1;
      const integ = integritySnapshot?.[id] || null;
      const health = classifySwarmHealth({
        seeders: Number.isFinite(liveTorrent?.seeders) ? liveTorrent.seeders : null,
        peers: liveTorrent ? (Number(liveTorrent.numPeers) || 0) : 0,
        sharing,
        upstreamGone: Boolean(integ?.upstream?.upstreamGone),
      });
      healthById[id] = health;
      autopilotItems.push({
        id,
        name: row.name || id,
        size: Number(row.size) || 0,
        device: 'local',
        available: true,
        pending: false,
        sharing,
        riskyFormat: integ?.format === 'risky-format',
      });
    }

    const impact = computeSeederImpact({
      healthById,
      history: { totalBytesServed: this.totalBytesServed },
      activeSharingCount,
      sessionUploadedBytes: 0,
    });

    const plan = planPreservationAutopilot({
      items: autopilotItems,
      healthById,
      policy: this.policy,
      inScheduleWindow,
    });

    // Compose live "Fresh on the Wire" feed from recorded events + live active shares + AEON Model Share entries.
    const wireFeed = [...this.wireEvents];
    const seenWire = new Set(wireFeed.map(e => `${e.kind}:${e.title}`));
    for (const share of (Array.isArray(modelShareEntries) ? modelShareEntries : []).slice(0, 12)) {
      const title = share?.name || share?.title || share?.cid || '';
      if (!title || seenWire.has(`orb:${title}`)) continue;
      seenWire.add(`orb:${title}`);
      wireFeed.push({
        id: `orb-${String(share.cid || title).slice(0, 16)}`,
        at: Number(share.seenAt || share.announcedAt) || Date.now(),
        kind: 'orb',
        title: String(title).slice(0, 140),
        detail: `AEON Orb · ${share.publisher ? `Publisher ${String(share.publisher).slice(0, 10)}…` : 'IPFS swarm'}${share.infoHash ? ' · BT+IPFS' : ''}`,
        repoId: share.repoId || '',
        infoHash: share.infoHash || '',
        tier: 'ok',
        size: Number(share.size) || 0,
      });
    }
    for (const item of autopilotItems.filter(i => i.sharing).slice(0, 10)) {
      const h = healthById[item.id];
      if (!h || seenWire.has(`seeding:${item.name}`)) continue;
      seenWire.add(`seeding:${item.name}`);
      wireFeed.push({
        id: `seed-${item.id.slice(0, 16)}`,
        at: Date.now(),
        kind: 'seeding',
        title: item.name,
        detail: h.label,
        repoId: item.repoId || '',
        infoHash: '',
        tier: h.tone,
        size: item.size,
      });
    }
    wireFeed.sort((a, b) => (b.at || 0) - (a.at || 0));

    return {
      policy: this.getPolicy(),
      healthById,
      impact,
      plan,
      wireFeed: wireFeed.slice(0, 24),
    };
  }

  #persist(force) {
    const now = Date.now();
    if (!force && now - this._lastPersistAt < 30_000) return;
    this._lastPersistAt = now;
    try {
      if (!this.store) return;
      const next = {
        policy: this.getPolicy(),
        totalBytesServed: this.totalBytesServed,
        updatedAt: now,
      };
      if (typeof this.store._commitStateFields === 'function') {
        this.store._commitStateFields({ preservation: next });
      } else if (this.store.state) {
        this.store.state.preservation = next;
        this.store.saveState?.();
      }
    } catch { /* best-effort persistence */ }
  }
}
