/**
 * sync-client.js — platform-agnostic sync engine shared by the Chrome/Edge and Firefox builds.
 *
 * Design notes
 * ------------
 * 1. The platform adapter only has to expose its bookmark tree as a flat list plus four
 *    CRUD calls. A full-tree diff is used to detect local changes, because Chrome and
 *    Firefox disagree on mutation-event semantics (move vs remove+create, reorder, etc.).
 *
 * 2. Ordering (`pos`) is deliberately NOT part of change detection. A sibling insertion
 *    shifts every following sibling's index, and treating that as a change makes two
 *    browsers ping-pong index updates forever. `pos` is only sent when a node is created,
 *    so a new bookmark lands in roughly the right place elsewhere, then order is local.
 *
 * 3. Applying remote changes is guarded by `this.applying`, so the resulting local
 *    mutation events are never echoed back to the bridge.
 *
 * Classic script; requires __BS (merge-core.js) and __BSP (protocol.js) first.
 * Defines global __BSSyncClient.
 */
(function (global) {
  'use strict';

  var BS = global.__BS;
  var BSP = global.__BSP;

  var BATCH_MS = 400;
  var RECONNECT_MIN = 1000;
  var RECONNECT_MAX = 30000;
  var PING_MS = 25000;

  /** Browsers that lack a logical root fall back to another one. */
  var ROLE_FALLBACK = { menu: 'other', mobile: 'other', toolbar: 'other', other: 'toolbar' };

  function log() {
    console.log.apply(console, ['[bookmark-sync]'].concat([].slice.call(arguments)));
  }

  function SyncClient(platform, options) {
    this.platform = platform;
    this.opts = options || {};
    this.ws = null;
    this.clientId = null;
    this.state = 'disconnected';
    this.rev = 0;
    this.applying = false;
    this.idMap = new Map();        // syncId   -> nativeId
    this.reverseMap = new Map();   // nativeId -> syncId
    this.lastLocal = new Map();    // syncId   -> Node (what we believe the bridge knows we have)
    this.roots = {};
    this.peers = [];
    this.offlineQueue = [];
    this.pendingTimer = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.backoff = RECONNECT_MIN;
    this.started = false;
    this.mapsDirty = false;
    this.lastError = null;
  }

  SyncClient.prototype.status = function () {
    var out = {
      state: this.state,
      rev: this.rev,
      clientId: this.clientId,
      nodes: this.lastLocal.size,
      peers: this.peers,
      queued: this.offlineQueue.length
    };
    if (this.lastError) out.lastError = this.lastError;
    return out;
  };

  // ---------------------------------------------------------------- lifecycle

  SyncClient.prototype.start = async function () {
    if (this.started) return;
    this.started = true;
    try {
      this.clientId = await this.opts.getClientId();
      await this.loadMaps();
      await this.platform.init();
      this.roots = await this.platform.roots();
      await this.refreshLocal();
      this.platform.onChanged(function () { this.scheduleReconcile(); }.bind(this));
      this.connect();
    } catch (e) {
      this.lastError = String(e && e.message || e);
      log('start failed', e);
      throw e;
    }
  };

  SyncClient.prototype.stop = function () {
    this.started = false;
    this.clearTimers();
    if (this.ws) { try { this.ws.close(); } catch (_) {} }
    this.ws = null;
    this.state = 'disconnected';
  };

  SyncClient.prototype.clearTimers = function () {
    if (this.pendingTimer) { clearTimeout(this.pendingTimer); this.pendingTimer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  };

  // ------------------------------------------------------------------ storage

  SyncClient.prototype.loadMaps = async function () {
    var data = await this.platform.storageGet(['idMap']);
    var saved = data && data.idMap;
    if (!saved || typeof saved !== 'object') return;
    Object.keys(saved).forEach(function (syncId) {
      var nativeId = saved[syncId];
      if (typeof nativeId !== 'string' || !nativeId) return;
      this.idMap.set(syncId, nativeId);
      this.reverseMap.set(nativeId, syncId);
    }, this);
  };

  SyncClient.prototype.saveMaps = async function () {
    var obj = {};
    this.idMap.forEach(function (nativeId, syncId) { obj[syncId] = nativeId; });
    await this.platform.storageSet({ idMap: obj });
    this.mapsDirty = false;
  };

  SyncClient.prototype.link = function (syncId, nativeId) {
    this.idMap.set(syncId, nativeId);
    this.reverseMap.set(nativeId, syncId);
    this.mapsDirty = true;
  };

  SyncClient.prototype.unlink = function (syncId) {
    var nativeId = this.idMap.get(syncId);
    this.idMap.delete(syncId);
    if (nativeId) this.reverseMap.delete(nativeId);
    this.mapsDirty = true;
  };

  /** syncId -> native id. Logical roots resolve to whichever native root this browser has. */
  SyncClient.prototype.nativeOf = function (syncId) {
    if (!syncId) return null;
    if (BS.isRootId(syncId)) {
      var role = syncId.slice(5);
      if (this.roots[role]) return this.roots[role];
      var fb = ROLE_FALLBACK[role];
      return (fb && this.roots[fb]) || null;
    }
    return this.idMap.get(syncId) || null;
  };

  SyncClient.prototype.syncIdOf = function (nativeId) {
    return this.reverseMap.get(nativeId) || null;
  };

  SyncClient.prototype.rootRoleOfNative = function (nativeId) {
    var roles = BS.ROOT_ROLES;
    for (var i = 0; i < roles.length; i++) {
      if (this.roots[roles[i]] === nativeId) return roles[i];
    }
    return null;
  };

  // ------------------------------------------------------- local tree -> nodes

  /**
   * Read the browser tree and convert it into canonical Node records,
   * reusing existing id mappings and minting new ones for unknown native ids.
   *
   * @returns {Promise<Map<string, object>>}
   */
  SyncClient.prototype.readLocal = async function () {
    var tree = await this.platform.listTree();
    var byNative = new Map();
    var kidsOf = new Map();
    for (var i = 0; i < tree.length; i++) {
      var r = tree[i];
      byNative.set(r.nativeId, r);
      var pid = r.parentNativeId || '';
      if (!kidsOf.has(pid)) kidsOf.set(pid, []);
      kidsOf.get(pid).push(r);
    }

    // Keep the raw rows around: applyRemote needs them to resolve parents by native id.
    this.lastRows = tree;
    this.rowsByNative = byNative;

    var nodes = new Map();
    var minted = 0;
    var queue = [];
    // The logical roots are the entry points, not rows: listTree() contractually omits
    // the roots themselves, so there is no `rec` for them. Enqueue their children with
    // the root's sync id as parent and let the ordinary loop take it from there.
    BS.ROOT_ROLES.forEach(function (role) {
      var nativeRoot = this.roots[role];
      if (!nativeRoot) return;
      var top = kidsOf.get(nativeRoot) || [];
      for (var k = 0; k < top.length; k++) {
        queue.push({ nativeId: top[k].nativeId, parentSyncId: BS.rootSyncId(role) });
      }
    }, this);

    var seen = new Set();
    while (queue.length) {
      var item = queue.shift();
      if (seen.has(item.nativeId)) continue;
      seen.add(item.nativeId);
      var rec = byNative.get(item.nativeId);
      if (!rec) continue; // a row we cannot see any more

      var syncId = this.syncIdOf(item.nativeId);
      if (!syncId) {
        syncId = BS.newId();
        this.link(syncId, item.nativeId);
        minted++;
      }

      var parentSyncId = this.parentSyncIdOf(rec.parentNativeId, byNative) || item.parentSyncId;
      nodes.set(syncId, {
        id: syncId,
        kind: 'node',
        role: null,
        type: rec.type === 'folder' ? 'folder' : 'bookmark',
        parentId: parentSyncId,
        title: rec.title || '',
        url: rec.type === 'folder' ? null : (rec.url || ''),
        pos: typeof rec.index === 'number' ? rec.index : 0,
        mtime: 0,
        client: this.clientId,
        deleted: false
      });

      var kids = kidsOf.get(item.nativeId) || [];
      for (var k = 0; k < kids.length; k++) {
        queue.push({ nativeId: kids[k].nativeId, parentSyncId: syncId });
      }
    }

    // Drop mappings for native ids no longer present (e.g. deleted while we were offline).
    var liveNative = new Set();
    byNative.forEach(function (_v, k) { liveNative.add(k); });
    var stale = [];
    this.idMap.forEach(function (nativeId, syncId) {
      if (!liveNative.has(nativeId)) stale.push(syncId);
    });
    for (var s = 0; s < stale.length; s++) this.unlink(stale[s]);

    if ((minted || stale.length) && this.mapsDirty) await this.saveMaps();
    return nodes;
  };

  SyncClient.prototype.parentSyncIdOf = function (nativeParentId, byNative) {
    if (!nativeParentId) return null;
    var role = this.rootRoleOfNative(nativeParentId);
    if (role) return BS.rootSyncId(role);
    if (!byNative.has(nativeParentId)) {
      // Parent outside our reachable roots: attach at the top of `other`.
      return BS.rootSyncId('other');
    }
    return this.syncIdOf(nativeParentId);
  };

  // ------------------------------------------------------------- reconcile

  SyncClient.prototype.scheduleReconcile = function () {
    if (this.applying) return;
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = setTimeout(function () {
      this.pendingTimer = null;
      this.reconcile().catch(function (e) { log('reconcile failed', e); });
    }.bind(this), BATCH_MS);
  };

  /** Diff the live tree against `lastLocal` and push only real content changes. */
  SyncClient.prototype.reconcile = async function () {
    if (this.applying) return;
    var fresh = await this.readLocal();
    var now = Date.now();
    var ops = [];

    fresh.forEach(function (node, syncId) {
      var prev = this.lastLocal.get(syncId);
      if (!prev) {
        ops.push(Object.assign({}, node, { mtime: now, client: this.clientId }));
        return;
      }
      var changed =
        prev.parentId !== node.parentId ||
        prev.title !== node.title ||
        prev.url !== node.url ||
        prev.type !== node.type;
      if (changed) ops.push(Object.assign({}, node, { mtime: now, client: this.clientId }));
    }, this);

    this.lastLocal.forEach(function (prev, syncId) {
      if (fresh.has(syncId)) return;
      ops.push(Object.assign({}, prev, { deleted: true, mtime: now, client: this.clientId }));
      this.unlink(syncId);
    }, this);

    this.lastLocal = fresh;
    if (this.mapsDirty) await this.saveMaps();
    if (!ops.length) return [];

    if (this.ws && this.ws.readyState === 1) this.send(BSP.makePush(ops, 'p' + now));
    else this.offlineQueue = this.offlineQueue.concat(ops);
    return ops;
  };

  /** Re-read the tree and adopt it as the new baseline without emitting anything. */
  SyncClient.prototype.refreshLocal = async function () {
    var fresh = await this.readLocal();
    this.lastLocal = fresh;
    if (this.mapsDirty) await this.saveMaps();
    return fresh;
  };

  // ------------------------------------------------------------------- network

  SyncClient.prototype.connect = function () {
    if (!this.started || this.ws) return;
    var url;
    try { url = this.opts.url(); } catch (e) { return this.retry(); }
    this.state = 'connecting';
    var ws;
    try { ws = new WebSocket(url); }
    catch (e) { log('websocket construct failed', e); return this.retry(); }
    this.ws = ws;

    ws.onopen = function () {
      this.backoff = RECONNECT_MIN;
      this.lastError = null;
      this.send(BSP.makeHello(
        this.clientId,
        this.platform.name,
        this.platform.browser,
        this.opts.version || '1.0.0'
      ));
      this.pingTimer = setInterval(function () {
        if (this.ws && this.ws.readyState === 1) this.send({ t: BSP.T.PING });
      }.bind(this), PING_MS);
    }.bind(this);

    ws.onmessage = function (ev) {
      var msg = BSP.decode(ev.data);
      if (msg) this.handle(msg);
    }.bind(this);

    ws.onclose = function () {
      this.state = 'disconnected';
      this.clearTimers();
      this.ws = null;
      this.retry();
    }.bind(this);

    ws.onerror = function () { /* onclose always follows; keep the log quiet */ };
  };

  SyncClient.prototype.retry = function () {
    if (!this.started || this.reconnectTimer) return;
    var delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX);
    this.reconnectTimer = setTimeout(function () {
      this.reconnectTimer = null;
      this.connect();
    }.bind(this), delay);
  };

  SyncClient.prototype.send = function (msg) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try { this.ws.send(BSP.encode(msg)); return true; }
    catch (e) { log('send failed', e); return false; }
  };

  SyncClient.prototype.handle = function (msg) {
    switch (msg.t) {
      case BSP.T.WELCOME: return this.onWelcome(msg);
      case BSP.T.SYNC: return this.onSync(msg);
      case BSP.T.REKEY: return this.applyRekey(msg.map);
      case BSP.T.PEERS: this.peers = msg.peers || []; return;
      case BSP.T.ACK: if (msg.rev) this.rev = msg.rev; return;
      case BSP.T.ERROR:
        log('bridge error', msg.code, msg.message);
        this.lastError = msg.code + ': ' + (msg.message || '');
        if (msg.code === BSP.ERR.PROTOCOL) this.stop();
        return;
      default: return;
    }
  };

  SyncClient.prototype.onWelcome = async function (msg) {
    this.rev = msg.rev || 0;
    this.peers = msg.peers || [];
    this.state = 'syncing';

    var nodes = dense(this.lastLocal);
    this.send(BSP.makeSnapshot(nodes, this.rev, 's' + Date.now()));

    var queued = this.offlineQueue;
    this.offlineQueue = [];
    if (queued.length) this.send(BSP.makePush(queued, 'q' + Date.now()));

    this.state = 'idle';
  };

  SyncClient.prototype.onSync = async function (msg) {
    if (msg.rev) this.rev = msg.rev;
    var upserts = msg.upserts || [];
    var deletes = msg.deletes || [];
    if (!upserts.length && !deletes.length) return;

    this.applying = true;
    try {
      await this.applyRemote(upserts, deletes);
    } catch (e) {
      log('applyRemote failed', e);
      this.lastError = 'apply: ' + (e && e.message ? e.message : String(e));
    } finally {
      try { await this.refreshLocal(); } catch (_) {}
      this.applying = false;
    }
  };

  // ------------------------------------------------------------ apply remote

  SyncClient.prototype.applyRemote = async function (upserts, deletes) {
    // Deletes: deepest first so parents still exist while children are removed.
    var depth = depthIndex(this.lastLocal, upserts);
    var del = deletes.slice().sort(function (a, b) {
      return (depth.get(b) || 0) - (depth.get(a) || 0);
    });
    for (var d = 0; d < del.length; d++) {
      var nativeId = this.nativeOf(del[d]);
      if (nativeId && !BS.isRootId(del[d])) {
        try { await this.platform.remove(nativeId); } catch (_) {}
      }
      this.unlink(del[d]);
    }

    // Upserts: parents before children.
    var ordered = upserts.slice().sort(function (a, b) {
      return (depth.get(a.id) || 0) - (depth.get(b.id) || 0);
    });
    for (var u = 0; u < ordered.length; u++) await this.applyOne(ordered[u]);
  };

  SyncClient.prototype.applyOne = async function (node) {
    if (BS.isRootId(node.id)) return;
    var existing = this.nativeOf(node.id);

    if (existing) {
      if (node.deleted) {
        try { await this.platform.remove(existing); } catch (_) {}
        this.unlink(node.id);
        return;
      }
      var prev = this.lastLocal.get(node.id);
      if (!prev) return;
      var meta = {};
      if (prev.title !== node.title) meta.title = node.title;
      if (prev.url !== node.url && node.type === 'bookmark') meta.url = node.url;
      if (Object.keys(meta).length) {
        try { await this.platform.update(existing, meta); } catch (_) {}
      }
      if (prev.parentId !== node.parentId) {
        var np = this.nativeOf(node.parentId);
        if (np) { try { await this.platform.move(existing, np); } catch (_) {} }
      }
      return;
    }

    if (node.deleted) return;

    var parentNative = this.nativeOf(node.parentId);
    if (!parentNative) { log('drop orphan', node.id, '->', node.parentId); return; }

    try {
      var created = await this.platform.create({
        parentNativeId: parentNative,
        type: node.type,
        title: node.title,
        url: node.url,
        index: typeof node.pos === 'number' ? Math.floor(node.pos) : undefined
      });
      if (created) this.link(node.id, created);
    } catch (e) {
      log('create failed', node.id, e && e.message ? e.message : e);
    }
  };

  /**
   * Adopt the bridge's canonical ids for records we had minted a local id for.
   *
   * `map` is {localId: canonicalId}. The bridge derived it by matching content against
   * records it already holds from other browsers, so it is authoritative — no local guessing.
   * It arrives BEFORE the following `sync`, so by the time that diff is applied our mapping
   * already points at the bridge's ids and no duplicate is ever created.
   */
  SyncClient.prototype.applyRekey = function (map) {
    if (!map || typeof map !== 'object') return;
    var n = 0;
    Object.keys(map).forEach(function (fromId) {
      var toId = map[fromId];
      if (!fromId || !toId || fromId === toId) return;
      var nativeId = this.idMap.get(fromId);
      if (!nativeId) return; // not one of ours; nothing to rewrite

      this.unlink(fromId);
      this.link(toId, nativeId);

      var local = this.lastLocal.get(fromId);
      if (local) {
        this.lastLocal.delete(fromId);
        this.lastLocal.set(toId, Object.assign({}, local, { id: toId }));
      }
      n++;
    }, this);

    if (n > 0) {
      this.mapsDirty = true;
      log('rekeyed', n, 'local id(s) onto bridge ids');
    }
  };

  // ------------------------------------------------------------------ helpers

  /** Live nodes only, as a plain array for the wire. */
  function dense(map) {
    var out = [];
    map.forEach(function (n) { if (n.kind === 'node') out.push(n); });
    return out;
  }

  /** syncId -> depth, computed by walking parentId chains over the known state. */
  function depthIndex(localMap, incoming) {
    var byId = new Map(localMap);
    (incoming || []).forEach(function (n) { if (n && n.id) byId.set(n.id, n); });
    var out = new Map();
    byId.forEach(function (_node, id) {
      var depth = 0;
      var cur = id;
      var guard = 0;
      while (cur && guard++ < 512) {
        var rec = byId.get(cur);
        if (!rec || !rec.parentId) break;
        if (BS.isRootId(rec.parentId)) { depth += 1; break; }
        depth += 1;
        cur = rec.parentId;
      }
      out.set(id, depth);
    });
    return out;
  }

  SyncClient.prototype.manualSync = async function () {
    await this.reconcile();
    if (this.ws && this.ws.readyState === 1) {
      this.send(BSP.makeSnapshot(dense(this.lastLocal), this.rev, 'm' + Date.now()));
    }
  };

  global.__BSSyncClient = SyncClient;
  global.__BS_log = log;
})(typeof globalThis !== 'undefined' ? globalThis : this);
