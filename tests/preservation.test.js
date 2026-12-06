import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySwarmHealth,
  computeSeederImpact,
  inferModelTags,
  normalizePreservationPolicy,
  planPreservationAutopilot,
} from '../src/shared/preservation.js';
import { PreservationService } from '../src/main/preservation-service.js';

const GIB = 1024 ** 3;

test('classifySwarmHealth distinguishes Rescued, Endangered, Vulnerable, Healthy, and Abundant tiers', () => {
  const rescued = classifySwarmHealth({ seeders: 1, sharing: true, upstreamGone: true });
  assert.equal(rescued.tier, 'rescued');
  assert.equal(rescued.safeToPause, false);

  const spof = classifySwarmHealth({ seeders: 1, sharing: true });
  assert.equal(spof.tier, 'endangered');
  assert.match(spof.label, /Last Known Seed/i);

  const two = classifySwarmHealth({ seeders: 2, sharing: true });
  assert.equal(two.tier, 'endangered');

  const vuln = classifySwarmHealth({ seeders: 4, sharing: true });
  assert.equal(vuln.tier, 'vulnerable');

  const healthy = classifySwarmHealth({ seeders: 7, sharing: true });
  assert.equal(healthy.tier, 'healthy');

  const abundant = classifySwarmHealth({ seeders: 24, sharing: true });
  assert.equal(abundant.tier, 'abundant');
  assert.equal(abundant.safeToPause, true);
});

test('planPreservationAutopilot enforces budget, schedule window, urgency order, and skips risky-format items', () => {
  const items = [
    { id: 'risky', name: 'Evil-7B', size: 2 * GIB, device: 'local', available: true, riskyFormat: true },
    { id: 'rescued', name: 'Deleted-Llama-8B', size: 5 * GIB, device: 'local', available: true },
    { id: 'endangered', name: 'Rare-Coder-7B', size: 4 * GIB, device: 'local', available: true },
    { id: 'too-big', name: 'Huge-70B', size: 45 * GIB, device: 'local', available: true },
    { id: 'abundant', name: 'Popular-3B', size: 2 * GIB, device: 'local', available: true },
  ];
  const healthById = {
    risky: classifySwarmHealth({ seeders: 1, sharing: false }),
    rescued: classifySwarmHealth({ seeders: 1, sharing: true, upstreamGone: true }),
    endangered: classifySwarmHealth({ seeders: 2, sharing: true }),
    'too-big': classifySwarmHealth({ seeders: 1, sharing: true }),
    abundant: classifySwarmHealth({ seeders: 30, sharing: true }),
  };

  // Off-schedule pauses autopilot when scheduleOnly=true
  const offWindow = planPreservationAutopilot({
    items,
    healthById,
    policy: { enabled: true, budgetGB: 20, scheduleOnly: true, focusTags: ['endangered', 'rescued'] },
    inScheduleWindow: false,
  });
  assert.equal(offWindow.active, false);
  assert.equal(offWindow.reason, 'outside-schedule');

  // Inside window: prioritizes rescued -> endangered, skips risky and over-budget, flags abundant when enabled
  const active = planPreservationAutopilot({
    items,
    healthById,
    policy: { enabled: true, budgetGB: 20, scheduleOnly: true, autoPauseAbundant: true, focusTags: ['endangered', 'rescued'] },
    inScheduleWindow: true,
  });
  assert.equal(active.active, true);
  assert.deepEqual(active.prioritized.map(x => x.id), ['rescued', 'endangered']);
  assert.equal(active.allocatedBytes, 9 * GIB);
  assert.deepEqual(active.safeToPause.map(x => x.id), ['abundant']);
});

test('inferModelTags and computeSeederImpact produce honest non-transferable stats', () => {
  const tags = inferModelTags({ name: 'Qwen2.5-Coder-7B-Instruct-GGUF', size: 4.5 * GIB });
  assert.ok(tags.includes('coding'));
  assert.ok(tags.includes('sub-8b'));

  const impact = computeSeederImpact({
    healthById: {
      a: classifySwarmHealth({ seeders: 1, sharing: true, upstreamGone: true }),
      b: classifySwarmHealth({ seeders: 2, sharing: true }),
    },
    history: { totalBytesServed: 250 * GIB },
    activeSharingCount: 2,
  });
  assert.equal(impact.modelsKeptAlive, 2);
  assert.equal(impact.endangeredKeptAlive, 2);
  assert.equal(impact.rescuedCount, 1);
  assert.ok(['Guardian', 'Archivist'].includes(impact.rank));
  assert.match(impact.shareableLine, /2 open-AI models alive/);
  assert.match(impact.shareableLine, /1 rescued/);
});

test('PreservationService tracks cumulative served bytes without double-counting and builds Fresh on the Wire feed', () => {
  let committed = null;
  const fakeStore = {
    state: {},
    _commitStateFields(patch) { committed = patch; this.state = { ...this.state, ...patch }; },
  };
  const svc = new PreservationService(fakeStore);
  assert.equal(svc.getPolicy().enabled, false);
  svc.setPolicy({ enabled: true, budgetGB: 120, focusTags: ['endangered', 'coding', 'invalid-tag'] });
  assert.equal(svc.getPolicy().budgetGB, 120);
  assert.deepEqual(svc.getPolicy().focusTags, ['endangered', 'coding']);
  assert.ok(committed?.preservation);

  // Monotonic upload deltas across polls
  svc.absorbTorrentStats([{ infoHash: 'abc', uploaded: 1000 }]);
  svc.absorbTorrentStats([{ infoHash: 'abc', uploaded: 2500 }]);
  svc.absorbTorrentStats([{ infoHash: 'abc', uploaded: 2500 }]); // no double count
  assert.equal(svc.totalBytesServed, 2500);

  svc.recordWireEvent({ kind: 'rescued', title: 'Old-Llama-7B', detail: 'Upstream 404 rescued', tier: 'rescued' });
  const snap = svc.snapshot({
    torrents: [{ infoHash: 'abc', uploaded: 2500, numPeers: 0, paused: false, path: '/models/m1' }],
    inventory: [{ id: 'm1', name: 'Rare-Model', path: '/models/m1', size: 4 * GIB, device: 'local', available: true }],
    integritySnapshot: { m1: { format: 'safe-format', upstream: { verdict: 'unknown', upstreamGone: true } } },
  });
  assert.equal(snap.healthById.m1.tier, 'rescued');
  assert.ok(snap.wireFeed.some(e => e.title === 'Old-Llama-7B'));
  assert.equal(normalizePreservationPolicy({ budgetGB: -5 }).budgetGB, 1);
});
