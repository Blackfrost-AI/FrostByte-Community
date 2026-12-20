#!/usr/bin/env node
/**
 * frostbyte-mcp — stdio MCP server. Tools: hub_search, recipe_get, recipe_validate, model_resolve, transfer_start, update_check, bundle_info.
 * No auto-transfer: transfer_start returns an intent for user confirmation (mirrors src/main/transfers).
 */
import { createHubClient } from '../main/hub-client.js';
import { hfSearch, hfModelInfo, hfModelConfig } from '../main/hf.js';
import { buildHfOptions } from '../renderer/hf-options.js';
import { groupVariants } from '../renderer/hf-variants.js';
import { readDeviceInfo } from '../main/device-info.js';
import { parseConfigGeometry, deviceMemoryPools } from '../shared/model-fit.js';
import { Store } from '../main/store.js';
import { serveOptions } from '../shared/serve-recipes.js';
import { analyzeFileSafety } from '../main/format-safety.js';
import { verifyOmsBundle } from '../main/oms-verify.js';
import { listFolderFiles } from '../main/integrity-service.js';
import { buildSafetyPassport } from '../shared/safety-passport.js';
import { PreservationService } from '../main/preservation-service.js';
import { detectMeshStatus } from '../main/mesh-pairing.js';
import { GovernanceService } from '../main/governance-service.js';
import { prepareLabSeedboxKit } from '../main/seedbox-kit.js';
import { validateRecipe } from '../shared/recipe-manifest.js';
import { checkUpdates } from '../main/hub-updates.js';
import { createInterface } from 'node:readline';
import { readFileSync, lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Derive the version rather than pinning it: this package ships inside app.asar
// where ../../package.json resolves to the packaged manifest, and in the dev
// tree to the repo manifest. A literal here silently goes stale on every bump.
function packageVersion() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return JSON.parse(readFileSync(path.join(here, '..', '..', 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}
const SERVER_VERSION = packageVersion();

const tools = [
  { name: 'hub_search', description: 'Search Hub for models/recipes (exact, quant-preserving).', inputSchema: { type: 'object', properties: { q: { type: 'string' }, kind: { type: 'string' }, quant: { type: 'string' }, limit: { type: 'number' } }, required: [] } },
  { name: 'hardware_info', description: 'Inspect local machine CPU, RAM, discrete GPU VRAM, and Apple/DGX unified GPU working-set pools with provenance.', inputSchema: { type: 'object', properties: {}, required: [] } },
  { name: 'model_fit', description: 'Evaluate geometry-aware hardware fit (weights + KV cache + offload split) for a Hugging Face model on this computer.', inputSchema: { type: 'object', properties: { repoId: { type: 'string' }, contextLength: { type: 'number' }, kvCacheQuant: { type: 'string', enum: ['fp16', 'q8_0', 'q4_0'] } }, required: ['repoId'] } },
  { name: 'local_library', description: 'List models already downloaded or shared in the local FrostByte library.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: [] } },
  { name: 'model_safety_passport', description: 'Inspect a local model file or folder and return its 5-pillar Model Safety Passport (format safety, GGUF Jinja2, Zip64, .py trust_remote_code, OpenSSF OMS v1.0).', inputSchema: { type: 'object', properties: { targetPath: { type: 'string' } }, required: ['targetPath'] } },
  { name: 'preservation_status', description: 'Return local Preservation Autopilot policy, swarm extinction-risk counts, and non-transferable Seeder Impact.', inputSchema: { type: 'object', properties: {}, required: [] } },
  { name: 'mesh_status', description: 'Inspect read-only Tailscale tailnet peers and private local Personal Mesh pairing endpoints.', inputSchema: { type: 'object', properties: {}, required: [] } },
  { name: 'governance_check', description: 'Evaluate a local model directory against supply-chain governance policies (OMS signature, pickle ban, .py ban, SPDX license allowlist) and return audit status.', inputSchema: { type: 'object', properties: { targetPath: { type: 'string' }, license: { type: 'string' }, requireOmsSignature: { type: 'boolean' }, blockPythonCode: { type: 'boolean' }, allowedLicenses: { type: 'array', items: { type: 'string' } } }, required: ['targetPath'] } },
  { name: 'seedbox_plan', description: 'Generate an AI Lab day-one BitTorrent + IPFS release seedbox manifest and SHA256SUMS for a local model folder.', inputSchema: { type: 'object', properties: { targetDir: { type: 'string' }, repoId: { type: 'string' }, revision: { type: 'string' }, license: { type: 'string' } }, required: ['targetDir'] } },
  { name: 'hf_search', description: 'Search Hugging Face models with full file tree and grouped checkpoint options.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] } },
  { name: 'hf_model_options', description: 'Inspect a Hugging Face repository and return auto-bundled checkpoint/quant options (all shards + companion files) and serve recipes.', inputSchema: { type: 'object', properties: { repoId: { type: 'string' }, target: { type: 'string' }, localPath: { type: 'string' } }, required: ['repoId'] } },
  { name: 'recipe_get', description: 'Fetch a signed recipe manifest by id.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'recipe_validate', description: 'Validate a recipe manifest shape.', inputSchema: { type: 'object', properties: { manifest: { type: 'object' } }, required: ['manifest'] } },
  { name: 'model_resolve', description: 'Map intent (repoId/revision) to model variant + recipe.', inputSchema: { type: 'object', properties: { repoId: { type: 'string' }, revision: { type: 'string' }, files: { type: 'array' } }, required: ['repoId'] } },
  { name: 'transfer_start', description: 'Return a transfer intent (requires user approval; never auto-starts).', inputSchema: { type: 'object', properties: { id: { type: 'string' }, digest: { type: 'string' } }, required: ['id'] } },
  { name: 'update_check', description: 'Check engine/container/recipe updates against installed snapshot.', inputSchema: { type: 'object', properties: { installed: { type: 'object' }, feed: { type: 'object' } }, required: ['installed', 'feed'] } },
  { name: 'bundle_info', description: 'Bundle status (digest + pointer).', inputSchema: { type: 'object', properties: { etag: { type: 'string' } }, required: [] } },
];

function hub() {
  const hubUrl = process.env.FROSTBYTE_HUB_URL || process.env.HUB_URL || '';
  return createHubClient({ hubUrl: hubUrl || undefined, token: process.env.FROSTBYTE_HUB_TOKEN || process.env.HUB_TOKEN || undefined });
}

async function handleTool(name, args) {
  const client = hub();
  if (name === 'hub_search') {
    const res = await client.search({ q: args.q, kind: args.kind, quant: args.quant, limit: args.limit });
    return { content: [{ type: 'text', text: JSON.stringify(res?.data ?? res, null, 2) }] };
  }
  if (name === 'hardware_info') {
    const hardware = await readDeviceInfo();
    return { content: [{ type: 'text', text: JSON.stringify({ hardware, pools: deviceMemoryPools(hardware) }, null, 2) }] };
  }
  if (name === 'model_fit') {
    const token = process.env.HF_TOKEN || undefined;
    const contextLength = Number(args.contextLength) || 8192;
    const kvCacheQuant = args.kvCacheQuant || 'fp16';
    const [hardware, info, rawConfig] = await Promise.all([
      readDeviceInfo(),
      hfModelInfo(args.repoId, { token }),
      hfModelConfig(args.repoId, { token }),
    ]);
    const geometry = rawConfig ? parseConfigGeometry(rawConfig, info) : null;
    const options = buildHfOptions(info.files || []);
    const groups = groupVariants(options, info, { device: hardware, geometry, contextLength, kvCacheQuant });
    const variants = groups.flatMap(g => g.items.map(item => ({
      family: g.id, label: item.option.label, quant: item.quant, bytes: item.option.bytes, recommended: item.recommended, fit: item.fit,
    })));
    return { content: [{ type: 'text', text: JSON.stringify({ id: info.id, sha: info.sha, device: hardware.name, pools: deviceMemoryPools(hardware), geometry, variants }, null, 2) }] };
  }
  if (name === 'local_library') {
    const store = new Store();
    const q = String(args.query || '').trim().toLowerCase();
    const items = [...(store.state.downloadedItems || []), ...(store.getLibrary() || [])]
      .filter(row => !q || `${row.name || ''} ${row.repoId || ''} ${row.path || ''}`.toLowerCase().includes(q))
      .slice(0, 200)
      .map(row => ({ id: row.id || row.infohash, name: row.name, repoId: row.repoId || '', path: row.path, size: row.size || 0 }));
    return { content: [{ type: 'text', text: JSON.stringify({ count: items.length, items }, null, 2) }] };
  }
  if (name === 'model_safety_passport') {
    const abs = path.resolve(String(args.targetPath || ''));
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
    });
    return { content: [{ type: 'text', text: JSON.stringify({ path: abs, passport, oms }, null, 2) }] };
  }
  if (name === 'preservation_status') {
    const store = new Store();
    const svc = new PreservationService(store);
    const snap = svc.snapshot({
      library: store.getLibrary(),
      inventory: store.state.downloadedItems || [],
      integritySnapshot: store.state.aeonIntegrity || {},
    });
    return { content: [{ type: 'text', text: JSON.stringify(snap, null, 2) }] };
  }
  if (name === 'mesh_status') {
    const status = await detectMeshStatus();
    return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] };
  }
  if (name === 'governance_check') {
    const abs = path.resolve(String(args.targetPath || ''));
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
      license: args.license || '',
    });
    const store = new Store();
    const gov = new GovernanceService(store);
    const policy = {
      ...gov.getPolicy(),
      enabled: true,
      ...(args.requireOmsSignature !== undefined ? { requireOmsSignature: Boolean(args.requireOmsSignature) } : {}),
      ...(args.blockPythonCode !== undefined ? { blockPythonCode: Boolean(args.blockPythonCode) } : {}),
      ...(Array.isArray(args.allowedLicenses) ? { allowedLicenses: args.allowedLicenses } : {}),
    };
    const evaluation = gov.evaluate({ modelName: path.basename(abs), passport, integrity: { format: formatVerdict, pythonFiles }, oms, license: args.license || '', policy }, { log: false });
    return { content: [{ type: 'text', text: JSON.stringify({ path: abs, evaluation, passport, audit: gov.verifyAuditChain() }, null, 2) }] };
  }
  if (name === 'seedbox_plan') {
    const kit = await prepareLabSeedboxKit({
      targetDir: path.resolve(String(args.targetDir || '')),
      repoId: args.repoId || '',
      revision: args.revision || '',
      license: args.license || '',
    });
    return { content: [{ type: 'text', text: JSON.stringify(kit, null, 2) }] };
  }
  if (name === 'hf_search') {
    const results = await hfSearch(String(args.query || ''), { limit: Number(args.limit) || 10, token: process.env.HF_TOKEN || undefined });
    return { content: [{ type: 'text', text: JSON.stringify(results, null, 2) }] };
  }
  if (name === 'hf_model_options') {
    const info = await hfModelInfo(args.repoId, { token: process.env.HF_TOKEN || undefined });
    const options = buildHfOptions(info.files || []);
    const serve = serveOptions(info, { target: args.target === 'spark' ? 'spark' : 'local', localPath: args.localPath || '', includeAlternatives: true });
    return { content: [{ type: 'text', text: JSON.stringify({ id: info.id, sha: info.sha, options, serve }, null, 2) }] };
  }
  if (name === 'recipe_get') {
    if (!args.id) throw new Error('id required');
    const res = await client.recipe(args.id);
    return { content: [{ type: 'text', text: JSON.stringify(res?.data ?? { error: 'Not found' }, null, 2) }] };
  }
  if (name === 'recipe_validate') {
    const v = validateRecipe(args.manifest);
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, id: v.id, files: v.files.length }, null, 2) }] };
  }
  if (name === 'model_resolve') {
    const options = Array.isArray(args.files) && args.files.length ? buildHfOptions(args.files) : [];
    return { content: [{ type: 'text', text: JSON.stringify({ repoId: args.repoId, revision: args.revision || '', candidate: `${args.repoId}@${args.revision || 'latest'}`, options }, null, 2) }] };
  }
  if (name === 'transfer_start') {
    const intent = { kind: 'hub-recipe', id: args.id, digest: args.digest || '', approved: false, note: 'Approve this transfer in FrostByte before it starts.' };
    return { content: [{ type: 'text', text: JSON.stringify(intent, null, 2) }] };
  }
  if (name === 'update_check') {
    const nudges = checkUpdates({ installed: args.installed, feed: args.feed });
    return { content: [{ type: 'text', text: JSON.stringify({ nudges }, null, 2) }] };
  }
  if (name === 'bundle_info') {
    const res = await client.bundleLatest({ etag: args.etag });
    return { content: [{ type: 'text', text: JSON.stringify(res?.data ?? { error: 'No bundle' }, null, 2) }] };
  }
  throw new Error('Unknown tool: ' + name);
}

