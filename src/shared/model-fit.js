/**
 * Pure, dependency-free geometry-aware hardware-fit engine for local AI models.
 *
 * Computes real memory capacity across discrete GPU VRAM, Apple Silicon / DGX Spark
 * unified GPU working-set pools, and CPU RAM offload splits — accounting for:
 *   - Attention geometry: GQA, MQA, MHA, DeepSeek/Kimi MLA, Gemma/Mistral sliding-window,
 *     and hybrid SSM/Mamba architectures (bounded, explicit UNKNOWN fallback).
 *   - KV-cache sizing by context length, concurrency, and KV quantization (FP16/Q8/Q4).
 *   - MoE total-on-disk vs active parameter distinction.
 *   - Transparent, provenance-tagged runtime/activation overhead (never silent heuristics).
 *   - Multi-device routing across local and paired machines.
 *
 * Zero DOM, zero Node/Electron imports — runs identically in browser, Electron main/renderer,
 * CLI, MCP, or as standalone `@frostbyte/model-fit`.
 */

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;

export const KV_DTYPE_BYTES = Object.freeze({
  fp16: 2,
  bf16: 2,
  q8_0: 1.0625, // 34 bytes per 32 elements (Q8_0 block)
  q4_0: 0.5625, // 18 bytes per 32 elements (Q4_0 block)
});

export const CONTEXT_PRESETS = Object.freeze([4096, 8192, 16384, 32768, 65536, 131072]);

const MIN_OVERHEAD_BYTES = 256 * MIB;
const MAX_GGUF_HEADER_BYTES = 16 * MIB;
const MAX_GGUF_KV_PAIRS = 100_000;
const MAX_GGUF_STRING_BYTES = 64 * 1024;

const positiveInt = value => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
};

const positiveNum = value => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** Format binary GiB/MiB cleanly (always binary units — never conflated with GB). */
export function formatGiB(bytes) {
  const value = Number(bytes);
  if (!(value > 0)) return '0 GiB';
  if (value < GIB) return `${Math.round(value / MIB)} MiB`;
  const gib = value / GIB;
  return `${gib >= 100 ? Math.round(gib) : gib >= 10 ? gib.toFixed(1) : gib.toFixed(2)} GiB`;
}

/**
 * Extract structured model geometry from a Hugging Face `config.json` object.
 * Handles multimodal wrappers (`text_config`, `llm_config`, `language_config`).
 */
