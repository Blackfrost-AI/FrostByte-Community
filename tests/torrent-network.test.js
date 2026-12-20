import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebTorrent from 'webtorrent';
import createTorrent from 'create-torrent';
import { Client as TrackerClient } from 'bittorrent-tracker';

const home = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.fb-torrent-network-')));
const originalFrostbyteHome = process.env.FROSTBYTE_HOME;
process.env.FROSTBYTE_HOME = path.join(home, 'config');
const { TorrentEngine } = await import('../src/main/torrent.js');
const { createHybridManifest, downloadHybrid } = await import('../src/main/hf-hybrid.js');
const {
  parseSocks5Proxy,
  normalizeSocks5Proxy,
  filterAnnounceList,
  createSocksDispatcher,
  installTorrentDialer,
  dialViaSocks,
  createLazySocksSocket,
  createTorrentNetwork,
} = await import('../src/main/torrent-network.js');

const waitFor = async (check, { timeout = 5_000, message = 'Condition timed out' } = {}) => {
  const until = Date.now() + timeout;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= until) throw new Error(message);
    await delay(20);
  }
};

async function bounded(promise, timeout, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeout);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const fail = error => reject(error);
    server.once('error', fail);
    server.listen(0, host, () => {
      server.off('error', fail);
      resolve(server);
    });
  });
}

function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 2_000);
    timer.unref?.();
    server.close(finish);
    server.closeAllConnections?.();
    for (const socket of server.upstreams ?? []) socket.destroy();
    for (const socket of server.sockets ?? []) socket.destroy();
    for (const socket of server.held ?? []) socket.destroy();
  });
}

async function unusedPort() {
  const probe = net.createServer();
  await listen(probe);
  const { port } = probe.address();
  await closeServer(probe);
  return port;
}

/** Minimal RFC 1928 CONNECT proxy. Hostname mapping happens here, on the
 * proxy side, so a test domain proves that the client used remote DNS. */
async function startSocksServer(resolveHost = host => host, { beforeConnect } = {}) {
  const tunnels = [];
  const upstreams = new Set();
  const upstreamConnections = [];
  const sockets = new Set();
  const held = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let stage = 0;
    let buffered = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      if (stage === 2) return; // pipe() owns application bytes after CONNECT.
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        if (stage === 0) {
          if (buffered.length < 2) return;
          const methods = buffered[1];
          const length = 2 + methods;
          if (buffered.length < length) return;
          const valid = buffered[0] === 5 && buffered.subarray(2, length).includes(0);
          buffered = buffered.subarray(length);
          socket.write(Buffer.from([5, valid ? 0 : 255]));
          if (!valid) { socket.destroy(); return; }
          stage = 1;
          continue;
        }

        if (buffered.length < 4) return;
        if (buffered[0] !== 5 || buffered[1] !== 1 || buffered[2] !== 0) {
          socket.destroy();
          return;
        }
        const atyp = buffered[3];
        let host;
        let length;
        if (atyp === 1) {
          length = 10;
          if (buffered.length < length) return;
          host = [...buffered.subarray(4, 8)].join('.');
        } else if (atyp === 4) {
          length = 22;
          if (buffered.length < length) return;
          const words = [];
          for (let offset = 4; offset < 20; offset += 2) words.push(buffered.readUInt16BE(offset).toString(16));
          host = words.join(':');
        } else if (atyp === 3) {
          if (buffered.length < 5) return;
          const hostLength = buffered[4];
          length = 5 + hostLength + 2;
          if (buffered.length < length) return;
          host = buffered.subarray(5, 5 + hostLength).toString('utf8');
        } else {
          socket.destroy();
          return;
        }

        const port = buffered.readUInt16BE(length - 2);
        const rest = buffered.subarray(length);
        buffered = Buffer.alloc(0);
        stage = 2;
        tunnels.push({ host, port, atyp });
        socket.pause();
        const decision = beforeConnect?.({ host, port, atyp, socket, attempt: tunnels.length });
        if (decision === 'fail') {
          socket.destroy();
          return;
        }
        if (decision === 'hold') {
          held.add(socket);
          socket.on('close', () => held.delete(socket));
          return;
        }
        const upstream = net.connect({ host: resolveHost(host), port });
        upstreams.add(upstream);
        upstream.on('close', () => upstreams.delete(upstream));
        upstream.on('error', () => {
          if (socket.writable) socket.write(Buffer.from([5, 1, 0, 1, 0, 0, 0, 0, 0, 0]));
          socket.destroy();
        });
        upstream.once('connect', () => {
          upstreamConnections.push({ localPort: upstream.localPort, host, port });
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (rest.length) upstream.write(rest);
          upstream.pipe(socket);
          socket.pipe(upstream);
          socket.resume();
        });
        socket.on('close', () => upstream.destroy());
        upstream.on('close', () => socket.destroy());
        return;
      }
    });
  });
  server.tunnels = tunnels;
  server.upstreamConnections = upstreamConnections;
  server.upstreams = upstreams;
  server.sockets = sockets;
  server.held = held;
  await listen(server);
  return server;
}

function releaseHeldConnects(socks) {
  // Complete the held RFC 1928 CONNECT without tearing down the WebTorrent
  // client. This lets late peer events fail the test instead of being masked by
  // client destruction. No upstream is needed to observe peer onConnect/wire.
  for (const socket of socks.held) {
    if (!socket.destroyed && socket.writable) {
      socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
    }
  }
}

function connectOnce(host, port, timeout = 2_000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error(`Connect to ${host}:${port} timed out.`), { code: 'ETIMEDOUT' }));
    }, timeout);
    timer.unref?.();
    const fail = (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    socket.once('error', fail);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.off('error', fail);
      socket.on('error', () => {});
      resolve(socket);
    });
  });
}

