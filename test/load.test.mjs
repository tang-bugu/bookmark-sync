import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * Every shipped script must at least LOAD and clean up.
 *
 * `boot.js` is never imported by any other test: it only runs inside a real browser. A missing
 * `)` shipped clean through an earlier build check (which only verified that manifest-referenced
 * paths exist) and left all three extensions unable to load. These tests boot the same scripts
 * the browsers run, against minimal fake `chrome`/`browser` globals, and assert the wiring comes
 * up — then shut it down, because boot eagerly opens a reconnect loop.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'extension', 'src');
const SHARED = ['merge-core.js', 'protocol.js', 'sync-client.js'];

function sharedContext(extra = {}) {
  const ctx = {
    console,
    crypto: crypto.webcrypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    WebSocket,
    JSON,
    Promise,
    Date,
    Math,
    ...extra
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  for (const name of SHARED) {
    const file = path.join(SRC, 'shared', name);
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  }
  return ctx;
}

/** A minimal chrome.* surface: just enough for boot.js to wire itself up without throwing. */
function fakeChrome() {
  const listeners = { alarm: [], startup: [], installed: [], message: [] };
  const created = [];
  return {
    created,
    listeners,
    chrome: {
      alarms: {
        create: (name, info) => created.push({ name, info }),
        onAlarm: { addListener: (fn) => listeners.alarm.push(fn) }
      },
      runtime: {
        onStartup: { addListener: (fn) => listeners.startup.push(fn) },
        onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
        onMessage: { addListener: (fn) => listeners.message.push(fn) },
        lastError: null
      }
    }
  };
}

function fakePlatform() {
  const store = new Map();
  return {
    name: 'Fake',
    browser: 'chrome',
    init: async () => {},
    roots: async () => ({ toolbar: '1', other: '2' }),
    listTree: async () => [],
    create: async () => 'x',
    update: async () => {},
    move: async () => {},
    remove: async () => {},
    onChanged: () => {},
    storageGet: async (keys) => {
      const out = {};
      for (const k of keys) if (store.has(k)) out[k] = store.get(k);
      return out;
    },
    storageSet: async (obj) => {
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    }
  };
}

function boot(t) {
  const { chrome, created, listeners } = fakeChrome();
  const ctx = sharedContext({ chrome });
  ctx.__BSPlatform = fakePlatform();
  const file = path.join(SRC, 'shared', 'boot.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });

  // boot.js connects eagerly and keeps retrying; release it or the test process never exits.
  t.after(async () => {
    try {
      await ctx.__BSBoot.shutdown();
    } catch (_) {}
  });

  return { ctx, created, listeners };
}

test('boot.js parses and publishes the __BSBoot API', (t) => {
  const { ctx } = boot(t);
  const api = ctx.__BSBoot;
  assert.ok(api, 'boot.js must define __BSBoot');

  for (const key of ['ensureClient', 'applyBridgeUrl', 'shutdown', 'DEFAULT_URL', 'VERSION']) {
    assert.ok(key in api, `__BSBoot.${key} is missing`);
  }
  assert.match(api.DEFAULT_URL, /^ws:\/\/127\.0\.0\.1:\d+$/, 'default URL must be a loopback websocket');
  assert.match(api.VERSION, /^\d+\.\d+\.\d+$/, 'version must look like semver');
});

test('boot.js registers a keepalive alarm and lifecycle listeners', (t) => {
  const { created, listeners } = boot(t);
  assert.equal(created.length, 1, 'exactly one alarm should be registered at boot');
  assert.equal(created[0].info.periodInMinutes, 0.5, 'MV3 workers get reclaimed, so the wake-up must recur');
  assert.ok(listeners.alarm.length >= 1, 'onAlarm must be wired so the worker reconnects');
  assert.ok(listeners.startup.length >= 1, 'onStartup must be wired');
  assert.ok(listeners.message.length >= 1, 'the popup and options page talk to the worker through onMessage');
});

test('the boot message API answers without a bridge running', async (t) => {
  const { listeners } = boot(t);
  const onMessage = listeners.message[0];
  assert.ok(onMessage, 'onMessage listener must exist');

  const reply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('onMessage never replied')), 3000);
    onMessage({ cmd: 'pad' }, {}, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
  });

  // The bridge is not running in this test, so the honest answer is "not connected"; what
  // matters is that the handler replied instead of hanging or throwing.
  assert.ok(reply && typeof reply === 'object', 'reply must be an object');
  assert.equal(reply.ok, true, 'the keepalive command must answer ok');
});

