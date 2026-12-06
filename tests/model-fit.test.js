import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GIB,
  MIB,
  computeKvCacheBytes,
  deviceMemoryPools,
  evaluateModelFit,
  parseConfigGeometry,
  parseGgufGeometry,
  rankDevicesForModel,
} from '../src/shared/model-fit.js';

// Reference 5 hardware profiles matching plans/2026-11-12-fit-tool-roadmap.md
const MACHINES = {
  m2_8gb: {
    platform: 'darwin', architecture: 'arm64', chip: 'Apple M2', name: 'MacBook Air (M2, 2022)',
    memoryBytes: 8 * GIB, unifiedMemory: true, gpuMemoryLimitBytes: Math.round(8 * GIB * 0.67), gpuMemoryLimitProvenance: 'estimated',
    gpus: [{ name: 'Apple M2', cores: 8, source: 'system' }],
  },
  m4pro_48gb: {
    platform: 'darwin', architecture: 'arm64', chip: 'Apple M4 Pro', name: 'MacBook Pro 48GB',
    memoryBytes: 48 * GIB, unifiedMemory: true, gpuMemoryLimitBytes: 36 * GIB, gpuMemoryLimitProvenance: 'measured',
    gpus: [{ name: 'Apple M4 Pro', cores: 20, source: 'system' }],
  },
  rtx4070_12gb: {
    platform: 'win32', architecture: 'x64', name: 'RTX 4070 PC',
    memoryBytes: 32 * GIB,
    gpus: [{ name: 'NVIDIA GeForce RTX 4070', vramBytes: 12 * GIB, vramProvenance: 'measured', computeCap: '8.9', source: 'system' }],
  },
  rtx4090_24gb: {
    platform: 'linux', architecture: 'x64', name: 'RTX 4090 Rig',
    memoryBytes: 64 * GIB,
    gpus: [{ name: 'NVIDIA GeForce RTX 4090', vramBytes: 24 * GIB, vramProvenance: 'measured', computeCap: '8.9', source: 'system' }],
  },
  dgx_spark_128gb: {
    platform: 'linux', architecture: 'arm64', artwork: 'dgx-spark', name: 'NVIDIA DGX Spark',
    chip: 'NVIDIA GB10 Grace', memoryBytes: 128 * GIB, unifiedMemory: true, gpuMemoryLimitBytes: Math.round(128 * GIB * 0.88), gpuMemoryLimitProvenance: 'estimated',
    gpus: [{ name: 'NVIDIA GB10 Blackwell', source: 'model' }],
  },
};

// Real model config.json geometries
const CONFIGS = {
  qwen3_14b: {
    model_type: 'qwen3', num_hidden_layers: 40, num_attention_heads: 40, num_key_value_heads: 8,
    head_dim: 128, hidden_size: 5120, max_position_embeddings: 40960,
  },
  llama3_70b: {
    model_type: 'llama', num_hidden_layers: 80, num_attention_heads: 64, num_key_value_heads: 8,
    head_dim: 128, hidden_size: 8192, max_position_embeddings: 131072,
  },
  deepseek_v3_mla: {
    model_type: 'deepseek_v3', num_hidden_layers: 61, num_attention_heads: 128, num_key_value_heads: 128,
    hidden_size: 7168, kv_lora_rank: 512, qk_rope_head_dim: 64,
    n_routed_experts: 256, num_experts_per_tok: 8, max_position_embeddings: 163840,
  },
  gemma3_27b_swa: {
    text_config: {
      model_type: 'gemma3_text', num_hidden_layers: 62, num_attention_heads: 32, num_key_value_heads: 16,
      head_dim: 128, hidden_size: 5376, sliding_window: 1024, sliding_window_pattern: 6, max_position_embeddings: 131072,
    },
  },
  jamba_hybrid_ssm: {
    model_type: 'jamba', num_hidden_layers: 32, num_attention_heads: 32, num_key_value_heads: 8,
    head_dim: 128, hidden_size: 4096, mamba_d_state: 16, mamba_d_inner: 8192,
    attn_layer_period: 8, num_experts: 16, num_experts_per_tok: 2, max_position_embeddings: 262144,
  },
};

