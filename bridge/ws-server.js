/**
 * ws-server.js — a minimal, dependency-free RFC 6455 WebSocket server on raw TCP.
 *
 * Why hand-rolled: the bridge must ship with ZERO npm dependencies, so we implement the
 * handshake and the frame codec ourselves using only `node:net` and `node:crypto`.
 *
 * Scope (deliberately small, matched to what the bookmark-sync clients need):
 *   - HTTP/1.1 Upgrade handshake with `Sec-WebSocket-Accept`
 *   - subprotocol negotiation (echoes `bookmark-sync.v1` when requested)
 *   - text frames, continuation (fragmented messages), close, ping/pong
 *   - client frames must be masked (RFC 6455 §5.3); server frames are never masked
 *   - payload lengths 7 / 16 / 64 bit
 *   - 8 MB max message, 125 byte max control frame, 75 s idle timeout
 *
 * It is a server for exactly three well-behaved local clients, not a general-purpose library:
 * binary messages and extensions/permessage-deflate are rejected rather than supported.
 */
import net from 'node:net';
import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_MESSAGE = 8 * 1024 * 1024; // 8 MB
const MAX_CONTROL_PAYLOAD = 125;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const IDLE_TIMEOUT_MS = 75_000;

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost']);

/** True for anything we are willing to bind/listen on. Loopback only, always. */
export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  const h = host.trim().toLowerCase();
  if (LOOPBACK_HOSTS.has(h)) return true;
  // 127.0.0.0/8 is entirely loopback.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function noop() {}

function isLoopbackAddr(addr) {
  if (typeof addr !== 'string') return false;
  const a = addr.toLowerCase();
  return (
    a === '::1' ||
    a.startsWith('127.') ||
    a.startsWith('::ffff:127.') ||
    a === 'localhost'
  );
}

/**
 * Build a single unmasked server frame.
 *
 * RFC 6455 §5.2 frame layout:
 *   byte 0: FIN(1) RSV1(1) RSV2(1) RSV3(1) opcode(4)
 *   byte 1: MASK(1) payload-len(7)
 *   [extended payload length: 2 bytes if len<=0xFFFF, else 8 bytes]
 *   [masking key: 4 bytes — servers must NOT mask]
 *   payload
 *
 * Server→client frames are always unmasked, so MASK stays 0 and there is no key.
 */
