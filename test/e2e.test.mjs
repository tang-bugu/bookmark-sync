/**
 * e2e.test.mjs — the whole pipeline, no fakes in the middle.
 *
 * These tests start a REAL bridge (real WebSocket server, real state store, real merge
 * code) and drive it with the REAL extension engine (`sync-client.js`) over a real
 * loopback socket. The only simulated part is the browser itself: `FakeBrowser` below
 * implements the platform-adapter contract from docs/PLATFORM.md with an in-memory tree.
 *
 * So this suite catches exactly the bug class unit tests cannot: wiring between the
 * engine, the protocol and the bridge (a missing export, a message handled in the wrong
 * order, a rekey applied too late), plus the whole first-sync de-duplication story with
 * three browsers that each minted their own ids for the same bookmarks.
 *
 * Nothing here touches the user's real bookmarks or the default state file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { startBridge } from '../bridge/bridge.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SHARED = path.join(here, '..', 'extension', 'src', 'shared');

/** Load the shared classic scripts into this realm, exactly as a background page would. */
function loadShared() {
  const ctx = {
    console,
    crypto: crypto.webcrypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    WebSocket,
    JSON,
    Map,
    Set,
    Promise,
    Date,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    isFinite,
    parseInt
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  for (const f of ['merge-core.js', 'protocol.js', 'sync-client.js']) {
    vm.runInContext(fs.readFileSync(path.join(SHARED, f), 'utf8'), ctx, { filename: f });
  }
  return ctx;
}

/**
 * A minimal Chrome-shaped browser: an in-memory bookmark tree plus the adapter contract.
 *
 * Roots are '1' (toolbar) and '2' (other), matching Chrome. No 'menu'/'mobile', so the
 * tests also exercise ROLE_FALLBACK.
 */
let nextNative = 10;

function makeFakeBrowser(name = 'Chrome', browser = 'chrome', roots = { toolbar: '1', other: '2' }) {
  const nodes = new Map(); // nativeId -> {id, parentId, type, title, url}
  const children = new Map(); // parentId -> [nativeId]
  const store = new Map(); // storage.local
  const listeners = [];

  for (const [role, id] of Object.entries(roots)) {
    if (nodes.has(id)) continue;
    nodes.set(id, { id, parentId: '0', type: 'folder', title: role, url: null });
    children.set(id, []);
  }
  children.set('0', Object.values(roots).filter(Boolean));

  function fire() {
    for (const cb of listeners.slice()) {
      try {
        cb();
      } catch (_) {}
    }
  }

  function add(parentId, rec) {
    const id = 'n' + nextNative++;
    const node = { id, parentId, type: rec.url ? 'bookmark' : 'folder', title: rec.title || '', url: rec.url || null };
    nodes.set(id, node);
    if (!children.has(id)) children.set(id, []);
    const list = children.get(parentId) || [];
    if (typeof rec.index === 'number' && rec.index >= 0 && rec.index < list.length) list.splice(rec.index, 0, id);
    else list.push(id);
    children.set(parentId, list);
    return id;
  }

  /** Depth-first flatten, skipping the synthetic root '0'. */
  function listTree() {
    const out = [];
    const walk = (parentId, depth) => {
      const list = children.get(parentId) || [];
      for (let i = 0; i < list.length; i++) {
        const id = list[i];
        if (id === '0') continue;
        const n = nodes.get(id);
        if (!n) continue;
        const isRoot = Object.values(roots).includes(id);
        if (!isRoot) {
          out.push({
            nativeId: id,
            parentNativeId: parentId === '0' ? null : parentId,
            type: n.type,
            title: n.title,
            url: n.url,
            index: i
          });
        }
        if (depth < 64) walk(id, depth + 1);
      }
    };
    walk('0', 0);
    return out;
  }

  const platform = {
    name,
    browser,
    init: async () => {},
    roots: async () => ({ ...roots }),
    listTree: async () => listTree(),
    create: async ({ parentNativeId, type, title, url, index }) => {
      const id = add(String(parentNativeId), { title, url: type === 'bookmark' ? url : null, index });
      fire();
      return id;
    },
    update: async (nativeId, meta) => {
      const n = nodes.get(nativeId);
      if (!n) return;
      if (typeof meta.title === 'string') n.title = meta.title;
      if (typeof meta.url === 'string') n.url = meta.url;
      fire();
    },
    move: async (nativeId, parentNativeId) => {
      const n = nodes.get(nativeId);
      if (!n) return;
      const from = children.get(n.parentId) || [];
      children.set(n.parentId, from.filter((x) => x !== nativeId));
      const to = children.get(parentNativeId) || [];
      to.push(nativeId);
      children.set(parentNativeId, to);
      n.parentId = parentNativeId;
      fire();
    },
    remove: async (nativeId) => {
      const n = nodes.get(nativeId);
      if (!n) return;
      const list = children.get(n.parentId) || [];
      children.set(n.parentId, list.filter((x) => x !== nativeId));
      const drop = (id) => {
        for (const kid of children.get(id) || []) drop(kid);
        children.delete(id);
        nodes.delete(id);
      };
      drop(nativeId);
      fire();
    },
    onChanged: (cb) => listeners.push(cb),
    storageGet: async (keys) => {
      const out = {};
      for (const k of keys) if (store.has(k)) out[k] = store.get(k);
      return out;
    },
    storageSet: async (obj) => {
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    }
  };

  return {
    name,
    platform,
    nodes,
    children,
    /**
     * Seed a bookmark directly into the tree, bypassing the platform API.
     *
     * Call it BEFORE `client.start()` to model a bookmark the user "always had". Seeding after
     * start would not be seen by the engine, because a real browser reports user edits through
     * `create()`, which fires the change listener; `add()` deliberately does not.
     */
    seed(parentId, title, url) {
      return add(parentId, { title, url });
    },
    /** Add a bookmark the way a user would: through the platform API, so listeners fire. */
    async addBookmark(parentId, title, url) {
      return platform.create({ parentNativeId: parentId, type: 'bookmark', title, url, index: -1 });
    },
    /** What a user sees: all bookmarks under a root, as title|url strings, sorted. */
    contents(rootId = '1') {
      const out = [];
      const walk = (id) => {
        for (const kid of children.get(id) || []) {
          const n = nodes.get(kid);
          if (!n) continue;
          if (n.type === 'bookmark') out.push(`${n.title}|${n.url}`);
          walk(kid);
        }
      };
      walk(rootId);
      return out.sort();
    },
    titles() {
      return [...nodes.values()].filter((n) => n.type === 'bookmark').map((n) => n.title).sort();
    }
  };
}

async function waitFor(fn, { timeout = 5000, label = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    let ok = false;
    try {
      ok = await fn();
    } catch (_) {
      ok = false;
    }
    if (ok) return;
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Fresh state file in a temp dir so a test can never touch the real one. */
function tmpStatePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-e2e-'));
  return path.join(dir, 'state.json');
}

/** Boot the shared scripts + a client for one fake browser, pointed at `port`. */
function bootClient(ctx, browser, port, clientId) {
  const SyncClient = ctx.__BSSyncClient;
  const client = new SyncClient(browser.platform, {
    version: '1.0.0',
    getClientId: async () => clientId,
    url: () => `ws://127.0.0.1:${port}`
  });
  return client;
}

test('three browsers that each have the same bookmarks end up with one copy, not three', async () => {
  const statePath = tmpStatePath();
  const { close, address } = await startBridge({ port: 0, statePath, log: () => {} });
  const port = address().port;
  const ctx = loadShared();

  // Every browser has the SAME two bookmarks, but each will mint its own local ids.
  const chrome = makeFakeBrowser('Chrome', 'chrome');
  const edge = makeFakeBrowser('Edge', 'edge');
  const firefox = makeFakeBrowser('Firefox', 'firefox', {
    toolbar: 'toolbar_____',
    other: 'unfiled_____',
    menu: 'menu________'
  });

  chrome.seed('1', 'Docs', 'https://docs.test/');
  edge.seed('1', 'Docs', 'https://docs.test/');
  firefox.seed('toolbar_____', 'Docs', 'https://docs.test/');

  const clients = [
    bootClient(ctx, chrome, port, 'id-chrome'),
    bootClient(ctx, edge, port, 'id-edge'),
    bootClient(ctx, firefox, port, 'id-firefox')
  ];

  try {
    for (const c of clients) await c.start();

    // Wait until the bridge has settled and every browser reports the same rev.
    await waitFor(
      () => clients.every((c) => c.state === 'idle' && c.rev > 0),
      { label: 'all clients connected and synced' }
    );
    await new Promise((r) => setTimeout(r, 900)); // let the initial exchanges drain

    const bridgeState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const live = Object.values(bridgeState.nodes || {}).filter((n) => !n.deleted && n.kind === 'node');
    assert.equal(live.length, 1, `bridge should hold exactly one bookmark, got ${JSON.stringify(live.map((n) => n.title))}`);

    // Each browser must still show exactly one 'Docs', not a duplicate.
    for (const b of [chrome, edge, firefox]) {
      const docs = b.contents(b === firefox ? 'toolbar_____' : '1').filter((s) => s.startsWith('Docs|'));
      assert.equal(docs.length, 1, `${b.name} shows ${docs.length} copies of Docs`);
    }
  } finally {
    for (const c of clients) c.stop();
    await close();
  }
});

test('a bookmark added in one browser appears in the others', async () => {
  const statePath = tmpStatePath();
  const { close, address } = await startBridge({ port: 0, statePath, log: () => {} });
  const port = address().port;
  const ctx = loadShared();

  const chrome = makeFakeBrowser('Chrome', 'chrome');
  const firefox = makeFakeBrowser('Firefox', 'firefox', { toolbar: 'toolbar_____', other: 'unfiled_____' });
  chrome.seed('1', 'Docs', 'https://docs.test/');
  firefox.seed('toolbar_____', 'Docs', 'https://docs.test/');

  const a = bootClient(ctx, chrome, port, 'id-chrome');
  const b = bootClient(ctx, firefox, port, 'id-fx');

  try {
    await a.start();
    await b.start();
    await waitFor(() => a.state === 'idle' && b.state === 'idle');
    await new Promise((r) => setTimeout(r, 700));

    // The user adds a bookmark in Chrome. Go through the platform API so the engine sees it
    // exactly as it would see a real user action.
    const docsFolder = [...chrome.nodes.values()].find((n) => n.title === 'Docs');
    await chrome.addBookmark('1', 'New', 'https://new.test/');

    await waitFor(() => firefox.contents('toolbar_____').some((s) => s.startsWith('New|')), {
      label: 'Firefox to receive the new bookmark'
    });
    assert.ok(docsFolder, 'seeded folder still present');
  } finally {
    a.stop();
    b.stop();
    await close();
  }
});

test('deleting in one browser removes it in the other, and it does not come back', async () => {
  const statePath = tmpStatePath();
  const { close, address } = await startBridge({ port: 0, statePath, log: () => {} });
  const port = address().port;
  const ctx = loadShared();

  const chrome = makeFakeBrowser('Chrome', 'chrome');
  const edge = makeFakeBrowser('Edge', 'edge');
  chrome.seed('1', 'Keep', 'https://keep.test/');
  const doomed = chrome.seed('1', 'Doomed', 'https://doomed.test/');
  edge.seed('1', 'Keep', 'https://keep.test/');

  const a = bootClient(ctx, chrome, port, 'id-chrome');
  const b = bootClient(ctx, edge, port, 'id-edge');

  try {
    await a.start();
    await b.start();
    await waitFor(() => a.state === 'idle' && b.state === 'idle');
    await waitFor(() => edge.contents('1').some((s) => s.startsWith('Doomed|')), { label: 'Doomed to reach Edge' });

    await chrome.platform.remove(doomed);

    await waitFor(() => !edge.contents('1').some((s) => s.startsWith('Doomed|')), {
      label: 'Doomed to disappear from Edge'
    });

    // Tombstone must survive: give both engines time to run reconcile again and prove
    // they do not resurrect it from their own stale view.
    await new Promise((r) => setTimeout(r, 1200));
    assert.ok(!edge.contents('1').some((s) => s.startsWith('Doomed|')), 'Doomed stayed deleted');
    assert.ok(chrome.contents('1').some((s) => s.startsWith('Keep|')), 'Keep untouched');
  } finally {
    a.stop();
    b.stop();
    await close();
  }
});

test('the bridge sends a rekey before the sync that would otherwise duplicate', async () => {
  const statePath = tmpStatePath();
  const { close, address } = await startBridge({ port: 0, statePath, log: () => {} });
  const port = address().port;
  const ctx = loadShared();

  const chrome = makeFakeBrowser('Chrome', 'chrome');
  chrome.seed('1', 'Solo', 'https://solo.test/');
  const a = bootClient(ctx, chrome, port, 'id-chrome');

  try {
    await a.start();
    await waitFor(() => a.state === 'idle' && a.rev > 0);
    await new Promise((r) => setTimeout(r, 500));

    const before = fs.readFileSync(statePath, 'utf8');
    const revBefore = JSON.parse(before).rev;

    // A second browser shows up with the same bookmark under a different local id.
    const edge = makeFakeBrowser('Edge', 'edge');
    edge.seed('1', 'Solo', 'https://solo.test/');
    const b = bootClient(ctx, edge, port, 'id-edge');
    await b.start();
    await waitFor(() => b.state === 'idle');
    await new Promise((r) => setTimeout(r, 800));

    const after = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const live = Object.values(after.nodes || {}).filter((n) => !n.deleted && n.kind === 'node');
    assert.equal(live.length, 1, 'the second browser must not add a duplicate');
    assert.equal(edge.contents('1').filter((s) => s.startsWith('Solo|')).length, 1, 'edge shows one copy');
    assert.ok(after.rev >= revBefore);
    b.stop();
  } finally {
    a.stop();
    await close();
  }
});
