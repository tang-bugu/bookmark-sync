/**
 * merge-core.js — the single source of truth for bookmark state merging.
 *
 * This file is a CLASSIC SCRIPT (no import/export) so the exact same bytes can run in
 *   - a Chrome/Edge MV3 service worker  (importScripts)
 *   - a Firefox MV2 background page      (background.scripts)
 *   - Node.js unit tests                 (vm.runInThisContext)
 *
 * It defines exactly one global: __BS.
 */
(function (global) {
  'use strict';

  var VERSION = 1;

  /** Logical root roles. A client maps these onto its browser's real roots. */
  var ROOT_ROLES = ['toolbar', 'other', 'menu', 'mobile'];

  var ROLE_LABELS = {
    toolbar: 'Bookmarks Bar',
    other: 'Other Bookmarks',
    menu: 'Bookmarks Menu',
    mobile: 'Mobile Bookmarks'
  };

  function rootSyncId(role) {
    return 'root:' + role;
  }

  function roleLabel(role) {
    return ROLE_LABELS[role] || role;
  }

  /** The synthetic root records every client agrees on. */
  function rootNodes() {
    return ROOT_ROLES.map(function (role) {
      return {
        id: rootSyncId(role),
        kind: 'root',
        role: role,
        type: 'folder',
        parentId: null,
        title: roleLabel(role),
        url: null,
        pos: ROOT_ROLES.indexOf(role),
        mtime: 0,
        client: '',
        deleted: false
      };
    });
  }

  function isRootId(id) {
    return typeof id === 'string' && id.indexOf('root:') === 0;
  }

  function clampPos(p) {
    return typeof p === 'number' && isFinite(p) ? p : 0;
  }

  /**
   * Normalize an arbitrary record into the canonical shape.
   * Returns null for records we refuse to accept.
   */
  function normalizeNode(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var id = raw.id;
    if (typeof id !== 'string' || !id) return null;
    var kind = raw.kind === 'root' ? 'root' : 'node';
    var type = raw.type === 'folder' ? 'folder' : 'bookmark';
    if (kind === 'root') type = 'folder';

    // A root id always means "this is a logical root". Without this, any client could send
    // `{id:'root:toolbar', kind:'node', title:'HIJACK'}` and overwrite the shared root record
    // for every browser, so the guard has to look at the id and not just at the kind claim.
    if (isRootId(id)) {
      if (kind !== 'root') return null;
      // A root's own fields are fixed by rootNodes(); only accept the well-formed shape.
      type = 'folder';
    }

    var url = null;
    if (type === 'bookmark') {
      url = typeof raw.url === 'string' ? raw.url : '';
      if (!url) return null; // a bookmark without a url is never valid
    }

    var parentId = kind === 'root' ? null : raw.parentId;
    if (kind === 'node' && (typeof parentId !== 'string' || !parentId)) return null;
    if (kind === 'node' && parentId === id) return null; // self-parent

    return {
      id: id,
      kind: kind,
      role: kind === 'root' && ROLE_ROLES_has(raw.role) ? raw.role : null,
      type: type,
      parentId: parentId,
      title: typeof raw.title === 'string' ? raw.title : '',
      url: url,
      pos: clampPos(raw.pos),
      mtime: typeof raw.mtime === 'number' && isFinite(raw.mtime) ? raw.mtime : 0,
      client: typeof raw.client === 'string' ? raw.client : '',
      deleted: raw.deleted === true
    };
  }

  function ROLE_ROLES_has(role) {
    return typeof role === 'string' && ROOT_ROLES.indexOf(role) !== -1;
  }

  /** True when `a` should replace `b` under last-writer-wins with a deterministic tie-break. */
  function wins(a, b) {
    if (!b) return true;
    if (a.mtime !== b.mtime) return a.mtime > b.mtime;
    if (a.client !== b.client) return String(a.client) > String(b.client);
    return false;
  }

  /**
   * Compares the fields that define what a bookmark *is*.
   *
   * `pos` is deliberately excluded. Sort order is a local presentation detail: when one browser
   * inserts a sibling, every following `index` shifts, so treating `pos` as content would make
   * each browser broadcast the whole sibling run to every other browser, whose re-application
   * shifts indices again — an endless echo loop that never converges. Order travels once, on
   * creation (see sync-client's applyOne); after that each browser sorts locally.
   */
  function sameContent(a, b) {
    if (!a || !b) return false;
    return (
      a.kind === b.kind &&
      a.type === b.type &&
      (a.role || null) === (b.role || null) &&
      a.parentId === b.parentId &&
      (a.title || '') === (b.title || '') &&
      (a.url || null) === (b.url || null) &&
      Boolean(a.deleted) === Boolean(b.deleted)
    );
  }

  /**
   * Merge incoming records into the authoritative state.
   *
   * @param {Map<string,object>} state  authoritative state, mutated in place
   * @param {Array<object>} incoming    records from one client
   * @returns {Array<object>} the records that actually changed
   */
  function mergeInto(state, incoming) {
    var changed = [];
    if (!Array.isArray(incoming)) return changed;

    for (var i = 0; i < incoming.length; i++) {
      var n = normalizeNode(incoming[i]);
      if (!n) continue;
      // Roots are fixed: they never travel and nothing may overwrite them.
      if (n.kind === 'root' || isRootId(n.id)) continue;

      // A node must not be its own ancestor. Walk up through the state.
      if (isDescendantOf(state, n.parentId, n.id)) continue;

      var cur = state.get(n.id);
      if (!cur) {
        state.set(n.id, n);
        changed.push(n);
        continue;
      }
      if (!wins(n, cur)) continue;
      if (sameContent(n, cur)) {
        // Same payload, newer stamp: adopt the stamp so future LWW is stable.
        cur.mtime = n.mtime;
        cur.client = n.client;
        continue;
      }
      state.set(n.id, n);
      changed.push(n);
    }
    return changed;
  }

  /**
   * True when `candidate` is `ancestorId` or a descendant of it in `state`.
   *
   * Walks with a visited set rather than a depth counter. A counter silently gave up past its
   * limit and reported "not a descendant" for a chain that was merely deep — which meant a
   * legitimate-looking reparent past that depth slipped through and turned the store cyclic.
   * The visited set terminates on real cycles instead and keeps any tree depth correct.
   */
  function isDescendantOf(state, candidate, ancestorId) {
    if (!candidate || !ancestorId) return false;
    var seen = new Set();
    var cur = candidate;
    while (cur) {
      if (cur === ancestorId) return true;
      // Already walked through here: the state itself is cyclic, so treat any move as unsafe.
      if (seen.has(cur)) return true;
      seen.add(cur);
      var rec = state.get(cur);
      if (!rec) return false;
      cur = rec.parentId;
    }
    return false;
  }

  /**
   * What a client must apply so its local view matches the authoritative state.
   *
   * @param {Map<string,object>} state      authoritative state
   * @param {Map<string,object>} localMap   client's own view, keyed by sync id
   * @returns {{deletes: string[], upserts: object[], creates: object[]}}
   */
  function diffForClient(state, localMap) {
    var deletes = [];
    var upserts = [];

    state.forEach(function (node) {
      if (node.kind === 'root' || isRootId(node.id)) return;
      var local = localMap.get(node.id);
      if (!local) {
        if (!node.deleted) upserts.push(node);
        return;
      }
      if (node.deleted) {
        if (!local.deleted) deletes.push(node.id);
        return;
      }
      if (wins(node, local) && !sameContent(node, local)) upserts.push(node);
    });

    return { deletes: deletes, upserts: upserts };
  }

  /** All live ids in the subtree rooted at `id` (inclusive). */
  function subtreeIds(state, id) {
    var out = [id];
    var seen = new Set([id]);
    for (var i = 0; i < out.length; i++) {
      var parent = out[i];
      state.forEach(function (n) {
        if (n.parentId === parent && !seen.has(n.id)) {
          seen.add(n.id);
          out.push(n.id);
        }
      });
    }
    return out;
  }

  /** Live children of `parentId`, ordered by pos then title. */
  function childrenOf(state, parentId) {
    var out = [];
    state.forEach(function (n) {
      if (n.kind === 'node' && !n.deleted && n.parentId === parentId) out.push(n);
    });
    out.sort(function (a, b) {
      if (a.pos !== b.pos) return a.pos - b.pos;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return out;
  }

  /** Mark a node and everything under it as deleted, stamped with `stamp`. */
  function tombstoneSubtree(state, id, stamp) {
    var ids = subtreeIds(state, id);
    var changed = [];
    ids.forEach(function (nid) {
      var n = state.get(nid);
      if (!n) return;
      state.set(nid, Object.assign({}, n, {
        deleted: true,
        mtime: stamp.mtime,
        client: stamp.client
      }));
      changed.push(state.get(nid));
    });
    return changed;
  }

  /**
   * Pick a `pos` between two neighbours so a new sibling sorts in the right place.
   * A null neighbour means "unbounded on that side".
   */
  function posBetween(prev, next) {
    var lo = prev == null ? null : prev;
    var hi = next == null ? null : next;
    if (lo == null && hi == null) return 0;
    if (lo == null) return clampPos(hi) - 1;
    if (hi == null) return clampPos(lo) + 1;
    return (clampPos(lo) + clampPos(hi)) / 2;
  }

  /** True when float positions have collapsed and siblings must be respaced. */
  function needsReindex(records) {
    var sorted = records.slice().sort(function (a, b) { return a.pos - b.pos; });
    for (var i = 1; i < sorted.length; i++) {
      if (Math.abs(sorted[i].pos - sorted[i - 1].pos) < 1e-6) return true;
    }
    return false;
  }

  function serializeState(state) {
    var arr = [];
    state.forEach(function (n) { arr.push(n); });
    return arr;
  }

  function deserializeState(records) {
    var map = new Map();
    rootNodes().forEach(function (r) { map.set(r.id, r); });
    if (Array.isArray(records)) {
      records.forEach(function (r) {
        var n = normalizeNode(r);
        // normalizeNode rejects `kind:'node'` wearing a root id, so a hijacked root persisted
        // to disk cannot come back and shadow the seeded root here.
        if (n && n.kind === 'node') map.set(n.id, n);
      });
    }
    return map;
  }

  function newId() {
    var bytes = new Uint8Array(16);
    var c = global.crypto || global.msCrypto;
    if (c && c.getRandomValues) c.getRandomValues(bytes);
    else for (var i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    var out = '';
    for (var j = 0; j < 16; j++) out += bytes[j].toString(16).padStart(2, '0');
    return out;
  }

  global.__BS = {
    VERSION: VERSION,
    ROOT_ROLES: ROOT_ROLES,
    rootSyncId: rootSyncId,
    roleLabel: roleLabel,
    rootNodes: rootNodes,
    isRootId: isRootId,
    normalizeNode: normalizeNode,
    wins: wins,
    sameContent: sameContent,
    mergeInto: mergeInto,
    isDescendantOf: isDescendantOf,
    diffForClient: diffForClient,
    subtreeIds: subtreeIds,
    childrenOf: childrenOf,
    tombstoneSubtree: tombstoneSubtree,
    posBetween: posBetween,
    needsReindex: needsReindex,
    serializeState: serializeState,
    deserializeState: deserializeState,
    newId: newId
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