export function parseConfigGeometry(rawConfig, repo = {}) {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) return null;
  const cfg = rawConfig.text_config || rawConfig.llm_config || rawConfig.language_config || rawConfig;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;

  const numLayers = positiveInt(cfg.num_hidden_layers ?? cfg.n_layer ?? cfg.num_layers ?? cfg.n_layers);
  const numAttentionHeads = positiveInt(cfg.num_attention_heads ?? cfg.n_head ?? cfg.num_heads);
  const numKvHeads = positiveInt(cfg.num_key_value_heads ?? cfg.num_kv_heads ?? cfg.n_head_kv ?? cfg.multi_query_group_num) || numAttentionHeads;
  const hiddenSize = positiveInt(cfg.hidden_size ?? cfg.n_embd ?? cfg.d_model);
  const headDim = positiveInt(cfg.head_dim ?? cfg.kv_channels) || (hiddenSize && numAttentionHeads ? Math.floor(hiddenSize / numAttentionHeads) : 0);
  const maxContext = positiveInt(cfg.max_position_embeddings ?? cfg.n_positions ?? cfg.seq_length ?? cfg.max_seq_len ?? cfg.model_max_length) || 0;

  // DeepSeek-V2/V3/R1 & Kimi Multi-head Latent Attention (MLA)
  const kvLoraRank = positiveInt(cfg.kv_lora_rank);
  const qkRopeHeadDim = positiveInt(cfg.qk_rope_head_dim);

  // Sliding-window attention (Gemma 2/3, Mistral, Qwen2)
  const slidingWindow = positiveInt(cfg.sliding_window);
  const slidingWindowPattern = positiveInt(cfg.sliding_window_pattern);
  const layerTypes = Array.isArray(cfg.layer_types) ? cfg.layer_types.slice(0, 512) : null;

  // Hybrid SSM / Mamba (Jamba, Zamba, Bamba, Qwen3-Next, Granite-Hybrid, Mamba)
  const ssmStateSize = positiveInt(cfg.mamba_d_state ?? cfg.state_size ?? cfg.ssm_state_size ?? cfg.d_state);
  const ssmInnerSize = positiveInt(cfg.mamba_d_inner ?? cfg.mamba_expand_size ?? cfg.intermediate_size)
    || (hiddenSize && positiveNum(cfg.mamba_expand) ? Math.round(hiddenSize * positiveNum(cfg.mamba_expand)) : 0);
  const hybridPattern = typeof cfg.hybrid_override_pattern === 'string' && cfg.hybrid_override_pattern.length <= 512
    ? cfg.hybrid_override_pattern : '';
  const attnLayerPeriod = positiveInt(cfg.attn_layer_period);
  const modelType = String(cfg.model_type || rawConfig.model_type || repo?.modelType || '').toLowerCase();

  // Mixture of Experts
  const numExperts = positiveInt(cfg.num_local_experts ?? cfg.n_routed_experts ?? cfg.num_experts ?? cfg.moe_num_experts);
  const numActiveExperts = positiveInt(cfg.num_experts_per_tok ?? cfg.num_active_experts ?? cfg.top_k);
  const moe = numExperts > 1 ? { totalExperts: numExperts, activeExperts: numActiveExperts || 1 } : null;

  // Classify attention type and per-layer breakdown
  let attentionType = 'unknown';
  let globalAttentionLayers = numLayers;
  let localAttentionLayers = 0;
  let ssmLayers = 0;

  if (kvLoraRank > 0 && numLayers > 0) {
    attentionType = 'mla';
  } else if (ssmStateSize > 0 && numLayers > 0) {
    attentionType = 'hybrid-ssm';
    if (hybridPattern.length === numLayers) {
      let attn = 0; let ssm = 0;
      for (const ch of hybridPattern) {
        if (ch === '*' || ch === 'A') attn++;
        else if (ch === 'M' || ch === 'S') ssm++;
      }
      globalAttentionLayers = attn;
      ssmLayers = ssm || Math.max(0, numLayers - attn);
    } else if (layerTypes && layerTypes.length === numLayers) {
      let attn = 0; let ssm = 0;
      for (const kind of layerTypes) {
        const text = String(kind || '').toLowerCase();
        if (text.includes('attention')) attn++;
        else if (text.includes('mamba') || text.includes('ssm') || text.includes('linear') || text.includes('recurrent')) ssm++;
      }
      globalAttentionLayers = attn;
      ssmLayers = ssm || Math.max(0, numLayers - attn);
    } else if (attnLayerPeriod > 0) {
      globalAttentionLayers = Math.ceil(numLayers / attnLayerPeriod);
      ssmLayers = Math.max(0, numLayers - globalAttentionLayers);
    } else if (/mamba|rwkv/.test(modelType)) {
      globalAttentionLayers = 0;
      ssmLayers = numLayers;
    } else {
      // Conservative hybrid split if layer schedule is unspecified
      globalAttentionLayers = Math.max(1, Math.round(numLayers * 0.25));
      ssmLayers = numLayers - globalAttentionLayers;
    }
  } else if (layerTypes && layerTypes.length === numLayers && layerTypes.some(t => String(t).includes('sliding'))) {
    attentionType = 'sliding-window';
    let local = 0; let global = 0;
    for (const kind of layerTypes) {
      if (String(kind).includes('sliding')) local++;
      else global++;
    }
    localAttentionLayers = local;
    globalAttentionLayers = global;
  } else if (slidingWindow > 0 && numLayers > 0 && numKvHeads > 0 && headDim > 0) {
    attentionType = 'sliding-window';
    if (slidingWindowPattern > 1) {
      // Gemma 3 style: 1 global layer per `slidingWindowPattern` layers (e.g. 5 local : 1 global)
      globalAttentionLayers = Math.floor(numLayers / slidingWindowPattern);
      localAttentionLayers = numLayers - globalAttentionLayers;
    } else if (/gemma2/.test(modelType)) {
      // Gemma 2 alternates local and global layers 1:1
      localAttentionLayers = Math.ceil(numLayers / 2);
      globalAttentionLayers = numLayers - localAttentionLayers;
    } else {
      // Mistral style: all layers use sliding window
      localAttentionLayers = numLayers;
      globalAttentionLayers = 0;
    }
  } else if (numLayers > 0 && numKvHeads > 0 && headDim > 0) {
    if (numKvHeads === 1) attentionType = 'mqa';
    else if (numAttentionHeads > 0 && numKvHeads < numAttentionHeads) attentionType = 'gqa';
    else attentionType = 'mha';
  }

  if (attentionType === 'unknown' && !numLayers) return null;

  return {
    source: 'config',
    modelType,
    attentionType,
    numLayers,
    numAttentionHeads,
    numKvHeads,
    headDim,
    hiddenSize,
    maxContext,
    slidingWindow,
    globalAttentionLayers,
    localAttentionLayers,
    ssmLayers,
    ssmStateSize,
    ssmInnerSize,
    kvLoraRank,
    qkRopeHeadDim,
    moe,
  };
}

