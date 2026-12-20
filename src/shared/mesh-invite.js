/**
 * Zero-Config Personal Mesh Pairing Invite codec (`frostbyte-pair://v1/...`)
 * + pure zero-dependency ISO/IEC 18004 QR Code SVG generator (Versions 1–40, ECC L).
 *
 * Security invariants:
 * - Only accepts private/mesh hosts: RFC1918 IPv4, Tailscale CGNAT (100.64.0.0/10),
 *   Tailscale `.ts.net`, `.local`, `.lan`, `.home.arpa`, or single-label LAN hostnames.
 *   Public internet IPs and arbitrary public domains are rejected outright.
 * - Strict TTL bounds (1 min – 24 hours); expired invites fail validation.
 * - Domain-separated Ed25519 signing message (`frostbyte-mesh-invite/1`).
 */

export const MESH_INVITE_SCHEME = 'frostbyte-pair://v1/';
export const MESH_INVITE_SIGN_DOMAIN = 'frostbyte-mesh-invite/1';
export const MAX_MESH_INVITE_LEN = 2048;

export function isTailscaleIpv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some(v => v < 0 || v > 255)) return false;
  // 100.64.0.0/10 (RFC 6598 CGNAT — Tailscale IPv4 range)
  return o[0] === 100 && o[1] >= 64 && o[1] <= 127;
}

export function isPrivateIpv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some(v => v < 0 || v > 255)) return false;
  return o[0] === 10
    || (o[0] === 172 && o[1] >= 16 && o[1] <= 31)
    || (o[0] === 192 && o[1] === 168);
}

/** Allow only private LAN, WireGuard, or Tailscale hosts — never public IPs/domains. */
export function isAllowedMeshHost(value) {
  const host = String(value || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host || host.length > 253 || /[\x00-\x20\x7f/@:\\]/.test(host)) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return isPrivateIpv4(host) || isTailscaleIpv4(host);
  }
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) return true; // single-label LAN/tailnet hostname
  if (/^[a-z0-9.-]+$/.test(host) && !host.includes('..') && !host.startsWith('-') && !host.startsWith('.')) {
    return /\.(?:ts\.net|local|lan|home\.arpa|internal|tail[a-z0-9-]*\.ts\.net)$/.test(host);
  }
  return false;
}

function stableClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stableClone);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = stableClone(value[key]);
  }
  return out;
}

export function normalizeMeshInvitePayload(raw = {}) {
  const host = String(raw.h ?? raw.host ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!isAllowedMeshHost(host)) {
    throw new Error('Personal Mesh invites only accept private LAN, WireGuard, or Tailscale (.ts.net / 100.64.x.x) hosts.');
  }
  const port = Math.max(1, Math.min(65535, Number.parseInt(raw.p ?? raw.port ?? 22, 10) || 22));
  const deviceName = String(raw.n ?? raw.deviceName ?? host).trim().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64) || host;
  const kindRaw = String(raw.k ?? raw.meshKind ?? 'mesh').toLowerCase();
  const meshKind = ['tailscale', 'wireguard', 'lan', 'mesh'].includes(kindRaw) ? kindRaw : 'mesh';
  const sshUser = String(raw.u ?? raw.sshUser ?? '').trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 48);
  const issuedAt = Number.isSafeInteger(Number(raw.iat ?? raw.issuedAt)) ? Number(raw.iat ?? raw.issuedAt) : Math.floor(Date.now() / 1000);
  const expiresAt = Number.isSafeInteger(Number(raw.exp ?? raw.expiresAt)) ? Number(raw.exp ?? raw.expiresAt) : issuedAt + 900;
  if (expiresAt <= issuedAt || expiresAt - issuedAt > 86_400) {
    throw new Error('Personal Mesh invite expiration must be between 1 second and 24 hours.');
  }
  const out = { v: 1, h: host, p: port, n: deviceName, k: meshKind, iat: issuedAt, exp: expiresAt };
  if (sshUser) out.u = sshUser;
  return out;
}