function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    // 7-bit length fits inline.
    header = Buffer.allocUnsafe(2);
    header[1] = len;
  } else if (len < 65536) {
    // 126 means "read the next 2 bytes as a big-endian uint16".
    header = Buffer.allocUnsafe(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    // 127 means "read the next 8 bytes as a big-endian uint64". Our 8 MB cap keeps the
    // value well inside 32 bits, so the high word is always zero.
    header = Buffer.allocUnsafe(10);
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  header[0] = 0x80 | opcode; // FIN = 1, RSV = 0
  return Buffer.concat([header, payload], header.length + len);
}

/** One accepted TCP connection. Emits `message` (string) and `close` ({code, reason}). */
export class WsConnection {
  constructor(socket, { maxMessageSize, log }) {
    this.socket = socket;
    this.remoteAddress = socket.remoteAddress || '';
    this.maxMessageSize = maxMessageSize;
    this.log = log || noop;

    this._buf = Buffer.alloc(0);
    this._open = false;
    this._closed = false;
    this._closeSent = false;
    /** Fragment reassembly state: opcode of the first frame + collected payloads. */
    this._fragOpcode = null;
    this._fragParts = [];
    this._fragLen = 0;
    this._listeners = { message: [], close: [] };
    this.lastActivity = Date.now();

    /** Extra data the bridge attaches (clientId, etc.). */
    this.meta = null;
  }

  get isOpen() {
    return this._open && !this._closed;
  }

  on(event, cb) {
    if (this._listeners[event] && typeof cb === 'function') this._listeners[event].push(cb);
    return this;
  }

  _emit(event, arg) {
    const list = this._listeners[event];
    if (!list) return;
    for (const cb of list) {
      try {
        cb(arg);
      } catch (err) {
        // A broken handler must never take the daemon down.
        this.log(`handler error on "${event}": ${err && err.message}`);
      }
    }
  }

  /**
   * Send a text frame. Never throws: a dead socket is a normal, expected condition here.
   * @returns {boolean} true when the frame was queued
   */
  send(text) {
    if (typeof text !== 'string') {
      try {
        text = String(text);
      } catch {
        return false;
      }
    }
    if (!this.isOpen) return false;
    try {
      const frame = encodeFrame(OP_TEXT, Buffer.from(text, 'utf8'));
      this.socket.write(frame);
      return true;
    } catch (err) {
      this.log(`send failed: ${err && err.message}`);
      this._teardown(1006, 'send failed');
      return false;
    }
  }

  /** Send a close frame (once) and then end the TCP stream. */
  close(code = 1000, reason = '') {
    if (this._closed) return;
    if (!this._closeSent && this.socket.writable) {
      this._closeSent = true;
      let payload = Buffer.alloc(0);
      try {
        const r = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
        payload = Buffer.allocUnsafe(2 + r.length);
        payload.writeUInt16BE(code, 0);
        r.copy(payload, 2);
      } catch {
        payload = Buffer.alloc(2);
        payload.writeUInt16BE(1000, 0);
      }
      try {
        this.socket.write(encodeFrame(OP_CLOSE, payload));
      } catch {
        /* ignore — socket is already gone */
      }
    }
    // Give the close frame a moment to reach the wire, then hard-finish.
    const sock = this.socket;
    try {
      sock.end();
    } catch {
      /* ignore */
    }
    const t = setTimeout(() => {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
    }, 1000);
    if (typeof t.unref === 'function') t.unref();
    this._teardown(code, reason);
  }

  _teardown(code, reason) {
    if (this._closed) return;
    this._closed = true;
    this._open = false;
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
    this._emit('close', { code, reason, remoteAddress: this.remoteAddress });
  }

  /** Called by the server once the handshake succeeded. */
  _markOpen() {
    this._open = true;
    this.lastActivity = Date.now();
  }

  /** Feed raw TCP bytes in; reassembles frames and dispatches complete messages. */
  _onData(chunk) {
    if (this._closed) return;
    this.lastActivity = Date.now();
    this._buf = this._buf.length === 0 ? chunk : Buffer.concat([this._buf, chunk]);

    // Parse as many complete frames as the buffer holds.
    for (;;) {
      const frame = this._readFrame();
      if (frame === null) break; // need more bytes
      if (frame === false) return; // fatal protocol error, already torn down
      this._handleFrame(frame);
      if (this._closed) return;
    }
  }

  /**
   * Try to cut one frame out of `this._buf`.
   * @returns {null} not enough bytes yet, {false} fatal error, or {fin, opcode, payload}
   */
  _readFrame() {
    const buf = this._buf;
    if (buf.length < 2) return null;

    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const rsv = b0 & 0x70;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;

    if (rsv !== 0) {
      // No extension was negotiated, so any RSV bit is a protocol violation.
      this._fail(1002, 'unexpected RSV bits');
      return false;
    }
    if (!masked) {
      // RFC 6455 §5.1: every client→server frame MUST be masked.
      this._fail(1002, 'client frames must be masked');
      return false;
    }

    if (len === 126) {
      if (buf.length < offset + 2) return null;
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (buf.length < offset + 8) return null;
      const hi = buf.readUInt32BE(offset);
      const lo = buf.readUInt32BE(offset + 4);
      // > 2^32 bytes is nonsense for us; reject before touching anything else.
      if (hi !== 0) {
        this._fail(1009, 'frame too large');
        return false;
      }
      len = lo;
      offset += 8;
    }

    const isControl = (opcode & 0x8) !== 0;
    if (isControl) {
      // Control frames must not be fragmented and must fit in 125 bytes (§5.5).
      if (!fin || len > MAX_CONTROL_PAYLOAD) {
        this._fail(1002, 'invalid control frame');
        return false;
      }
    }

    if (len > this.maxMessageSize) {
      this._fail(1009, 'message too large');
      return false;
    }

    if (buf.length < offset + 4 + len) return null; // mask key + payload

    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    const raw = buf.subarray(offset, offset + len);
    const payload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) payload[i] = raw[i] ^ mask[i & 3];

    this._buf = buf.subarray(offset + len);
    return { fin, opcode, payload };
  }

  _handleFrame({ fin, opcode, payload }) {
    switch (opcode) {
      case OP_PING:
        // Mirror the ping payload back, as required by §5.5.3.
        this._writeControl(OP_PONG, payload);
        return;
      case OP_PONG:
        return; // liveness only; lastActivity was already refreshed
      case OP_CLOSE: {
        const { code, reason } = parseClosePayload(payload);
        if (!this._closeSent) {
          this._closeSent = true;
          try {
            this.socket.write(encodeFrame(OP_CLOSE, payload.subarray(0, 125)));
          } catch {
            /* ignore */
          }
        }
        this._teardown(code, reason);
        return;
      }
      case OP_BINARY:
        this._fail(1003, 'binary messages are not supported');
        return;
      case OP_TEXT:
      case OP_CONT: {
        if (opcode === OP_CONT && this._fragOpcode === null) {
          this._fail(1002, 'continuation without a start frame');
          return;
        }
        if (opcode === OP_TEXT && this._fragOpcode !== null) {
          this._fail(1002, 'interleaved data frames');
          return;
        }
        const effective = opcode === OP_CONT ? this._fragOpcode : opcode;
        this._fragLen += payload.length;
        if (this._fragLen > this.maxMessageSize) {
          this._fail(1009, 'message too large');
          return;
        }
        this._fragParts.push(payload);
        if (opcode !== OP_CONT) this._fragOpcode = opcode;

        if (!fin) return; // wait for continuation frames

        const full = Buffer.concat(this._fragParts, this._fragLen);
        this._fragParts = [];
        this._fragLen = 0;
        this._fragOpcode = null;
        this._deliver(effective, full);
        return;
      }
      default:
        this._fail(1002, `unknown opcode 0x${opcode.toString(16)}`);
    }
  }

  _deliver(opcode, bytes) {
    if (opcode !== OP_TEXT) return;
    let text;
    try {
      // fatal:true so malformed UTF-8 is a clean protocol error instead of mojibake.
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      this._fail(1007, 'invalid UTF-8 in text frame');
      return;
    }
    this._emit('message', text);
  }

  _writeControl(opcode, payload) {
    if (!this.isOpen && !this._closeSent) return;
    try {
      this.socket.write(encodeFrame(opcode, payload));
    } catch {
      /* ignore */
    }
  }

  /** Send a close frame with `code` and tear the connection down. */
  _fail(code, message) {
    this.log(`protocol error from ${this.remoteAddress}: ${code} ${message}`);
    this.close(code, message);
  }
}

