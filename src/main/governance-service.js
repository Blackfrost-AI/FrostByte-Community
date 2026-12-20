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
    let stat;
    try { stat = fs.lstatSync(this.auditFile); } catch { return []; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_AUDIT_READ_BYTES) return [];
    // A large but regular log can still answer a bounded "recent entries"
    // request from its tail instead of silently returning an empty list.
    let text;
    try {
      if (stat.size > MAX_AUDIT_READ_BYTES && limit > 0) {
        const len = Math.min(stat.size, MAX_AUDIT_READ_BYTES);
        const start = stat.size - len;
        const fd = fs.openSync(this.auditFile, 'r');
        try {
          const buf = Buffer.alloc(len);
          let off = 0;
          while (off < len) {
            const n = fs.readSync(fd, buf, off, len - off, start + off);
            if (!n) break;
            off += n;
          }
          text = buf.subarray(0, off).toString('utf8');
          if (start > 0) {
            const nl = text.indexOf('\n');
            text = nl === -1 ? '' : text.slice(nl + 1);
          }
        } finally { fs.closeSync(fd); }
      } else {
        text = fs.readFileSync(this.auditFile, 'utf8');
      }
    } catch { return []; }
    const lines = text.split('\n').filter(Boolean);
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
    let stat;
    try { stat = fs.lstatSync(this.auditFile); }
    catch (err) {
      return { valid: false, count: 0, headHash: GENESIS_HASH, detail: `Audit log could not be inspected: ${err.message}` };
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { valid: false, count: 0, headHash: GENESIS_HASH, detail: 'Audit log is not a regular file.' };
    }
    let fd;
    try { fd = fs.openSync(this.auditFile, 'r'); }
    catch (err) {
      return { valid: false, count: 0, headHash: GENESIS_HASH, detail: `Audit log could not be opened: ${err.message}` };
    }
    let expectedPrev = GENESIS_HASH;
    let expectedSeq = 1;
    let count = 0;
    let pending = Buffer.alloc(0);
    const chunk = Buffer.alloc(64 * 1024);
    const MAX_LINE_BYTES = 4 * 1024 * 1024;
    const verifyLine = line => {
      let entry;
      try { entry = JSON.parse(line); }
      catch { return { ok: false, detail: `Corrupt JSON line at sequence #${expectedSeq}.` }; }
      if (!entry || typeof entry !== 'object' || entry.seq !== expectedSeq || entry.prevHash !== expectedPrev) {
        return { ok: false, detail: `Audit chain discontinuity at sequence #${expectedSeq}.` };
      }
      const recomputed = computeEntryHash(expectedPrev, entry);
      if (recomputed !== entry.entryHash) {
        return { ok: false, detail: `Tampered audit entry detected at sequence #${expectedSeq}.` };
      }
      expectedPrev = entry.entryHash;
      expectedSeq += 1;
      count += 1;
      return { ok: true };
    };
    try {
      // Stream the whole log so a >16 MiB file is verified instead of being
      // mistaken for an empty chain.
      while (true) {
        const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
        if (!bytesRead) break;
        pending = pending.length
          ? Buffer.concat([pending, chunk.subarray(0, bytesRead)])
          : Buffer.from(chunk.subarray(0, bytesRead));
        let idx;
        while ((idx = pending.indexOf(0x0a)) !== -1) {
          const line = pending.subarray(0, idx).toString('utf8');
          pending = pending.subarray(idx + 1);
          if (!line) continue;
          const res = verifyLine(line);
          if (!res.ok) return { valid: false, count, brokenAt: expectedSeq, detail: res.detail };
        }
        if (pending.length > MAX_LINE_BYTES) {
          return { valid: false, count, brokenAt: expectedSeq, detail: `Audit line at sequence #${expectedSeq} exceeds the ${MAX_LINE_BYTES}-byte bound.` };
        }
      }
      if (pending.length) {
        const line = pending.toString('utf8');
        if (line) {
          const res = verifyLine(line);
          if (!res.ok) return { valid: false, count, brokenAt: expectedSeq, detail: res.detail };
        }
      }
    } catch (err) {
      return { valid: false, count, headHash: expectedPrev, detail: `Audit log read failed: ${err.message}` };
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    return {
      valid: true,
      count,
      headHash: expectedPrev,
      detail: `Verified ${count} hash-chained compliance audit entr${count === 1 ? 'y' : 'ies'}.`,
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
    let stat;
    try { stat = fs.lstatSync(this.auditFile); } catch { return { seq: 0, hash: GENESIS_HASH }; }
    if (stat.isSymbolicLink() || !stat.isFile() || !stat.size) return { seq: 0, hash: GENESIS_HASH };
    try {
      const len = Math.min(stat.size, 256 * 1024);
      const start = stat.size - len;
      const fd = fs.openSync(this.auditFile, 'r');
      let text = '';
      try {
        const buf = Buffer.alloc(len);
        let off = 0;
        while (off < len) {
          const n = fs.readSync(fd, buf, off, len - off, start + off);
          if (!n) break;
          off += n;
        }
        text = buf.subarray(0, off).toString('utf8');
      } finally { fs.closeSync(fd); }
      if (start > 0) {
        const nl = text.indexOf('\n');
        text = nl === -1 ? '' : text.slice(nl + 1);
      }
      const lines = text.split('\n').filter(Boolean);
      const lastLine = lines[lines.length - 1];
      if (lastLine) {
        const last = JSON.parse(lastLine);
        if (last && !last.corrupt && Number.isSafeInteger(last.seq) && /^[a-f0-9]{64}$/.test(last.entryHash || '')) {
          return { seq: last.seq, hash: last.entryHash };
        }
      }
    } catch { /* fall through to genesis */ }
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