// Minimal JSON-RPC / MCP framing over stdio
async function main() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  for await (const line of rl) {
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      continue;
    }
    const { id, method, params } = msg;
    try {
      if (method === 'initialize') {
        send({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'frostbyte-mcp', version: SERVER_VERSION } } });
      } else if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools } });
      } else if (method === 'tools/call') {
        try {
          const result = await handleTool(params?.name, params?.arguments || {});
          send({ jsonrpc: '2.0', id, result });
        } catch (err) {
          send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message } });
        }
      } else if (method === 'ping' || method === 'notifications/initialized') {
        if (id != null) send({ jsonrpc: '2.0', id, result: {} });
      } else if (id != null) {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
      }
    } catch (err) {
      if (id != null) send({ jsonrpc: '2.0', id, error: { code: -32603, message: err?.message || 'Internal error' } });
    }
  }
}

// Compare resolved filesystem paths, not a hand-built file:// string: the
// template form misses when the path contains a space or other character the
// URL encoding escapes, which silently prevents the server from starting.
const isEntry = (() => {
  try {
    return fileURLToPath(import.meta.url) === path.resolve(process.argv[1] ?? '');
  } catch {
    return false;
  }
})();
if (isEntry) main().catch(err => { console.error(err.message); process.exit(1); });