async function destroyEngine(engine) {
  if (!engine) return;
  engine.client?._connPool?.tcpServer?.closeAllConnections?.();
  await engine.destroy();
}

async function destroyClient(client) {
  if (!client || client.destroyed) return;
  client._connPool?.tcpServer?.closeAllConnections?.();
  await new Promise((resolve, reject) => {
    try {
      client.destroy(error => error ? reject(error) : resolve());
    } catch (error) {
      if (client.destroyed) resolve();
      else reject(error);
    }
  });
}

function directOptions(extra = {}) {
  return {
    dht: false, tracker: false, lsd: false, utp: false,
    natUpnp: false, natPmp: false, webSeeds: false,
    ...extra,
  };
}

function metadataFor(payload, name, isPrivate = false) {
  return new Promise((resolve, reject) => {
    createTorrent(payload, { name, announceList: [], private: isPrivate }, (error, metadata) => {
      if (error) reject(error); else resolve(metadata);
    });
  });
}

async function addReady(client, metadata, options = {}) {
  const torrent = client.add(metadata, options);
  torrent.on('error', () => {});
  await waitFor(() => torrent.ready || torrent.destroyed, { message: 'real torrent did not become ready' });
  assert.equal(torrent.destroyed, false, 'real torrent was destroyed while becoming ready');
  return torrent;
}

async function listeningPort(client) {
  await waitFor(() => client.listening && client.address(), { message: 'WebTorrent listener did not start' });
  return client.address().port;
}

function observeSeedConnections(engine) {
  const connections = [];
  engine.client._connPool?.tcpServer?.on('connection', socket => {
    connections.push({ remotePort: socket.remotePort, remoteAddress: socket.remoteAddress });
  });
  return connections;
}

function nonInternalIpv4() {
  for (const rows of Object.values(os.networkInterfaces())) {
    const found = (rows ?? []).find(row => row.family === 'IPv4' && row.internal === false && net.isIP(row.address) === 4);
    if (found) return found.address;
  }
  return null;
}

let tls;
let tlsSetupError;
test.before(() => {
  const dir = path.join(home, 'tls');
  fs.mkdirSync(dir, { recursive: true });
  const file = name => path.join(dir, name);
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', file('ca.key'), '-out', file('ca.crt'), '-days', '1',
      '-subj', '/CN=FrostByte Test CA'], { stdio: 'ignore' });
    execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', file('server.key'), '-out', file('server.csr'),
      '-subj', '/CN=tracker.test'], { stdio: 'ignore' });
    fs.writeFileSync(file('server.ext'), [
      'basicConstraints=critical,CA:FALSE',
      'extendedKeyUsage=serverAuth',
      'subjectAltName=DNS:tracker.test,DNS:tls.test',
      '',
    ].join('\n'));
    execFileSync('openssl', ['x509', '-req', '-in', file('server.csr'),
      '-CA', file('ca.crt'), '-CAkey', file('ca.key'), '-CAcreateserial',
      '-out', file('server.crt'), '-days', '1', '-extfile', file('server.ext')], { stdio: 'ignore' });
    tls = {
      ca: fs.readFileSync(file('ca.crt')),
      key: fs.readFileSync(file('server.key')),
      cert: fs.readFileSync(file('server.crt')),
    };
  } catch (error) {
    tlsSetupError = error;
  }
});