test('parses GQA, MLA, sliding-window, and hybrid-SSM geometries accurately', () => {
  const qwen = parseConfigGeometry(CONFIGS.qwen3_14b);
  assert.equal(qwen.attentionType, 'gqa');
  assert.equal(qwen.numLayers, 40);
  assert.equal(qwen.numKvHeads, 8);
  assert.equal(qwen.headDim, 128);

  const deepseek = parseConfigGeometry(CONFIGS.deepseek_v3_mla);
  assert.equal(deepseek.attentionType, 'mla');
  assert.deepEqual(deepseek.moe, { totalExperts: 256, activeExperts: 8 });

  const gemma = parseConfigGeometry(CONFIGS.gemma3_27b_swa);
  assert.equal(gemma.attentionType, 'sliding-window');
  assert.equal(gemma.globalAttentionLayers, 10);
  assert.equal(gemma.localAttentionLayers, 52);

  const jamba = parseConfigGeometry(CONFIGS.jamba_hybrid_ssm);
  assert.equal(jamba.attentionType, 'hybrid-ssm');
  assert.equal(jamba.globalAttentionLayers, 4);
  assert.equal(jamba.ssmLayers, 28);
  assert.deepEqual(jamba.moe, { totalExperts: 16, activeExperts: 2 });
});

test('KV cache math distinguishes GQA, DeepSeek MLA compression, sliding-window bounds, and hybrid SSM', () => {
  // Qwen3-14B GQA at 8192 ctx, fp16: 2 * 40 * 8 * 128 * 8192 * 2 = 1,342,177,280 bytes (1.25 GiB)
  const qwenKv = computeKvCacheBytes(parseConfigGeometry(CONFIGS.qwen3_14b), { contextLength: 8192, kvCacheQuant: 'fp16' });
  assert.equal(qwenKv.bytes, 2 * 40 * 8 * 128 * 8192 * 2);
  assert.equal(qwenKv.provenance, 'measured');

  // Q4_0 KV cache dramatically cuts memory vs FP16
  const qwenKvQ4 = computeKvCacheBytes(parseConfigGeometry(CONFIGS.qwen3_14b), { contextLength: 32768, kvCacheQuant: 'q4_0' });
  const qwenKvFp16 = computeKvCacheBytes(parseConfigGeometry(CONFIGS.qwen3_14b), { contextLength: 32768, kvCacheQuant: 'fp16' });
  assert.ok(qwenKvQ4.bytes < qwenKvFp16.bytes * 0.35);

  // DeepSeek-V3 MLA at 32k ctx is drastically smaller than naive 128-head dense KV
  const dsKv = computeKvCacheBytes(parseConfigGeometry(CONFIGS.deepseek_v3_mla), { contextLength: 32768, kvCacheQuant: 'fp16' });
  const naiveDense = 2 * 61 * 128 * 128 * 32768 * 2;
  assert.equal(dsKv.formula, 'mla');
  assert.equal(dsKv.bytes, 61 * (512 + 64) * 32768 * 2);
  assert.ok(dsKv.bytes < naiveDense * 0.03);

  // Gemma 3 sliding window bounds local layers at 1024 even when ctx is 32768
  const gemmaKv = computeKvCacheBytes(parseConfigGeometry(CONFIGS.gemma3_27b_swa), { contextLength: 32768, kvCacheQuant: 'fp16' });
  const gemmaFull = 2 * 62 * 16 * 128 * 32768 * 2;
  assert.equal(gemmaKv.formula, 'sliding-window');
  assert.ok(gemmaKv.bytes < gemmaFull * 0.25);

  // Hybrid SSM: only 4 of 32 layers scale with context; 28 SSM layers stay constant
  const jamba8k = computeKvCacheBytes(parseConfigGeometry(CONFIGS.jamba_hybrid_ssm), { contextLength: 8192 });
  const jamba64k = computeKvCacheBytes(parseConfigGeometry(CONFIGS.jamba_hybrid_ssm), { contextLength: 65536 });
  assert.equal(jamba8k.formula, 'hybrid-ssm');
  assert.ok(jamba64k.bytes > jamba8k.bytes);
  assert.ok(jamba64k.bytes < jamba8k.bytes * 8);
});

