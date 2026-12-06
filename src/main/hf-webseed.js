/**
 * Allowlisted, verified HTTPS Hugging Face WebSeed for BitTorrent transfers.
 *
 * Unlike WebTorrent's built-in URL-list webseeds (which remain disabled to
 * prevent SSRF from untrusted .torrent metadata), `VerifiedHfWebSeed` is only
 * attached programmatically by the main process for an explicitly reviewed
 * Hugging Face `{ repoId, revision }` pinned to a 40-hex commit SHA.
 *
 * Every HTTP byte-range pull routes through `hfFetchRange` (strictly pinning
 * redirects to Hugging Face's 24-host HTTPS allowlist, stripping auth headers
 * on cross-origin hops, and validating exact HTTP 206 `Content-Range`).
 * Supports BOTH single-file and multi-file torrents, and respects FrostByte's
 * shared bandwidth token bucket.
 */
import WebConn from 'webtorrent/lib/webconn.js';
import { hfFetchRange, validateHfFilePath, validateHfRepoId } from './hf.js';

const enc = value => value.split('/').map(encodeURIComponent).join('/');
const MAX_WEBSEED_PIECE_LENGTH = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 45_000;

export function validateHfWebSeedSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('Invalid Hugging Face WebSeed specification.');
  }
  const repoId = validateHfRepoId(spec.repoId);
  const revision = String(spec.revision || '').trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(revision)) {
    throw new Error('Hugging Face WebSeed requires a pinned 40-character commit SHA.');
  }
  return { repoId, revision };
}

/**
 * Strip a shared single root folder segment on multi-file torrents so
 * `Qwen--Qwen3-8B/config.json` maps to HF repo-relative `config.json`.
 */
export function torrentFileToHfRelativePath(filePath, torrentName, fileCount) {
  const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (fileCount <= 1) return validateHfFilePath(normalized);
  const prefix = torrentName ? `${String(torrentName).replace(/\\/g, '/').replace(/\/+$/, '')}/` : '';
  const stripped = prefix && normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
  return validateHfFilePath(stripped);
}

/**
 * Map a byte range `[absStart, absEnd]` in the torrent's concatenated payload
 * to exact per-file `{ hfPath, fileStart, fileEnd, fileLength }` slices.
 */
export function mapTorrentRangeToHfSlices(torrent, absStart, absEnd) {
  if (!Number.isSafeInteger(absStart) || !Number.isSafeInteger(absEnd) || absStart < 0 || absEnd < absStart) {
    throw new Error('Invalid torrent byte range for Hugging Face WebSeed.');
  }
  const files = Array.isArray(torrent?.files) ? torrent.files : [];
  if (!files.length) throw new Error('Torrent has no files for Hugging Face WebSeed.');
  const total = Number(torrent.length);
  if (!Number.isSafeInteger(total) || absEnd >= total) {
    throw new Error('Requested WebSeed range exceeds torrent length.');
  }

  const slices = [];
  let cursor = 0;
  for (const file of files) {
    const fileLength = Number(file.length);
    if (!Number.isSafeInteger(fileLength) || fileLength < 0) {
      throw new Error('Torrent file has invalid byte length.');
    }
    const fileEndAbs = cursor + fileLength - 1;
    if (fileLength > 0 && absEnd >= cursor && absStart <= fileEndAbs) {
      const sliceStart = Math.max(0, absStart - cursor);
      const sliceEnd = Math.min(fileLength - 1, absEnd - cursor);
      slices.push({
        hfPath: torrentFileToHfRelativePath(file.path, torrent.name, files.length),
        fileStart: sliceStart,
        fileEnd: sliceEnd,
        fileLength,
      });
    }
    cursor += fileLength;
    if (cursor > absEnd) break;
  }

  const covered = slices.reduce((sum, s) => sum + (s.fileEnd - s.fileStart + 1), 0);
  if (covered !== (absEnd - absStart + 1)) {
    throw new Error('WebSeed slice mapping did not cover the requested byte range.');
  }
  return slices;
}

export class VerifiedHfWebSeed extends WebConn {
  constructor(torrent, spec, { fetchImpl = hfFetchRange, acquireBytes = null, token = '', signal = null } = {}) {
    const clean = validateHfWebSeedSpec(spec);
    const baseUrl = `https://huggingface.co/${enc(clean.repoId)}/resolve/${clean.revision}/`;
    super(baseUrl, torrent);
    this.spec = clean;
    this.baseUrl = baseUrl;
    this.fetchImpl = fetchImpl;
    this.acquireBytes = typeof acquireBytes === 'function' ? acquireBytes : null;
    this.token = token;
    this.externalSignal = signal;
    this.abort = new AbortController();
    this.lastSuccess = 0;
    this.bytesDownloaded = 0;
  }

  async httpRequest(index, offset, length, callback) {
    if (!this._torrent || this.destroyed) return callback(new Error('HF WebSeed closed.'));
    if (![index, offset, length].every(Number.isSafeInteger) || index < 0 || offset < 0 || length <= 0 || length > MAX_WEBSEED_PIECE_LENGTH) {
      return callback(new Error('HF WebSeed received an invalid piece request.'));
    }
    const absStart = index * this._torrent.pieceLength + offset;
    const absEnd = absStart + length - 1;
    let slices;
    try {
      slices = mapTorrentRangeToHfSlices(this._torrent, absStart, absEnd);
    } catch (error) {
      return callback(error);
    }

    const signals = [this.abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)];
    if (this.externalSignal) signals.push(this.externalSignal);
    const reqSignal = AbortSignal.any(signals);

    const buffers = [];
    let totalReceived = 0;

    try {
      for (const slice of slices) {
        const expectedLen = slice.fileEnd - slice.fileStart + 1;
        if (this.acquireBytes) await this.acquireBytes(expectedLen, reqSignal);
        const url = `${this.baseUrl}${enc(slice.hfPath)}`;
        let response;
        try {
          response = await this.fetchImpl(url, {
            headers: { Range: `bytes=${slice.fileStart}-${slice.fileEnd}` },
            token: this.token || undefined,
            signal: reqSignal,
          });
          const rangeHeader = response.headers.get('content-range') || '';
          const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(rangeHeader);
          const contentLength = response.headers.get('content-length');
          if (
            response.status !== 206
            || !match
            || Number(match[1]) !== slice.fileStart
            || Number(match[2]) !== slice.fileEnd
            || Number(match[3]) !== slice.fileLength
            || (contentLength !== null && Number(contentLength) !== expectedLen)
          ) {
            throw new Error(`HF WebSeed returned unexpected range (${response.status}) for ${slice.hfPath}.`);
          }
          if (!response.body) throw new Error('HF WebSeed returned an empty body.');
          let got = 0;
          for await (const chunk of response.body) {
            const buf = Buffer.from(chunk);
            got += buf.length;
            if (got > expectedLen) throw new Error('HF WebSeed response exceeded requested range.');
            buffers.push(buf);
          }
          if (got !== expectedLen) throw new Error('HF WebSeed response truncated.');
          totalReceived += got;
        } catch (error) {
          try { await response?.body?.cancel(); } catch {}
          throw error;
        }
      }

      if (totalReceived !== length) throw new Error('HF WebSeed assembled incomplete range.');
      this.lastSuccess = Date.now();
      this.bytesDownloaded += totalReceived;
      this._torrent._hfWebSeedBytes = (this._torrent._hfWebSeedBytes || 0) + totalReceived;
      callback(null, Buffer.concat(buffers, totalReceived));
    } catch (error) {
      callback(error);
    }
  }

  destroy() {
    this.abort?.abort();
    super.destroy();
  }
}
