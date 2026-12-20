/**
 * Zero-Config Personal Mesh Pairing service.
 *
 * - Read-only Tailscale peer detection (`tailscale status --json` from absolute
 *   allowlisted paths only — never mutates VPN state or reads auth keys).
 * - Automatic detection of best local personal mesh endpoint (Tailscale MagicDNS /
 *   100.64.x.x → WireGuard → LAN RFC1918 IP).
 * - Creates & verifies compact signed `frostbyte-pair://v1/...` pairing invites
 *   with inline zero-dependency SVG QR codes.
 */
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { wireguardInterfaces } from './network-devices.js';
import {
  decodeMeshInvite,
  encodeMeshInvite,
  isAllowedMeshHost,
  isPrivateIpv4,
  isTailscaleIpv4,
  meshInviteSigningMessage,
  normalizeMeshInvitePayload,
  renderQrSvg,
} from '../shared/mesh-invite.js';

const exec = promisify(execFile);
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function tailscaleBinaries(platform = process.platform) {
  if (platform === 'darwin') {
    return [
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/opt/homebrew/bin/tailscale',
      '/usr/local/bin/tailscale',
      '/usr/bin/tailscale',
    ];
  }
  if (platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    return [path.win32.join(pf, 'Tailscale', 'tailscale.exe')];
  }
  return ['/usr/bin/tailscale', '/usr/local/bin/tailscale', '/snap/bin/tailscale'];
}

async function runCmd(file, args) {
  const { stdout } = await exec(file, args, { encoding: 'utf8', timeout: 4000, maxBuffer: 512 * 1024, windowsHide: true });
  return stdout;
}

function cleanDns(value) {
  return String(value || '').trim().replace(/\.$/, '').slice(0, 200);
}

/** Read-only Tailscale tailnet peer inventory. Never modifies routes or runs `up`/`login`. */
export async function detectTailscalePeers({ platform = process.platform, run = runCmd, exists = fs.existsSync } = {}) {
  const candidates = tailscaleBinaries(platform);
  let binary = null;
  for (const file of candidates) {
    if (exists(file)) { binary = file; break; }
  }
  if (!binary) {
    return { installed: false, running: false, self: null, peers: [] };
  }
  let raw;
  try {
    raw = await run(binary, ['status', '--json']);
  } catch {
    return { installed: true, running: false, self: null, peers: [] };
  }
  let status;
  try { status = JSON.parse(raw); } catch { return { installed: true, running: false, self: null, peers: [] }; }
  const backendState = String(status?.BackendState || '');
  const running = backendState === 'Running';

  const pickTailscaleIp = ips => (Array.isArray(ips) ? ips.find(ip => isTailscaleIpv4(ip)) : '') || '';

  const selfRaw = status?.Self;
  const selfIp = pickTailscaleIp(selfRaw?.TailscaleIPs);
  const selfDns = cleanDns(selfRaw?.DNSName);
  const self = selfRaw && (selfIp || selfDns)
    ? {
        hostName: String(selfRaw.HostName || os.hostname()).slice(0, 80),
        dnsName: isAllowedMeshHost(selfDns) ? selfDns : '',
        ip: selfIp,
        os: String(selfRaw.OS || platform).slice(0, 32),
        online: Boolean(selfRaw.Online ?? running),
      }
    : null;

  const peers = [];
  const peerMap = status?.Peer && typeof status.Peer === 'object' ? Object.values(status.Peer) : [];
  for (const peer of peerMap) {
    if (!peer || typeof peer !== 'object') continue;
    const ip = pickTailscaleIp(peer.TailscaleIPs);
    const dnsName = cleanDns(peer.DNSName);
    const connectHost = (dnsName && isAllowedMeshHost(dnsName)) ? dnsName : ip;
    if (!connectHost || !isAllowedMeshHost(connectHost)) continue;
    const peerOs = String(peer.OS || 'unknown').toLowerCase().slice(0, 32);
    peers.push({
      id: String(peer.ID || connectHost).slice(0, 64),
      hostName: String(peer.HostName || connectHost).slice(0, 80),
      dnsName: isAllowedMeshHost(dnsName) ? dnsName : '',
      ip,
      connectHost,
      os: peerOs,
      online: Boolean(peer.Online),
      direct: Boolean(peer.CurAddr),
      tags: Array.isArray(peer.Tags) ? peer.Tags.slice(0, 6).map(t => String(t).slice(0, 40)) : [],
      companionSupported: !['windows', 'ios', 'android'].includes(peerOs),
    });
    if (peers.length >= 64) break;
  }

  peers.sort((a, b) => Number(b.online) - Number(a.online) || a.hostName.localeCompare(b.hostName));
  return { installed: true, running, backendState, self, peers };
}