test.after(() => {
  if (originalFrostbyteHome === undefined) delete process.env.FROSTBYTE_HOME;
  else process.env.FROSTBYTE_HOME = originalFrostbyteHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function skipWithoutTls(t) {
  if (!tlsSetupError) return false;
  t.skip(`openssl could not create test certificates: ${tlsSetupError.message}`);
  return true;
}

test('SOCKS5 parsing is strict, credentials fail closed, and interface binding is withdrawn', async () => {
  assert.deepEqual(parseSocks5Proxy('127.0.0.1:9050'), { host: '127.0.0.1', port: 9050 });
  assert.deepEqual(parseSocks5Proxy('socks5h://[::1]:1080'), { host: '::1', port: 1080 });
  assert.equal(normalizeSocks5Proxy('socks5h://127.0.0.1:9050'), 'socks5://127.0.0.1:9050');
  assert.equal(normalizeSocks5Proxy(''), '');
  assert.equal(parseSocks5Proxy(null), null);
  for (const value of [
    'http://127.0.0.1:8080',
    '127.0.0.1',
    '127.0.0.1:0',
    '127.0.0.1:70000',
    '127.0.0.1:9050/path',
    '127.0.0.1:9050?query=yes',
    '127.0.0.1:9050#fragment',
    'bad host:9050',
  ]) assert.throws(() => parseSocks5Proxy(value), undefined, value);

  for (const value of ['socks5://user@127.0.0.1:9050', 'socks5://user:pass@127.0.0.1:9050']) {
    assert.throws(() => parseSocks5Proxy(value), (error) => {
      assert.equal(error.code, 'FROSTBYTE_PROXY_CREDENTIALS');
      return true;
    });
    assert.throws(() => createTorrentNetwork({ proxy: value }), (error) => {
      assert.equal(error.code, 'FROSTBYTE_PROXY_CREDENTIALS');
      return true;
    });
  }
  assert.throws(() => createTorrentNetwork({ bindInterface: 'utun4' }), /not supported/i);

  const direct = createTorrentNetwork();
  assert.equal(direct.mode, 'direct');
  assert.equal(direct.dispatcher, null);
  assert.equal(direct.dial, null);
  assert.deepEqual(direct.status(), { mode: 'direct' });
  await direct.close();
});

test('anonymous announce filtering retains only unique HTTP(S) trackers', () => {
  const trackers = [
    'udp://tracker.example:1337/announce',
    'https://tracker.example/announce',
    'ws://tracker.example/announce',
    'http://tracker.example:8080/announce',
    'https://tracker.example/announce',
    'not a url',
    '',
  ];
  assert.deepEqual(filterAnnounceList(trackers, { anonymous: true }), [
    'https://tracker.example/announce',
    'http://tracker.example:8080/announce',
  ]);
  assert.deepEqual(filterAnnounceList(trackers, { anonymous: false }), [
    'udp://tracker.example:1337/announce',
    'https://tracker.example/announce',
    'ws://tracker.example/announce',
    'http://tracker.example:8080/announce',
    'not a url',
  ]);
});

test('anonymous client options disable every direct discovery path and preserve loopback listener port', async () => {
  const network = createTorrentNetwork({ proxy: '127.0.0.1:9050' });
  try {
    assert.equal(network.mode, 'socks5');
    assert.equal(network.anonymous, true);
    const options = network.applyClientOptions({
      dht: true,
      utp: true,
      lsd: true,
      natUpnp: true,
      natPmp: true,
      torrentPort: 42424,
      tracker: { custom: 'preserved' },
      maxConns: 17,
    });
    assert.equal(options.dht, false);
    assert.equal(options.utp, false);
    assert.equal(options.lsd, false);
    assert.equal(options.natUpnp, false);
    assert.equal(options.natPmp, false);
    assert.equal(options.maxConns, 17);
    assert.deepEqual(options.torrentPort, { host: '127.0.0.1', port: 42424 });
    assert.equal(options.tracker.custom, 'preserved');
    assert.equal(options.tracker.proxyOpts.socksProxy, network.dispatcher);
    assert.equal(network.applyClientOptions({ tracker: false }).tracker, false);
    assert.deepEqual(network.status(), {
      mode: 'socks5', proxyHost: '127.0.0.1', proxyPort: 9050,
      proxyConfigured: true, inbound: 'loopback-only',
    });
    assert.equal(JSON.stringify(network.status()).includes('password'), false);
  } finally {
    await network.close();
  }
});

test('HTTP uses SOCKS5 remote DNS and returns the real origin response', async (t) => {
  const socks = await startSocksServer(host => host === 'http.test' ? '127.0.0.1' : host);
  const web = http.createServer((request, response) => response.end('proxied-http-ok'));
  await listen(web);
  const dispatcher = createSocksDispatcher(
    { host: '127.0.0.1', port: socks.address().port },
    { connectTimeout: 2_000 },
  );
  t.after(async () => {
    await dispatcher.close();
    await closeServer(web);
    await closeServer(socks);
  });

  const response = await bounded(fetch(`http://http.test:${web.address().port}/`, { dispatcher }), 5_000, 'HTTP SOCKS request timed out');
  assert.equal(await response.text(), 'proxied-http-ok');
  assert.ok(socks.tunnels.some(tunnel => tunnel.host === 'http.test' && tunnel.port === web.address().port && tunnel.atyp === 3));
});

test('an HTTP tracker announce uses the SOCKS5 dispatcher', { timeout: 15_000 }, async (t) => {
  const socks = await startSocksServer(host => host === 'http-tracker.test' ? '127.0.0.1' : host);
  const requests = [];
  const tracker = http.createServer((request, response) => {
    requests.push(request.url);
    const body = 'd8:intervali30e5:peers0:e';
    response.writeHead(200, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) });
    response.end(body);
  });
  await listen(tracker);
  const dispatcher = createSocksDispatcher(
    { host: '127.0.0.1', port: socks.address().port },
    { connectTimeout: 2_000 },
  );
  const client = new TrackerClient({
    infoHash: crypto.randomBytes(20), peerId: crypto.randomBytes(20), port: 6881,
    announce: [`http://http-tracker.test:${tracker.address().port}/announce`],
    proxyOpts: { socksProxy: dispatcher },
  });
  t.after(async () => {
    client.destroy();
    await dispatcher.close();
    await closeServer(tracker);
    await closeServer(socks);
  });

  const updated = bounded(new Promise((resolve, reject) => {
    client.once('update', resolve);
    client.once('warning', reject);
    client.once('error', reject);
  }), 8_000, 'HTTP tracker announce timed out');
  client.start();
  await updated;
  assert.equal(requests.length, 1);
  assert.match(requests[0], /[?&]event=started(?:&|$)/);
  assert.ok(socks.tunnels.some(tunnel => tunnel.host === 'http-tracker.test'
    && tunnel.port === tracker.address().port && tunnel.atyp === 3));
});

