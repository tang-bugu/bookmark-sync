/**
 * platform.js (Chromium) — Chrome / Edge adapter.
 *
 * Classic script; expects __BS already loaded. Defines global __BSPlatform.
 * Contract: see docs/PLATFORM.md
 */
(function (global) {
  'use strict';

  var BS = global.__BS;

  /** Chrome's well-known root ids. "3" (mobile) exists only on some builds. */
  var ROOT_IDS = { '1': 'toolbar', '2': 'other', '3': 'mobile' };

  function bm() {
    return global.chrome.bookmarks;
  }

  /** Flatten the browser tree into TreeRow records, skipping the synthetic root "0". */
  function flatten(tree) {
    var rows = [];
    var queue = [{ node: tree, parentNativeId: null }];

    while (queue.length) {
      var item = queue.shift();
      var node = item.node;
      if (!node || !node.id) continue;

      // The synthetic root ("0") is not a real bookmark; only descend through it.
      if (node.id !== '0') {
        rows.push({
          nativeId: String(node.id),
          parentNativeId: item.parentNativeId,
          type: node.url ? 'bookmark' : 'folder',
          title: node.title || '',
          url: node.url || null,
          index: item.index
        });
      }

      var kids = node.children || [];
      for (var i = 0; i < kids.length; i++) {
        queue.push({
          node: kids[i],
          parentNativeId: node.id === '0' ? null : String(node.id),
          index: i
        });
      }
    }
    return rows;
  }

  var platform = {
    name: 'Chrome',
    browser: 'chrome',

    init: async function () {
      // Nothing to restore: Chrome persists the tree itself.
    },

    /** Detect which logical roots this browser actually exposes. */
    roots: async function () {
      var tree = await bm().getTree();
      var rootNode = tree && tree[0];
      var out = { toolbar: null, other: null, menu: null, mobile: null };
      if (!rootNode || !rootNode.children) return out;

      for (var i = 0; i < rootNode.children.length; i++) {
        var child = rootNode.children[i];
        var role = ROOT_IDS[String(child.id)];
        if (role) out[role] = String(child.id);
      }
      // Defensive fallback for builds that renumber the roots.
      if (!out.toolbar && rootNode.children[0]) out.toolbar = String(rootNode.children[0].id);
      if (!out.other && rootNode.children[1]) out.other = String(rootNode.children[1].id);
      return out;
    },

    listTree: async function () {
      var tree = await bm().getTree();
      return flatten(tree && tree[0]);
    },

    create: async function (opts) {
      var payload = {
        parentId: String(opts.parentNativeId),
        title: opts.title || ''
      };
      if (opts.type === 'bookmark') payload.url = opts.url || '';
      if (typeof opts.index === 'number' && isFinite(opts.index) && opts.index >= 0) {
        payload.index = Math.floor(opts.index);
      }
      var node = await bm().create(payload);
      return node && node.id ? String(node.id) : null;
    },

    update: async function (nativeId, meta) {
      var payload = {};
      if (typeof meta.title === 'string') payload.title = meta.title;
      if (typeof meta.url === 'string') payload.url = meta.url;
      if (!Object.keys(payload).length) return;
      await bm().update(String(nativeId), payload);
    },

    move: async function (nativeId, parentNativeId) {
      await bm().move(String(nativeId), { parentId: String(parentNativeId) });
    },

    remove: async function (nativeId) {
      var id = String(nativeId);
      // Folders must be removed with removeTree; a plain remove() throws on them.
      var node = null;
      try {
        var got = await bm().get(id);
        node = got && got[0];
      } catch (_) {
        return; // already gone
      }
      if (!node) return;
      if (node.url) await bm().remove(id);
      else await bm().removeTree(id);
    },

    onChanged: function (cb) {
      var fire = function () { try { cb(); } catch (_) {} };
      bm().onCreated.addListener(fire);
      bm().onRemoved.addListener(fire);
      bm().onChanged.addListener(fire);
      bm().onMoved.addListener(fire);
      if (bm().onChildrenReordered) bm().onChildrenReordered.addListener(fire);
    },

    storageGet: async function (keys) {
      return await global.chrome.storage.local.get(keys);
    },

    storageSet: async function (obj) {
      await global.chrome.storage.local.set(obj);
    }
  };

  global.__BSPlatform = platform;
})(typeof globalThis !== 'undefined' ? globalThis : this);
