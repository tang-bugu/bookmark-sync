/**
 * platform.js (Firefox) — Firefox MV2 adapter.
 *
 * Classic script; expects __BS already loaded. Defines global __BSPlatform.
 * Contract: see docs/PLATFORM.md
 *
 * Firefox exposes real, separate roots and a native Promise API, so this adapter
 * is thinner than the Chromium one. Its four root ids are magic strings.
 */
(function (global) {
  'use strict';

  var ROOT_IDS = {
    'toolbar_____': 'toolbar',
    'unfiled_____': 'other',
    'menu________': 'menu',
    'mobile______': 'mobile'
  };

  function bm() {
    return global.browser.bookmarks;
  }

  /** Flatten the browser tree into TreeRow records, skipping the synthetic root. */
  function flatten(tree) {
    var rows = [];
    var queue = [{ node: tree, parentNativeId: null, index: 0 }];

    while (queue.length) {
      var item = queue.shift();
      var node = item.node;
      if (!node || !node.id) continue;

      var isSyntheticRoot = !item.parentNativeId && node.id === 'root________';
      if (!isSyntheticRoot) {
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
          parentNativeId: isSyntheticRoot ? null : String(node.id),
          index: i
        });
      }
    }
    return rows;
  }

  var platform = {
    name: 'Firefox',
    browser: 'firefox',

    init: async function () {
      // Firefox persists the tree itself.
    },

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
      // Firefox's remove() already deletes a folder's whole subtree.
      try {
        await bm().remove(id);
      } catch (_) {
        // Already removed locally; treat as success.
      }
    },

    onChanged: function (cb) {
      // Firefox funnels every mutation through a single event.
      browser.bookmarks.onChanged.addListener(function () {
        try { cb(); } catch (_) {}
      });
      if (browser.bookmarks.onChildrenReordered) {
        browser.bookmarks.onChildrenReordered.addListener(function () {
          try { cb(); } catch (_) {}
        });
      }
    },

    storageGet: async function (keys) {
      return await global.browser.storage.local.get(keys);
    },

    storageSet: async function (obj) {
      await global.browser.storage.local.set(obj);
    }
  };

  global.__BSPlatform = platform;
})(typeof globalThis !== 'undefined' ? globalThis : this);
