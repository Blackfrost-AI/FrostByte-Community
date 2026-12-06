import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { TorrentEngine, createShareMetadata } from '../src/main/torrent.js';
import { canonicalPieceLength, canonicalTorrentName, canonicalUtf8Compare } from '../src/main/canonical-torrent.js';
import {
  mapTorrentRangeToHfSlices,
  torrentFileToHfRelativePath,
  validateHfWebSeedSpec,
} from '../src/main/hf-webseed.js';

const REVISION = 'a'.repeat(40);

test('canonical torrent naming, piece sizing, and UTF-8 ordering are deterministic across machines', () => {
  assert.equal(canonicalTorrentName({ repoId: 'Qwen/Qwen3-8B-GGUF' }), 'Qwen3-8B-GGUF');
  assert.equal(canonicalTorrentName({ fallbackName: 'my/weird:model*name' }), 'my-weird-model-name');
  assert.equal(canonicalPieceLength(100 * 1024 * 1024), 256 * 1024);
  assert.equal(canonicalPieceLength(2 * 1024 ** 3), 1024 * 1024);
  assert.equal(canonicalPieceLength(20 * 1024 ** 3), 4 * 1024 * 1024);
  assert.equal(canonicalPieceLength(100 * 1024 ** 3), 8 * 1024 * 1024);
  assert.equal(canonicalPieceLength(400 * 1024 ** 3), 16 * 1024 * 1024);
  const paths = ['z.bin', 'B.bin', 'a.bin'];
  assert.deepEqual([...paths].sort(canonicalUtf8Compare), ['B.bin', 'a.bin', 'z.bin']);
});

test('two users downloading the same HF model into different folders produce the EXACT same canonical infoHash', async t => {
  const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-user-alice-'));
  const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-user-bob-'));
  t.after(async () => {
    await fs.rm(dirA, { recursive: true, force: true });
    await fs.rm(dirB, { recursive: true, force: true });
  });

  const folderA = path.join(dirA, 'my-custom-mac-folder');
  const folderB = path.join(dirB, 'completely-different-linux-dir');
  await fs.mkdir(folderA, { recursive: true });
  await fs.mkdir(folderB, { recursive: true });

  const configBytes = Buffer.from(JSON.stringify({ model_type: 'qwen3', num_hidden_layers: 32 }));
  const weightBytes = crypto.randomBytes(600 * 1024);

  await fs.writeFile(path.join(folderA, 'config.json'), configBytes);
  await fs.writeFile(path.join(folderA, 'model-Q4_K_M.gguf'), weightBytes);
  await fs.writeFile(path.join(folderB, 'model-Q4_K_M.gguf'), weightBytes);
  await fs.writeFile(path.join(folderB, 'config.json'), configBytes);

  const canonicalName = canonicalTorrentName({ repoId: 'Qwen/Qwen3-8B-GGUF' });
  const metaA = await createShareMetadata(folderA, {
    canonical: true,
    canonicalName,
    files: [
      { path: path.join(folderA, 'model-Q4_K_M.gguf'), size: weightBytes.length },
      { path: path.join(folderA, 'config.json'), size: configBytes.length },
    ],
  });
  const metaB = await createShareMetadata(folderB, {
    canonical: true,
    canonicalName,
    files: [
      { path: path.join(folderB, 'config.json'), size: configBytes.length },
      { path: path.join(folderB, 'model-Q4_K_M.gguf'), size: weightBytes.length },
    ],
  });

  assert.equal(metaA.name, 'Qwen3-8B-GGUF');
  assert.equal(metaA.infohash, metaB.infohash);
  assert.equal(metaA.magnet, metaB.magnet);
  assert.equal(Buffer.compare(metaA.metadata, metaB.metadata), 0);
});

