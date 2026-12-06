/**
 * Deterministic canonical BitTorrent identity helpers.
 *
 * Ensures any two FrostByte users anywhere on Earth who download the same
 * Hugging Face repository/variant (or share the same collection) into different
 * local folders on macOS, Windows, or Linux produce the exact same BitTorrent
 * infoHash and automatically join one unified global swarm.
 */
import { validateHfRepoId } from './hf.js';

export const CANONICAL_CREATED_BY = 'FrostByte Canonical v1';

const KIB = 1024;
const MIB = 1024 * 1024;
const GIB = 1024 ** 3;
const MAX_PIECE_LENGTH = 16 * MIB;
const MAX_PIECES = 262_144;

/**
 * Deterministic power-of-two piece length solely from total payload bytes.
 * Never depends on local filesystem, timestamp, or client heuristics.
 */
export function canonicalPieceLength(totalBytes) {
  const bytes = Number(totalBytes);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error('Canonical torrent total byte size is invalid.');
  }
  let pieceLength;
  if (bytes <= 256 * MIB) pieceLength = 256 * KIB;
  else if (bytes <= 4 * GIB) pieceLength = 1 * MIB;
  else if (bytes <= 64 * GIB) pieceLength = 4 * MIB;
  else if (bytes <= 256 * GIB) pieceLength = 8 * MIB;
  else pieceLength = MAX_PIECE_LENGTH;

  while (pieceLength < MAX_PIECE_LENGTH && Math.ceil(bytes / pieceLength) > MAX_PIECES) {
    pieceLength *= 2;
  }
  return Math.min(pieceLength, MAX_PIECE_LENGTH);
}

/**
 * Deterministic portable root name for a multi-file canonical torrent.
 * Uses the Hugging Face repository name (`<repo>`) matching `hfDestination`
 * so both library sharing and folder sharing converge on the exact same infoHash
 * across users regardless of parent download directory.
 */
export function canonicalTorrentName({ repoId = '', fallbackName = '' } = {}) {
  const rawRepo = String(repoId || '').trim();
  if (rawRepo) {
    try {
      const valid = validateHfRepoId(rawRepo);
      return valid.split('/')[1] || valid.replace('/', '--');
    } catch { /* fall through to sanitized fallback */ }
  }
  const clean = String(fallbackName || '')
    .replace(/[/\\:\0\r\n*?"<>|]+/g, '-')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .trim()
    .slice(0, 180);
  return clean || 'frostbyte-collection';
}

/**
 * Strict UTF-8 byte-order comparator for portable relative file paths.
 * Guarantees identical BEP-3 file list order across all locales and OSes.
 */
export function canonicalUtf8Compare(left, right) {
  return Buffer.compare(Buffer.from(String(left || ''), 'utf8'), Buffer.from(String(right || ''), 'utf8'));
}
