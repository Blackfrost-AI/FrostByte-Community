/**
 * Hash-pinned quant verification & signed community micro-benchmark attestations.
 *
 * Pure shared module (runs in Electron main/renderer, CLI, MCP).
 * Schema: `frostbyte.attestation.v1`
 * Signing domain: `frostbyte-attestation/1\n<hex64-pubKey>\n<canonical-json>`
 */

export const ATTESTATION_SCHEMA = 'frostbyte.attestation.v1';
export const ATTESTATION_SIGN_DOMAIN = 'frostbyte-attestation/1';

const DANGEROUS_TEMPLATE_RE = /\b__(?:class|mro|subclasses|globals|builtins|import|init)__\b|\b(?:os\s*\.\s*(?:system|popen)|subprocess\s*\.\s*Popen)\b/i;

/**
 * Inspect a GGUF `tokenizer.chat_template` string for broken syntax or safety issues
 * that commonly break quantized uploads on Hugging Face.
 */
export function checkChatTemplateQuality(template) {
  if (typeof template !== 'string' || !template.trim()) {
    return {
      present: false,
      ok: true,
      issues: ['No chat_template embedded (base model or runner-supplied template).'],
    };
  }
  const issues = [];
  if (DANGEROUS_TEMPLATE_RE.test(template)) {
    issues.push('Chat template contains dangerous Jinja2/Python introspection constructs.');
  }
  // Check delimiter balance for {{ }} and {% %}
  const openExpr = (template.match(/\{\{/g) || []).length;
  const closeExpr = (template.match(/\}\}/g) || []).length;
  if (openExpr !== closeExpr) {
    issues.push(`Unbalanced Jinja2 expression delimiters ({{ ${openExpr} vs }} ${closeExpr}).`);
  }
  const openTag = (template.match(/\{%/g) || []).length;
  const closeTag = (template.match(/%\}/g) || []).length;
  if (openTag !== closeTag) {
    issues.push(`Unbalanced Jinja2 block delimiters ({% ${openTag} vs %} ${closeTag}).`);
  }
  // Block balance: if/endif and for/endfor
  const ifCount = (template.match(/\{%-?\s*if\b/g) || []).length;
  const endifCount = (template.match(/\{%-?\s*endif\b/g) || []).length;
  if (ifCount !== endifCount) {
    issues.push(`Mismatched Jinja2 if/endif blocks (${ifCount} if vs ${endifCount} endif).`);
  }
  const forCount = (template.match(/\{%-?\s*for\b/g) || []).length;
  const endforCount = (template.match(/\{%-?\s*endfor\b/g) || []).length;
  if (forCount !== endforCount) {
    issues.push(`Mismatched Jinja2 for/endfor blocks (${forCount} for vs ${endforCount} endfor).`);
  }
  if (!/\bmessages\b/.test(template)) {
    issues.push('Chat template does not reference `messages` — may not format chat turns properly.');
  }
  return {
    present: true,
    ok: issues.length === 0,
    issues,
  };
}

/**
 * Detect common broken-quant inference failures: empty replies, UTF-8 garbage /
 * replacement characters, or runaway repetition loops.
 */
export function detectDegenerateOutput(raw) {
  const text = String(raw || '').trim();
  if (!text) return { degenerate: true, reason: 'Empty model response.' };
  const replacementCount = (text.match(/\uFFFD/g) || []).length;
  if (replacementCount >= 3 || replacementCount / text.length > 0.1) {
    return { degenerate: true, reason: 'Output contains corrupted UTF-8 / replacement characters.' };
  }
  // Control characters other than tab/newline/CR
  const ctrlCount = (text.match(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g) || []).length;
  if (ctrlCount >= 2) {
    return { degenerate: true, reason: 'Output contains unexpected control characters.' };
  }
  // Consecutive identical word/token spam (e.g. "the the the the the the")
  if (/\b(\w{1,24})(?:[\s,.:;!?-]+\1){6,}\b/i.test(text)) {
    return { degenerate: true, reason: 'Output entered a consecutive word repetition loop.' };
  }
  // Repeated arbitrary substring chunk (classic broken quant / broken EOS)
  if (/(.{4,32})\1{5,}/.test(text)) {
    return { degenerate: true, reason: 'Output entered a repeating character/phrase loop.' };
  }
  return { degenerate: false, reason: '' };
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

export function normalizeAttestationPayload(raw = {}) {
  const sha256 = String(raw.sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('Attestation requires a valid 64-hex SHA-256 digest.');
  }
  const checks = Array.isArray(raw.checks)
    ? raw.checks.slice(0, 16).map(c => ({
        id: String(c?.id || '').slice(0, 48),
        pass: Boolean(c?.pass),
        detail: String(c?.detail || '').slice(0, 200),
      }))
    : [];
  const promptTokPerSec = Number.isFinite(Number(raw.promptTokPerSec)) && Number(raw.promptTokPerSec) > 0
    ? Math.round(Number(raw.promptTokPerSec) * 10) / 10
    : null;
  const genTokPerSec = Number.isFinite(Number(raw.genTokPerSec)) && Number(raw.genTokPerSec) > 0
    ? Math.round(Number(raw.genTokPerSec) * 10) / 10
    : null;
  return {
    schema: ATTESTATION_SCHEMA,
    sha256,
    fileName: String(raw.fileName || '').slice(0, 200),
    fileSizeBytes: Math.max(0, Number(raw.fileSizeBytes) || 0),
    modelName: String(raw.modelName || '').slice(0, 200),
    quant: String(raw.quant || '').slice(0, 48),
    architecture: String(raw.architecture || '').slice(0, 64),
    hardware: String(raw.hardware || '').slice(0, 140),
    backend: String(raw.backend || '').slice(0, 64),
    runtimeTag: String(raw.runtimeTag || '').slice(0, 48),
    promptTokPerSec,
    genTokPerSec,
    templateOk: raw.templateOk !== false,
    templatePresent: Boolean(raw.templatePresent),
    smokeEvalPass: raw.smokeEvalPass === null || raw.smokeEvalPass === undefined ? null : Boolean(raw.smokeEvalPass),
    checks,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt.trim() ? raw.createdAt.trim().slice(0, 40) : new Date().toISOString(),
  };
}

export function canonicalAttestationJson(payload) {
  return JSON.stringify(stableClone(normalizeAttestationPayload(payload)));
}

export function attestationSigningMessage(pubKey, payload) {
  const key = String(pubKey || '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid publisher public key for attestation.');
  return `${ATTESTATION_SIGN_DOMAIN}\n${key}\n${canonicalAttestationJson(payload)}`;
}
