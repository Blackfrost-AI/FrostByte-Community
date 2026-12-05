import { AEON_X } from '../shared/aeon.js';
import { COMMUNITY_LINKS } from '../shared/community.js';
import { THEME_CREDIT_URLS } from '../shared/theme-credits.js';
import { DOWNLOAD_URL } from './updates.js';

const PRE_ACCEPT_LINKS = new Set([
  'https://blackfrostai.com/frostbyte/terms',
  'https://blackfrostai.com/frostbyte/privacy',
  ...Object.values(COMMUNITY_LINKS),
]);
const EXACT_LINKS = new Set([
  ...PRE_ACCEPT_LINKS,
  DOWNLOAD_URL,
  AEON_X,
  ...THEME_CREDIT_URLS,
  // Canonical frostbyte.si handoffs (spec §5.7) — exact URLs, post-acceptance
  // only. Query strings, hashes, ports, and credentials are all rejected by the
  // exact-match check below.
  'https://frostbyte.si/admin',
  'https://frostbyte.si/dashboard',
  'https://frostbyte.si/account',
  'https://frostbyte.si/frostnet',
  'https://frostbyte.si/pricing',
]);

const HF_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const FROSTNET_RECEIPT = /^\/releases\/[a-f0-9]{64}$/;
// Official first-party pages stay exact-match: a query string, fragment, extra
// path segment, or alternate port on these hosts is not silently reclassified.
const STRICT_HOSTS = new Set(['blackfrostai.com', 'frostbyte.si', 'frostnet.si', 'frostnet-si.web.app', 'huggingface.co']);

function safeHttpsUrl(parsed, { allowQuery = false } = {}) {
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;
  if (!allowQuery && (parsed.search || parsed.hash)) return false;
  return parsed.href.length <= 4096;
}

/**
 * Validate an outbound browser handoff.
 *
 * First-party links (official FrostByte/community pages, HuggingFace model
 * roots, and the official publication origins) are classified here so the
 * renderer cannot smuggle arbitrary protocols, credentials, or local paths
 * into a browser. Everything else the model-card renderer produces is a
 * generic https URL; it is allowed only after consent and requires the native
 * review dialog, which shows the exact destination before it opens.
 */
export function classifyExternalUrl(value, { accepted = true } = {}) {
  let parsed;
  try { parsed = new URL(String(value)); }
  catch { throw new Error('That external link is invalid.'); }

  const exact = EXACT_LINKS.has(parsed.href);
  if (exact) {
    if (!accepted && !PRE_ACCEPT_LINKS.has(parsed.href)) throw new Error('Only the terms, privacy notice, and official community or support links can be opened before acceptance.');
    return { url: parsed.href, requiresNativeReview: false };
  }

  // Hugging Face root model page: https://huggingface.co/owner/model
  const parts = parsed.pathname.split('/');
  const hfRoot = safeHttpsUrl(parsed) && parsed.hostname === 'huggingface.co'
    && parts.length === 3 && parts[0] === ''
    && parts.slice(1).every(part => HF_SEGMENT.test(part) && !['.', '..'].includes(part));
  if (hfRoot) {
    if (!accepted) throw new Error('Only the terms, privacy notice, and official community or support links can be opened before acceptance.');
    return { url: parsed.href, requiresNativeReview: true };
  }

  // Hugging Face generated model-card links:
  //   https://huggingface.co/owner/model/blob/<revision>/<path>
  //   https://huggingface.co/owner/model/resolve/<revision>/<path>
  // These come from src/shared/markdown.js resolveRepoUrl, which already
  // rejects traversal and bounds length. Validate each segment here so a
  // renderer cannot turn a model page into a different site.
  const hfDeep = safeHttpsUrl(parsed, { allowQuery: true }) && parsed.hostname === 'huggingface.co'
    && parts.length >= 6 && parts[0] === ''
    && HF_SEGMENT.test(parts[1]) && HF_SEGMENT.test(parts[2])
    && ['blob', 'resolve'].includes(parts[3])
    && parts.slice(4).every(part => HF_SEGMENT.test(part) && !['.', '..'].includes(part));
  if (hfDeep) {
    if (!accepted) throw new Error('Only the terms, privacy notice, and official community or support links can be opened before acceptance.');
    return { url: parsed.href, requiresNativeReview: true };
  }

  // Public Hugging Face documentation pages are common in model cards. They
  // are still constrained to the exact host and safe path segments, then shown
  // in the native review just like generated model/blob links.
  const hfDocs = safeHttpsUrl(parsed, { allowQuery: true }) && parsed.hostname === 'huggingface.co'
    && /^\/docs(?:\/[A-Za-z0-9_.-]+)*\/?$/.test(parsed.pathname);
  if (hfDocs) {
    if (!accepted) throw new Error('Only the terms, privacy notice, and official community or support links can be opened before acceptance.');
    return { url: parsed.href, requiresNativeReview: true };
  }

  // Publication receipts come from the two official FrostNet origins and are
  // pinned to /releases/<sha256>. They are safe to open without a review.
  if (safeHttpsUrl(parsed)
    && ['frostnet.si', 'frostnet-si.web.app'].includes(parsed.hostname)
    && FROSTNET_RECEIPT.test(parsed.pathname)) {
    if (!accepted) throw new Error('Only the terms, privacy notice, and official community or support links can be opened before acceptance.');
    return { url: parsed.href, requiresNativeReview: false };
  }

  // Generic Markdown/model-card links: https only, no embedded credentials,
  // no local file access, and native review required so the user sees the
  // exact destination. This keeps the renderer's markdown policy and the
  // main-process policy consistent. Official hosts are excluded here: their
  // allowed paths were enumerated above and must match exactly.
  if (!STRICT_HOSTS.has(parsed.hostname) && safeHttpsUrl(parsed, { allowQuery: true }) && parsed.hostname.includes('.')) {
    if (!accepted) throw new Error('Only the terms, privacy notice, and official community or support links can be opened before acceptance.');
    return { url: parsed.href, requiresNativeReview: true };
  }

  throw new Error('Only official FrostByte, community, HuggingFace, and reviewed web links can be opened.');
}

export function approvedExternalUrl(value, options) {
  return classifyExternalUrl(value, options).url;
}