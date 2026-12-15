/**
 * boot.js — wires the sync engine to a platform adapter and keeps it alive.
 *
 * Classic script. Loaded last (after merge-core.js, protocol.js, sync-client.js,
 * and the platform adapter) in both the MV3 service worker and the MV2 background page.
 *
 * In MV3 the service worker is torn down when idle, which would kill the WebSocket.
 * A chrome.alarms tick every 30s plus an open port from the popup keeps it resident.
 * In MV2 the background page simply lives forever, so the alarm is harmless there.
 */
(function (global) {
  'use strict';

  var DEFAULT_URL = 'ws://127.0.0.1:8787';
  var VERSION = '1.0.0';
  var ALARM = 'bookmark-sync-keepalive';

  var client = null;
  var starting = null;

  /** Persisted, never-changing id for this browser profile. */
  async function getClientId() {
    var data = await global.__BSPlatform.storageGet(['clientId']);
    if (data && typeof data.clientId === 'string' && data.clientId) return data.clientId;
    var id = global.__BS.newId();
    await global.__BSPlatform.storageSet({ clientId: id });
    return id;
  }

  async function getBridgeUrl() {
    var data = await global.__BSPlatform.storageGet(['bridgeUrl']);
    var url = data && data.bridgeUrl;
    return typeof url === 'string' && url ? url : DEFAULT_URL;
  }

  async function ensureClient() {
    if (client) return client;
    if (starting) return starting;

    starting = (async function () {
      var bsp = global.__BSP;
      var SyncClient = global.__BSSyncClient;
      if (!bsp || !SyncClient) throw new Error('shared scripts not loaded');

      var c = new SyncClient(global.__BSPlatform, {
        version: VERSION,
        getClientId: getClientId,
        url: function () { return global.__bridgeUrlCache || DEFAULT_URL; }
      });
      global.__bridgeUrlCache = await getBridgeUrl();
      await c.start();
      client = c;
      return c;
    })();

    try {
      return await starting;
    } finally {
      starting = null;
    }
  }

  /** Re-read the bridge URL and restart the connection if it changed. */
  async function applyBridgeUrl(newUrl) {
    var prev = global.__bridgeUrlCache;
    global.__bridgeUrlCache = newUrl;
    await global.__BSPlatform.storageSet({ bridgeUrl: newUrl });
    if (prev === newUrl) return;
    if (!client) return;
    client.stop();
    client = null;
    await ensureClient();
  }

  function keepAlive() {
    try {
      if (global.chrome && chrome.alarms) {
        chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
      }
    } catch (_) {}
  }

  function wireChrome() {
    if (global.chrome && chrome.alarms && chrome.alarms.onAlarm) {
      chrome.alarms.onAlarm.addListener(function () {
        // Touch the client so the worker stays warm and reconnects if needed.
        ensureClient().catch(function () {});
      });
    }
    if (global.chrome && chrome.runtime && chrome.runtime.onStartup) {
      chrome.runtime.onStartup.addListener(function () { ensureClient().catch(function () {}); });
    }
    if (global.chrome && chrome.runtime && chrome.runtime.onInstalled) {
      chrome.runtime.onInstalled.addListener(function () { ensureClient().catch(function () {}); });
    }
  }

  function wireFirefox() {
    if (global.browser && browser.runtime && browser.runtime.onStartup) {
      browser.runtime.onStartup.addListener(function () { ensureClient().catch(function () {}); });
    }
  }

  /** Message API used by the popup and options page. */
  function wireMessaging() {
    var handler = function (msg, _sender, sendResponse) {
      (async function () {
        switch (msg && msg.cmd) {
          case 'status': {
            var c = await ensureClient();
            return c.status();
          }
          case 'sync-now': {
            var c2 = await ensureClient();
            await c2.manualSync();
            return c2.status();
          }
          case 'set-bridge-url': {
            await applyBridgeUrl(msg.url || DEFAULT_URL);
            var c3 = await ensureClient();
            return { ok: true, status: c3.status() };
          }
          case 'get-settings': {
            return {
              bridgeUrl: await getBridgeUrl(),
              clientId: await getClientId(),
              version: VERSION,
              browser: global.__BSPlatform.browser
            };
          }
          case 'pad': {
            // Deliberately empty: an MV3 worker dies after 30s without a message,
            // so the popup pings this on a timer while it is open.
            return { ok: true };
          }
          default:
            return { error: 'unknown command' };
        }
      })().then(function (result) {
        try { sendResponse(result); } catch (_) {}
      }, function (err) {
        try { sendResponse({ error: String(err && err.message || err) }); } catch (_) {}
      });
      return true; // keep the channel open for the async reply
    };

    if (global.chrome && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(handler);
    }
    if (global.browser && browser.runtime && browser.runtime.onMessage) {
      browser.runtime.onMessage.addListener(handler);
    }
  }

  keepAlive();
  wireChrome();
  wireFirefox();
  wireMessaging();

  // Boot eagerly so a fresh install syncs without waiting for the popup.
  ensureClient().catch(function (e) {
    global.__BS_log && global.__BS_log('boot failed', e && e.message ? e.message : e);
  });

  /**
   * Tear the client down and cancel its reconnect timers.
   *
   * Browsers never call this — an extension worker lives until the browser unloads it — but a
   * test that boots this script must be able to release the reconnect timer, otherwise the
   * process never exits. Awaits any in-flight boot first: the eager `ensureClient()` above is
   * asynchronous, so shutting down too early would otherwise leave its client behind with a
   * live timer.
   */
  async function shutdown() {
    if (starting) {
      try { await starting; } catch (_) {}
    }
    if (client) {
      try { client.stop(); } catch (_) {}
      client = null;
    }
    starting = null;
  }

  global.__BSBoot = {
    ensureClient: ensureClient,
    applyBridgeUrl: applyBridgeUrl,
    shutdown: shutdown,
    DEFAULT_URL: DEFAULT_URL,
    VERSION: VERSION
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
