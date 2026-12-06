/**
 * Main-process Supply-Chain Governance & Tamper-Evident Compliance Audit Service.
 *
 * - Persists org/team policy (`frostbyte.policy.v1`) in store state.
 * - Appends every policy change, evaluation, blocked action, and lab seedbox
 *   event to an append-only hash-chained JSONL log (`governance-audit.jsonl`)
 *   where each record binds `prevHash` -> `entryHash = sha256(prevHash + '\n' + canonicalJson)`.
 * - Verifies full hash-chain integrity offline (`verifyAuditChain()`) and exports
 *   JSONL or CSV for SOC2/ISO compliance workflows.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  DEFAULT_ORG_POLICY,
  evaluateModelAgainstPolicy,
  normalizeOrgPolicy,
  OPEN_CORE_FEATURES,
} from '../shared/org-policy.js';

const GENESIS_HASH = '0'.repeat(64);
const MAX_AUDIT_READ_BYTES = 16 * 1024 * 1024;

function computeEntryHash(prevHash, core) {
  const canonical = JSON.stringify({
    seq: core.seq,
    at: core.at,
    event: core.event,
    actor: core.actor,
    subject: core.subject,
    verdict: core.verdict,
    detail: core.detail,
  });
  return createHash('sha256').update(`${prevHash}\n${canonical}`, 'utf8').digest('hex');
}

function csvEscape(value) {
  const s = String(value ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export class GovernanceService {
  constructor(store, { auditDir = null } = {}) {
    this.store = store;
    const saved = store?.state?.governance && typeof store.state.governance === 'object'
      ? store.state.governance
      : {};
    this.policy = normalizeOrgPolicy(saved.policy || DEFAULT_ORG_POLICY);
    const dir = auditDir || store?.appDir || '';
    this.auditFile = dir ? path.join(dir, 'governance-audit.jsonl') : '';
    this._tail = this.#readTail();
  }

  getPolicy() {
    return { ...this.policy, allowedLicenses: [...this.policy.allowedLicenses] };
  }

  setPolicy(patch = {}, { actor = 'local-admin' } = {}) {
    this.policy = normalizeOrgPolicy({ ...this.policy, ...patch });
    this.#persistPolicy();
    this.record({
      event: 'policy.updated',
      actor,
      subject: this.policy.orgName || 'local-org',
      verdict: this.policy.enabled ? 'enforced' : 'disabled',
      detail: `privateSwarmOnly=${this.policy.privateSwarmOnly} requireOms=${this.policy.requireOmsSignature} blockPickle=${this.policy.blockPickleFormats} blockPy=${this.policy.blockPythonCode} licenses=${this.policy.allowedLicenses.join(',') || 'any'}`,
    });
    return this.getPolicy();
  }

  evaluate(input = {}, { actor = 'local-user', log = true } = {}) {
    const activePolicy = input.policy || this.policy;
    const result = evaluateModelAgainstPolicy({ ...input, policy: activePolicy });
    if (log && activePolicy.enabled) {
      this.record({
        event: 'policy.evaluate',
        actor,
        subject: input.modelName || input.id || 'unknown-model',
        verdict: result.allowed ? 'allowed' : 'blocked',
        detail: result.allowed
          ? result.summary
          : result.violations.map(v => `${v.rule}: ${v.detail}`).join(' | '),
      });
    }
    return result;
  }

  record({ event, actor = 'system', subject = '', verdict = 'info', detail = '' } = {}) {
    if (!this.auditFile) return null;
    const seq = this._tail.seq + 1;
    const prevHash = this._tail.hash;
    const core = {
      seq,
      at: new Date().toISOString(),
      event: String(event || 'event').slice(0, 64),
      actor: String(actor || 'system').slice(0, 80),
      subject: String(subject || '').slice(0, 200),
      verdict: String(verdict || 'info').slice(0, 32),
      detail: String(detail || '').slice(0, 500),
    };
    const entryHash = computeEntryHash(prevHash, core);
    const entry = { ...core, prevHash, entryHash };
    try {
      fs.mkdirSync(path.dirname(this.auditFile), { recursive: true });
      fs.appendFileSync(this.auditFile, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
      this._tail = { seq, hash: entryHash };
    } catch { /* never crash app on audit disk full */ }
    return entry;
  }

  readEntries({ limit = 200 } = {}) {
    if (!this.auditFile || !fs.existsSync(this.auditFile)) return [];
    const stat = fs.lstatSync(this.auditFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_AUDIT_READ_BYTES) return [];
    const lines = fs.readFileSync(this.auditFile, 'utf8').split('\n').filter(Boolean);
    const out = [];
    for (const line of lines) {
      try { out.push(JSON.parse(line)); } catch { out.push({ corrupt: true, raw: line.slice(0, 120) }); }
    }
    return limit > 0 ? out.slice(-limit) : out;
  }

  /** Verify cryptographic hash-chain integrity across the entire audit log. */
  verifyAuditChain() {
    if (!this.auditFile || !fs.existsSync(this.auditFile)) {
      return { valid: true, count: 0, headHash: GENESIS_HASH, detail: 'Audit log is empty (valid genesis state).' };
    }
    const entries = this.readEntries({ limit: 0 });
    let expectedPrev = GENESIS_HASH;
    let expectedSeq = 1;
    for (const entry of entries) {
      if (entry.corrupt) {
        return { valid: false, count: entries.length, brokenAt: expectedSeq, detail: `Corrupt JSON line at sequence #${expectedSeq}.` };
      }
      if (entry.seq !== expectedSeq || entry.prevHash !== expectedPrev) {
        return { valid: false, count: entries.length, brokenAt: expectedSeq, detail: `Audit chain discontinuity at sequence #${expectedSeq}.` };
      }
      const recomputed = computeEntryHash(expectedPrev, entry);
      if (recomputed !== entry.entryHash) {
        return { valid: false, count: entries.length, brokenAt: expectedSeq, detail: `Tampered audit entry detected at sequence #${expectedSeq}.` };
      }
      expectedPrev = entry.entryHash;
      expectedSeq += 1;
    }
    return {
      valid: true,
      count: entries.length,
      headHash: expectedPrev,
      detail: `Verified ${entries.length} hash-chained compliance audit entr${entries.length === 1 ? 'y' : 'ies'}.`,
    };
  }

  exportAuditLog({ format = 'jsonl' } = {}) {
    const entries = this.readEntries({ limit: 0 });
    if (format === 'csv') {
      const header = 'seq,at,event,actor,subject,verdict,detail,prevHash,entryHash';
      const rows = entries.map(e => [e.seq, e.at, e.event, e.actor, e.subject, e.verdict, e.detail, e.prevHash, e.entryHash].map(csvEscape).join(','));
      return [header, ...rows].join('\n') + '\n';
    }
    return entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
  }

  snapshot() {
    const chain = this.verifyAuditChain();
    return {
      policy: this.getPolicy(),
      audit: {
        count: chain.count,
        valid: chain.valid,
        headHash: chain.headHash || GENESIS_HASH,
        detail: chain.detail,
        recent: this.readEntries({ limit: 10 }).reverse(),
      },
      openCore: OPEN_CORE_FEATURES,
    };
  }

  #readTail() {
    if (!this.auditFile || !fs.existsSync(this.auditFile)) return { seq: 0, hash: GENESIS_HASH };
    const entries = this.readEntries({ limit: 1 });
    const last = entries[entries.length - 1];
    if (last && !last.corrupt && Number.isSafeInteger(last.seq) && /^[a-f0-9]{64}$/.test(last.entryHash || '')) {
      return { seq: last.seq, hash: last.entryHash };
    }
    return { seq: 0, hash: GENESIS_HASH };
  }

  #persistPolicy() {
    try {
      if (!this.store) return;
      const next = { policy: this.getPolicy(), updatedAt: Date.now() };
      if (typeof this.store._commitStateFields === 'function') {
        this.store._commitStateFields({ governance: next });
      } else if (this.store.state) {
        this.store.state.governance = next;
        this.store.saveState?.();
      }
    } catch { /* best-effort */ }
  }
}