/**
 * Bounded binary GGUF header metadata parser (safe for hostile/untrusted files).
 * Reads only key geometry scalars; never allocates beyond strict caps.
 */
export function parseGgufGeometry(input) {
  if (!input || typeof input.byteLength !== 'number') return null;
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const len = Math.min(bytes.byteLength, MAX_GGUF_HEADER_BYTES);
  if (len < 24) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  // Magic: 'GGUF' = 0x46554747 LE
  if (bytes[0] !== 0x47 || bytes[1] !== 0x47 || bytes[2] !== 0x55 || bytes[3] !== 0x46) return null;
  const version = view.getUint32(4, true);
  if (version < 1 || version > 3) return null;

  let offset = 8;
  const readU64 = () => {
    if (offset + 8 > len) return null;
    const lo = view.getUint32(offset, true);
    const hi = view.getUint32(offset + 4, true);
    offset += 8;
    const val = hi * 4294967296 + lo;
    return Number.isSafeInteger(val) ? val : null;
  };
  const readU32 = () => {
    if (offset + 4 > len) return null;
    const val = view.getUint32(offset, true);
    offset += 4;
    return val;
  };
  const decoder = new TextDecoder('utf-8');
  const readString = () => {
    const slen = readU64();
    if (slen === null || slen > MAX_GGUF_STRING_BYTES || offset + slen > len) return null;
    const str = decoder.decode(bytes.subarray(offset, offset + slen));
    offset += slen;
    return str;
  };

  const tensorCount = readU64();
  const kvCount = readU64();
  if (tensorCount === null || kvCount === null || kvCount > MAX_GGUF_KV_PAIRS) return null;

  const SCALAR_SIZES = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
  const readValue = (type, depth = 0) => {
    if (depth > 4) return undefined;
    if (type === 8) return readString();
    if (type === 9) {
      const elemType = readU32();
      const count = readU64();
      if (elemType === null || count === null || count > 200_000) return undefined;
      if (SCALAR_SIZES[elemType]) {
        const skip = count * SCALAR_SIZES[elemType];
        if (offset + skip > len) return undefined;
        offset += skip;
        return null;
      }
      for (let i = 0; i < count; i++) {
        if (readValue(elemType, depth + 1) === undefined) return undefined;
      }
      return null;
    }
    const sz = SCALAR_SIZES[type];
    if (!sz || offset + sz > len) return undefined;
    let out;
    if (type === 0) out = view.getUint8(offset);
    else if (type === 1) out = view.getInt8(offset);
    else if (type === 2) out = view.getUint16(offset, true);
    else if (type === 3) out = view.getInt16(offset, true);
    else if (type === 4) out = view.getUint32(offset, true);
    else if (type === 5) out = view.getInt32(offset, true);
    else if (type === 6) out = view.getFloat32(offset, true);
    else if (type === 7) out = view.getUint8(offset) !== 0;
    else if (type === 10) {
      const lo = view.getUint32(offset, true);
      const hi = view.getUint32(offset + 4, true);
      out = hi * 4294967296 + lo;
    } else if (type === 11) {
      out = Number(view.getBigInt64(offset, true));
    } else if (type === 12) {
      out = view.getFloat64(offset, true);
    }
    offset += sz;
    return out;
  };

  const meta = Object.create(null);
  for (let i = 0; i < kvCount; i++) {
    const key = readString();
    const type = readU32();
    if (key === null || type === null) break;
    const val = readValue(type, 0);
    if (val === undefined) break;
    if (val !== null && (key === 'general.architecture' || /\.(block_count|context_length|embedding_length|expert_count|expert_used_count|attention\.(head_count|head_count_kv|key_length|value_length|sliding_window|kv_lora_rank)|ssm\.(state_size|inner_size))$/.test(key))) {
      meta[key] = val;
    }
  }

  const arch = typeof meta['general.architecture'] === 'string' ? meta['general.architecture'] : '';
  if (!arch) return null;
  const g = key => meta[`${arch}.${key}`];
  const synthetic = {
    model_type: arch,
    num_hidden_layers: g('block_count'),
    num_attention_heads: g('attention.head_count'),
    num_key_value_heads: g('attention.head_count_kv'),
    head_dim: g('attention.key_length') || g('attention.value_length'),
    hidden_size: g('embedding_length'),
    max_position_embeddings: g('context_length'),
    sliding_window: g('attention.sliding_window'),
    kv_lora_rank: g('attention.kv_lora_rank'),
    num_local_experts: g('expert_count'),
    num_experts_per_tok: g('expert_used_count'),
    mamba_d_state: g('ssm.state_size'),
    mamba_d_inner: g('ssm.inner_size'),
  };
  const parsed = parseConfigGeometry(synthetic);
  return parsed ? { ...parsed, source: 'gguf' } : null;
}