test('discrete GPU VRAM stops false "fits" claims and calculates real GPU+CPU layer offload splits', () => {
  const geom = parseConfigGeometry(CONFIGS.qwen3_14b);
  // Qwen3-14B Q4_K_M (~8.4 GiB) on RTX 4070 (12 GiB VRAM, 32 GiB RAM) at 8k ctx: full GPU!
  const fit8k = evaluateModelFit({
    weightBytes: Math.round(8.4 * GIB),
    device: MACHINES.rtx4070_12gb,
    geometry: geom,
    contextLength: 8192,
    format: 'gguf',
  });
  assert.equal(fit8k.scenario, 'full-gpu');
  assert.ok(['fits', 'tight'].includes(fit8k.level));

  // Same Qwen3-14B Q6_K (~11.4 GiB) on RTX 4070 (12 GiB VRAM, 32 GiB RAM): CANNOT fit full GPU, reports partial offload!
  const fitQ6 = evaluateModelFit({
    weightBytes: Math.round(11.4 * GIB),
    device: MACHINES.rtx4070_12gb,
    geometry: geom,
    contextLength: 8192,
    format: 'gguf',
  });
  assert.equal(fitQ6.scenario, 'partial-offload');
  assert.equal(fitQ6.level, 'offload');
  assert.ok(fitQ6.gpuLayers > 0 && fitQ6.gpuLayers < 40);
  assert.match(fitQ6.text, /layers on GPU/);

  // Raising context on Q4_K_M from 8k to 32k pushes RTX 4070 from full-gpu to partial-offload!
  const fit32k = evaluateModelFit({
    weightBytes: Math.round(8.4 * GIB),
    device: MACHINES.rtx4070_12gb,
    geometry: geom,
    contextLength: 32768,
    format: 'gguf',
  });
  assert.equal(fit32k.scenario, 'partial-offload');
});

test('golden matrix across 5 machine profiles and format compatibility checks', () => {
  const qwen14 = parseConfigGeometry(CONFIGS.qwen3_14b);
  const llama70 = parseConfigGeometry(CONFIGS.llama3_70b);

  // 1) M2 8GB cannot run 14B Q4_K_M (8.4 GiB)
  assert.equal(evaluateModelFit({ weightBytes: Math.round(8.4 * GIB), device: MACHINES.m2_8gb, geometry: qwen14, format: 'gguf' }).scenario, 'wont-fit');

  // 2) M4 Pro 48GB runs 14B Q8_0 (15 GiB) smoothly in unified GPU
  const m4 = evaluateModelFit({ weightBytes: 15 * GIB, device: MACHINES.m4pro_48gb, geometry: qwen14, format: 'mlx' });
  assert.equal(m4.scenario, 'unified-gpu');
  assert.equal(m4.level, 'fits');
  assert.equal(m4.compatible, true);

  // 3) MLX is flagged incompatible on RTX 4090 Linux PC
  const mlxOnNvidia = evaluateModelFit({ weightBytes: 8 * GIB, device: MACHINES.rtx4090_24gb, geometry: qwen14, format: 'mlx' });
  assert.equal(mlxOnNvidia.compatible, false);
  assert.equal(mlxOnNvidia.level, 'too-large');

  // 4) NVFP4 70B (~38 GiB) fits DGX Spark 128GB unified GPU, won't fit RTX 4090 24GB
  const sparkNvfp4 = evaluateModelFit({ weightBytes: 38 * GIB, device: MACHINES.dgx_spark_128gb, geometry: llama70, format: 'nvfp4' });
  assert.equal(sparkNvfp4.scenario, 'unified-gpu');
  assert.equal(sparkNvfp4.level, 'fits');
  assert.equal(sparkNvfp4.compatible, true);

  const rtx4090Nvfp4 = evaluateModelFit({ weightBytes: 38 * GIB, device: MACHINES.rtx4090_24gb, geometry: llama70, format: 'nvfp4' });
  assert.equal(rtx4090Nvfp4.scenario, 'wont-fit');
});