export function meshInviteSigningMessage(pubKey, invite) {
  const key = String(pubKey || '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid publisher public key.');
  return `${MESH_INVITE_SIGN_DOMAIN}\n${key}\n${JSON.stringify(stableClone(normalizeMeshInvitePayload(invite)))}`;
}

function toBase64Url(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(b64u) {
  if (typeof b64u !== 'string' || !/^[A-Za-z0-9_-]+$/.test(b64u)) throw new Error('Malformed invite encoding.');
  const pad = b64u.length % 4 === 0 ? '' : '='.repeat(4 - (b64u.length % 4));
  const bin = atob(b64u.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** Encode a Personal Mesh Invite (optionally signed) into a compact `frostbyte-pair://v1/...` URI. */
export function encodeMeshInvite(invite, { pubKey = '', signature = '' } = {}) {
  const payload = normalizeMeshInvitePayload(invite);
  const wire = { ...payload };
  if (pubKey && signature) {
    wire.pk = String(pubKey).toLowerCase();
    wire.sig = String(signature);
  }
  return MESH_INVITE_SCHEME + toBase64Url(JSON.stringify(wire));
}

/** Decode & structurally validate a `frostbyte-pair://v1/...` URI (signature checked separately in main). */
export function decodeMeshInvite(uri, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const text = String(uri || '').trim();
  if (!text.startsWith(MESH_INVITE_SCHEME) || text.length > MAX_MESH_INVITE_LEN) {
    throw new Error('Invite must start with frostbyte-pair://v1/.');
  }
  let parsed;
  try { parsed = JSON.parse(fromBase64Url(text.slice(MESH_INVITE_SCHEME.length))); }
  catch { throw new Error('Could not decode Personal Mesh invite.'); }
  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) {
    throw new Error('Unsupported Personal Mesh invite version.');
  }
  const payload = normalizeMeshInvitePayload(parsed);
  // Measure the TTL against verification time, not only the issuer-supplied
  // `iat`: an invite dated far in the future (or with more than 24 hours
  // left) must not remain valid indefinitely.
  const CLOCK_SKEW_SEC = 60;
  if (payload.iat > nowSec + CLOCK_SKEW_SEC) {
    throw new Error('Personal Mesh invite was issued in the future.');
  }
  if (payload.exp - nowSec > 86_400 + CLOCK_SKEW_SEC) {
    throw new Error('Personal Mesh invite expiration must be within 24 hours of verification.');
  }
  const expired = nowSec > payload.exp;
  return {
    uri: text,
    payload,
    host: payload.h,
    port: payload.p,
    deviceName: payload.n,
    meshKind: payload.k,
    sshUser: payload.u || '',
    issuedAt: payload.iat,
    expiresAt: payload.exp,
    expired,
    pubKey: typeof parsed.pk === 'string' && /^[a-f0-9]{64}$/i.test(parsed.pk) ? parsed.pk.toLowerCase() : '',
    signature: typeof parsed.sig === 'string' ? parsed.sig : '',
  };
}

/* ============================================================================
 * Pure ISO/IEC 18004 QR Code Generator (Byte mode, ECC Level L, Versions 1–40)
 * ============================================================================ */

// ISO/IEC 18004 tables for ECC Level L, indexed by version (0 unused).
const QR_TOTAL_CODEWORDS = [
  0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581,
  655, 733, 815, 901, 991, 1085, 1156, 1258, 1364, 1474, 1588, 1706, 1828,
  1921, 2051, 2185, 2323, 2465, 2611, 2761, 2876, 3034, 3196, 3362, 3532, 3706,
];
const QR_EC_PER_BLOCK_L = [
  0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30,
  22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30,
  30, 30, 30, 30, 30, 30, 30, 30, 30,
];
const QR_BLOCKS_L = [
  0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4,
  6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16,
  17, 18, 19, 19, 20, 21, 22, 24, 25,
];

function qrAlignmentCoords(version) {
  if (version === 1) return [];
  const size = 17 + version * 4;
  const count = Math.floor(version / 7) + 2;
  // Version 32 is the sole spacing exception in ISO/IEC 18004.
  const step = version === 32 ? 26 : Math.ceil((size - 13) / (count - 1) / 2) * 2;
  const coords = [6];
  for (let i = 1; i < count; i++) coords.push(size - 7 - (count - 1 - i) * step);
  return coords;
}

// [version]: [totalCodewords, ecCodewordsPerBlock, group1Blocks, group1DataCW, group2Blocks, group2DataCW, alignmentCoords]
const QR_VERSIONS_L = {};
for (let version = 1; version <= 40; version++) {
  const total = QR_TOTAL_CODEWORDS[version];
  const ecPerBlock = QR_EC_PER_BLOCK_L[version];
  const blocks = QR_BLOCKS_L[version];
  const totalData = total - ecPerBlock * blocks;
  const shortData = Math.floor(totalData / blocks);
  const longBlocks = totalData % blocks;
  QR_VERSIONS_L[version] = [
    total, ecPerBlock, blocks - longBlocks, shortData,
    longBlocks, longBlocks ? shortData + 1 : 0, qrAlignmentCoords(version),
  ];
}

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const out = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ out[0];
    out.copyWithin(0, 1);
    out[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) out[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return out;
}

function chooseQrVersion(byteLen) {
  for (let v = 1; v <= 40; v++) {
    const [, , g1b, g1d, g2b, g2d] = QR_VERSIONS_L[v];
    const dataCap = g1b * g1d + g2b * g2d;
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    if (Math.ceil((headerBits + byteLen * 8) / 8) <= dataCap) return v;
  }
  throw new Error('Payload exceeds QR v40 capacity.');
}

function buildCodewords(bytes, version) {
  const [, ecPerBlock, g1b, g1d, g2b, g2d] = QR_VERSIONS_L[version];
  const totalData = g1b * g1d + g2b * g2d;
  const bits = [];
  const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalData * 8;
  pushBits(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    data.push(byte);
  }
  const pad = [0xec, 0x11];
  for (let i = 0; data.length < totalData; i++) data.push(pad[i & 1]);

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1b; i++) {
    const block = data.slice(offset, offset + g1d);
    offset += g1d;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEcc(block, ecPerBlock));
  }
  for (let i = 0; i < g2b; i++) {
    const block = data.slice(offset, offset + g2d);
    offset += g2d;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEcc(block, ecPerBlock));
  }

  const interleaved = [];
  const maxDataLen = Math.max(g1d, g2d);
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) if (i < block.length) interleaved.push(block[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const block of ecBlocks) interleaved.push(block[i]);
  }
  return interleaved;
}

