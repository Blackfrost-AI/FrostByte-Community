/**
 * Local BitTorrent egress isolation through a SOCKS5 proxy (for example Tor).
 *
 * Direct mode is left exactly as WebTorrent configures it. SOCKS5 mode covers
 * the local desktop engine, metadata previews, HTTP(S) trackers, and HF
 * requests that use the dispatcher supplied by the main process:
 *
 *   - outgoing peer TCP connections use a lazy net.Socket whose connection is
 *     established with SocksClient CONNECT;
 *   - HTTP(S) requests use an undici Agent whose connector speaks SOCKS5 and
 *     sends the destination hostname to the proxy (remote DNS);
 *   - DHT, uTP, LSD, UDP/WebSocket trackers, and UPnP/NAT-PMP are disabled;
 *   - WebTorrent's inbound TCP listener is bound to IPv4 loopback only.
 *
 * WebTorrent retains its native _drain implementation, pending accounting,
 * reconnect timers and peer destruction. Only net.connect and the outgoing
 * peer's connect timeout are adapted, synchronously and per torrent. Destroying
 * peer.conn therefore cancels a pending SOCKS handshake through the same path
 * as a direct socket. There is no direct-connection fallback.
 *
 * Remote Spark companions, IPFS, Hub, updater traffic, other applications, and
 * OS-level DNS are outside this mode. Interface/VPN binding is deliberately
 * not implemented: localAddress is not an OS firewall, does not bind resolver
 * traffic, and cannot tear down established sockets when a VPN disappears.
 */
import net from 'node:net';
import tls from 'node:tls';
import { SocksClient } from 'socks';
import { Agent } from 'undici';

const MAX_PROXY_HOST = 255;

/* ------------------------------------------------------------- validation */

/** Accept "host:port", "socks5://host:port" or "socks5h://host:port".
 * Embedded credentials are rejected rather than persisted in plaintext
 * settings or returned to the renderer. Returns { host, port } or null. */
export function parseSocks5Proxy(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 2048 || /[\0\r\n\s]/.test(value)) {
    throw new Error('Enter a SOCKS5 proxy as host:port (for example, 127.0.0.1:9050).');
  }
  let text = value.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `socks5://${text}`;
  let url;
  try { url = new URL(text); } catch { throw new Error('Enter a SOCKS5 proxy as host:port (for example, 127.0.0.1:9050).'); }
  if (url.protocol !== 'socks5:' && url.protocol !== 'socks5h:') {
    throw new Error('Only SOCKS5 proxies are supported (socks5://host:port).');
  }
  if (url.username || url.password) {
    const error = new Error('SOCKS5 URLs with embedded usernames or passwords are not supported. Enter only the proxy host and port.');
    error.code = 'FROSTBYTE_PROXY_CREDENTIALS';
    throw error;
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new Error('Enter a SOCKS5 proxy host and port without a path or query.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host.length > MAX_PROXY_HOST || /[\0\r\n\s]/.test(host)) {
    throw new Error('Enter a valid SOCKS5 proxy host.');
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Enter a SOCKS5 proxy port between 1 and 65535.');
  }
  return { host, port };
}

export function normalizeSocks5Proxy(value) {
  const parsed = parseSocks5Proxy(value);
  if (!parsed) return '';
  const host = parsed.host.includes(':') ? `[${parsed.host}]` : parsed.host;
  return `socks5://${host}:${parsed.port}`;
}

/* --------------------------------------------------------------- SOCKS5 */

/** Dial one TCP destination through SOCKS5. Resolves after CONNECT succeeds. */
export function dialViaSocks(proxy, host, port, { timeout = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('SOCKS5 connect timed out.'));
    }, timeout);
    timer.unref?.();
    const finish = (error, socket) => {
      if (settled) { socket?.destroy?.(); return; }
      settled = true; clearTimeout(timer);
      if (error) { socket?.destroy?.(); reject(error); } else resolve(socket);
    };
    SocksClient.createConnection({
      proxy: { host: proxy.host, port: proxy.port, type: 5 },
      command: 'connect',
      destination: { host, port },
      timeout,
    }).then((info) => {
      if (!info?.socket || info.socket.destroyed) return finish(new Error('SOCKS5 proxy closed the connection.'));
      finish(null, info.socket);
    }).catch((error) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}