test('VerifiedHfWebSeed validates pinned specs and maps multi-file byte ranges across piece boundaries', () => {
  assert.deepEqual(
    validateHfWebSeedSpec({ repoId: 'Qwen/Qwen3-8B-GGUF', revision: REVISION.toUpperCase() }),
    { repoId: 'Qwen/Qwen3-8B-GGUF', revision: REVISION },
  );
  assert.throws(() => validateHfWebSeedSpec({ repoId: 'Qwen/Qwen3-8B-GGUF', revision: 'main' }), /40-character/);
  assert.throws(() => validateHfWebSeedSpec({ repoId: '../evil', revision: REVISION }));

  assert.equal(torrentFileToHfRelativePath('Qwen--Qwen3-8B/config.json', 'Qwen--Qwen3-8B', 2), 'config.json');
  assert.equal(torrentFileToHfRelativePath('model.gguf', 'model.gguf', 1), 'model.gguf');

  const fakeTorrent = {
    name: 'Qwen--Qwen3-8B',
    length: 150,
    files: [
      { path: 'Qwen--Qwen3-8B/config.json', length: 50 },
      { path: 'Qwen--Qwen3-8B/weights.gguf', length: 100 },
    ],
  };
  const slices = mapTorrentRangeToHfSlices(fakeTorrent, 30, 89);
  assert.deepEqual(slices, [
    { hfPath: 'config.json', fileStart: 30, fileEnd: 49, fileLength: 50 },
    { hfPath: 'weights.gguf', fileStart: 0, fileEnd: 39, fileLength: 100 },
  ]);
});

test('VerifiedHfWebSeed completes a multi-file torrent with 0 BitTorrent peers and SHA-1 verifies every piece', async t => {
  const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-ws-src-'));
  const dstDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-ws-dst-'));
  t.after(async () => {
    await fs.rm(srcDir, { recursive: true, force: true });
    await fs.rm(dstDir, { recursive: true, force: true });
  });

  const fileA = Buffer.from('{"model_type":"qwen3","num_hidden_layers":36}\n');
  const fileB = crypto.randomBytes(512 * 1024 + 137);
  await fs.writeFile(path.join(srcDir, 'config.json'), fileA);
  await fs.writeFile(path.join(srcDir, 'model.gguf'), fileB);

  const canonicalName = canonicalTorrentName({ repoId: 'Qwen/Qwen3-Test' });
  const share = await createShareMetadata(srcDir, {
    canonical: true,
    canonicalName,
    files: [
      { path: path.join(srcDir, 'config.json'), size: fileA.length },
      { path: path.join(srcDir, 'model.gguf'), size: fileB.length },
    ],
  });

  const backing = new Map([
    [`https://huggingface.co/Qwen/Qwen3-Test/resolve/${REVISION}/config.json`, fileA],
    [`https://huggingface.co/Qwen/Qwen3-Test/resolve/${REVISION}/model.gguf`, fileB],
  ]);
  const requests = [];
  const mockFetch = async (url, { headers }) => {
    requests.push(url);
    const data = backing.get(url);
    if (!data) return new Response('not found', { status: 404 });
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers?.Range || '');
    if (!match) return new Response('bad range', { status: 416 });
    const start = Number(match[1]);
    const end = Number(match[2]);
    const slice = data.subarray(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        'content-range': `bytes ${start}-${end}/${data.length}`,
        'content-length': String(slice.length),
      },
    });
  };

  const engine = new TorrentEngine({ dht: false, tracker: false, utp: false, downloadPath: dstDir });
  t.after(() => engine.destroy());

  const done = new Promise((resolve, reject) => {
    engine.once('done', resolve);
    engine.once('torrent-error', err => reject(new Error(err.message)));
  });

  await engine.add(share.metadata, {
    path: dstDir,
    hfWebSeed: { repoId: 'Qwen/Qwen3-Test', revision: REVISION },
    hfWebSeedFetch: mockFetch,
  });

  const finished = await done;
  assert.equal(finished.infoHash, share.infohash);
  assert.equal(finished.done, true);
  assert.ok(requests.length > 0, 'WebSeed served pieces over HTTP 206');

  const outA = await fs.readFile(path.join(dstDir, canonicalName, 'config.json'));
  const outB = await fs.readFile(path.join(dstDir, canonicalName, 'model.gguf'));
  assert.equal(Buffer.compare(outA, fileA), 0);
  assert.equal(Buffer.compare(outB, fileB), 0);
});