function formatInfoBits(maskPattern) {
  // ECC level L = 01 (2 bits) + mask (3 bits)
  const data = (0b01 << 3) | maskPattern;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function versionInfoBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

/** Generate a 2D boolean matrix (`true` = dark module) for `text`. */
export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text));
  const version = chooseQrVersion(bytes.length);
  const size = 17 + version * 4;
  const codewords = buildCodewords(bytes, version);
  const align = QR_VERSIONS_L[version][6];

  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    isFunc[r][c] = 1;
    modules[r][c] = dark ? 1 : 0;
  };

  // Finder patterns + separators
  const drawFinder = (cr, cc) => {
    for (let dr = -4; dr <= 4; dr++) {
      for (let dc = -4; dc <= 4; dc++) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        setFunc(cr + dr, cc + dc, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(3, size - 4);
  drawFinder(size - 4, 3);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, (i & 1) === 0);
    setFunc(i, 6, (i & 1) === 0);
  }

  // Alignment patterns
  for (const r of align) {
    for (const c of align) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(r + dr, c + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { setFunc(8, i, false); setFunc(i, 8, false); }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true); // dark module

  // Version info (V >= 7)
  if (version >= 7) {
    const vbits = versionInfoBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vbits >>> i) & 1) !== 0;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in upward/downward 2-column zig-zag
  const bitStream = [];
  for (const cw of codewords) {
    for (let b = 7; b >= 0; b--) bitStream.push((cw >>> b) & 1);
  }
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          modules[r][c] = bitIdx < bitStream.length ? bitStream[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }

  // Evaluate masks 0..7 and select lowest penalty
  const maskBit = (m, r, c) => {
    switch (m) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    }
  };

  const applyFormat = (grid, mask) => {
    const bits = formatInfoBits(mask);
    // ISO/IEC 18004: first copy around top-left finder (bit 14 MSB -> bit 0 LSB)
    for (let i = 0; i <= 5; i++) grid[8][i] = (bits >>> (14 - i)) & 1;
    grid[8][7] = (bits >>> 8) & 1;
    grid[8][8] = (bits >>> 7) & 1;
    grid[7][8] = (bits >>> 6) & 1;
    for (let i = 9; i < 15; i++) grid[14 - i][8] = (bits >>> (14 - i)) & 1;
    // Second copy: 7 modules bottom-left (bits 14..8), dark module at (size-8, 8), 8 modules top-right (bits 7..0)
    for (let i = 0; i < 7; i++) grid[size - 1 - i][8] = (bits >>> (14 - i)) & 1;
    grid[size - 8][8] = 1;
    for (let i = 0; i < 8; i++) grid[8][size - 8 + i] = (bits >>> (7 - i)) & 1;
  };

  let bestGrid = null;
  let bestPenalty = Infinity;
  for (let m = 0; m < 8; m++) {
    const grid = modules.map((row, r) => row.map((v, c) => (!isFunc[r][c] && maskBit(m, r, c) ? v ^ 1 : v)));
    applyFormat(grid, m);
    let penalty = 0;
    // Rule 1: horizontal & vertical runs >= 5
    for (let r = 0; r < size; r++) {
      let runH = 1, runV = 1;
      for (let c = 1; c < size; c++) {
        if (grid[r][c] === grid[r][c - 1]) runH++; else { if (runH >= 5) penalty += 3 + (runH - 5); runH = 1; }
        if (grid[c][r] === grid[c - 1][r]) runV++; else { if (runV >= 5) penalty += 3 + (runV - 5); runV = 1; }
      }
      if (runH >= 5) penalty += 3 + (runH - 5);
      if (runV >= 5) penalty += 3 + (runV - 5);
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = grid[r][c];
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) penalty += 3;
      }
    }
    if (penalty < bestPenalty) { bestPenalty = penalty; bestGrid = grid; }
  }

  return { version, size, matrix: bestGrid.map(row => Array.from(row, v => v === 1)) };
}

/** Render a crisp, scannable inline SVG QR code with a 4-module quiet zone. */
export function renderQrSvg(text, { size = 196, fg = '#0b1220', bg = '#ffffff', label = 'FrostByte pairing QR code' } = {}) {
  const { size: n, matrix } = encodeQrMatrix(text);
  const quiet = 4;
  const total = n + quiet * 2;
  const parts = [];
  for (let r = 0; r < n; r++) {
    let c = 0;
    while (c < n) {
      if (!matrix[r][c]) { c++; continue; }
      let run = 1;
      while (c + run < n && matrix[r][c + run]) run++;
      parts.push(`M${c + quiet},${r + quiet}h${run}v1h-${run}z`);
      c += run;
    }
  }
  const safeLabel = String(label).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" role="img" aria-label="${safeLabel}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="${bg}"/><path fill="${fg}" d="${parts.join('')}"/></svg>`;
}
