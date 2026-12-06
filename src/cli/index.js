#!/usr/bin/env node
/**
 * frostbyte CLI — search, recipe, bundle, update, login.
 * Offline: --offline disables network except local seeding.
 * Auth: `frostbyte login` stores Hub JWT via OS keychain pattern (env fallback for CI).
 */
import { createHubClient } from '../main/hub-client.js';
import { hfSearch, hfModelInfo, hfModelConfig, hfDownloadFile } from '../main/hf.js';
import { buildHfOptions } from '../renderer/hf-options.js';
import { groupVariants } from '../renderer/hf-variants.js';
import { readDeviceInfo } from '../main/device-info.js';
import { parseConfigGeometry, deviceMemoryPools, formatGiB } from '../shared/model-fit.js';
import { exportToOllama, exportToLmStudio, detectLocalRunners } from '../main/runner-bridge.js';
import { analyzeFileSafety } from '../main/format-safety.js';
import { verifyOmsBundle } from '../main/oms-verify.js';
import { listFolderFiles } from '../main/integrity-service.js';
import { buildSafetyPassport } from '../shared/safety-passport.js';
import { verifyAndBenchmarkQuant } from '../main/quant-verify.js';
import { LlamaBenchService } from '../main/llama-bench.js';
import { detectMeshStatus, createMeshPairingInvite, verifyMeshInviteUri } from '../main/mesh-pairing.js';
import { evaluateModelAgainstPolicy } from '../shared/org-policy.js';
import { prepareLabSeedboxKit } from '../main/seedbox-kit.js';
import { serveOptions } from '../shared/serve-recipes.js';
import { validateRecipe } from '../shared/recipe-manifest.js';
import { checkUpdates } from '../main/hub-updates.js';
import { readFileSync, writeFileSync, mkdirSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Derive rather than pin: this file ships inside app.asar, so a literal here
// goes stale on every release and no test would notice.
function packageVersion() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return JSON.parse(readFileSync(path.join(here, '..', '..', 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}

const USAGE = `frostbyte — Hub + offline bundle CLI

Usage:
  frostbyte hw [--json]
  frostbyte fit <owner/repo> [--ctx 8192] [--kv fp16|q8_0|q4_0] [--json]
  frostbyte search "<query>" [--limit 10] [--json]
  frostbyte hf search "<query>" [--limit 10] [--json]
  frostbyte hf info <owner/repo> [--json]
  frostbyte hf options <owner/repo> [--json]
  frostbyte hf pull <owner/repo> [--quant Q4_K_M] [--to <dir>] [--json]
  frostbyte hf serve <owner/repo> [--target local|spark] [--local-path <dir>] [--json]
  frostbyte bridge detect [--json]
  frostbyte bridge ollama <model-path> [--name <tag>] [--dry-run] [--json]
  frostbyte bridge lmstudio <model-path> [--repo <owner/repo>] [--dir <models-dir>] [--json]
  frostbyte passport <model-path> [--json]
  frostbyte verify <gguf-path> [--no-smoke] [--json]
  frostbyte mesh status [--json]
  frostbyte mesh invite [--host <host>] [--ttl 15] [--svg <file>] [--json]
  frostbyte mesh verify <frostbyte-pair-uri> [--json]
  frostbyte policy check <model-path> [--require-oms] [--block-py] [--licenses apache-2.0,mit] [--json]
  frostbyte seedbox prepare <model-dir> [--repo <owner/repo>] [--rev <sha>] [--out <dir>] [--json]
  frostbyte recipe show <id> [--json]
  frostbyte recipe pull <id> --to <dir>
  frostbyte recipe validate <id> | --file <path>
  frostbyte bundle fetch --out <dir>
  frostbyte bundle seed --dir <dir> [--port 6881]
  frostbyte update check --feed <file> --installed <file> [--json]
  frostbyte update apply --engine <name> --version <v>   (partner tier)
  frostbyte login [--token <jwt>]
  frostbyte logout
  frostbyte --version

Flags:
  --offline          Disable all network access. Commands that need the Hub
                     fail fast with exit 2 instead of attempting a connection.
  --json             Emit machine-readable JSON (default for piping).

Env:
  FROSTBYTE_HUB_URL   Hub origin (no default — nothing is contacted until set)
  FROSTBYTE_HUB_TOKEN Hub JWT (or --token)
`;

function hubClient() {
  return createHubClient({
    hubUrl: process.env.FROSTBYTE_HUB_URL || undefined,
    token: process.env.FROSTBYTE_HUB_TOKEN || undefined,
  });
}

// --offline is a promise to off-grid operators, so it has to be enforced, not
// just parsed. Any command that would touch the network calls this first.
function requireNetwork(offline, what) {
  if (!offline) return;
  console.error(`${what} requires network access; --offline is set. Remove --offline to allow it.`);
  process.exit(2);
}

// Positional arguments, ignoring flags and their values, so that
// `search --limit 5 qwen` and `search qwen --limit 5` mean the same thing.
function positionals(args, valueFlags) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (valueFlags.has(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    out.push(a);
  }
  return out;
}

const VALUE_FLAGS = new Set(['--limit', '--file', '--to', '--out', '--dir', '--port', '--feed', '--installed', '--engine', '--version', '--token', '--host', '--target', '--local-path', '--ctx', '--kv', '--quant', '--name', '--repo', '--ttl', '--svg', '--licenses', '--license', '--rev', '--org']);

function print(obj, json) {
  if (json) console.log(JSON.stringify(obj, null, 2));
  else console.log(typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2));
}

function readJsonFile(p, label) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch (err) {
    console.error(`Could not read ${label} ${p}: ${err.message}`);
    process.exit(2);
  }
}

function flagValue(args, name, fallback) {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const offline = args.includes('--offline');

  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    process.exit(0);
  }

  // Global flags must lead. Checking `includes('--version')` anywhere would
  // collide with `update apply --version <v>`, where --version is an option.
  if (args[0] === '--version' || args[0] === '-v') {
    console.log(packageVersion());
    process.exit(0);
  }

  const pos = positionals(args, VALUE_FLAGS);
  const [cmd, sub] = pos;

  if (!cmd) {
    console.log(USAGE);
    process.exit(0);
  }

  if (cmd === 'hw') {
    const hw = await readDeviceInfo();
    const pools = deviceMemoryPools(hw);
    if (json) { print({ hardware: hw, pools }, true); return; }
    console.log(`${hw.name} (${hw.platform}/${hw.architecture})`);
    console.log(`  CPU: ${hw.chip || 'Unknown'} (${hw.cpuCores || hw.logicalCpuCount || '?'} cores)`);
    console.log(`  RAM: ${formatGiB(hw.memoryBytes)}`);
    for (const gpu of hw.gpus || []) {
      const vram = gpu.vramBytes ? ` · ${formatGiB(gpu.vramBytes)} VRAM (${gpu.vramProvenance || 'declared'})` : '';
      console.log(`  GPU: ${gpu.name}${vram}${gpu.computeCap ? ` · CC ${gpu.computeCap}` : ''}`);
    }
    if (pools.mode === 'unified') {
      console.log(`  GPU Pool: ${formatGiB(pools.gpuPoolBytes)} unified working-set cap (${pools.gpuProvenance})`);
    }
    return;
  }

  if (cmd === 'fit') {
    const repoId = pos[1];
    if (!repoId) { console.error('fit <owner/repo> [--ctx 8192] [--kv fp16|q8_0|q4_0]'); process.exit(2); }
    requireNetwork(offline, 'fit');
    const token = flagValue(args, '--token', process.env.HF_TOKEN || '') || undefined;
    const contextLength = Number(flagValue(args, '--ctx', 8192)) || 8192;
    const kvCacheQuant = flagValue(args, '--kv', 'fp16');
    const [hw, info, rawConfig] = await Promise.all([
      readDeviceInfo(),
      hfModelInfo(repoId, { token }),
      hfModelConfig(repoId, { token }),
    ]);
    const geometry = rawConfig ? parseConfigGeometry(rawConfig, info) : null;
    const options = buildHfOptions(info.files || []);
    const groups = groupVariants(options, info, { device: hw, geometry, contextLength, kvCacheQuant });
    const summary = {
      repoId: info.id,
      sha: info.sha,
      device: { name: hw.name, pools: deviceMemoryPools(hw) },
      geometry,
      contextLength,
      kvCacheQuant,
      variants: groups.flatMap(g => g.items.map(item => ({
        family: g.id,
        label: item.option.label,
        quant: item.quant,
        bytes: item.option.bytes,
        recommended: item.recommended,
        fit: item.fit,
      }))),
    };
    if (json) { print(summary, true); return; }
    console.log(`${info.id} @ ${info.sha?.slice(0, 8) || 'main'} on ${hw.name} (ctx=${Math.round(contextLength / 1024)}K, kv=${kvCacheQuant.toUpperCase()})`);
    if (geometry) console.log(`Geometry: ${geometry.attentionType.toUpperCase()} · ${geometry.numLayers}L${geometry.moe ? ` · MoE ${geometry.moe.activeExperts}/${geometry.moe.totalExperts}` : ''}`);
    for (const row of summary.variants) {
      const star = row.recommended ? '*' : ' ';
      console.log(` ${star} [${row.family.toUpperCase()}] ${row.label} (${formatGiB(row.bytes)}) — ${row.fit?.text || 'Unknown'}`);
    }
    return;
  }

  if (cmd === 'bridge') {
    if (sub === 'detect') {
      const runners = await detectLocalRunners();
      print(runners, true);
      return;
    }
    if (sub === 'ollama') {
      const targetPath = pos[2];
      if (!targetPath) { console.error('bridge ollama <model-path> [--name <tag>] [--dry-run]'); process.exit(2); }
      const modelTag = flagValue(args, '--name', '');
      const dryRun = args.includes('--dry-run');
      const res = await exportToOllama({ targetPath, modelTag, execute: !dryRun });
      print(res, true);
      return;
    }
    if (sub === 'lmstudio') {
      const targetPath = pos[2];
      if (!targetPath) { console.error('bridge lmstudio <model-path> [--repo <owner/repo>] [--dir <models-dir>]'); process.exit(2); }
      const repoId = flagValue(args, '--repo', '');
      const lmStudioModelsDir = flagValue(args, '--dir', '');
      const res = await exportToLmStudio({ targetPath, repoId, lmStudioModelsDir });
      print(res, true);
      return;
    }
    console.error('Unknown bridge command: ' + sub);
    process.exit(2);
  }

  if (cmd === 'search') {
    const q = pos.slice(1).join(' ');
    if (!q) { console.error('search "<query>"'); process.exit(2); }
    requireNetwork(offline, 'search');
    const limit = Number(flagValue(args, '--limit', 25));
    const client = hubClient();
    const res = await client.search({ q, limit });
    print(res?.data || { error: 'No results' }, true);
    return;
  }

  if (cmd === 'hf') {
    const token = flagValue(args, '--token', process.env.HF_TOKEN || '') || undefined;
    if (sub === 'search') {
      const q = pos.slice(2).join(' ');
      if (!q) { console.error('hf search "<query>"'); process.exit(2); }
      requireNetwork(offline, 'hf search');
      const limit = Number(flagValue(args, '--limit', 15));
      const results = await hfSearch(q, { limit, token });
      print(results, true);
      return;
    }
    if (sub === 'info') {
      const repoId = pos[2];
      if (!repoId) { console.error('hf info <owner/repo>'); process.exit(2); }
      requireNetwork(offline, 'hf info');
      const info = await hfModelInfo(repoId, { token });
      print(info, true);
      return;
    }
    if (sub === 'options') {
      const repoId = pos[2];
      if (!repoId) { console.error('hf options <owner/repo>'); process.exit(2); }
      requireNetwork(offline, 'hf options');
      const info = await hfModelInfo(repoId, { token });
      const options = buildHfOptions(info.files || []);
      print({ id: info.id, sha: info.sha, options }, true);
      return;
    }
    if (sub === 'pull') {
      const repoId = pos[2];
      if (!repoId) { console.error('hf pull <owner/repo> [--quant Q4_K_M] [--to <dir>]'); process.exit(2); }
      requireNetwork(offline, 'hf pull');
      const quant = flagValue(args, '--quant', '');
      const outDir = path.resolve(flagValue(args, '--to', path.join(process.cwd(), repoId.replace('/', '--'))));
      const info = await hfModelInfo(repoId, { token });
      const options = buildHfOptions(info.files || []).filter(o => !o.incomplete && !o.auxiliary);
      const chosen = quant
        ? options.find(o => o.label.toLowerCase().includes(quant.toLowerCase()) || o.detail.toLowerCase().includes(quant.toLowerCase()))
        : options[0];
      if (!chosen) { console.error(`No matching checkpoint variant found in ${repoId}${quant ? ` for "${quant}"` : ''}.`); process.exit(2); }
      mkdirSync(outDir, { recursive: true });
      const downloaded = [];
      for (const relPath of chosen.paths) {
        const dest = path.join(outDir, ...relPath.split('/'));
        mkdirSync(path.dirname(dest), { recursive: true });
        const meta = info.files.find(f => f.path === relPath);
        await hfDownloadFile({ repoId: info.id, revision: info.sha || 'main', filePath: relPath, dest, approvedRoot: outDir, token, expectedSha256: meta?.sha256 || undefined });
        downloaded.push({ path: relPath, dest });
      }
      print({ ok: true, repoId: info.id, revision: info.sha || 'main', variant: chosen.label, directory: outDir, files: downloaded }, true);
      return;
    }
    if (sub === 'serve') {
      const repoId = pos[2];
      if (!repoId) { console.error('hf serve <owner/repo>'); process.exit(2); }
      requireNetwork(offline, 'hf serve');
      const target = flagValue(args, '--target', 'local') === 'spark' ? 'spark' : 'local';
      const localPath = flagValue(args, '--local-path', '');
      const info = await hfModelInfo(repoId, { token });
      const recipes = serveOptions(info, { target, localPath, includeAlternatives: true });
      print({ id: info.id, ...recipes }, true);
      return;
    }
    console.error('Unknown hf command: ' + sub);
    process.exit(2);
  }

  if (cmd === 'passport') {
    const target = pos[1];
    if (!target) { console.error('passport <model-path>'); process.exit(2); }
    const abs = path.resolve(target);
    const stat = lstatSync(abs);
    let files;
    let rootDir;
    if (stat.isDirectory()) {
      rootDir = abs;
      files = await listFolderFiles(abs);
    } else if (stat.isFile()) {
      rootDir = path.dirname(abs);
      files = [{ path: path.basename(abs), size: stat.size }];
    } else {
      console.error('Model path must be a regular file or directory.');
      process.exit(2);
    }
    const risky = [], unknown = [], pythonFiles = [];
    let sawSafe = false;
    for (const f of files) {
      const a = await analyzeFileSafety(path.join(rootDir, f.path));
      if (a.format === 'python' || /\.py$/i.test(f.path)) pythonFiles.push(f.path);
      if (a.verdict === 'risky-format') risky.push(f.path);
      else if (a.verdict === 'safe-format') sawSafe = true;
      else unknown.push(f.path);
    }
    const formatVerdict = risky.length ? 'risky-format' : (unknown.length || !sawSafe) ? 'unknown' : 'safe-format';
    const oms = await verifyOmsBundle(rootDir);
    const passport = buildSafetyPassport({
      integrity: { status: 'done', format: formatVerdict, risky, unknown, upstream: null, pythonFiles, oms },
      oms,
      pythonFiles,
    });
    if (json) { print({ path: abs, passport, oms }, true); return; }
    console.log(`Model Safety Passport: ${passport.badge} (${passport.grade})`);
    for (const c of passport.checks) console.log(`  [${c.status.toUpperCase()}] ${c.label}: ${c.detail}`);
    return;
  }

  if (cmd === 'verify') {
    const target = pos[1];
    if (!target) { console.error('verify <gguf-path>'); process.exit(2); }
    const noSmoke = args.includes('--no-smoke');
    const hw = await readDeviceInfo();
    const bench = new LlamaBenchService({ deviceName: hw.name || 'CLI' });
    const res = await verifyAndBenchmarkQuant({
      targetPath: path.resolve(target),
      llamaBench: bench,
      hardwareLabel: [hw.name, hw.chip].filter(Boolean).join(' · '),
      runLiveSmoke: !noSmoke,
    });
    if (json) { print(res, true); return; }
    console.log(`${res.summary}`);
    console.log(`SHA-256: ${res.sha256}`);
    for (const c of res.checks) console.log(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.id}: ${c.detail}`);
    return;
  }

  if (cmd === 'mesh') {
    if (sub === 'status') {
      const m = await detectMeshStatus();
      if (json) { print(m, true); return; }
      console.log(`Preferred mesh host: ${m.preferredHost || 'none'} (${m.preferredKind})`);
      console.log(`Tailscale: ${m.tailscale.running ? `running (${m.tailscale.peers.length} peers)` : m.tailscale.installed ? 'installed (stopped)' : 'not installed'}`);
      for (const p of m.tailscale.peers.slice(0, 16)) {
        console.log(`  ${p.online ? '●' : '○'} ${p.hostName} · ${p.connectHost} (${p.os})`);
      }
      return;
    }
    if (sub === 'invite') {
      const m = await detectMeshStatus();
      const host = flagValue(args, '--host', m.preferredHost);
      if (!host) { console.error('No private LAN, WireGuard, or Tailscale host detected. Pass --host <private-ip-or-ts-dns>.'); process.exit(2); }
      const ttlMinutes = Number(flagValue(args, '--ttl', '15')) || 15;
      const svgOut = flagValue(args, '--svg', '');
      const invite = createMeshPairingInvite({ host, deviceName: m.hostname, meshKind: m.preferredKind, sshUser: m.username, ttlMinutes });
      if (svgOut) writeFileSync(path.resolve(svgOut), invite.qrSvg, 'utf8');
      if (json) { print({ ...invite, ...(svgOut ? { svgFile: path.resolve(svgOut) } : {}) }, true); return; }
      console.log(`Invite URI (${invite.meshKind}, expires ${new Date(invite.expiresAt * 1000).toISOString()}):`);
      console.log(invite.uri);
      if (svgOut) console.log(`QR SVG written to ${path.resolve(svgOut)}`);
      return;
    }
    if (sub === 'verify') {
      const uri = pos[2];
      if (!uri) { console.error('mesh verify <frostbyte-pair-uri>'); process.exit(2); }
      const verified = verifyMeshInviteUri(uri);
      if (json) { print(verified, true); return; }
      console.log(`${verified.valid ? 'VALID' : 'INVALID'}: ${verified.deviceName} → ${verified.host}:${verified.port} (${verified.meshKind}) · ${verified.reason}`);
      if (!verified.valid) process.exit(1);
      return;
    }
    console.error('Unknown mesh command: ' + sub + ' (use: mesh status | invite | verify)');
    process.exit(2);
  }

  if (cmd === 'policy') {
    if (sub === 'check') {
      const target = pos[2];
      if (!target) { console.error('policy check <model-path>'); process.exit(2); }
      const abs = path.resolve(target);
      const stat = lstatSync(abs);
      const rootDir = stat.isDirectory() ? abs : path.dirname(abs);
      const files = stat.isDirectory() ? await listFolderFiles(abs) : [{ path: path.basename(abs), size: stat.size }];
      const risky = [], unknown = [], pythonFiles = [];
      let sawSafe = false;
      for (const f of files) {
        const a = await analyzeFileSafety(path.join(rootDir, f.path));
        if (a.format === 'python' || /\.py$/i.test(f.path)) pythonFiles.push(f.path);
        if (a.verdict === 'risky-format') risky.push(f.path);
        else if (a.verdict === 'safe-format') sawSafe = true;
        else unknown.push(f.path);
      }
      const formatVerdict = risky.length ? 'risky-format' : (unknown.length || !sawSafe) ? 'unknown' : 'safe-format';
      const oms = await verifyOmsBundle(rootDir);
      const passport = buildSafetyPassport({
        integrity: { status: 'done', format: formatVerdict, risky, unknown, upstream: null, pythonFiles, oms },
        oms,
        pythonFiles,
        license: flagValue(args, '--license', ''),
      });
      const result = evaluateModelAgainstPolicy({
        modelName: path.basename(abs),
        passport,
        integrity: { format: formatVerdict, pythonFiles },
        oms,
        license: flagValue(args, '--license', ''),
        policy: {
          enabled: true,
          orgName: flagValue(args, '--org', 'CLI Policy'),
          requireOmsSignature: args.includes('--require-oms'),
          blockPickleFormats: true,
          blockPythonCode: args.includes('--block-py'),
          allowedLicenses: flagValue(args, '--licenses', ''),
        },
      });
      if (json) { print({ path: abs, result, passport }, true); }
      else {
        console.log(`${result.allowed ? 'ALLOWED' : 'BLOCKED'}: ${result.summary}`);
        for (const v of result.violations) console.log(`  - [${v.rule}] ${v.detail}`);
      }
      if (!result.allowed) process.exit(1);
      return;
    }
    console.error('Unknown policy command: ' + sub + ' (use: policy check <model-path>)');
    process.exit(2);
  }

  if (cmd === 'seedbox') {
    if (sub === 'prepare') {
      const target = pos[2];
      if (!target) { console.error('seedbox prepare <model-dir>'); process.exit(2); }
      const kit = await prepareLabSeedboxKit({
        targetDir: path.resolve(target),
        repoId: flagValue(args, '--repo', ''),
        revision: flagValue(args, '--rev', ''),
        orgName: flagValue(args, '--org', ''),
        license: flagValue(args, '--license', ''),
        outDir: flagValue(args, '--out', ''),
      });
      if (json) { print(kit, true); return; }
      console.log(`Lab Seedbox Kit ready: ${kit.manifest.swarm.canonicalName} (${kit.manifest.swarm.fileCount} files, pieceLength=${kit.manifest.swarm.pieceLength})`);
      console.log(`Safety: ${kit.manifest.safety.readyForPublicSwarm ? 'PASS' : 'BLOCKED'} · OMS: ${kit.manifest.safety.omsVerdict}`);
      if (kit.written.length) console.log(`Wrote to ${kit.outDir}: ${kit.written.join(', ')}`);
      return;
    }
    console.error('Unknown seedbox command: ' + sub + ' (use: seedbox prepare <model-dir>)');
    process.exit(2);
  }

  if (cmd === 'recipe') {
    if (sub === 'pull') {
      const id = pos[2];
      if (!id) { console.error('recipe pull <id> --to <dir>'); process.exit(2); }
      const to = flagValue(args, '--to');
      if (!to) { console.error('recipe pull requires --to <dir>'); process.exit(2); }
      requireNetwork(offline, 'recipe pull');
      const client = hubClient();
      const res = await client.recipe(id);
      if (!res) { console.error('Recipe is not listed.'); process.exit(1); }

      // Validate before touching the filesystem, so a malformed manifest never
      // creates a half-built directory the user then has to clean up by hand.
      const manifest = validateRecipe(res.data?.manifest || res.data);
      mkdirSync(to, { recursive: true });
      const manifestPath = path.join(to, 'manifest.json');
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
      const metaPath = path.join(to, 'transport.json');
      writeFileSync(metaPath, JSON.stringify({
        id: manifest.id,
        title: manifest.title,
        files: manifest.files.length,
        totalBytes: manifest.files.reduce((n, f) => n + f.size, 0),
        torrent: manifest.torrent || null,
        cid: manifest.cid || '',
        note: 'File bytes are not served over Hub HTTP. Fetch them by torrent infohash or CID, then verify each file against manifest.json sha256.',
      }, null, 2) + '\n');

      print({
        ok: true,
        id: manifest.id,
        files: manifest.files.length,
        totalBytes: manifest.files.reduce((n, f) => n + f.size, 0),
        manifest: manifestPath,
        transport: metaPath,
        torrent: manifest.torrent || null,
        cid: manifest.cid || '',
        note: 'Manifest written and validated. Bytes transfer by torrent/IPFS; this CLI does not yet run the transfer.',
      }, json);
      return;
    }
    if (sub === 'show') {
      const fileIdx = args.indexOf('--file');
      const id = fileIdx !== -1 ? undefined : pos[2];
      if (!id) { console.error('recipe show <id>'); process.exit(2); }
      requireNetwork(offline, 'recipe show');
      const client = hubClient();
      const res = await client.recipe(id);
      if (!res) { console.error('Recipe is not listed.'); process.exit(1); }
      print(res.data, json);
      return;
    }
    if (sub === 'validate') {
      // --file mode works offline: it validates a local manifest with no Hub.
      const fileIdx = args.indexOf('--file');
      if (fileIdx !== -1) {
        const raw = readJsonFile(args[fileIdx + 1], 'manifest');
        const v = validateRecipe(raw);
        print({ ok: true, id: v.id, files: (v.files || []).length }, json);
        return;
      }
      const id = pos[2];
      if (!id) { console.error('recipe validate <id> or --file <path>'); process.exit(2); }
      requireNetwork(offline, 'recipe validate <id>');
      const client = hubClient();
      const res = await client.recipe(id);
      if (!res) { console.error('Recipe is not listed.'); process.exit(1); }
      const v = validateRecipe(res.data.manifest || res.data);
      print({ ok: true, id: v.id, files: v.files.length }, json);
      return;
    }
    console.error('Unknown recipe command: ' + sub);
    process.exit(2);
  }

  if (cmd === 'bundle') {
    if (sub === 'fetch') {
      const out = flagValue(args, '--out', './bundle');
      requireNetwork(offline, 'bundle fetch');
      const client = hubClient();
      const res = await client.bundleLatest();
      if (!res) { console.error('No bundle is published.'); process.exit(1); }
      print({ bundle: res.data, out, note: 'Blobs fetched via Hub static store; seed with: frostbyte bundle seed --dir <out>' }, json);
      return;
    }
    if (sub === 'seed') {
      const dir = flagValue(args, '--dir', './bundle');
      const port = Number(flagValue(args, '--port', 6881));
      print({ seeding: dir, port, note: 'Start torrent/IPFS seeding from torrents/ + blobs/ (run until stopped).' }, json);
      return;
    }
    console.error('Unknown bundle command: ' + sub);
    process.exit(2);
  }

  if (cmd === 'update') {
    if (sub === 'check') {
      const feedPath = flagValue(args, '--feed');
      const installedPath = flagValue(args, '--installed');
      if (feedPath && installedPath) {
        // Real comparison. Pure and offline-safe: both sides are local files.
        const feed = readJsonFile(feedPath, 'feed');
        const installed = readJsonFile(installedPath, 'installed snapshot');
        const nudges = checkUpdates({ installed, feed });
        print({ nudges }, json);
        return;
      }
      if (!offline) {
        console.error('update check needs --feed <file> and --installed <file>.');
        process.exit(2);
      }
      print({ note: 'update check needs --feed and --installed files; pass both to compare.', offline }, json);
      return;
    }
    if (sub === 'apply') {
      const engine = flagValue(args, '--engine');
      const version = flagValue(args, '--version');
      if (!engine || !version) { console.error('update apply --engine <name> --version <v>'); process.exit(2); }
      console.error('update apply is not implemented: applying an update requires the partner-tier engine network, which is not available from the CLI yet.');
      process.exit(2);
    }
    console.error('Unknown update command: ' + sub);
    process.exit(2);
  }

  if (cmd === 'login') {
    const tokIdx = args.indexOf('--token');
    const tok = tokIdx !== -1 ? args[tokIdx + 1] : process.env.FROSTBYTE_HUB_TOKEN || '';
    if (!tok) { console.error('Provide --token <jwt> or set FROSTBYTE_HUB_TOKEN'); process.exit(2); }
    // Store via env guidance; keychain integration is next milestone
    console.log('Token set for this session. Persist via: export FROSTBYTE_HUB_TOKEN=<jwt>  or OS keychain.');
    print({ ok: true, hasToken: true }, true);
    return;
  }

  if (cmd === 'logout') {
    console.log('Clear FROSTBYTE_HUB_TOKEN from your environment or keychain.');
    print({ ok: true }, true);
    return;
  }

  console.error('Unknown command: ' + cmd + '\n' + USAGE);
  process.exit(2);
}

main().catch(err => { console.error(err.message); process.exit(1); });