/** Upgrade a tunneled socket to TLS with a bounded handshake. Every failure
 * path destroys both sockets and rejects so the connector always replies. */
function tlsUpgrade(socket, servername, timeoutMs, tlsOptions = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    // undici may supply servername: null. Never let that overwrite the
    // destination hostname computed by the connector (required for SNI and
    // certificate validation through a remote-DNS proxy).
    const secure = tls.connect({ socket, ...tlsOptions, servername: tlsOptions.servername || servername });
    const finish = (error) => {
      if (settled) { if (error) { secure.destroy(); socket.destroy(); } return; }
      settled = true; clearTimeout(timer);
      socket.off('error', onSocketError);
      socket.off('close', onSocketClose);
      if (error) {
        secure.destroy();
        socket.destroy();
        reject(error);
      } else resolve(secure);
    };
    const onSocketError = (error) => finish(error instanceof Error ? error : new Error(String(error)));
    const onSocketClose = () => finish(new Error('SOCKS5 tunnel closed before TLS completed.'));
    const timer = setTimeout(() => finish(new Error('TLS handshake timed out.')), timeoutMs);
    timer.unref?.();
    secure.once('secureConnect', () => finish(null));
    secure.once('error', (error) => finish(error instanceof Error ? error : new Error(String(error))));
    socket.once('error', onSocketError);
    socket.once('close', onSocketClose);
  });
}

/** undici Agent whose connector dials the request origin through SOCKS5.
 * The destination hostname is passed to the proxy (remote DNS). HTTPS uses a
 * bounded TLS handshake because undici does not wrap custom connectors with
 * its own connect timeout. */
export function createSocksDispatcher(proxy, { connectTimeout = 30_000, handshakeTimeout = 15_000, tlsOptions = {} } = {}) {
  return new Agent({
    connect(options, callback) {
      const host = options.hostname || options.host || '';
      const port = Number(options.port) || (options.protocol === 'https:' ? 443 : 80);
      let done = false;
      const reply = (error, socket) => {
        if (done) { socket?.destroy?.(); return; }
        done = true;
        if (error) callback(error); else callback(null, socket);
      };
      dialViaSocks(proxy, host, port, { timeout: connectTimeout }).then(async (socket) => {
        if (done) { socket.destroy(); return; }
        if (options.protocol !== 'https:') { reply(null, socket); return; }
        const servername = options.servername || (net.isIP(host) ? undefined : host);
        try {
          const secure = await tlsUpgrade(socket, servername, handshakeTimeout, {
            ...tlsOptions,
            ...Object.fromEntries(Object.entries(options).filter(([key, value]) => value != null && [
              'rejectUnauthorized', 'ca', 'cert', 'key', 'pfx', 'passphrase', 'ciphers',
              'secureProtocol', 'secureOptions', 'honorCipherOrder', 'sessionTimeout',
              'ALPNProtocols', 'servername', 'minVersion', 'maxVersion',
            ].includes(key))),
            servername: tlsOptions.servername || servername,
          });
          reply(null, secure);
        } catch (error) {
          reply(error);
        }
      }).catch((error) => reply(error));
    },
  });
}

/* ------------------------------------------------------------- announce */

/** Remove tracker schemes that cannot traverse SOCKS5/Tor. WebSocket trackers
 * are excluded because their ws agent contract differs from undici. */
export function filterAnnounceList(announce, { anonymous = false } = {}) {
  const list = Array.isArray(announce) ? announce : [];
  const result = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item) continue;
    if (anonymous) {
      let protocol = '';
      try { protocol = new URL(item).protocol; } catch { protocol = ''; }
      if (protocol !== 'http:' && protocol !== 'https:') continue;
    }
    if (!result.includes(item)) result.push(item);
  }
  return result;
}

/* ------------------------------------------------------- lazy SOCKS socket */

function connectOptions(args) {
  if (args[0] && typeof args[0] === 'object') return args[0];
  return { port: args[0], host: args[1] };
}