/** Detect best private/mesh endpoint on this machine for generating a Personal Mesh Invite. */
export async function detectMeshStatus({
  platform = process.platform,
  interfaces = os.networkInterfaces,
  detectTailscale = detectTailscalePeers,
  detectWireguard = wireguardInterfaces,
  wireguard = null,
  wireguardInterfaces: wireguardOption = null,
} = {}) {
  const tailscale = await detectTailscale({ platform });
  // Ask `wg show interfaces` (names only) so a macOS utun owned by Private
  // Relay/corporate VPN is not mislabelled as WireGuard. Any failure degrades
  // to name-based guesses rather than blocking invite creation.
  let wgNames = new Set();
  try {
    const detector = typeof wireguard === 'function' ? wireguard
      : typeof detectWireguard === 'function' ? detectWireguard
        : typeof wireguardOption === 'function' ? wireguardOption : wireguardInterfaces;
    const info = await detector({ platform });
    if (Array.isArray(info?.names)) wgNames = new Set(info.names);
  } catch { /* no wg tool / permission: fall back to interface names */ }
  const wgAddresses = [];
  const tunnelAddresses = [];
  const lanAddresses = [];
  const ifaces = interfaces();
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const entry of list || []) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      if (isTailscaleIpv4(entry.address)) continue;
      if (!isPrivateIpv4(entry.address)) continue;
      const isConfirmedWg = wgNames.has(name) || /^wg/i.test(name);
      const isTunnel = isConfirmedWg || /^(utun|tun|tap|ppp|ipsec)/i.test(name);
      if (isConfirmedWg) wgAddresses.push({ iface: name, address: entry.address });
      else if (isTunnel) tunnelAddresses.push({ iface: name, address: entry.address });
      else lanAddresses.push({ iface: name, address: entry.address });
    }
  }
  const byName = (a, b) => a.iface.localeCompare(b.iface) || a.address.localeCompare(b.address);
  const physical = /^(en\d+|eth\d+|wlan\d+|wl\w+)/i;
  const sortLan = (a, b) => Number(physical.test(b.iface)) - Number(physical.test(a.iface)) || byName(a, b);
  wgAddresses.sort(byName); tunnelAddresses.sort(byName); lanAddresses.sort(sortLan);

  let preferredHost = '';
  let preferredKind = 'lan';
  if (tailscale.running && tailscale.self?.dnsName) {
    preferredHost = tailscale.self.dnsName;
    preferredKind = 'tailscale';
  } else if (tailscale.running && tailscale.self?.ip) {
    preferredHost = tailscale.self.ip;
    preferredKind = 'tailscale';
  } else if (wgAddresses.length) {
    preferredHost = wgAddresses[0].address;
    preferredKind = 'wireguard';
  } else if (lanAddresses.length) {
    preferredHost = lanAddresses[0].address;
    preferredKind = 'lan';
  } else if (tunnelAddresses.length) {
    // Only use an unconfirmed tunnel when no WireGuard or LAN endpoint exists.
    preferredHost = tunnelAddresses[0].address;
    preferredKind = 'lan';
  }

  return {
    tailscale,
    wgAddresses: wgAddresses.slice(0, 8),
    tunnelAddresses: tunnelAddresses.slice(0, 8),
    lanAddresses: lanAddresses.slice(0, 8),
    preferredHost,
    preferredKind,
    hostname: os.hostname(),
    username: (() => { try { return os.userInfo().username; } catch { return ''; } })(),
  };
}

/** Create a Personal Mesh Invite (`frostbyte-pair://v1/...`) + inline SVG QR code. */
export function createMeshPairingInvite({
  host,
  port = 22,
  deviceName = os.hostname(),
  meshKind = 'mesh',
  sshUser = '',
  ttlMinutes = 15,
  publisherManager = null,
} = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = Math.max(60, Math.min(86_400, Math.round((Number(ttlMinutes) || 15) * 60)));
  const payload = normalizeMeshInvitePayload({
    host,
    port,
    deviceName,
    meshKind,
    sshUser,
    issuedAt: nowSec,
    expiresAt: nowSec + ttlSec,
  });

  let pubKey = '';
  let signature = '';
  let signed = false;
  if (publisherManager?.status?.()?.unlocked && typeof publisherManager.signMeshInvite === 'function') {
    const res = publisherManager.signMeshInvite(payload);
    pubKey = res.pubKey;
    signature = res.signature;
    signed = true;
  }

  const uri = encodeMeshInvite(payload, { pubKey, signature });
  const qrSvg = renderQrSvg(uri, {
    size: 208,
    label: `FrostByte Personal Mesh pairing QR code for ${payload.n}`,
  });
  return {
    uri,
    qrSvg,
    signed,
    pubKey,
    host: payload.h,
    port: payload.p,
    deviceName: payload.n,
    meshKind: payload.k,
    sshUser: payload.u || '',
    issuedAt: payload.iat,
    expiresAt: payload.exp,
  };
}

/** Decode and cryptographically verify a `frostbyte-pair://v1/...` Personal Mesh Invite. */
export function verifyMeshInviteUri(uri, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const decoded = decodeMeshInvite(uri, { nowSec });
  if (decoded.expired) {
    return { ...decoded, valid: false, signed: Boolean(decoded.signature), signatureValid: false, reason: 'This Personal Mesh invite has expired. Generate a fresh code on the host machine.' };
  }
  if (!decoded.pubKey || !decoded.signature) {
    return { ...decoded, valid: true, signed: false, signatureValid: false, reason: 'Valid unsigned Personal Mesh invite (confirm host identity before connecting).' };
  }
  try {
    const spki = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(decoded.pubKey, 'hex')]);
    const keyObj = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    const sig = Buffer.from(decoded.signature, 'base64');
    if (sig.length !== 64) {
      return { ...decoded, valid: false, signed: true, signatureValid: false, reason: 'Personal Mesh invite signature length is invalid.' };
    }
    const msg = Buffer.from(meshInviteSigningMessage(decoded.pubKey, decoded.payload), 'utf8');
    const ok = cryptoVerify(null, msg, keyObj, sig);
    return ok
      ? { ...decoded, valid: true, signed: true, signatureValid: true, reason: `Signed by FrostByte publisher ${decoded.pubKey.slice(0, 12)}…` }
      : { ...decoded, valid: false, signed: true, signatureValid: false, reason: 'Personal Mesh invite signature verification failed.' };
  } catch (err) {
    return { ...decoded, valid: false, signed: true, signatureValid: false, reason: `Signature verification error: ${err.message}` };
  }
}
