/**
 * bridge.js — wires WebSocket connections to the authoritative store.
 *
 * Message flow (see docs/PROTOCOL.md §3 and §6):
 *
 *   client                                bridge
 *   ------                                ------
 *   hello            ──────────────────▶  register peer, welcome{rev, peers}
 *   snapshot{nodes}  ──────────────────▶  merge → sync (tailored diff) + sync to the others
 *   push{ops}        ──────────────────▶  merge → ack{id, rev} + sync to the others
 *   ping             ──────────────────▶  (liveness only)
 *
 * The bridge never trusts a client's view: `snapshot` is treated as "here are my records",
 * merged under last-writer-wins, and the client is then told what it got wrong. That is what
 * makes drift repair work without any special case.
 */
import path from 'node:path';
import { createServer } from './ws-server.js';
import { Store, defaultStatePath } from './store.js';
import { getProtocol } from './load-core.js';

const SAVE_DEBOUNCE_MS = 250;
const GC_INTERVAL_MS = 6 * 60 * 60 * 1000; // sweep tombstone expiry every 6 h

function noop() {}

function nowIso() {
  return new Date().toISOString();
}

export class Bridge {
  /**
   * @param {object} opts
   * @param {number} [opts.port=8787]
   * @param {string} [opts.host='127.0.0.1']
   * @param {string} [opts.statePath]
   * @param {(msg: string) => void} [opts.log]
   */
  constructor({ port = 8787, host = '127.0.0.1', statePath = defaultStatePath(), log = noop } = {}) {
    this.log = log;
    this.BSP = getProtocol();

    /** clientId -> {clientId, clientName, browser, version, lastSeen, conn} */
    this.peers = new Map();
    /** every live connection (including ones that have not sent hello yet) */
    this.conns = new Set();

    this.store = new Store({ statePath, log });
    const info = this.store.load();
    if (info.loaded) {
      this.log(`state loaded: rev ${info.rev}, ${info.nodes} records (${statePath})`);
    } else {
      this.log(`no state at ${statePath}; starting from the four logical roots`);
    }

    this.server = createServer({
      host,
      port,
      subprotocol: this.BSP ? 'bookmark-sync.v1' : 'bookmark-sync.v1',
      log: (m) => this.log(m),
      onConnection: (conn) => this._onConnection(conn),
      onMessage: (conn, text) => this._onMessage(conn, text),
      onClose: (conn) => this._onClose(conn)
    });

    this._saveTimer = null;
    this._gcTimer = null;
    this._closing = false;
    this._startedAt = Date.now();
  }

  async start() {
    const addr = await this.server.ready;
    this._gcTimer = setInterval(() => {
      const r = this.store.gc();
      if (r.removed > 0) this._scheduleSave();
    }, GC_INTERVAL_MS);
    if (typeof this._gcTimer.unref === 'function') this._gcTimer.unref();
    return addr;
  }

  address() {
    return this.server.address();
  }

  // ── connection lifecycle ──────────────────────────────────────────────────

  _onConnection(conn) {
    this.conns.add(conn);
    this.log(`+ connection from ${conn.remoteAddress} (${this.conns.size} open)`);

    conn.on('close', () => {
      // Registered in _onClose as well; this keeps the counter right even for peers that never
      // sent hello.
      this.conns.delete(conn);
    });
  }

  _onClose(conn) {
    this.conns.delete(conn);
    const peer = conn.meta;
    if (!peer) {
      this.log(`- unregistered connection from ${conn.remoteAddress}`);
      return;
    }
    // Only forget the peer if it is still *this* socket; a clientId may have reconnected and
    // taken over the slot.
    const current = this.peers.get(peer.clientId);
    if (current && current.conn === conn) {
      this.peers.delete(peer.clientId);
      this.log(`- ${peer.clientName || peer.clientId} (${peer.browser || '?'}) disconnected`);
      this._broadcastPeers();
    } else {
      this.log(`- stale connection for ${peer.clientId} closed`);
    }
  }

  // ── inbound messages ──────────────────────────────────────────────────────