/** Create a net.Socket immediately, then establish its SOCKS5 tunnel on a
 * microtask. WebTorrent can attach its native listeners and assign peer.conn
 * before any network work starts. The raw proxy TCP connect event is hidden;
 * the peer-facing connect event is emitted only after SOCKS5 succeeds. */
export function createLazySocksSocket(proxy, destination, { timeout = 45_000 } = {}) {
  const options = connectOptions([destination]);
  const host = options.host || options.hostname;
  const port = Number(options.port);
  if (typeof host !== 'string' || !host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid SOCKS5 destination.');
  }

  const socket = new net.Socket();
  const originalEmit = socket.emit;
  const originalDestroy = socket.destroy;
  let phase = 'idle';
  let cancelled = false;

  Object.defineProperties(socket, {
    __frostbyteSocksSocket: { value: true },
    remoteAddress: { configurable: true, get: () => host },
    remotePort: { configurable: true, get: () => port },
    remoteFamily: { configurable: true, get: () => net.isIP(host) === 6 ? 'IPv6' : 'IPv4' },
  });

  socket.emit = function lazySocksEmit(event, ...args) {
    if (event === 'connect' && phase === 'socks-connect') {
      // SocksClient emits a synthetic connect for an existing socket. Only its
      // own listener is attached during this brief synchronous window.
      return originalEmit.call(this, event, ...args);
    }
    if (event === 'connect' && phase !== 'established') {
      if (phase === 'proxy') {
        phase = 'handshake';
        queueMicrotask(startHandshake);
      }
      // Hide the raw proxy TCP connect. Native WebTorrent listeners see only
      // the explicit established emission below.
      return true;
    }
    return originalEmit.call(this, event, ...args);
  };

  socket.destroy = function lazySocksDestroy(error) {
    if (cancelled) return socket;
    cancelled = true;
    phase = 'destroyed';
    return originalDestroy.call(socket, error);
  };

  function startHandshake() {
    if (cancelled || phase !== 'handshake') return;
    // SocksClient emits a synthetic connect synchronously inside connect().
    // Temporarily detach WebTorrent's listeners so that event reaches only the
    // SOCKS client, then restore their original once-wrappers for the real
    // established event below.
    const connectListeners = socket.rawListeners('connect');
    socket.removeAllListeners('connect');
    phase = 'socks-connect';
    let connecting;
    try {
      connecting = SocksClient.createConnection({
        existing_socket: socket,
        proxy: { host: proxy.host, port: proxy.port, type: 5 },
        command: 'connect',
        destination: { host, port },
        timeout,
      });
    } finally {
      for (const listener of connectListeners) socket.on('connect', listener);
      phase = 'handshake';
    }
    connecting.then((info) => {
      if (cancelled || info.socket !== socket) { socket.destroy(); return; }
      phase = 'established';
      originalEmit.call(socket, 'connect');
    }).catch((error) => {
      if (cancelled) return;
      cancelled = true;
      phase = 'error';
      // Match a direct connection failure: native error/close listeners finish
      // pending accounting and schedule WebTorrent's own reconnect.
      originalDestroy.call(socket, error instanceof Error ? error : new Error(String(error)));
    });
  }

  queueMicrotask(() => {
    if (cancelled) return;
    phase = 'proxy';
    socket.connect({ host: proxy.host, port: proxy.port });
  });
  return socket;
}

/* -------------------------------------------------------------- dialer */

function loopbackListener(options) {
  const requested = options.torrentPort;
  const listenOptions = requested && typeof requested === 'object'
    ? requested
    : { port: Number.isInteger(requested) ? requested : 0 };
  return { ...options, torrentPort: { ...listenOptions, host: '127.0.0.1' } };
}

/** Adapt only socket creation for WebTorrent's native _drain. The original
 * drain runs synchronously, so the process-wide net.connect replacement is
 * restored in finally before any asynchronous SOCKS work begins. The queue's
 * shift method is wrapped for the same synchronous call to give just the
 * shifted peer a longer, cancellable Tor connect timeout. */
