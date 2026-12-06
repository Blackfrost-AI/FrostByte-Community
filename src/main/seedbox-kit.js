/**
 * AI Lab Release Seedbox Kit Generator (Phase 3 Open-Core).
 *
 * Given a local model release folder, generates a reproducible day-one launch kit:
 * - Streaming SHA-256 checksums (`SHA256SUMS`) for every weight & config file
 * - Canonical BitTorrent swarm parameters (`canonicalPieceLength`, `canonicalTorrentName`)
 *   so independent community seeders and HF WebSeed pulls converge on one swarm
 * - Format-safety & OpenSSF OMS v1.0 pre-flight verification
 * - Ready-to-run `docker-compose.seedbox.yml` (BitTorrent + Kubo IPFS dual seeding)
 *   and `frostbyte-seedbox.json` release manifest
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256File } from './file-hash.js';
import { listFolderFiles } from './integrity-service.js';
import { analyzeFileSafety } from './format-safety.js';
import { verifyOmsBundle } from './oms-verify.js';
import { canonicalPieceLength, canonicalTorrentName, canonicalUtf8Compare } from './canonical-torrent.js';

export const SEEDBOX_KIT_SCHEMA = 'frostbyte.seedbox-kit.v1';

/**
 * Prepare a reproducible AI Lab day-one seedbox release kit for `targetDir`.
 * When `outDir` is supplied, writes `frostbyte-seedbox.json`, `SHA256SUMS`,
 * `docker-compose.seedbox.yml`, and `README-LAUNCH.md` into `outDir`.
 */
export async function prepareLabSeedboxKit({
  targetDir,
  repoId = '',
  revision = '',
  orgName = '',
  license = '',
  outDir = '',
  signal,
} = {}) {
  const root = path.resolve(String(targetDir || ''));
  const stat = await fs.lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Lab Seedbox Kit requires a real model directory.');
  }

  const rawFiles = await listFolderFiles(root);
  if (!rawFiles.length) throw new Error('Model directory contains no files to release.');
  rawFiles.sort((a, b) => canonicalUtf8Compare(a.path, b.path));

  const files = [];
  const riskyFiles = [];
  const pythonFiles = [];
  let totalBytes = 0;

  for (const f of rawFiles) {
    if (signal?.aborted) throw new Error('Seedbox preparation cancelled.');
    const abs = path.join(root, f.path);
    const [digest, safety] = await Promise.all([
      sha256File(abs, { signal }),
      analyzeFileSafety(abs),
    ]);
    totalBytes += f.size;
    if (safety.verdict === 'risky-format') riskyFiles.push(f.path);
    if (safety.format === 'python' || /\.py$/i.test(f.path)) pythonFiles.push(f.path);
    files.push({
      path: f.path,
      size: f.size,
      sha256: digest,
      format: safety.format,
      verdict: safety.verdict,
    });
  }

  const oms = await verifyOmsBundle(root, { signal });
  const pieceLength = canonicalPieceLength(totalBytes);
  const swarmName = canonicalTorrentName({ repoId, fallbackName: path.basename(root) });

  const manifest = {
    schema: SEEDBOX_KIT_SCHEMA,
    createdAt: new Date().toISOString(),
    orgName: String(orgName || '').slice(0, 120),
    repoId: String(repoId || '').slice(0, 160),
    revision: String(revision || '').slice(0, 80),
    license: String(license || '').slice(0, 80),
    swarm: {
      canonicalName: swarmName,
      pieceLength,
      totalBytes,
      fileCount: files.length,
      hfWebSeedEligible: Boolean(repoId && /^[a-f0-9]{40}$/i.test(revision)),
    },
    safety: {
      riskyFiles,
      pythonFiles,
      omsSigned: oms.verdict === 'verified-key' || oms.verdict === 'verified-bundle',
      omsVerdict: oms.verdict,
      omsSigner: oms.signer || '',
      readyForPublicSwarm: riskyFiles.length === 0,
    },
    files,
  };

  const sha256Sums = files.map(f => `${f.sha256}  ${f.path}`).join('\n') + '\n';
  const safeServiceName = swarmName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'model';
  const composeYaml = [
    '# FrostByte AI Lab Day-One Dual-Network Seedbox (BitTorrent + IPFS)',
    `# Release: ${repoId || swarmName}${revision ? `@${revision.slice(0, 12)}` : ''}`,
    `# Canonical piece length: ${pieceLength} bytes (${files.length} files, ${totalBytes} bytes)`,
    'services:',
    `  frostbyte-ipfs-${safeServiceName}:`,
    '    image: ipfs/kubo:v0.43.0',
    '    restart: unless-stopped',
    '    ports:',
    '      - "4001:4001/tcp"',
    '      - "4001:4001/udp"',
    '    volumes:',
    `      - "${root}:/export/model:ro"`,
    '      - ipfs_data:/data/ipfs',
    '    command: ["daemon", "--migrate=true"]',
    '',
    `  frostbyte-seed-${safeServiceName}:`,
    '    image: node:22-alpine',
    '    restart: unless-stopped',
    '    network_mode: host',
    '    volumes:',
    `      - "${root}:/models/${swarmName}:ro"`,
    '    command: ["npx", "-y", "webtorrent-cli", "seed", "/models/' + swarmName + '", "--pieceLength", "' + pieceLength + '"]',
    '',
    'volumes:',
    '  ipfs_data:',
    '',
  ].join('\n');

  const readmeMd = [
    `# FrostByte Lab Launch Kit — ${repoId || swarmName}`,
    '',
    `- **Canonical Swarm Name:** \`${swarmName}\``,
    `- **Canonical Piece Length:** \`${pieceLength}\` bytes`,
    `- **Files / Total Bytes:** ${files.length} files (${totalBytes} bytes)`,
    `- **OpenSSF Model Signing (OMS):** ${oms.verdict}${oms.signer ? ` (${oms.signer})` : ''}`,
    `- **Format Safety Pre-Flight:** ${riskyFiles.length === 0 ? 'PASS (no code-executing pickle/template files)' : `BLOCKED (${riskyFiles.join(', ')})`}`,
    ...(pythonFiles.length ? [`- **Custom Python (\`trust_remote_code\`):** ${pythonFiles.join(', ')}`] : []),
    '',
    '## Day-One Distribution Commands',
    '',
    '```bash',
    '# 1. Verify all weight hashes locally',
    'sha256sum -c SHA256SUMS',
    '',
    '# 2. Bring up dual BitTorrent + IPFS seedbox',
    'docker compose -f docker-compose.seedbox.yml up -d',
    '```',
    '',
  ].join('\n');

  const written = [];
  if (outDir) {
    const dest = path.resolve(outDir);
    await fs.mkdir(dest, { recursive: true });
    await fs.writeFile(path.join(dest, 'frostbyte-seedbox.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await fs.writeFile(path.join(dest, 'SHA256SUMS'), sha256Sums, 'utf8');
    await fs.writeFile(path.join(dest, 'docker-compose.seedbox.yml'), composeYaml, 'utf8');
    await fs.writeFile(path.join(dest, 'README-LAUNCH.md'), readmeMd, 'utf8');
    written.push('frostbyte-seedbox.json', 'SHA256SUMS', 'docker-compose.seedbox.yml', 'README-LAUNCH.md');
  }

  return {
    manifest,
    sha256Sums,
    composeYaml,
    readmeMd,
    outDir: outDir ? path.resolve(outDir) : '',
    written,
  };
}
