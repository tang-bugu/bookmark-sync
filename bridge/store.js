/**
 * store.js — the authoritative merged bookmark state, persisted atomically to disk.
 *
 * The bridge is the single source of truth (§5 of PROTOCOL.md): clients only report their own
 * changes and apply the diffs the bridge hands them. All merge decisions therefore live here,
 * implemented by the same `__BS.mergeInto` / `__BS.diffForClient` code the browsers run.
 *
 * Persistence: `~/.bookmark-sync/state.json`, written as `state.json.tmp` + rename so a crash
 * mid-write can never leave a half-written state file behind.
 *
 * Shape: { version: 1, rev: number, savedAt: ISO8601, nodes: [Node] }
 *
 * `rev` is the global version counter. It is bumped ONLY when the merged state actually
 * changed — a client re-sending an unchanged snapshot must not cause an endless
 * rev-chase / rebroadcast storm between the three browsers.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getMergeCore } from './load-core.js';

const STATE_VERSION = 1;
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, per §5.2 rule 4

function noop() {}

/** Default state path: ~/.bookmark-sync/state.json (os.homedir() keeps this Windows-safe). */
export function defaultStatePath() {
  return path.join(os.homedir(), '.bookmark-sync', 'state.json');
}

export class Store {
  /**
   * @param {object} opts
   * @param {string} [opts.statePath]  defaults to ~/.bookmark-sync/state.json
   * @param {(msg: string) => void} [opts.log]
   * @param {boolean} [opts.persist=true]  tests can run purely in memory
   */
  constructor({ statePath = defaultStatePath(), log = noop, persist = true } = {}) {
    const { BS } = { BS: getMergeCore() };
    this.BS = BS;
    this.statePath = statePath;
    this.log = log;
    this.persist = persist;

    /** @type {Map<string, object>} always contains the four logical root records. */
    this.nodes = new Map();
    BS.rootNodes().forEach((r) => this.nodes.set(r.id, r));

    this._rev = 0;
    this._savedAt = null;
    this._dirty = false;
  }

  /** Current global revision. Starts at 0 for a brand-new store. */
  get rev() {
    return this._rev;
  }

  get savedAt() {
    return this._savedAt;
  }