test('an HTTPS tracker announce uses SOCKS5 remote DNS and validated TLS', { timeout: 15_000 }, async (t) => {
  if (skipWithoutTls(t)) return;
  const socks = await startSocksServer(host => host === 'tracker.test' ? '127.0.0.1' : host);
  let trackerHits = 0;
  let seenSni = null;
  const tracker = https.createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
    trackerHits += 1;
    const body = 'd8:intervali30e5:peers0:e';
    response.writeHead(200, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) });
    response.end(body);
  });
  tracker.on('secureConnection', socket => { seenSni = socket.servername; });
  await listen(tracker);
  const dispatcher = createSocksDispatcher(
    { host: '127.0.0.1', port: socks.address().port },
    { connectTimeout: 2_000, handshakeTimeout: 2_000, tlsOptions: { ca: tls.ca } },
  );
  const client = new TrackerClient({
    infoHash: crypto.randomBytes(20),
    peerId: crypto.randomBytes(20),
    port: 6881,
    announce: [`https://tracker.test:${tracker.address().port}/announce`],
    proxyOpts: { socksProxy: dispatcher },
  });
  t.after(async () => {
    client.destroy();
    await dispatcher.close();
    await closeServer(tracker);
    await closeServer(socks);
  });

  const updated = bounded(new Promise((resolve, reject) => {
    client.once('update', resolve);
    // bittorrent-tracker reports HTTP announce failures as warnings.
    client.once('warning', reject);
    client.once('error', reject);
  }), 8_000, 'HTTPS tracker announce timed out');
  client.start();
  await updated;
  assert.equal(trackerHits, 1);
  assert.equal(seenSni, 'tracker.test', 'TLS SNI must retain the remote destination hostname');
  assert.ok(socks.tunnels.some(tunnel => tunnel.host === 'tracker.test' && tunnel.port === tracker.address().port && tunnel.atyp === 3),
    'the proxy must receive tracker.test as a domain name');

  const untrusted = createSocksDispatcher(
    { host: '127.0.0.1', port: socks.address().port },
    { connectTimeout: 2_000, handshakeTimeout: 2_000 },
  );
  t.after(() => untrusted.close());
  await assert.rejects(bounded(fetch(`https://tracker.test:${tracker.address().port}/announce`, {
    dispatcher: untrusted,
  }), 5_000, 'untrusted TLS request did not settle'), error => {
    const code = String(error?.cause?.code ?? error?.code ?? '');
    const message = String(error?.cause?.message ?? error?.message ?? error);
    assert.match(`${code} ${message}`, /cert/i,
      'the same local certificate must be rejected without its trusted CA');
    return true;
  });
  assert.equal(trackerHits, 1, 'certificate validation must fail before any HTTP announce');
});

test('real validated TLS runs inside a SOCKS5 tunnel with remote DNS', async (t) => {
  if (skipWithoutTls(t)) return;
  const socks = await startSocksServer(host => host === 'tls.test' ? '127.0.0.1' : host);
  const web = https.createServer({ key: tls.key, cert: tls.cert }, (request, response) => response.end('tls-through-socks'));
  await listen(web);
  const dispatcher = createSocksDispatcher(
    { host: '127.0.0.1', port: socks.address().port },
    { connectTimeout: 2_000, handshakeTimeout: 2_000, tlsOptions: { ca: tls.ca } },
  );
  t.after(async () => {
    await dispatcher.close();
    await closeServer(web);
    await closeServer(socks);
  });

  const response = await bounded(fetch(`https://tls.test:${web.address().port}/`, { dispatcher }), 5_000, 'TLS SOCKS request timed out');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'tls-through-socks');
  assert.ok(socks.tunnels.some(tunnel => tunnel.host === 'tls.test' && tunnel.port === web.address().port && tunnel.atyp === 3));
});

test('a stalled TLS handshake over SOCKS5 times out instead of hanging', async (t) => {
  const socks = await startSocksServer(host => host === 'stalled.test' ? '127.0.0.1' : host);
  const stalledSockets = new Set();
  const stalled = net.createServer((socket) => {
    stalledSockets.add(socket);
    socket.on('close', () => stalledSockets.delete(socket));
    socket.on('error', () => {});
  });
  stalled.sockets = stalledSockets;
  await listen(stalled);
  const dispatcher = createSocksDispatcher(
    { host: '127.0.0.1', port: socks.address().port },
    { connectTimeout: 1_000, handshakeTimeout: 200 },
  );
  t.after(async () => {
    await dispatcher.close();
    await closeServer(stalled);
    await closeServer(socks);
  });

  const started = Date.now();
  await assert.rejects(
    bounded(fetch(`https://stalled.test:${stalled.address().port}/`, {
      dispatcher,
      signal: AbortSignal.timeout(3_000),
    }), 4_000, 'stalled TLS fetch did not settle'),
    (error) => {
      const message = String(error?.cause?.message ?? error?.message ?? error);
      assert.match(message, /TLS handshake timed out/i);
      return true;
    },
  );
  assert.ok(Date.now() - started < 3_000, 'TLS handshake must be bounded');
});

test('a dead SOCKS5 proxy never falls back to direct HTTP', async (t) => {
  const deadPort = await unusedPort();
  let directHits = 0;
  const web = http.createServer((request, response) => { directHits += 1; response.end('direct'); });
  await listen(web);
  const dispatcher = createSocksDispatcher(
    { host: '127.0.0.1', port: deadPort },
    { connectTimeout: 500 },
  );
  t.after(async () => {
    await dispatcher.close();
    await closeServer(web);
  });

  await assert.rejects(bounded(fetch(`http://127.0.0.1:${web.address().port}/`, {
    dispatcher,
    signal: AbortSignal.timeout(2_000),
  }), 3_000, 'dead-proxy HTTP request did not settle'));
  assert.equal(directHits, 0, 'no request may reach the origin without the proxy');
  await assert.rejects(dialViaSocks(
    { host: '127.0.0.1', port: deadPort },
    '127.0.0.1',
    web.address().port,
    { timeout: 500 },
  ));
  assert.equal(directHits, 0);
});

