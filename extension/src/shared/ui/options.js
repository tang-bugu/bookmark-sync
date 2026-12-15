/* options.js — shared by Chrome, Edge and Firefox builds. */
(function () {
  'use strict';

  var api = (typeof browser !== 'undefined' && browser.runtime) ? browser : chrome;

  var BROWSER_LABEL = {
    chrome: 'Chrome',
    edge: 'Edge',
    firefox: 'Firefox'
  };

  var el = {
    url: document.getElementById('bridgeUrl'),
    save: document.getElementById('save'),
    saveStatus: document.getElementById('saveStatus'),
    clientName: document.getElementById('clientName'),
    browserName: document.getElementById('browserName'),
    clientId: document.getElementById('clientId')
  };

  function send(msg) {
    return new Promise(function (resolve) {
      try {
        var p = api.runtime.sendMessage(msg);
        if (p && typeof p.then === 'function') {
          p.then(resolve, function (e) { resolve({ error: String((e && e.message) || e) }); });
        } else {
          api.runtime.sendMessage(msg, function (res) {
            if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
            else resolve(res);
          });
        }
      } catch (e) {
        resolve({ error: String((e && e.message) || e) });
      }
    });
  }

  function setStatus(text, kind) {
    el.saveStatus.textContent = text;
    el.saveStatus.className = 'status' + (kind ? ' ' + kind : '');
  }

  /** Accept ws://host:port, or a bare host:port, and normalise the shape. */
  function normalizeUrl(raw) {
    var v = String(raw || '').trim();
    if (!v) return null;
    if (!/^wss?:\/\//i.test(v)) {
      // Tolerate "127.0.0.1:8787" and "localhost:8787".
      if (/^[a-z0-9.\-]+:\d+$/i.test(v)) v = 'ws://' + v;
      else return null;
    }
    try {
      var u = new URL(v);
      if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null;
      if (!u.port) return null;
      if (u.pathname !== '/' || u.search || u.hash) return null;
      return 'ws://' + u.host;
    } catch (_) {
      return null;
    }
  }

  async function load() {
    var settings = await send({ cmd: 'get-settings' });
    if (!settings || settings.error) {
      setStatus('无法读取设置：' + ((settings && settings.error) || '后台未响应'), 'bad');
      return;
    }
    el.url.value = settings.bridgeUrl || 'ws://127.0.0.1:8787';
    el.clientId.textContent = settings.clientId || '—';
    el.browserName.textContent = BROWSER_LABEL[settings.browser] || settings.browser || '—';
    // A stable, human-readable name beats a raw hex id in the popup peer list.
    var short = (settings.clientId || '').slice(0, 6);
    el.clientName.textContent = (BROWSER_LABEL[settings.browser] || '浏览器') + ' ' + (short || '');
  }

  el.save.addEventListener('click', async function () {
    var url = normalizeUrl(el.url.value);
    if (!url) {
      setStatus('地址无效。格式应为 ws://127.0.0.1:8787', 'bad');
      return;
    }
    el.save.disabled = true;
    setStatus('正在重连…');
    var res = await send({ cmd: 'set-bridge-url', url: url });
    el.save.disabled = false;
    if (!res || res.error) {
      setStatus('保存失败：' + ((res && res.error) || '后台未响应'), 'bad');
      return;
    }
    el.url.value = url;
    var st = res.status || {};
    if (st.state === 'idle' || st.state === 'syncing') {
      setStatus('已连接 ' + url, 'ok');
    } else {
      setStatus('已保存，但暂时连不上 ' + url + '。确认本机桥已启动（npm start）。', 'bad');
    }
  });

  el.url.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') el.save.click();
  });

  load();
})();