  /**
   * Read the state file into memory. A missing file is normal (first run) and simply leaves the
   * seeded root-only state in place. A corrupt file is renamed aside and treated as missing, so
   * a bad byte never wedges the daemon.
   * @returns {{loaded: boolean, rev: number, nodes: number}}
   */
  load() {
    const BS = this.BS;
    // NB: `persist` gates *writing* only (see save()). Read-only consumers — the CLI's
    // `export`, and tests — still want the real on-disk state loaded into memory.

    let raw;
    try {
      raw = fs.readFileSync(this.statePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') {
        return { loaded: false, rev: this._rev, nodes: this.nodes.size };
      }
      throw err;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const aside = `${this.statePath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.statePath, aside);
      } catch {
        /* ignore */
      }
      this.log(`state file was corrupt (${err.message}); moved to ${aside}, starting empty`);
      return { loaded: false, rev: this._rev, nodes: this.nodes.size };
    }

    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.nodes)) {
      this.log('state file has an unexpected shape; ignoring it');
      return { loaded: false, rev: this._rev, nodes: this.nodes.size };
    }

    // deserializeState re-normalizes every record and re-seeds the four roots, so accepts only
    // well-formed node records and drops anything malformed instead of trusting the file.
    this.nodes = BS.deserializeState(parsed.nodes);
    this._rev = Number.isFinite(parsed.rev) && parsed.rev > 0 ? Math.floor(parsed.rev) : 0;
    this._savedAt = typeof parsed.savedAt === 'string' ? parsed.savedAt : null;

    return { loaded: true, rev: this._rev, nodes: this.nodes.size };
  }

  /**
   * Atomically persist the current state.
   * Write to a sibling `.tmp` then rename: rename is atomic on the same volume, so a reader
   * (e.g. `cli status`) always sees either the old file or the new one, never a partial one.
   */
  save() {
    if (!this.persist) return false;
    const BS = this.BS;
    const dir = path.dirname(this.statePath);
    fs.mkdirSync(dir, { recursive: true });

    const payload = {
      version: STATE_VERSION,
      rev: this._rev,
      savedAt: new Date().toISOString(),
      nodes: BS.serializeState(this.nodes)
    };
    const text = JSON.stringify(payload);
    const tmp = `${this.statePath}.tmp`;

    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, text, 'utf8');
      // fsync before rename so the rename cannot be persisted ahead of the data.
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.statePath);

    this._savedAt = payload.savedAt;
    this._dirty = false;
    return true;
  }

  /** Save only when something changed since the last write. */
  saveIfDirty() {
    if (!this._dirty) return false;
    return this.save();
  }

  /**
   * Merge a batch of records from one client into the authoritative state.
   *
   * The rev bump is the load-bearing detail: `__BS.mergeInto` returns only the records that
   * actually won (or were newly inserted) — a re-sent identical record returns nothing, because
   * same-content updates merely adopt the newer stamp in place. So `changed.length > 0` is
   * precisely "the shared state moved", and that is the only case worth a new revision.
   *
   * @param {Array<object>} incoming
   * @param {string} clientId  writer id, used for logging/attribution only
   * @returns {{changed: object[], rev: number}}
   */
  mergeNodes(incoming, clientId = '') {
    if (!Array.isArray(incoming) || incoming.length === 0) {
      return { changed: [], rev: this._rev };
    }

    let changed = [];
    try {
      changed = this.BS.mergeInto(this.nodes, incoming);
    } catch (err) {
      // mergeInto is defensive already; this is belt-and-braces so one bad batch cannot kill
      // the daemon.
      this.log(`merge failed for ${clientId || 'unknown'}: ${err && err.message}`);
      return { changed: [], rev: this._rev };
    }

    if (changed.length > 0) {
      this._rev += 1;
      this._dirty = true;
    }
    return { changed, rev: this._rev };
  }

  /**
   * What one client must apply to match the authoritative state.
   * @param {Map<string, object>} localMap  the client's own view keyed by sync id
   * @returns {{upserts: object[], deletes: string[], rev: number}}
   */
  diffForClient(localMap) {
    const map = localMap instanceof Map ? localMap : new Map();
    const diff = this.BS.diffForClient(this.nodes, map);
    return { upserts: diff.upserts, deletes: diff.deletes, rev: this._rev };
  }

  /**
   * Decide which incoming ids are really records we already know under a different id.
   *
   * THE PROBLEM THIS SOLVES. Every browser mints its own random sync id for each bookmark it
   * finds, and none of them can see the others. So on the very first sync, Chrome sends
   * `a1` for "Hacker News", Firefox sends `b2` for the *same* bookmark, and the store would
   * hold two records — every client then creates a duplicate copy of everything. Identity
   * cannot be settled by any single client (it only sees its own partial view); it is settled
   * here, because the store is the only participant that sees all of them.
   *
   * The match is deliberately strict — same parent, type, title and url, and only against
   * live records this store learned from a *different* client — so a user's two genuinely
   * identical bookmarks are not collapsed into one.
   *
   * @param {Array<object>} incoming  already-normalized records from one client
   * @param {string} clientId         the sending client
   * @returns {Record<string, string>} incomingId -> canonicalId, only for real collisions
   */
  resolveIdentities(incoming, clientId = '') {
    /** @type {Record<string, string>} */
    const remap = {};
    if (!Array.isArray(incoming) || incoming.length === 0) return remap;

    // Index the live, locally-authored records we already hold, by content inside a parent.
    const known = new Map(); // key -> canonicalId
    const keyOf = (parentId, type, title, url) =>
      `${parentId}\u0000${type}\u0000${title || ''}\u0000${url || ''}`;

    this.nodes.forEach((node) => {
      if (!node || node.kind !== 'node' || node.deleted) return;
      // Only records this client did not author: re-adopting our own record under a new id
      // would mean a client lost its mapping and is re-uploading the same entity.
      if (clientId && node.client === clientId) return;
      const key = keyOf(node.parentId, node.type, node.title, node.url);
      if (!known.has(key)) known.set(key, node.id);
    });

    if (known.size === 0) return remap;

    const incomingIds = new Set();
    for (const node of incoming) incomingIds.add(node.id);

    for (const node of incoming) {
      if (!node || node.kind !== 'node' || !node.id) continue;
      if (this.nodes.has(node.id)) continue; // already canonical
      if (this.BS.isRootId(node.id)) continue;

      // The parent must resolve in the same space before content matching means anything.
      let parentId = node.parentId;
      if (remap[parentId]) parentId = remap[parentId];
      if (!parentId) continue;

      const canonical = known.get(keyOf(parentId, node.type, node.title, node.url));
      if (!canonical || canonical === node.id) continue;
      // Do not collapse onto a record this same batch is also claiming.
      if (incomingIds.has(canonical)) continue;

      remap[node.id] = canonical;
    }

    return remap;
  }

  /**
   * Rewrite a batch so every record carries its canonical id and canonical parent, then drop
   * records that turned out to be the same entity as another record in the same batch.
   *
   * @param {Array<object>} incoming
   * @param {Record<string,string>} remap
   * @returns {Array<object>}
   */
  applyRemap(incoming, remap) {
    if (!remap || Object.keys(remap).length === 0) return incoming;
    const out = [];
    const seen = new Set();
    for (const node of incoming) {
      if (!node) continue;
      const id = remap[node.id] || node.id;
      if (seen.has(id)) continue; // a sibling in this same batch collapsed onto the same record
      seen.add(id);
      const clone = Object.assign({}, node, { id });
      if (remap[clone.parentId]) clone.parentId = remap[clone.parentId];
      out.push(clone);
    }
    return out;
  }

  /** Full list of node records (roots included). */
  snapshot() {
    return this.BS.serializeState(this.nodes);
  }

  /** Live (non-tombstone, non-root) node count. */
  countLive() {
    let n = 0;
    this.nodes.forEach((node) => {
      if (node.kind === 'node' && !node.deleted) n += 1;
    });
    return n;
  }

  /** Tombstone (soft-deleted node) count. */
  countTombstones() {
    let n = 0;
    this.nodes.forEach((node) => {
      if (node.kind === 'node' && node.deleted) n += 1;
    });
    return n;
  }

  /**
   * Physically remove tombstones whose `mtime` is older than the cutoff (§5.2 rule 4).
   * Deleting these later is safe: by then every client has had 30 days of running time to see
   * the deletion, and a client that has been offline that long re-syncs from a full snapshot
   * anyway.
   *
   * @param {number} [olderThanMs] age in ms, defaults to 30 days
   * @returns {{removed: number, rev: number}}
   */
  gc(olderThanMs = TOMBSTONE_TTL_MS) {
    const cutoff = Date.now() - (Number.isFinite(olderThanMs) ? olderThanMs : TOMBSTONE_TTL_MS);
    const doomed = [];
    this.nodes.forEach((node) => {
      if (node.kind === 'node' && node.deleted && node.mtime < cutoff) doomed.push(node.id);
    });
    for (const id of doomed) this.nodes.delete(id);

    if (doomed.length > 0) {
      // A physical purge is a real state change: clients must not keep resurrecting the ids,
      // and any client that still holds one will simply re-report it on its next snapshot.
      this._rev += 1;
      this._dirty = true;
      this.log(`gc removed ${doomed.length} tombstone(s) older than ${Math.round(olderThanMs / 86400000)}d`);
    }
    return { removed: doomed.length, rev: this._rev };
  }

  /** Discard everything but the four logical roots. */
  reset() {
    this.nodes = new Map();
    this.BS.rootNodes().forEach((r) => this.nodes.set(r.id, r));
    this._rev = 0;
    this._dirty = true;
    return { rev: this._rev, nodes: this.nodes.size };
  }
}

/** Convenience factory: construct + load in one call. */
export function openStore(opts = {}) {
  const store = new Store(opts);
  const info = store.load();
  return { store, info };
}

export { STATE_VERSION, TOMBSTONE_TTL_MS };