function parseClosePayload(payload) {
  if (payload.length >= 2) {
    const code = payload.readUInt16BE(0);
    const reason = payload.subarray(2).toString('utf8');
    return { code, reason };
  }
  // Empty close body means "no status code" per §7.1.5; report it as a normal close.
  return { code: 1005, reason: '' };
}

/**
 * Create (and start listening on) the WebSocket server.
 *
 * @param {object} opts
 * @param {string} [opts.host='127.0.0.1']      loopback only; anything else throws
 * @param {number} [opts.port=8787]             0 = pick a free port (tests)
 * @param {string} [opts.subprotocol='bookmark-sync.v1']
 * @param {(conn: WsConnection) => void} [opts.onConnection]
 * @param {(conn: WsConnection, text: string) => void} [opts.onMessage]
 * @param {(conn: WsConnection, info: {code:number, reason:string}) => void} [opts.onClose]
 * @param {(msg: string) => void} [opts.log]
 * @param {(err: Error) => void} [opts.onError]
 * @param {number} [opts.maxMessageSize=8388608]
 * @returns {{close: () => Promise<void>, address: () => {host:string, port:number},
 *            ready: Promise<{host:string, port:number}>, connections: () => number}}
 */
export function createServer(opts = {}) {
  const {
    host = '127.0.0.1',
    port = 8787,
    subprotocol = 'bookmark-sync.v1',
    onConnection,
    onMessage,
    onClose,
    log = noop,
    onError,
    maxMessageSize = DEFAULT_MAX_MESSAGE
  } = opts;

  if (!isLoopbackHost(host)) {
    throw new Error(
      `refusing to bind ${JSON.stringify(host)}: the bridge may only listen on loopback`
    );
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid port ${JSON.stringify(port)}`);
  }

  /** @type {Set<WsConnection>} */
  const conns = new Set();
  let closed = false;
  let boundAddress = { host, port };

  const tcp = net.createServer((socket) => {
    socket.setNoDelay(true);
    // If the socket never finishes the handshake it must not linger forever.
    const handshakeTimer = setTimeout(() => {
      socket.destroy();
    }, HANDSHAKE_TIMEOUT_MS);
    if (typeof handshakeTimer.unref === 'function') handshakeTimer.unref();

    let buf = Buffer.alloc(0);
    let upgraded = false;
    /** @type {WsConnection|null} set once the upgrade succeeded; read by onData. */
    let conn = null;

    const onData = (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (upgraded) {
        // Any bytes that arrived in the same TCP segment as the handshake belong to frames.
        conn._onData(buf);
        buf = Buffer.alloc(0);
        return;
      }
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) {
        // Cap the handshake header so a malformed client cannot grow the buffer unbounded.
        if (buf.length > 16 * 1024) {
          socket.destroy();
        }
        return;
      }
      const head = buf.subarray(0, end).toString('latin1');
      const rest = buf.subarray(end + 4);
      buf = Buffer.alloc(0);

      const result = handleUpgrade(head, socket, subprotocol, log);
      if (!result.ok) {
        socket.destroy();
        return;
      }
      clearTimeout(handshakeTimer);

      upgraded = true;
      // A connection from anything that is not loopback is impossible in practice (we bound
      // to loopback) but checking is free and makes the guarantee explicit.
      if (!isLoopbackAddr(socket.remoteAddress)) {
        log(`refusing non-loopback peer ${socket.remoteAddress}`);
        socket.destroy();
        return;
      }

      conn = new WsConnection(socket, { maxMessageSize, log });
      conn.subprotocol = result.subprotocol;
      conns.add(conn);

      conn.on('message', (text) => {
        if (onMessage) {
          try {
            onMessage(conn, text);
          } catch (err) {
            log(`onMessage handler error: ${err && err.message}`);
          }
        }
      });
      conn.on('close', (info) => {
        conns.delete(conn);
        if (onClose) {
          try {
            onClose(conn, info);
          } catch (err) {
            log(`onClose handler error: ${err && err.message}`);
          }
        }
      });

      conn._markOpen();
      if (rest.length > 0) conn._onData(rest);

      if (onConnection) {
        try {
          onConnection(conn);
        } catch (err) {
          log(`onConnection handler error: ${err && err.message}`);
          conn.close(1011, 'connection handler failed');
        }
      }
    };

    socket.on('data', onData);
    socket.on('error', (err) => {
      log(`socket error (${socket.remoteAddress}): ${err && err.message}`);
      socket.destroy();
    });
    socket.on('close', () => {
      clearTimeout(handshakeTimer);
      socket.removeListener('data', onData);
    });
  });

  tcp.on('error', (err) => {
    if (onError) {
      try {
        onError(err);
      } catch {
        /* ignore */
      }
    } else {
      log(`server error: ${err && err.message}`);
    }
  });

  const ready = new Promise((resolve, reject) => {
    const onListenError = (err) => reject(err);
    tcp.once('error', onListenError);
    tcp.listen({ host, port, exclusive: true }, () => {
      tcp.removeListener('error', onListenError);
      const a = tcp.address();
      if (a && typeof a === 'object') boundAddress = { host: a.address, port: a.port };
      resolve(boundAddress);
    });
  });
  // Prevent an unhandled rejection when the caller only awaits `close()` on failure paths.
  ready.catch(() => {});

  // Heartbeat: clients send `ping` every 30 s, so 75 s of silence means the peer is gone.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const conn of conns) {
      if (now - conn.lastActivity > IDLE_TIMEOUT_MS) {
        log(`dropping idle connection ${conn.remoteAddress} (${conn.meta?.clientId || 'unknown'})`);
        conn.close(1001, 'idle timeout');
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  return {
    ready,
    address() {
      return { ...boundAddress };
    },
    connections() {
      return conns.size;
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      for (const conn of conns) {
        try {
          conn.close(1001, 'server shutting down');
        } catch {
          /* ignore */
        }
      }
      conns.clear();
      await new Promise((resolve) => {
        const done = () => resolve();
        try {
          tcp.close(done);
        } catch {
          resolve();
          return;
        }
        // net.Server#close only fires its callback once every socket is gone; force the issue.
        setTimeout(() => {
          try {
            tcp.closeAllConnections?.();
          } catch {
            /* ignore */
          }
          resolve();
        }, 500);
      });
    }
  };
}

/**
 * Validate the client's HTTP upgrade request and write the 101 response.
 * @returns {{ok: boolean, subprotocol: string|null}}
 */
function handleUpgrade(head, socket, subprotocol, log) {
  const lines = head.split('\r\n');
  const requestLine = lines.shift() || '';
  const m = /^GET\s+(\S+)\s+HTTP\/1\.1$/i.exec(requestLine.trim());
  if (!m) {
    writeHttpError(socket, 400, 'Bad Request');
    return { ok: false, subprotocol: null };
  }

  const headers = new Map();
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    // Repeated headers: keep them comma-joined so `Connection: keep-alive, Upgrade` works.
    headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
  }

  const upgrade = (headers.get('upgrade') || '').toLowerCase();
  const connection = (headers.get('connection') || '').toLowerCase();
  if (!upgrade.includes('websocket') || !connection.includes('upgrade')) {
    writeHttpError(socket, 400, 'Bad Request');
    return { ok: false, subprotocol: null };
  }

  const version = (headers.get('sec-websocket-version') || '').trim();
  if (version !== '13') {
    writeHttpError(socket, 426, 'Upgrade Required', ['Sec-WebSocket-Version: 13']);
    return { ok: false, subprotocol: null };
  }

  const key = (headers.get('sec-websocket-key') || '').trim();
  if (!key) {
    writeHttpError(socket, 400, 'Bad Request');
    return { ok: false, subprotocol: null };
  }
  // A well-formed key is 16 random bytes, base64 encoded.
  const keyBytes = Buffer.from(key, 'base64');
  if (keyBytes.length !== 16) {
    writeHttpError(socket, 400, 'Bad Request');
    return { ok: false, subprotocol: null };
  }

  const requested = (headers.get('sec-websocket-protocol') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  let chosen = null;
  if (subprotocol) {
    if (requested.length > 0 && !requested.includes(subprotocol)) {
      // The client asked for something we do not speak: refuse rather than silently
      // continuing on an unnegotiated protocol.
      log(`rejecting subprotocol offer [${requested.join(', ')}]`);
      writeHttpError(socket, 400, 'Unsupported WebSocket Protocol');
      return { ok: false, subprotocol: null };
    }
    if (requested.includes(subprotocol)) chosen = subprotocol;
  }

  // Sec-WebSocket-Accept = base64(sha1(key + GUID)), §4.2.2 step 5.4.
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');

  const responseLines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`
  ];
  if (chosen) responseLines.push(`Sec-WebSocket-Protocol: ${chosen}`);

  try {
    socket.write(responseLines.join('\r\n') + '\r\n\r\n');
  } catch (err) {
    log(`handshake write failed: ${err && err.message}`);
    return { ok: false, subprotocol: null };
  }
  return { ok: true, subprotocol: chosen };
}

function writeHttpError(socket, status, text, extraHeaders = []) {
  const body = `${text}\n`;
  const lines = [
    `HTTP/1.1 ${status} ${text}`,
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    ...extraHeaders
  ];
  try {
    socket.write(lines.join('\r\n') + '\r\n\r\n' + body);
  } catch {
    /* ignore */
  }
}