test('a real torrent transfers through SOCKS5', { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(home, 'socks-transfer-'));
  const payload = crypto.randomBytes(256 * 1024);
  const source = path.join(root, 'model.gguf');
  fs.writeFileSync(source, payload);
  const socks = await startSocksServer();
  const seed = new TorrentEngine({ dht: false, tracker: false, lsd: false, utp: false, allowPeerAddresses: true });
  const seedConnections = observeSeedConnections(seed);
  const pull = new TorrentEngine({
    proxy: `socks5://127.0.0.1:${socks.address().port}`,
    dht: false,
    tracker: false,
    lsd: false,
    allowPeerAddresses: true,
  });
  t.after(async () => {
    await destroyEngine(pull);
    await destroyEngine(seed);
    await closeServer(socks);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const shared = await seed.seed(source, { name: 'model.gguf' });
  await waitFor(() => seed.port, { message: 'seed listener did not start' });
  const done = bounded(new Promise((resolve, reject) => {
    pull.once('done', resolve);
    pull.once('torrent-error', error => reject(new Error(error.message)));
  }), 20_000, 'SOCKS torrent transfer timed out');
  await pull.add(`${shared.magnetURI}&x.pe=127.0.0.1:${seed.port}`, { path: path.join(root, 'out') });
  const result = await done;
  assert.equal(result.done, true);
  const received = fs.readFileSync(path.join(root, 'out', 'model.gguf'));
  assert.ok(received.equals(payload), 'SOCKS transfer must preserve every payload byte');
  assert.ok(socks.tunnels.some(tunnel => tunnel.port === seed.port && tunnel.host === '127.0.0.1'),
    'the peer connection must have traversed SOCKS5');
  assert.ok(seedConnections.length > 0, 'the seed must have accepted a real peer connection');
  const proxyLocalPorts = new Set(socks.upstreamConnections.map(connection => connection.localPort));
  for (const connection of seedConnections) {
    assert.ok(proxyLocalPorts.has(connection.remotePort),
      `seed connection from ${connection.remoteAddress}:${connection.remotePort} did not come through SOCKS5`);
  }
});

test('a dead SOCKS5 proxy produces a failed proxy attempt and zero direct peer dials', { timeout: 15_000 }, async (t) => {
  const deadPort = await unusedPort();
  const root = fs.mkdtempSync(path.join(home, 'dead-proxy-'));
  const source = path.join(root, 'model.gguf');
  fs.writeFileSync(source, crypto.randomBytes(64 * 1024));
  const seed = new TorrentEngine({ dht: false, tracker: false, lsd: false, utp: false, allowPeerAddresses: true });
  t.after(async () => {
    await destroyEngine(seed);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const shared = await seed.seed(source, { name: 'model.gguf' });
  await waitFor(() => seed.port, { message: 'seed listener did not start' });

  const pull = new TorrentEngine({
    proxy: `socks5://127.0.0.1:${deadPort}`,
    dht: false,
    tracker: false,
    lsd: false,
    allowPeerAddresses: true,
  });
  t.after(() => destroyEngine(pull));
  const originalConnect = net.Socket.prototype.connect;
  const directPeerAttempts = [];
  let proxyAttempts = 0;
  let proxyFailures = 0;
  net.Socket.prototype.connect = function observedConnect(...args) {
    const options = typeof args[0] === 'object' && args[0] !== null
      ? args[0]
      : { port: args[0], host: args[1] };
    const socket = originalConnect.apply(this, args);
    if (Number(options.port) === deadPort) {
      proxyAttempts += 1;
      socket.once('error', () => { proxyFailures += 1; });
    }
    if (Number(options.port) === seed.port) directPeerAttempts.push({ host: options.host, port: options.port });
    return socket;
  };

  try {
    await pull.add(`${shared.magnetURI}&x.pe=127.0.0.1:${seed.port}`, { path: path.join(root, 'out') });
    await waitFor(() => pull.client.torrents.length === 1, { message: 'torrent was not added' });
    await waitFor(() => proxyAttempts > 0 && proxyFailures > 0 && pull.client.torrents[0]._numPending === 0, {
      message: 'the dead proxy was never attempted',
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(proxyAttempts > 0, 'the configured proxy must be attempted');
    assert.deepEqual(directPeerAttempts, [], 'peer dials must not bypass the dead proxy');
    assert.equal(pull.list()[0].progress, 0, 'no bytes may arrive without the proxy');
  } finally {
    net.Socket.prototype.connect = originalConnect;
  }
});

test('real anonymous engine is loopback-only; direct mode is an external positive control', { timeout: 20_000 }, async (t) => {
  const external = nonInternalIpv4();
  let anonymous = new TorrentEngine({
    proxy: 'socks5://127.0.0.1:9',
    dht: true,
    tracker: {},
    lsd: true,
    utp: true,
  });
  let direct;
  let directNetwork;
  t.after(async () => {
    await destroyClient(direct);
    await directNetwork?.close();
    await destroyEngine(anonymous);
  });

  await waitFor(() => anonymous.client.listening && anonymous.client.address(), { message: 'anonymous listener did not start' });
  assert.equal(anonymous.client.dht, false);
  assert.equal(anonymous.client.utp, false);
  assert.equal(anonymous.client.lsd, false);
  assert.equal(anonymous.client.natUpnp, false);
  assert.equal(anonymous.client.natPmp, false);
  assert.equal(anonymous.client.tracker.proxyOpts.socksProxy, anonymous.networkDispatcher);
  const address = anonymous.client.address();
  const { port } = address;
  assert.equal(address.address, '127.0.0.1');
  assert.ok(port > 0);

  const loopback = await connectOnce('127.0.0.1', port);
  assert.equal(loopback.remotePort, port, 'loopback inbound connections must still work');
  loopback.destroy();
  if (!external) {
    t.skip('core loopback assertions passed; no noninternal IPv4 address is available for the supplemental external-listener control');
    return;
  }
  await assert.rejects(connectOnce(external, port), (error) => {
    assert.equal(error.code, 'ECONNREFUSED');
    return true;
  }, 'the same anonymous port must refuse the non-loopback address');

  await destroyEngine(anonymous);
  anonymous = null;
  directNetwork = createTorrentNetwork();
  direct = new WebTorrent(directNetwork.applyClientOptions({
    torrentPort: { host: '0.0.0.0', port },
    dht: false,
    tracker: false,
    lsd: false,
    utp: false,
    natUpnp: false,
    natPmp: false,
    webSeeds: false,
  }));
  let directError;
  direct.on('error', error => { directError = error; });
  await waitFor(() => {
    if (directError) throw directError;
    return direct.listening && direct.address();
  }, { message: 'direct positive-control listener did not start' });
  assert.equal(direct.address().port, port);
  const externalSocket = await connectOnce(external, port);
  assert.equal(externalSocket.remotePort, port, 'direct mode must accept the same external address and port');
  externalSocket.destroy();
});

test('the native dialer patches existing and future private torrents', { timeout: 15_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(home, 'private-hybrid-'));
  const socks = await startSocksServer(undefined, { beforeConnect: () => 'hold' });
  const proxy = { host: '127.0.0.1', port: socks.address().port };
  const network = createTorrentNetwork({ proxy: `socks5://${proxy.host}:${proxy.port}` });
  const client = new WebTorrent(network.applyClientOptions(directOptions()));
  t.after(async () => {
    await destroyClient(client);
    await network.close();
    await closeServer(socks);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // This torrent exists before installation, so installTorrentDialer must patch
  // client.torrents as well as torrents emitted by later client.add() calls.
  const privateTorrent = await addReady(client,
    await metadataFor(crypto.randomBytes(32 * 1024), 'private.bin', true),
    { path: path.join(root, 'private'), private: true });
  const nativeDrain = privateTorrent._drain;
  installTorrentDialer(client, network.createSocket, { timeoutMs: 1_000 });
  const futureTorrent = await addReady(client,
    await metadataFor(crypto.randomBytes(32 * 1024), 'hybrid.bin', true),
    { path: path.join(root, 'hybrid'), private: true });

  assert.notEqual(privateTorrent._drain, nativeDrain, 'the existing native drain must be wrapped');
  for (const [torrent, port] of [[privateTorrent, 9101], [futureTorrent, 9102]]) {
    assert.equal(torrent.private, true);
    assert.equal(torrent.__frostbyteNetworkDialer, true);
    const address = `127.0.0.1:${port}`;
    assert.equal(torrent.addPeer(address), true);
    const peer = torrent._peers.get(address);
    assert.ok(peer, 'native _drain must create a real WebTorrent Peer');
    assert.ok(peer.conn instanceof net.Socket);
    assert.equal(peer.conn.__frostbyteSocksSocket, true);
    await waitFor(() => socks.tunnels.some(tunnel => tunnel.port === port), {
      message: `native drain did not dial ${address} through SOCKS5`,
    });
    assert.equal(torrent._numPending, 1);
    peer.destroy();
    await waitFor(() => torrent._numPending === 0, { message: 'private/hybrid peer did not clean up pending accounting' });
  }
});

test('destroying a real pending Peer cancels SOCKS work with no late connect or wire', { timeout: 15_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(home, 'cancel-peer-'));
  const socks = await startSocksServer(undefined, { beforeConnect: () => 'hold' });
  const proxy = { host: '127.0.0.1', port: socks.address().port };
  const network = createTorrentNetwork({ proxy: `socks5://${proxy.host}:${proxy.port}` });
  const client = new WebTorrent(network.applyClientOptions(directOptions()));
  installTorrentDialer(client, network.createSocket, { timeoutMs: 1_000 });
  t.after(async () => {
    await destroyClient(client);
    await network.close();
    await closeServer(socks);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const torrent = await addReady(client,
    await metadataFor(crypto.randomBytes(32 * 1024), 'cancel.bin'),
    { path: root });
  const address = '127.0.0.1:9201';
  let peerConnects = 0;
  let socketConnects = 0;
  let wires = 0;
  torrent.on('wire', () => { wires += 1; });
  torrent.addPeer(address);
  const peer = torrent._peers.get(address);
  const socket = peer.conn;
  peer.on('connect', () => { peerConnects += 1; });
  socket.on('connect', () => { socketConnects += 1; });
  await waitFor(() => socks.tunnels.length === 1, { message: 'pending SOCKS request was not observed' });
  assert.equal(torrent._numPending, 1);
  assert.equal(peer.connected, false);
  assert.equal(peer.wire, null);

  peer.destroy();
  await waitFor(() => torrent._numPending === 0, { message: 'peer destroy left _numPending nonzero' });
  assert.equal(socket.destroyed, true, 'destroy must cancel the actual proxy socket');
  assert.equal(peer.conn, null);
  assert.equal(peer.wire, null);
  assert.equal(torrent._peers.has(address), false);

  // Release the held response while the client is still alive. The assertions
  // finish inside WebTorrent's one-second reconnect backoff, so teardown and a
  // replacement Peer cannot mask a late event from this cancelled attempt.
  releaseHeldConnects(socks);
  await delay(150);
  assert.equal(peerConnects, 0, 'cancelled Peer emitted a late connect/onConnect');
  assert.equal(socketConnects, 0, 'raw proxy or synthetic SOCKS connect leaked to the peer');
  assert.equal(wires, 0, 'cancelled Peer created a late wire');
  assert.equal(peer.connected, false);
  assert.equal(peer.wire, null);
});

test('engine pause cancels a real pending dial and prevents a late wire', { timeout: 15_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(home, 'cancel-pause-'));
  const socks = await startSocksServer(undefined, { beforeConnect: () => 'hold' });
  const engine = new TorrentEngine({
    proxy: `socks5://127.0.0.1:${socks.address().port}`,
    dht: false, tracker: false, lsd: false, utp: false, allowPeerAddresses: true,
  });
  t.after(async () => {
    await destroyEngine(engine);
    await closeServer(socks);
    fs.rmSync(root, { recursive: true, force: true });
  });
  await engine.add(await metadataFor(crypto.randomBytes(32 * 1024), 'pause.bin'), { path: root });
  const torrent = engine.client.torrents[0];
  await waitFor(() => torrent.ready, { message: 'pause-test torrent did not become ready' });
  const address = '127.0.0.1:9202';
  let peerConnects = 0;
  let wires = 0;
  torrent.on('wire', () => { wires += 1; });
  torrent.addPeer(address);
  const peer = torrent._peers.get(address);
  const socket = peer.conn;
  peer.on('connect', () => { peerConnects += 1; });
  await waitFor(() => socks.tunnels.length === 1, { message: 'pending SOCKS request was not observed' });
  assert.equal(torrent._numPending, 1);

  await engine.pause(torrent.infoHash);
  await delay(250);
  const afterPause = {
    pending: torrent._numPending,
    socketDestroyed: socket.destroyed,
    peerDestroyed: peer.destroyed,
  };
  releaseHeldConnects(socks);
  await delay(150);
  assert.deepEqual({
    afterPause,
    peerConnects,
    wires,
    peerWire: peer.wire === null ? null : 'created',
  }, {
    afterPause: { pending: 0, socketDestroyed: true, peerDestroyed: true },
    peerConnects: 0,
    wires: 0,
    peerWire: null,
  }, 'engine pause must cancel the pending dial and prevent late onConnect/wire');
});

test('the injected peer timeout shortens the 45 second adapter and cancels pending work', { timeout: 15_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(home, 'connect-timeout-'));
  const socks = await startSocksServer(undefined, { beforeConnect: () => 'hold' });
  const proxy = { host: '127.0.0.1', port: socks.address().port };
  const network = createTorrentNetwork({ proxy: `socks5://${proxy.host}:${proxy.port}` });
  const client = new WebTorrent(network.applyClientOptions(directOptions()));
  const timeoutMs = 150;
  installTorrentDialer(client,
    (host, port) => createLazySocksSocket(proxy, { host, port }, { timeout: 2_000 }),
    { timeoutMs });
  t.after(async () => {
    await destroyClient(client);
    await network.close();
    await closeServer(socks);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const torrent = await addReady(client,
    await metadataFor(crypto.randomBytes(32 * 1024), 'timeout.bin'),
    { path: root });
  const address = '127.0.0.1:9203';
  let wires = 0;
  torrent.on('wire', () => { wires += 1; });
  const started = Date.now();
  torrent.addPeer(address);
  const peer = torrent._peers.get(address);
  const socket = peer.conn;
  await waitFor(() => socks.tunnels.length === 1, { message: 'timeout-test SOCKS request was not observed' });
  assert.equal(peer.__frostbyteSocksTimeout, true);
  assert.equal(peer.connectTimeout._idleTimeout, timeoutMs,
    'the shifted real Peer must use the injected adapter timeout');
  await waitFor(() => peer.destroyed && torrent._numPending === 0, {
    timeout: 2_000,
    message: 'adapted peer connect timeout did not destroy the pending Peer',
  });
  assert.ok(Date.now() - started < 1_500, 'the native five-second timeout must not control this SOCKS dial');
  assert.equal(socket.destroyed, true);
  assert.equal(peer.connected, false);
  assert.equal(peer.wire, null);
  assert.equal(wires, 0);
  await destroyClient(client);
});

test('loopback inbound still transfers when the proxied engine is the seed', { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(home, 'reverse-transfer-'));
  const payload = crypto.randomBytes(256 * 1024);
  const source = path.join(root, 'model.gguf');
  fs.writeFileSync(source, payload);
  const socks = await startSocksServer();
  const seed = new TorrentEngine({
    proxy: `socks5://127.0.0.1:${socks.address().port}`,
    dht: false, tracker: false, lsd: false, utp: false, allowPeerAddresses: true,
  });
  const pull = new TorrentEngine({ dht: false, tracker: false, lsd: false, utp: false, allowPeerAddresses: true });
  t.after(async () => {
    await destroyEngine(pull);
    await destroyEngine(seed);
    await closeServer(socks);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const shared = await seed.seed(source, { name: 'model.gguf' });
  await waitFor(() => seed.port, { message: 'proxied seed listener did not start' });
  assert.equal(seed.client.address().address, '127.0.0.1');
  const done = bounded(new Promise((resolve, reject) => {
    pull.once('done', resolve);
    pull.once('torrent-error', error => reject(new Error(error.message)));
  }), 20_000, 'reverse loopback transfer timed out');
  await pull.add(`${shared.magnetURI}&x.pe=127.0.0.1:${seed.port}`, { path: path.join(root, 'out') });
  const result = await done;
  assert.equal(result.done, true);
  assert.deepEqual(fs.readFileSync(path.join(root, 'out', 'model.gguf')), payload);
  const seedTorrent = seed.client.torrents[0];
  const pullTorrent = pull.client.torrents[0];
  assert.ok(seedTorrent.uploaded > 0, 'the proxied seed must upload to the direct downloader');
  assert.ok(pullTorrent.downloaded > 0);
  assert.ok(seedTorrent.wires.some(wire => wire.type === 'tcpIncoming'),
    'the proxied seed must accept a real inbound BitTorrent wire on loopback');
});

test('a real downloadHybrid torrent is patched and transfers peer bytes through SOCKS5', { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(home, 'real-hybrid-'));
  const payload = crypto.randomBytes(256 * 1024);
  const source = path.join(root, 'model.gguf');
  fs.writeFileSync(source, payload);
  const identity = {
    repoId: 'fixture/model', revision: 'a'.repeat(40), filePath: 'model.gguf',
    size: payload.length, sha256: crypto.createHash('sha256').update(payload).digest('hex'),
  };
  const metadata = await createHybridManifest(source, identity);
  const sender = new TorrentEngine({
    dht: false, tracker: false, lsd: false, utp: false, allowPeerAddresses: true,
  });
  const socks = await startSocksServer();
  const receiver = new TorrentEngine({
    proxy: `socks5://127.0.0.1:${socks.address().port}`,
    dht: false, tracker: false, lsd: false, utp: false, allowPeerAddresses: true,
  });
  t.after(async () => {
    await destroyEngine(receiver);
    await destroyEngine(sender);
    await closeServer(socks);
    fs.rmSync(root, { recursive: true, force: true });
  });
  await sender.add(metadata, { path: root, explicitShare: true, allowExisting: true });
  await waitFor(() => sender.port, { message: 'hybrid sender listener did not start' });
  const plan = {
    identity,
    metadata: metadata.toString('base64'),
    peers: [`127.0.0.1:${sender.port}`],
  };
  let hybridPatch = null;
  const result = await downloadHybrid({
    identity,
    plan,
    dest: path.join(root, 'received.gguf'),
    approvedRoot: root,
    client: receiver.client,
    signal: AbortSignal.timeout(20_000),
    approvePeers: async () => true,
    fetchImpl: async () => new Response('HF unavailable in this peer-only test', { status: 503 }),
    idleTimeout: 5_000,
    checkpointMs: 1_000,
    onProgress: value => {
      if (value.phase !== 'verifying') return;
      const torrent = receiver.client.torrents.find(candidate => candidate._hfHybrid);
      hybridPatch = torrent ? {
        hybrid: torrent._hfHybrid === true,
        dialer: torrent.__frostbyteNetworkDialer === true,
      } : null;
    },
  });
  assert.deepEqual(hybridPatch, { hybrid: true, dialer: true },
    'downloadHybrid itself must mark the real torrent and the installed dialer must patch it');
  assert.ok(result.peerBytes > 0, 'the real hybrid transfer must receive bytes from the paired peer');
  assert.ok(socks.tunnels.some(tunnel => tunnel.port === sender.port && tunnel.host === '127.0.0.1'),
    'the paired hybrid peer connection must traverse SOCKS5');
  assert.ok(fs.readFileSync(path.join(root, 'received.gguf')).equals(payload),
    'the real hybrid transfer must preserve every payload byte');
});

test('native WebTorrent reconnect succeeds after one proxy failure and recovery', { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(home, 'reconnect-'));
  const payload = crypto.randomBytes(128 * 1024);
  const source = path.join(root, 'model.gguf');
  fs.writeFileSync(source, payload);
  const metadata = await metadataFor(payload, 'model.gguf');
  const seed = new WebTorrent(directOptions());
  const seedTorrent = await addReady(seed, metadata, { path: root });
  const seedPort = await listeningPort(seed);
  const socks = await startSocksServer(undefined, {
    beforeConnect: ({ attempt }) => attempt === 1 ? 'fail' : undefined,
  });
  const proxy = { host: '127.0.0.1', port: socks.address().port };
  const network = createTorrentNetwork({ proxy: `socks5://${proxy.host}:${proxy.port}` });
  const pull = new WebTorrent(network.applyClientOptions(directOptions()));
  installTorrentDialer(pull, network.createSocket, { timeoutMs: 1_000 });
  t.after(async () => {
    await destroyClient(pull);
    await destroyClient(seed);
    await network.close();
    await closeServer(socks);
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.equal(seedTorrent.done, true);
  const torrent = await addReady(pull, metadata, { path: path.join(root, 'out') });
  const address = `127.0.0.1:${seedPort}`;
  const done = bounded(new Promise((resolve, reject) => {
    torrent.once('done', resolve);
    torrent.once('error', reject);
  }), 20_000, 'native reconnect transfer timed out');

  torrent.addPeer(address);
  const firstPeer = torrent._peers.get(address);
  await waitFor(() => socks.tunnels.length >= 1 && firstPeer.destroyed && torrent._numPending === 0, {
    message: 'first proxied peer attempt did not fail cleanly',
  });
  await waitFor(() => socks.tunnels.length >= 2 && torrent._peers.get(address)
    && torrent._peers.get(address) !== firstPeer, {
    timeout: 6_000,
    message: 'WebTorrent did not natively create a replacement Peer after proxy recovery',
  });
  const secondPeer = torrent._peers.get(address);
  await done;
  assert.notEqual(secondPeer, firstPeer);
  assert.ok(socks.tunnels.filter(tunnel => tunnel.port === seedPort).length >= 2);
  assert.ok(fs.readFileSync(path.join(root, 'out', 'model.gguf')).equals(payload),
    'reconnected transfer must preserve every payload byte');
});

test('privacy guide and connection UI match the limited SOCKS5 policy and default-deny trackers', () => {
  const guide = fs.readFileSync(path.join(process.cwd(), 'docs/PRIVACY-AND-FEEDBACK.md'), 'utf8');
  const html = fs.readFileSync(path.join(process.cwd(), 'src/renderer/index.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(process.cwd(), 'src/renderer/app.js'), 'utf8');
  for (const [name, source] of [['guide', guide], ['connection UI', html]]) {
    const text = source.replace(/\s+/g, ' ');
    assert.match(text, /Interface\/VPN binding is not in this release/, name);
    assert.match(text, /Public OpenTrackr announces are off by default and require explicit (?:native-reviewed )?opt-in/, name);
    assert.match(text, /DHT, uTP, LSD and UDP\/WebSocket trackers are disabled/, name);
    assert.match(text, /anonymity is not guaranteed|does not make the whole app anonymous/i, name);
    assert.match(text, /OS DNS are not proxied|OS DNS is not proxied/, name);
    assert.doesNotMatch(text, /bind all torrent sockets|With an\s+interface bind|Clearing both fields|By default FrostByte announces|<h4>Anonymous traffic/, name);
  }
  assert.match(guide, /covered connections fail rather than (?:connecting|using a) direct/i);
  assert.match(html, /Optional SOCKS5 torrent proxy/);
  assert.match(html, /covered connections fail rather than using a direct fallback/);
  assert.doesNotMatch(renderer, /direct · no anonymous proxy/);
});