/**
 * Compute exact KV-cache (and SSM recurrent state) bytes for the model geometry.
 */
export function computeKvCacheBytes(geometry, { contextLength = 8192, concurrency = 1, kvCacheQuant = 'fp16' } = {}) {
  const ctx = Math.max(256, positiveInt(contextLength) || 8192);
  const batch = Math.max(1, Math.min(64, positiveInt(concurrency) || 1));
  const dtypeBytes = KV_DTYPE_BYTES[kvCacheQuant] ?? KV_DTYPE_BYTES.fp16;

  if (!geometry || geometry.attentionType === 'unknown' || !geometry.numLayers) {
    return { bytes: null, provenance: 'unknown', effectiveContext: ctx, formula: 'unknown' };
  }

  const effectiveCtx = geometry.maxContext > 0 ? Math.min(ctx, geometry.maxContext) : ctx;

  if (geometry.attentionType === 'mla') {
    // DeepSeek/Kimi MLA caches compressed latent KV + RoPE key vector per token per layer.
    const perTokenPerLayer = (geometry.kvLoraRank + (geometry.qkRopeHeadDim || 64)) * dtypeBytes;
    const bytes = Math.round(geometry.numLayers * perTokenPerLayer * effectiveCtx * batch);
    return { bytes, provenance: 'measured', effectiveContext: effectiveCtx, formula: 'mla' };
  }

  if (geometry.attentionType === 'hybrid-ssm') {
    const attnKv = geometry.globalAttentionLayers > 0 && geometry.numKvHeads > 0 && geometry.headDim > 0
      ? 2 * geometry.globalAttentionLayers * geometry.numKvHeads * geometry.headDim * effectiveCtx * dtypeBytes * batch
      : 0;
    const ssmInner = geometry.ssmInnerSize || (geometry.hiddenSize * 2) || 4096;
    const ssmState = geometry.ssmLayers * ssmInner * (geometry.ssmStateSize || 16) * 4 * batch;
    return { bytes: Math.round(attnKv + ssmState), provenance: 'estimated', effectiveContext: effectiveCtx, formula: 'hybrid-ssm' };
  }

  if (geometry.attentionType === 'sliding-window') {
    const windowCtx = Math.min(effectiveCtx, geometry.slidingWindow || effectiveCtx);
    const perLayerFactor = 2 * geometry.numKvHeads * geometry.headDim * dtypeBytes * batch;
    const bytes = Math.round(perLayerFactor * (geometry.globalAttentionLayers * effectiveCtx + geometry.localAttentionLayers * windowCtx));
    return { bytes, provenance: 'measured', effectiveContext: effectiveCtx, formula: 'sliding-window' };
  }

  // Standard GQA / MQA / MHA: 2 (K+V) * layers * kv_heads * head_dim * ctx * dtype * batch
  const bytes = Math.round(2 * geometry.numLayers * geometry.numKvHeads * geometry.headDim * effectiveCtx * dtypeBytes * batch);
  return { bytes, provenance: 'measured', effectiveContext: effectiveCtx, formula: geometry.attentionType };
}

/**
 * Transparent runtime/activation overhead (explicit formula, never silent 15%).
 */
export function computeRuntimeOverheadBytes(weightBytes, geometry, { contextLength = 8192 } = {}) {
  const weights = positiveNum(weightBytes);
  if (!weights) return { bytes: 0, provenance: 'unknown' };
  if (geometry?.numLayers && geometry?.hiddenSize) {
    // Compute-graph scratch + CUDA/Metal allocator headroom + runtime reserve
    const activationScratch = Math.min(2 * GIB, geometry.hiddenSize * Math.min(contextLength, 8192) * 4 * 2);
    const weightReserve = weights * 0.04;
    const bytes = Math.round(Math.max(MIN_OVERHEAD_BYTES, activationScratch + weightReserve));
    return { bytes, provenance: 'estimated' };
  }
  const bytes = Math.round(Math.max(MIN_OVERHEAD_BYTES, weights * 0.08));
  return { bytes, provenance: 'estimated' };
}