test('multi-device router picks the optimal machine for each model format and size', () => {
  const fleet = [
    { id: 'local', target: 'mac', name: 'MacBook Pro 48GB', hardware: MACHINES.m4pro_48gb },
    { id: 'rtx', target: 'spark', name: 'RTX 4090 Rig', hardware: MACHINES.rtx4090_24gb },
    { id: 'dgx', target: 'spark', name: 'NVIDIA DGX Spark', hardware: MACHINES.dgx_spark_128gb },
  ];

  // 38 GiB NVFP4 70B routes to DGX Spark
  const nvfp4Route = rankDevicesForModel({
    weightBytes: 38 * GIB,
    devices: fleet,
    geometry: parseConfigGeometry(CONFIGS.llama3_70b),
    format: 'nvfp4',
  });
  assert.equal(nvfp4Route.best.id, 'dgx');

  // 12 GiB MLX routes to MacBook Pro (only Apple Silicon machine)
  const mlxRoute = rankDevicesForModel({
    weightBytes: 12 * GIB,
    devices: fleet,
    geometry: parseConfigGeometry(CONFIGS.qwen3_14b),
    format: 'mlx',
  });
  assert.equal(mlxRoute.best.id, 'local');

  // 10 GiB EXL3 routes to RTX 4090 (full discrete GPU + CUDA native)
  const exl3Route = rankDevicesForModel({
    weightBytes: 10 * GIB,
    devices: fleet,
    geometry: parseConfigGeometry(CONFIGS.qwen3_14b),
    format: 'exl3',
  });
  assert.equal(exl3Route.best.id, 'rtx');
});

test('bounded GGUF header parser extracts architecture geometry and safely rejects hostile/truncated inputs', () => {
  // Build a minimal valid GGUF v3 binary header
  const chunks = [];
  const pushU32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v, 0); chunks.push(b); };
  const pushU64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v), 0); chunks.push(b); };
  const pushStr = s => { const buf = Buffer.from(s, 'utf8'); pushU64(buf.length); chunks.push(buf); };
  const pushKvStr = (k, v) => { pushStr(k); pushU32(8); pushStr(v); };
  const pushKvU32 = (k, v) => { pushStr(k); pushU32(4); pushU32(v); };

  chunks.push(Buffer.from('GGUF', 'ascii'));
  pushU32(3); // version 3
  pushU64(0); // tensor count
  pushU64(7); // kv count
  pushKvStr('general.architecture', 'qwen2');
  pushKvU32('qwen2.block_count', 36);
  pushKvU32('qwen2.attention.head_count', 32);
  pushKvU32('qwen2.attention.head_count_kv', 4);
  pushKvU32('qwen2.embedding_length', 4096);
  pushKvU32('qwen2.context_length', 32768);
  pushKvU32('qwen2.attention.key_length', 128);

  const gguf = Buffer.concat(chunks);
  const parsed = parseGgufGeometry(gguf);
  assert.equal(parsed.source, 'gguf');
  assert.equal(parsed.attentionType, 'gqa');
  assert.equal(parsed.numLayers, 36);
  assert.equal(parsed.numKvHeads, 4);
  assert.equal(parsed.headDim, 128);
  assert.equal(parsed.maxContext, 32768);

  // Hostile / malformed inputs return null cleanly without throwing
  assert.equal(parseGgufGeometry(Buffer.from('NOT_GGUF')), null);
  assert.equal(parseGgufGeometry(Buffer.alloc(10)), null);
  // Claiming 999,999,999 KV pairs is rejected immediately
  const bomb = Buffer.alloc(24);
  bomb.write('GGUF', 0, 'ascii');
  bomb.writeUInt32LE(3, 4);
  bomb.writeBigUInt64LE(0n, 8);
  bomb.writeBigUInt64LE(999_999_999n, 16);
  assert.equal(parseGgufGeometry(bomb), null);
});

test('deviceMemoryPools handles unknown GPU VRAM honestly without fabricating numbers', () => {
  const pools = deviceMemoryPools({
    platform: 'linux', memoryBytes: 32 * GIB, gpus: [{ name: 'Unknown PCIe GPU', source: 'system' }],
  });
  assert.equal(pools.mode, 'cpu-only');
  assert.equal(pools.gpuProvenance, 'unknown');
  const fit = evaluateModelFit({ weightBytes: 8 * GIB, device: { platform: 'linux', memoryBytes: 32 * GIB, gpus: [{ name: 'Unknown PCIe GPU', source: 'system' }] } });
  assert.ok(fit.caveats.some(c => /could not be measured/i.test(c)));
});
