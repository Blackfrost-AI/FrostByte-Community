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
import { validateHfRepoId } from './hf.js';

export const SEEDBOX_KIT_SCHEMA = 'frostbyte.seedbox-kit.v1';

/** Strip control characters (including CR/LF) and bound length for text that
 * ends up in generated comments, YAML, or README content. */
function cleanText(value, max) {
  return String(value ?? '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Markdown-safe inline text (no control chars, no backticks or fences). */
function mdInline(value, max) {
  return cleanText(value, max).replace(/`/g, "'").replace(/[<>]/g, '');
}

/** JSON-encoded string literal is a valid YAML double-quoted scalar and escapes
 * quotes, backslashes and control characters. */
function yamlQuote(value) {
  return JSON.stringify(String(value ?? ''));
}

/** GNU coreutils sha256sum line format, escaping filename backslash/newlines. */
function sha256SumLine(sha256, relPath) {
  const p = String(relPath);
  if (/[\\\n\r]/.test(p)) {
    const escaped = p.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
    return `\\${sha256}  ${escaped}`;
  }
  return `${sha256}  ${p}`;
}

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
  // Validate/sanitize caller-supplied release identity before it is
  // interpolated into YAML, README, or checksum files.
  const cleanRepoId = cleanText(repoId, 200);
  if (cleanRepoId) validateHfRepoId(cleanRepoId);
  const rawRevision = cleanText(revision, 80);
  const safeRevision = /^[A-Za-z0-9._-]{1,80}$/.test(rawRevision) ? rawRevision : '';
  const safeOrgName = cleanText(orgName, 120);
  const safeLicense = cleanText(license, 80);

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
  const swarmName = canonicalTorrentName({ repoId: cleanRepoId, fallbackName: path.basename(root) });
  const safeSwarmName = cleanText(swarmName, 180) || 'frostbyte-collection';

  const manifest = {
    schema: SEEDBOX_KIT_SCHEMA,
    createdAt: new Date().toISOString(),
    orgName: safeOrgName,
    repoId: cleanRepoId.slice(0, 160),
    revision: safeRevision,
    license: safeLicense,
    swarm: {
      canonicalName: safeSwarmName,
      pieceLength,
      totalBytes,
      fileCount: files.length,
      hfWebSeedEligible: Boolean(cleanRepoId && /^[a-f0-9]{40}$/i.test(safeRevision)),
    },
    safety: {
      riskyFiles,
      pythonFiles,
      omsSigned: oms.verdict === 'verified-key' || oms.verdict === 'verified-bundle',
      omsVerdict: oms.verdict,
      omsSigner: oms.signer || '',
      readyForPublicSwarm: riskyFiles.length === 0 && pythonFiles.length === 0,
    },
    files,
  };

  const sha256Sums = files.map(f => sha256SumLine(f.sha256, f.path)).join('\n') + '\n';
  const safeServiceName = safeSwarmName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'model';
  const releaseLabel = cleanText(cleanRepoId || safeSwarmName, 200);
  const containerModelPath = `/models/${safeSwarmName}`;
  const composeYaml = [
    '# FrostByte AI Lab Day-One Dual-Network Seedbox (BitTorrent + IPFS)',
    `# Release: ${releaseLabel}${safeRevision ? `@${safeRevision.slice(0, 12)}` : ''}`,
    `# Canonical piece length: ${pieceLength} bytes (${files.length} files, ${totalBytes} bytes)`,
    'services:',
    `  frostbyte-ipfs-${safeServiceName}:`,
    '    image: ipfs/kubo:v0.43.0',
    '    restart: unless-stopped',
    '    ports:',
    '      - "4001:4001/tcp"',
    '      - "4001:4001/udp"',
    '    volumes:',
    `      - ${yamlQuote(`${root}:/export/model:ro`)}`,
    '      - ipfs_data:/data/ipfs',
    '    command: ["daemon", "--migrate=true"]',
    '',
    `  frostbyte-seed-${safeServiceName}:`,
    '    image: node:22-alpine',
    '    restart: unless-stopped',
    '    network_mode: host',
    '    volumes:',
    `      - ${yamlQuote(`${root}:${containerModelPath}:ro`)}`,
    `    command: ${JSON.stringify(['npx', '-y', 'webtorrent-cli', 'seed', containerModelPath, '--pieceLength', String(pieceLength)])}`,
    '',
    'volumes:',
    '  ipfs_data:',
    '',
  ].join('\n');

  const readmeMd = [
    `# FrostByte Lab Launch Kit — ${mdInline(cleanRepoId || safeSwarmName, 200)}`,
    '',
    `- **Canonical Swarm Name:** \`${mdInline(safeSwarmName, 180)}\``,
    `- **Canonical Piece Length:** \`${pieceLength}\` bytes`,
    `- **Files / Total Bytes:** ${files.length} files (${totalBytes} bytes)`,
    `- **OpenSSF Model Signing (OMS):** ${mdInline(oms.verdict, 60)}${oms.signer ? ` (${mdInline(oms.signer, 240)})` : ''}`,
    `- **Format Safety Pre-Flight:** ${riskyFiles.length === 0
      ? (pythonFiles.length ? 'REVIEW (custom Python files listed below)' : 'PASS (no code-executing pickle/template files)')
      : `BLOCKED (${mdInline(riskyFiles.join(', '), 400)})`}`,
    ...(pythonFiles.length ? [`- **Custom Python (\`trust_remote_code\`):** ${mdInline(pythonFiles.join(', '), 400)}`] : []),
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