/**
 * Extract normalized memory pools from a FrostByte device hardware descriptor.
 */
export function deviceMemoryPools(device = {}) {
  const ramTotal = positiveNum(device.memoryBytes);
  const gpus = Array.isArray(device.gpus) ? device.gpus : [];
  const discreteGpus = gpus.filter(gpu => positiveNum(gpu?.vramBytes) > 0);
  const totalVram = discreteGpus.reduce((sum, gpu) => sum + positiveNum(gpu.vramBytes), 0);
  const vramProvenance = discreteGpus.length
    ? (discreteGpus.every(g => g.vramProvenance === 'measured') ? 'measured' : 'declared')
    : 'unknown';

  const unified = device.unifiedMemory === true
    || (device.platform === 'darwin' && (device.architecture === 'arm64' || /apple\s+m\d/i.test(String(device.chip || ''))))
    || ['dgx-spark', 'asus-gx10', 'dell-gb10'].includes(device.artwork);

  if (unified && ramTotal > 0) {
    const gpuCap = positiveNum(device.gpuMemoryLimitBytes)
      || Math.floor((ramTotal * (ramTotal >= 36 * GIB ? 0.75 : 0.67)) / MIB) * MIB;
    const gpuCapProvenance = positiveNum(device.gpuMemoryLimitBytes)
      ? (device.gpuMemoryLimitProvenance || 'estimated')
      : 'estimated';
    return {
      mode: 'unified',
      gpuPoolBytes: gpuCap,
      gpuProvenance: gpuCapProvenance,
      gpuCount: Math.max(1, gpus.length),
      gpuLabel: gpus[0]?.name || device.chip || 'Unified GPU',
      ramPoolBytes: ramTotal,
      ramUsableBytes: Math.round(ramTotal * 0.90),
      ramProvenance: 'measured',
      unified: true,
    };
  }

  if (totalVram > 0) {
    return {
      mode: 'discrete',
      gpuPoolBytes: totalVram,
      gpuProvenance: vramProvenance,
      gpuCount: discreteGpus.length,
      gpuLabel: discreteGpus.length > 1
        ? `${discreteGpus.length}× ${discreteGpus[0].name}`
        : discreteGpus[0].name,
      ramPoolBytes: ramTotal,
      ramUsableBytes: ramTotal > 0 ? Math.round(ramTotal * 0.85) : 0,
      ramProvenance: ramTotal > 0 ? 'measured' : 'unknown',
      unified: false,
    };
  }

  return {
    mode: 'cpu-only',
    gpuPoolBytes: 0,
    gpuProvenance: gpus.length ? 'unknown' : 'measured',
    gpuCount: gpus.length,
    gpuLabel: gpus[0]?.name || '',
    ramPoolBytes: ramTotal,
    ramUsableBytes: ramTotal > 0 ? Math.round(ramTotal * 0.85) : 0,
    ramProvenance: ramTotal > 0 ? 'measured' : 'unknown',
    unified: false,
  };
}

/**
 * Evaluate format compatibility against a device's platform & GPU vendor.
 */
export function evaluateFormatCompatibility(formatId, device = {}) {
  const fmt = String(formatId || '').toLowerCase();
  const platform = device.platform || 'unknown';
  const gpuText = (Array.isArray(device.gpus) ? device.gpus.map(g => g?.name || '').join(' ') : '') + ' ' + String(device.chip || '');
  const isAppleSilicon = platform === 'darwin' && (device.architecture === 'arm64' || /apple\s+m\d/i.test(gpuText));
  const isNvidia = /nvidia|geforce|rtx|gtx|quadro|tesla|a100|h100|h200|l40|gb10|blackwell/i.test(gpuText)
    || ['dgx-spark', 'asus-gx10', 'dell-gb10'].includes(device.artwork);
  const isBlackwell = /gb10|blackwell|rtx\s*50|b100|b200/i.test(gpuText)
    || ['dgx-spark', 'asus-gx10', 'dell-gb10'].includes(device.artwork);

  if (fmt === 'mlx') {
    return isAppleSilicon
      ? { compatible: true, affinity: 2, caveat: '' }
      : { compatible: false, affinity: -5, caveat: 'MLX requires Apple Silicon macOS.' };
  }
  if (fmt === 'nvfp4') {
    if (isBlackwell) return { compatible: true, affinity: 3, caveat: '' };
    if (isNvidia) return { compatible: true, affinity: 0, caveat: 'NVFP4 runs natively on Blackwell GPUs; older NVIDIA GPUs dequantize or need fallback.' };
    return { compatible: false, affinity: -5, caveat: 'NVFP4 requires an NVIDIA GPU (Blackwell recommended).' };
  }
  if (['exl3', 'exl2', 'awq', 'gptq'].includes(fmt)) {
    if (isNvidia) return { compatible: true, affinity: 1, caveat: '' };
    return { compatible: false, affinity: -4, caveat: `${fmt.toUpperCase()} requires CUDA / discrete GPU acceleration.` };
  }
  if (fmt === 'gguf') return { compatible: true, affinity: 1, caveat: '' };
  return { compatible: true, affinity: 0, caveat: '' };
}