  _onMessage(conn, text) {
    const BSP = this.BSP;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      // Malformed input is a client bug: report and skip, never throw.
      this._replyError(conn, null, BSP.ERR.BAD_MESSAGE, 'message is not valid JSON');
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') {
      this._replyError(conn, null, BSP.ERR.BAD_MESSAGE, 'message must be an object with a string "t"');
      return;
    }

    if (conn.meta) conn.meta.lastSeen = nowIso();

    try {
      switch (msg.t) {
        case BSP.T.HELLO:
          this._handleHello(conn, msg);
          return;
        case BSP.T.PING:
          // Liveness only; `lastSeen` above is the whole point. Acknowledge when asked so a
          // client can measure round-trip time.
          if (msg.id) this._send(conn, BSP.makeAck(msg.id, this.store.rev));
          return;
        case BSP.T.SNAPSHOT:
          this._requireRegistered(conn, msg, () => this._handleSnapshot(conn, msg));
          return;
        case BSP.T.PUSH:
          this._requireRegistered(conn, msg, () => this._handlePush(conn, msg));
          return;
        default:
          this._replyError(conn, msg.id || null, BSP.ERR.BAD_MESSAGE, `unknown message type "${msg.t}"`);
          return;
      }
    } catch (err) {
      // Last line of defence: a bug in one handler must not kill the daemon.
      this.log(`internal error handling "${msg.t}": ${err && err.stack ? err.stack : err}`);
      this._replyError(conn, msg.id || null, BSP.ERR.INTERNAL, 'internal error');
    }
  }

  _requireRegistered(conn, msg, fn) {
    if (!conn.meta) {
      this._replyError(
        conn,
        msg.id || null,
        this.BSP.ERR.UNAUTHORIZED,
        'send "hello" before any other message'
      );
      return;
    }
    fn();
  }

  _handleHello(conn, msg) {
    const BSP = this.BSP;

    // Protocol mismatch is fatal by contract (§8): report, then hang up.
    if (msg.protocol !== BSP.PROTOCOL) {
      this.log(`protocol mismatch from ${conn.remoteAddress}: got ${JSON.stringify(msg.protocol)}, want ${BSP.PROTOCOL}`);
      this._send(conn, BSP.makeError(msg.id || null, BSP.ERR.PROTOCOL, `expected protocol ${BSP.PROTOCOL}`));
      conn.close(1002, 'protocol mismatch');
      return;
    }

    const clientId = typeof msg.clientId === 'string' ? msg.clientId.trim() : '';
    if (!clientId) {
      this._send(conn, BSP.makeError(msg.id || null, BSP.ERR.BAD_MESSAGE, 'hello requires a non-empty clientId'));
      conn.close(1008, 'missing clientId');
      return;
    }

    const peer = {
      clientId,
      clientName: typeof msg.clientName === 'string' ? msg.clientName : clientId,
      browser: typeof msg.browser === 'string' ? msg.browser : '',
      version: typeof msg.version === 'string' ? msg.version : '',
      lastSeen: nowIso(),
      // A peer that has not yet sent its own snapshot has no mappings for the ids we hold:
      // it has neither received a rekey nor told us its own ids. Broadcasting raw records to
      // it would make it create a duplicate of everything (it cannot tell that a record it
      // receives IS the bookmark it already has under its own id). Such a peer gets its
      // whole state from the diff we send in reply to its snapshot instead, which is
      // correct and complete. See _broadcastChanges.
      ready: false,
      conn
    };

    // Same browser reconnecting while its old socket is still half-open: the new socket wins.
    const existing = this.peers.get(clientId);
    if (existing && existing.conn !== conn && existing.conn.isOpen) {
      this.log(`clientId ${clientId} reconnected; closing the superseded socket`);
      try {
        existing.conn.close(1000, 'superseded by a new connection');
      } catch {
        /* ignore */
      }
    }

    conn.meta = peer;
    this.peers.set(clientId, peer);
    this.log(
      `= hello ${peer.clientName} (${peer.browser || '?'} v${peer.version || '?'}) id=${clientId}` +
        ` rev=${this.store.rev}`
    );

    this._send(
      conn,
      {
        t: BSP.T.WELCOME,
        rev: this.store.rev,
        serverTime: nowIso(),
        peers: this._peerList(),
        protocol: BSP.PROTOCOL
      }
    );
    this._broadcastPeers();
  }

  /**
   * A client's full local view. Merge it, then tell *that* client exactly what it must change,
   * and tell the other clients about the records that actually moved.
   */
  _handleSnapshot(conn, msg) {
    const BSP = this.BSP;
    const rawNodes = Array.isArray(msg.nodes) ? msg.nodes : [];
    const baseRev = Number.isFinite(msg.baseRev) ? msg.baseRev : 0;
    const peer = conn.meta;

    // Settle identity before merging: different browsers mint different random ids for the
    // same physical bookmark, so without this the store would keep three copies of every
    // bookmark and hand each client back two duplicates of its own tree.
    const normalized = [];
    for (const raw of rawNodes) {
      const norm = this.store.BS.normalizeNode(raw);
      if (norm && norm.kind === 'node') normalized.push(norm);
    }
    const remap = this.store.resolveIdentities(normalized, peer.clientId);
    const nodes = this.store.applyRemap(normalized, remap);

    const { changed, rev } = this.store.mergeNodes(nodes, peer.clientId);

    // Rebuild the client's own view from what it just told us, so the diff is computed against
    // the client's real state rather than against our post-merge state (which would always
    // look identical and hide every conflict). Keyed by post-remap ids: the client re-keys
    // itself to those ids when it applies the REKEY message below.
    const localMap = new Map();
    for (const norm of nodes) localMap.set(norm.id, norm);
    // REKEY must reach the client before the sync, so it applies fingerprint-free id rewrites
    // onto its native-id map first; otherwise it would create a duplicate for each remapped id.
    if (Object.keys(remap).length > 0) {
      this._send(conn, BSP.makeRekey(remap));
      this.log(`⇄ rekey from ${peer.clientName}: ${Object.keys(remap).length} id(s) matched to known records`);
    }

    const diff = this.store.diffForClient(localMap);
    this._send(conn, BSP.makeSync(diff.rev, diff.upserts, diff.deletes));

    // From here on this peer can safely receive raw record broadcasts: it holds the diff we
    // just sent, so every id we might broadcast is either known to it or genuinely new.
    peer.ready = true;

    this.log(
      `↺ snapshot from ${peer.clientName} baseRev=${baseRev}: in=${nodes.length}` +
        ` changed=${changed.length} out=${diff.upserts.length}+${diff.deletes.length}− rev=${rev}`
    );

    if (changed.length > 0) {
      this._broadcastChanges(changed, peer.clientId);
      this._scheduleSave();
    }
  }

  _handlePush(conn, msg) {
    const BSP = this.BSP;
    const ops = Array.isArray(msg.ops) ? msg.ops : [];
    const peer = conn.meta;
    const reqId = msg.id || null;

    const { changed, rev } = this.store.mergeNodes(ops, peer.clientId);

    // Ack first: the client must be able to retire its outbox even when nothing won LWW.
    if (reqId) this._send(conn, BSP.makeAck(reqId, rev));

    if (changed.length > 0) {
      this.log(`↻ push from ${peer.clientName}: ${ops.length} op(s) → ${changed.length} accepted, rev ${rev}`);
      this._broadcastChanges(changed, peer.clientId);
      this._scheduleSave();
    } else {
      this.log(`↻ push from ${peer.clientName}: ${ops.length} op(s), nothing changed (rev ${rev})`);
    }
  }

  // ── outbound fan-out ──────────────────────────────────────────────────────

  /**
   * Push the records that actually changed to everyone except `exceptClientId`.
   *
   * We deliberately do not run `diffForClient` per peer here: `changed` is already the exact
   * set that moved, and re-sending it is idempotent under LWW on the receiving side (its own
   * merge will treat it as a no-op if it already has it). Recomputing a per-peer diff would
   * need each peer's full local state, which the bridge intentionally does not keep.
   */
  _broadcastChanges(changed, exceptClientId) {
    const BSP = this.BSP;
    const upserts = [];
    const deletes = [];
    for (const node of changed) {
      if (node.kind === 'root') continue; // roots never travel
      if (node.deleted) deletes.push(node.id);
      else upserts.push(node);
    }
    if (upserts.length === 0 && deletes.length === 0) return;

    const payload = BSP.makeSync(this.store.rev, upserts, deletes);
    for (const peer of this.peers.values()) {
      if (peer.clientId === exceptClientId) continue;
      // Skip peers that have not sent their first snapshot yet. They cannot resolve our ids
      // and would create duplicates; their own reply will carry the full diff instead.
      if (!peer.ready) continue;
      this._send(peer.conn, payload);
    }
  }

  _broadcastPeers() {
    const BSP = this.BSP;
    const payload = { t: BSP.T.PEERS, peers: this._peerList() };
    for (const peer of this.peers.values()) this._send(peer.conn, payload);
  }

  _peerList() {
    return [...this.peers.values()].map((p) => ({
      clientId: p.clientId,
      clientName: p.clientName,
      browser: p.browser,
      lastSeen: p.lastSeen
    }));
  }

  /** Send without ever letting a dead or stuck peer throw into the handler. */
  _send(conn, obj) {
    if (!conn) return false;
    try {
      if (!conn.isOpen) return false;
      return conn.send(JSON.stringify(obj));
    } catch (err) {
      this.log(`send to ${conn.remoteAddress} failed: ${err && err.message}`);
      return false;
    }
  }

  _replyError(conn, id, code, message) {
    this._send(conn, this.BSP.makeError(id, code, message));
  }

  // ── persistence ───────────────────────────────────────────────────────────

  /**
   * Coalesce saves: a burst of pushes becomes one write. `rev` is already correct in memory,
   * so a crash inside the debounce window costs at most this one batch.
   */
  _scheduleSave() {
    if (this._saveTimer || this._closing) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        this.store.save();
      } catch (err) {
        this.log(`save failed: ${err && err.message}`);
      }
    }, SAVE_DEBOUNCE_MS);
    if (typeof this._saveTimer.unref === 'function') this._saveTimer.unref();
  }

  // ── shutdown / introspection ──────────────────────────────────────────────

  stats() {
    return {
      rev: this.store.rev,
      statePath: this.store.statePath,
      savedAt: this.store.savedAt,
      liveNodes: this.store.countLive(),
      tombstones: this.store.countTombstones(),
      connections: this.conns.size,
      peers: this._peerList(),
      uptimeMs: Date.now() - this._startedAt
    };
  }

  async close() {
    if (this._closing) return;
    this._closing = true;
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._gcTimer) {
      clearInterval(this._gcTimer);
      this._gcTimer = null;
    }
    try {
      await this.server.close();
    } catch {
      /* ignore */
    }
    try {
      this.store.save();
    } catch (err) {
      this.log(`final save failed: ${err && err.message}`);
    }
    this.peers.clear();
    this.conns.clear();
  }
}

/**
 * Create and start a bridge. Returns once the port is actually bound.
 *
 * @param {object} [opts]
 * @param {number} [opts.port=8787]
 * @param {string} [opts.host='127.0.0.1']
 * @param {string} [opts.statePath]  defaults to ~/.bookmark-sync/state.json
 * @param {(msg: string) => void} [opts.log]
 * @returns {Promise<{close: () => Promise<void>, store: Store, stats: () => object,
 *                    address: () => {host: string, port: number}, bridge: Bridge}>}
 */
export async function startBridge(opts = {}) {
  const bridge = new Bridge(opts);
  await bridge.start();
  return {
    store: bridge.store,
    bridge,
    address: () => bridge.address(),
    stats: () => bridge.stats(),
    close: () => bridge.close()
  };
}

export { defaultStatePath };
export default startBridge;
