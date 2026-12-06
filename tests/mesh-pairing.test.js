import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeMeshInvite,
  encodeMeshInvite,
  encodeQrMatrix,
  isAllowedMeshHost,
  renderQrSvg,
} from '../src/shared/mesh-invite.js';
import {
  createMeshPairingInvite,
  detectMeshStatus,
  detectTailscalePeers,
  verifyMeshInviteUri,
} from '../src/main/mesh-pairing.js';
import { createPublisherAccount, unlockPublisherAccount, signMeshInvite } from '../src/main/publisher.js';

test('isAllowedMeshHost permits only private LAN, WireGuard, and Tailscale hosts', () => {
  for (const ok of ['192.168.1.42', '10.0.0.5', '172.16.8.1', '100.64.0.1', '100.127.255.254', 'dgx-spark.tail1a2b.ts.net', 'mac-studio.local', 'spark01']) {
    assert.equal(isAllowedMeshHost(ok), true, ok);
  }
  for (const bad of ['8.8.8.8', '1.1.1.1', '100.63.255.255', '100.128.0.1', 'evil.example.com', 'host;rm -rf /', 'user@10.0.0.1', '']) {
    assert.equal(isAllowedMeshHost(bad), false, bad);
  }
});

test('Personal Mesh Invite encodes, signs with Ed25519, verifies, detects tampering and expiry, and renders valid QR SVG', () => {
  const { account } = createPublisherAccount({ petname: 'mesh-owner', password: 'correct-horse-battery' });
  const unlocked = unlockPublisherAccount(account, 'correct-horse-battery');
  const publisherManager = {
    status: () => ({ unlocked: true, pubKey: unlocked.pubKey }),
    signMeshInvite: invite => signMeshInvite(unlocked, invite),
  };

  const created = createMeshPairingInvite({
    host: 'dgx-spark.tail1234.ts.net',
    port: 22,
    deviceName: 'DGX Spark',
    meshKind: 'tailscale',
    sshUser: 'craig',
    ttlMinutes: 15,
    publisherManager,
  });
  assert.ok(created.uri.startsWith('frostbyte-pair://v1/'));
  assert.equal(created.signed, true);
  assert.ok(created.qrSvg.startsWith('<svg ') && created.qrSvg.includes('</svg>'));

  // Verify QR matrix geometry (finder pattern corners + dark module)
  const qr = encodeQrMatrix(created.uri);
  assert.ok(qr.version >= 7 && qr.version <= 14);
  assert.equal(qr.matrix[0][0], true);
  assert.equal(qr.matrix[0][qr.size - 1], true);
  assert.equal(qr.matrix[qr.size - 1][0], true);
  assert.equal(qr.matrix[qr.size - 8][8], true); // dark module

  const verified = verifyMeshInviteUri(created.uri);
  assert.equal(verified.valid, true);
  assert.equal(verified.signatureValid, true);
  assert.equal(verified.host, 'dgx-spark.tail1234.ts.net');
  assert.equal(verified.sshUser, 'craig');

  // Expired invite fails verification
  const expired = verifyMeshInviteUri(created.uri, { nowSec: created.expiresAt + 10 });
  assert.equal(expired.valid, false);
  assert.equal(expired.expired, true);

  // Tampering host breaks Ed25519 signature
  const decoded = decodeMeshInvite(created.uri);
  const forged = encodeMeshInvite({ ...decoded.payload, h: '10.0.0.99' }, { pubKey: decoded.pubKey, signature: decoded.signature });
  const badSig = verifyMeshInviteUri(forged);
  assert.equal(badSig.valid, false);
  assert.equal(badSig.signatureValid, false);

  // Public IP invite rejected at encode time
  assert.throws(() => createMeshPairingInvite({ host: '8.8.8.8' }), /private LAN|Tailscale/i);
  assert.ok(renderQrSvg('frostbyte-pair://v1/short').includes('<path '));
});

test('detectTailscalePeers parses read-only tailscale status --json and prefers Tailscale host', async () => {
  const sampleJson = JSON.stringify({
    BackendState: 'Running',
    Self: { HostName: 'mac-mini', DNSName: 'mac-mini.tail99.ts.net.', TailscaleIPs: ['100.88.1.2'], OS: 'macOS', Online: true },
    Peer: {
      p1: { ID: 'n1', HostName: 'dgx-spark', DNSName: 'dgx-spark.tail99.ts.net.', TailscaleIPs: ['100.88.1.9'], OS: 'linux', Online: true, CurAddr: '192.168.1.50:41641' },
      p2: { ID: 'n2', HostName: 'win-rig', DNSName: 'win-rig.tail99.ts.net.', TailscaleIPs: ['100.88.1.12'], OS: 'windows', Online: false },
    },
  });
  const ts = await detectTailscalePeers({
    platform: 'darwin',
    exists: p => p.includes('Tailscale'),
    run: async () => sampleJson,
  });
  assert.equal(ts.installed, true);
  assert.equal(ts.running, true);
  assert.equal(ts.self.dnsName, 'mac-mini.tail99.ts.net');
  assert.equal(ts.peers.length, 2);
  assert.equal(ts.peers[0].hostName, 'dgx-spark');
  assert.equal(ts.peers[0].companionSupported, true);
  assert.equal(ts.peers[1].companionSupported, false);

  const mesh = await detectMeshStatus({
    platform: 'darwin',
    detectTailscale: async () => ts,
    interfaces: () => ({ en0: [{ internal: false, family: 'IPv4', address: '192.168.1.20' }] }),
  });
  assert.equal(mesh.preferredKind, 'tailscale');
  assert.equal(mesh.preferredHost, 'mac-mini.tail99.ts.net');
});