/**
 * Evaluate exact memory fit, offload split, and caveats for a model variant on a device.
 */
export function evaluateModelFit({
  weightBytes,
  device,
  geometry = null,
  contextLength = 8192,
  concurrency = 1,
  kvCacheQuant = 'fp16',
  format = '',
} = {}) {
  const weights = positiveNum(weightBytes);
  if (!weights || !device) return null;

  const pools = deviceMemoryPools(device);
  if (!pools.gpuPoolBytes && !pools.ramPoolBytes) return null;

  const caveats = [];
  const kv = computeKvCacheBytes(geometry, { contextLength, concurrency, kvCacheQuant });
  // When geometry is unavailable, provide a transparent fallback KV estimate (~10% of weights scaled to 8k ctx)
  const fallbackKvBytes = Math.round(weights * 0.10 * Math.max(0.5, (positiveInt(contextLength) || 8192) / 8192) * Math.max(1, positiveInt(concurrency) || 1));
  const kvBytes = kv.bytes !== null ? kv.bytes : fallbackKvBytes;
  const kvProvenance = kv.bytes !== null ? kv.provenance : 'estimated';
  const geometrySource = geometry?.source || 'heuristic';

  if (geometrySource === 'heuristic') {
    caveats.push('Rough estimate (model config.json unavailable — KV cache approximated from file size).');
  }
  if (geometry?.moe) {
    caveats.push(`MoE (${geometry.moe.activeExperts}/${geometry.moe.totalExperts} active experts): full weights must reside in memory; active params drive speed.`);
  }

  const overhead = computeRuntimeOverheadBytes(weights, geometry, { contextLength: kv.effectiveContext });
  const totalRequiredBytes = weights + kvBytes + overhead.bytes;

  const formatCheck = evaluateFormatCompatibility(format, device);
  if (formatCheck.caveat) caveats.push(formatCheck.caveat);

  if (pools.mode === 'cpu-only' && pools.gpuCount > 0 && pools.gpuProvenance === 'unknown') {
    caveats.push(`GPU VRAM for ${pools.gpuLabel} could not be measured — scored against system RAM.`);
  }

  let scenario = 'wont-fit';
  let level = 'too-large';
  let gpuLayers = null;
  let totalLayers = geometry?.numLayers || null;
  let utilization = 0;
  const poolReports = [];
  let text = '';

  if (pools.mode === 'unified') {
    // Unified memory (Apple Silicon / DGX Spark): GPU working-set cap governs fast GPU execution.
    utilization = totalRequiredBytes / pools.gpuPoolBytes;
    const comfortableLimit = pools.gpuPoolBytes * 0.90;
    const hardLimit = pools.gpuPoolBytes * 1.0;
    poolReports.push({
      kind: 'unified-gpu',
      label: pools.gpuLabel,
      usedBytes: Math.min(totalRequiredBytes, pools.gpuPoolBytes),
      totalBytes: pools.gpuPoolBytes,
      utilization,
      provenance: pools.gpuProvenance,
    });

    if (totalRequiredBytes <= comfortableLimit) {
      scenario = 'unified-gpu';
      level = 'fits';
      gpuLayers = totalLayers;
      text = `Fits GPU · ${formatGiB(totalRequiredBytes)} / ${formatGiB(pools.gpuPoolBytes)}`;
    } else if (totalRequiredBytes <= hardLimit) {
      scenario = 'unified-gpu';
      level = 'tight';
      gpuLayers = totalLayers;
      text = `Tight GPU fit · ${formatGiB(totalRequiredBytes)} / ${formatGiB(pools.gpuPoolBytes)}`;
      caveats.push('Near unified GPU working-set cap — lower context or use Q8 KV cache for headroom.');
    } else if (totalRequiredBytes <= pools.ramUsableBytes) {
      scenario = 'cpu-only';
      level = 'offload';
      gpuLayers = 0;
      text = `Exceeds GPU cap · RAM fallback (${formatGiB(totalRequiredBytes)})`;
      caveats.push('Exceeds GPU wired memory cap; will swap or fall back to CPU.');
    } else {
      scenario = 'wont-fit';
      level = 'too-large';
      text = `Needs ${formatGiB(totalRequiredBytes)} · exceeds ${formatGiB(pools.gpuPoolBytes)} GPU cap`;
    }
  } else if (pools.mode === 'discrete') {
    const gpuAvailable = pools.gpuPoolBytes;
    const gpuUsable = gpuAvailable * 0.94; // leave ~6% for display/driver/CUDA context
    utilization = totalRequiredBytes / gpuAvailable;
    const canOffload = !format || ['gguf', 'safetensors', 'pytorch'].includes(String(format).toLowerCase());

    if (totalRequiredBytes <= gpuAvailable * 0.85) {
      scenario = 'full-gpu';
      level = 'fits';
      gpuLayers = totalLayers;
      text = `Full GPU · ${formatGiB(totalRequiredBytes)} / ${formatGiB(gpuAvailable)} VRAM`;
      poolReports.push({ kind: 'vram', label: pools.gpuLabel, usedBytes: totalRequiredBytes, totalBytes: gpuAvailable, utilization, provenance: pools.gpuProvenance });
    } else if (totalRequiredBytes <= gpuUsable) {
      scenario = 'full-gpu';
      level = 'tight';
      gpuLayers = totalLayers;
      text = `Tight GPU · ${formatGiB(totalRequiredBytes)} / ${formatGiB(gpuAvailable)} VRAM`;
      caveats.push('Little VRAM headroom left — reduce context length or quantize KV cache.');
      poolReports.push({ kind: 'vram', label: pools.gpuLabel, usedBytes: totalRequiredBytes, totalBytes: gpuAvailable, utilization, provenance: pools.gpuProvenance });
    } else if (canOffload && pools.ramUsableBytes > 0 && totalRequiredBytes <= gpuUsable + pools.ramUsableBytes) {
      // Partial GPU + CPU RAM offload
      const vramForWeights = Math.max(0, gpuUsable - overhead.bytes - Math.min(kvBytes, gpuUsable * 0.35));
      const fractionOnGpu = Math.max(0, Math.min(0.95, vramForWeights / weights));
      const vramUsed = Math.round(Math.min(gpuUsable, weights * fractionOnGpu + Math.min(kvBytes, gpuUsable * 0.35) + overhead.bytes));
      const ramUsed = Math.max(0, totalRequiredBytes - vramUsed);
      poolReports.push({ kind: 'vram', label: pools.gpuLabel, usedBytes: vramUsed, totalBytes: gpuAvailable, utilization: vramUsed / gpuAvailable, provenance: pools.gpuProvenance });
      poolReports.push({ kind: 'ram', label: 'System RAM', usedBytes: ramUsed, totalBytes: pools.ramPoolBytes, utilization: ramUsed / pools.ramPoolBytes, provenance: pools.ramProvenance });

      if (totalLayers && fractionOnGpu >= 1 / totalLayers) {
        gpuLayers = Math.max(1, Math.min(totalLayers - 1, Math.floor(totalLayers * fractionOnGpu)));
        scenario = 'partial-offload';
        level = 'offload';
        text = `GPU+CPU offload · ${gpuLayers}/${totalLayers} layers on GPU`;
      } else if (fractionOnGpu >= 0.1) {
        scenario = 'partial-offload';
        level = 'offload';
        text = `GPU+CPU offload · ~${Math.round(fractionOnGpu * 100)}% on GPU`;
      } else {
        gpuLayers = 0;
        scenario = 'cpu-only';
        level = 'offload';
        text = `CPU RAM only · ${formatGiB(totalRequiredBytes)} (slow)`;
      }
      caveats.push('Fits only with CPU RAM offload — fits ≠ fast; generation speed will be memory-bandwidth bound.');
    } else {
      scenario = 'wont-fit';
      level = 'too-large';
      text = `Needs ${formatGiB(totalRequiredBytes)} · exceeds ${formatGiB(gpuAvailable)} VRAM`;
      poolReports.push({ kind: 'vram', label: pools.gpuLabel, usedBytes: gpuAvailable, totalBytes: gpuAvailable, utilization, provenance: pools.gpuProvenance });
    }
  } else {
    // CPU-only / unmeasured GPU
    utilization = totalRequiredBytes / pools.ramPoolBytes;
    poolReports.push({ kind: 'ram', label: 'System RAM', usedBytes: Math.min(totalRequiredBytes, pools.ramPoolBytes), totalBytes: pools.ramPoolBytes, utilization, provenance: pools.ramProvenance });
    if (totalRequiredBytes <= pools.ramPoolBytes * 0.78) {
      scenario = 'cpu-only';
      level = 'fits';
      text = `Fits RAM · ${formatGiB(totalRequiredBytes)} / ${formatGiB(pools.ramPoolBytes)}`;
    } else if (totalRequiredBytes <= pools.ramPoolBytes * 0.92) {
      scenario = 'cpu-only';
      level = 'tight';
      text = `Tight RAM fit · ${formatGiB(totalRequiredBytes)} / ${formatGiB(pools.ramPoolBytes)}`;
    } else {
      scenario = 'wont-fit';
      level = 'too-large';
      text = `Needs ${formatGiB(totalRequiredBytes)} · exceeds ${formatGiB(pools.ramPoolBytes)} RAM`;
    }
  }

  if (!formatCheck.compatible) {
    level = 'too-large';
    text = `Incompatible (${String(format).toUpperCase()}) · ${formatCheck.caveat}`;
  }

  const detail = [
    `Weights ${formatGiB(weights)}`,
    `KV (${Math.round(kv.effectiveContext / 1024)}k ${kvCacheQuant.toUpperCase()}) ${formatGiB(kvBytes)}${kvProvenance === 'estimated' ? ' est.' : ''}`,
    `Overhead ${formatGiB(overhead.bytes)} est.`,
    `= ${formatGiB(totalRequiredBytes)} total`,
  ].join(' + ');

  return {
    level,
    scenario,
    compatible: formatCheck.compatible,
    affinity: formatCheck.affinity,
    gpuLayers,
    totalLayers,
    utilization,
    contextLength: kv.effectiveContext,
    kvCacheQuant,
    geometrySource,
    attentionType: geometry?.attentionType || 'unknown',
    moe: geometry?.moe || null,
    breakdown: {
      weightsBytes: weights,
      kvCacheBytes: kvBytes,
      kvProvenance,
      overheadBytes: overhead.bytes,
      totalRequiredBytes,
    },
    pools: poolReports,
    text,
    detail,
    caveats,
  };
}