export function installTorrentDialer(client, createSocket, { timeoutMs = 45_000 } = {}) {
  if (!client || typeof client.on !== 'function') throw new Error('WebTorrent client is required.');
  if (typeof createSocket !== 'function') throw new Error('A synchronous socket factory is required.');

  const patch = (torrent) => {
    if (!torrent || Object.hasOwn(torrent, '__frostbyteNetworkDialer')) return torrent;
    Object.defineProperty(torrent, '__frostbyteNetworkDialer', { value: true });
    const nativeDrain = torrent._drain;
    if (typeof nativeDrain !== 'function') throw new Error('WebTorrent torrent drain is unavailable.');

    torrent._drain = function nativeSocksDrain() {
      const originalConnect = net.connect;
      const queue = this._queue;
      const originalShift = queue?.shift;
      net.connect = (...args) => {
        const options = connectOptions(args);
        return createSocket(options.host || options.hostname, Number(options.port));
      };
      if (queue && typeof originalShift === 'function') {
        queue.shift = function shiftWithSocksTimeout() {
          const peer = originalShift.call(queue);
          if (peer && !peer.__frostbyteSocksTimeout && typeof peer.startConnectTimeout === 'function') {
            Object.defineProperty(peer, '__frostbyteSocksTimeout', { value: true });
            const nativeStart = peer.startConnectTimeout;
            peer.startConnectTimeout = function startSocksConnectTimeout() {
              nativeStart.call(this);
              clearTimeout(this.connectTimeout);
              this.connectTimeout = setTimeout(() => this.destroy(new Error('connect timeout')), timeoutMs);
              this.connectTimeout.unref?.();
            };
          }
          return peer;
        };
      }
      try {
        return nativeDrain.call(this);
      } finally {
        net.connect = originalConnect;
        if (queue && originalShift) queue.shift = originalShift;
      }
    };
    return torrent;
  };

  client.on('add', patch);
  for (const torrent of client.torrents ?? []) patch(torrent);
  return client;
}

/* --------------------------------------------------------------- network */

/** Resolve the configured local torrent egress policy. Direct mode returns no
 * transport overrides, preserving WebTorrent's existing behavior. */
export function createTorrentNetwork({ proxy = null, bindInterface = '', dht = true } = {}) {
  if (bindInterface) {
    throw new Error('Network-interface binding is not supported in this release. Use a SOCKS5 proxy or direct connections.');
  }
  const parsedProxy = typeof proxy === 'string' ? parseSocks5Proxy(proxy) : (proxy || null);

  if (parsedProxy) {
    const dispatcher = createSocksDispatcher(parsedProxy);
    return {
      mode: 'socks5',
      anonymous: true,
      proxy: parsedProxy,
      dispatcher,
      dial: (host, port) => dialViaSocks(parsedProxy, host, port),
      createSocket: (host, port) => createLazySocksSocket(parsedProxy, { host, port }),
      filterAnnounce: (list) => filterAnnounceList(list, { anonymous: true }),
      applyClientOptions: (options = {}) => loopbackListener({
        ...options,
        dht: false,
        utp: false,
        lsd: false,
        natUpnp: false,
        natPmp: false,
        tracker: options.tracker === false ? false : { ...(options.tracker || {}), proxyOpts: { socksProxy: dispatcher } },
      }),
      info: { mode: 'socks5', proxyHost: parsedProxy.host, proxyPort: parsedProxy.port, inbound: 'loopback-only' },
      status: () => ({ mode: 'socks5', proxyHost: parsedProxy.host, proxyPort: parsedProxy.port, proxyConfigured: true, inbound: 'loopback-only' }),
      close: async () => { try { await dispatcher.close(); } catch { /* best effort */ } },
    };
  }

  return {
    mode: 'direct',
    anonymous: false,
    dispatcher: null,
    dial: null,
    createSocket: null,
    filterAnnounce: (list) => filterAnnounceList(list, { anonymous: false }),
    applyClientOptions: (options = {}) => ({
      ...options,
      dht: options.dht !== undefined ? options.dht : dht !== false,
    }),
    info: { mode: 'direct' },
    status: () => ({ mode: 'direct' }),
    close: async () => {},
  };
}