test('applyBridgeUrl persists the URL so a restart picks it up', async (t) => {
  const { ctx } = boot(t);
  await ctx.__BSBoot.applyBridgeUrl('ws://127.0.0.1:9999');
  const data = await ctx.__BSPlatform.storageGet(['bridgeUrl']);
  assert.equal(data.bridgeUrl, 'ws://127.0.0.1:9999');
});

const CONTRACT = ['name', 'browser', 'init', 'roots', 'listTree', 'create', 'update', 'move', 'remove', 'onChanged', 'storageGet', 'storageSet'];

test('the chromium platform adapter loads and exposes the required contract', () => {
  const noop = () => {};
  const added = () => ({ addListener: noop, removeListener: noop });
  const chrome = {
    bookmarks: {
      getTree: (cb) => cb([]),
      getSubTree: noop,
      get: noop,
      search: noop,
      create: noop,
      update: noop,
      move: noop,
      remove: noop,
      removeTree: noop,
      onCreated: added(),
      onRemoved: added(),
      onChanged: added(),
      onMoved: added(),
      onChildrenReordered: added(),
      onImportBegan: added(),
      onImportEnded: added()
    },
    storage: { local: { get: noop, set: noop }, onChanged: added() },
    runtime: { getManifest: () => ({ version: '1.0.0' }), id: 'test' },
    alarms: { create: noop, onAlarm: added() }
  };
  const ctx = { console, chrome, setTimeout, clearTimeout, setInterval, clearInterval, Promise, JSON, Math, Date };
  ctx.globalThis = ctx;
  vm.createContext(ctx);

  const file = path.join(SRC, 'chromium', 'platform.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });

  const platform = ctx.__BSPlatform;
  assert.ok(platform, 'chromium platform.js must define __BSPlatform');
  for (const key of CONTRACT) assert.ok(key in platform, `chromium platform is missing "${key}"`);
  assert.equal(platform.browser, 'chrome');
});

test('the firefox platform adapter loads and exposes the same contract', () => {
  const noop = () => {};
  const added = () => ({ addListener: noop, removeListener: noop });
  const browser = {
    bookmarks: {
      getTree: async () => ({ id: 'root________', children: [] }),
      getSubTree: async () => ({ id: 'root________', children: [] }),
      get: async () => ({}),
      search: async () => [],
      create: async () => ({}),
      update: async () => {},
      move: async () => {},
      remove: async () => {},
      removeTree: async () => {},
      onCreated: added(),
      onRemoved: added(),
      onChanged: added(),
      onMoved: added(),
      onChildrenReordered: added()
    },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: added() },
    runtime: { getManifest: () => ({ version: '1.0.0' }), id: 'test' }
  };
  const ctx = { console, browser, setTimeout, clearTimeout, setInterval, clearInterval, Promise, JSON, Math, Date };
  ctx.globalThis = ctx;
  vm.createContext(ctx);

  const file = path.join(SRC, 'firefox', 'platform.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });

  const platform = ctx.__BSPlatform;
  assert.ok(platform, 'firefox platform.js must define __BSPlatform');
  for (const key of CONTRACT) assert.ok(key in platform, `firefox platform is missing "${key}"`);
  assert.equal(platform.browser, 'firefox');
});