const SCENARIO_RANK = Object.freeze({
  'full-gpu': 5,
  'unified-gpu': 4,
  'partial-offload': 2,
  'cpu-only': 1,
  'wont-fit': 0,
});

const LEVEL_RANK = Object.freeze({
  fits: 3,
  tight: 2,
  offload: 1,
  'too-large': 0,
});

/**
 * Compare fit across every available device (local + paired Sparks/Macs/GPU rigs)
 * and select the optimal destination for this variant.
 */
export function rankDevicesForModel({
  weightBytes,
  devices = [],
  geometry = null,
  contextLength = 8192,
  concurrency = 1,
  kvCacheQuant = 'fp16',
  format = '',
} = {}) {
  const ranked = [];
  for (const entry of devices) {
    if (!entry?.hardware) continue;
    const fit = evaluateModelFit({
      weightBytes,
      device: entry.hardware,
      geometry,
      contextLength,
      concurrency,
      kvCacheQuant,
      format,
    });
    if (!fit) continue;
    const score =
      (fit.compatible ? 1000 : 0)
      + (SCENARIO_RANK[fit.scenario] || 0) * 100
      + (LEVEL_RANK[fit.level] || 0) * 20
      + fit.affinity * 10
      // Prefer comfortable headroom without over-penalizing big machines
      + Math.max(0, Math.min(10, Math.round((1 - Math.min(fit.utilization, 1)) * 10)));
    ranked.push({
      id: entry.id,
      target: entry.target || (entry.id === 'local' ? 'mac' : 'spark'),
      name: entry.name || entry.hardware.name || 'Device',
      connected: entry.connected !== false,
      fit,
      score,
    });
  }
  ranked.sort((a, b) => b.score - a.score || (b.connected ? 1 : 0) - (a.connected ? 1 : 0));
  const best = ranked.find(item => item.fit.compatible && item.fit.scenario !== 'wont-fit') || null;
  return { best, ranked };
}
