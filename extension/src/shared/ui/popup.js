/* popup.js — shared by Chrome, Edge and Firefox builds. */
(function () {
  'use strict';

  var api = (typeof browser !== 'undefined' && browser.runtime) ? browser : chrome;

  var el = {
    dot: document.getElementById('dot'),
    stateText: document.getElementById('stateText'),
    bridgeUrl: document.getElementById('bridgeUrl'),
    nodeCount: document.getElementById('nodeCount'),
    rev: document.getElementById('rev'),
    queued: document.getElementById('queued'),
    peerList: document.getElementById('peerList'),
    note: document.getElementById('note'),
    syncNow: document.getElementById('syncNow'),
    openOptions: document.getElementById('openOptions')
  };

  var STATE_TEXT = {
    idle: '已连接，空闲',
    syncing: '同步中…',
    connecting: '连接本机桥…',
    disconnected: '未连接'
  };

  var BROWSER_LABEL = {
    chrome: 'Chrome',
    edge: 'Edge',
    firefox: 'Firefox'
  };

  function send(msg) {
    return new Promise(function (resolve) {
      try {
        var p = api.runtime.sendMessage(msg);
        if (p && typeof p.then === 'function') {
          p.then(resolve, function (e) { resolve({ error: String(e && e.message || e) }); });
        } else {
          // Chrome callback style (older MV3 builds).
          api.runtime.sendMessage(msg, function (res) {
            if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
            else resolve(res);
          });
        }
      } catch (e) {
        resolve({ error: String(e && e.message || e) });
      }
    });
  }

  function render(status) {
    if (!status || status.error) {
      el.dot.dataset.state = 'disconnected';
      el.stateText.textContent = '后台未响应';
      el.note.textContent = '错误：' + ((status && status.error) || '未知');
      el.note.classList.add('error');
      return;
    }

    el.dot.dataset.state = status.state || 'disconnected';
    el.stateText.textContent = STATE_TEXT[status.state] || status.state || '未知';
    el.nodeCount.textContent = String(status.nodes == null ? '—' : status.nodes);
    el.rev.textContent = String(status.rev == null ? '—' : status.rev);
    el.queued.textContent = String(status.queued == null ? 0 : status.queued);

    var peers = status.peers || [];
    if (!peers.length) {
      el.peerList.innerHTML = '<div class="empty">暂无其他浏览器</div>';
    } else {
      el.peerList.innerHTML = '';
      peers.forEach(function (p) {
        var row = document.createElement('div');
        row.className = 'peer';

        var name = document.createElement('span');
        name.className = 'name';
        name.textContent = p.clientName || p.clientId || '未知';
        name.title = p.clientId || '';

        var badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = BROWSER_LABEL[p.browser] || p.browser || '?';

        row.appendChild(name);
        row.appendChild(badge);
        el.peerList.appendChild(row);
      });
    }

    if (status.state === 'disconnected') {
      el.note.textContent = '未连上本机桥。请在终端运行 npm start，然后点“立即同步”。';
      el.note.classList.add('error');
    } else {
      el.note.textContent = '同步只在本机进行，数据不会离开这台电脑。';
      el.note.classList.remove('error');
    }
  }

  async function refresh() {
    var settings = await send({ cmd: 'get-settings' });
    if (settings && !settings.error) {
      el.bridgeUrl.textContent = settings.bridgeUrl || '—';
      el.bridgeUrl.title = settings.bridgeUrl || '';
    }
    var status = await send({ cmd: 'status' });
    render(status);
  }

  el.syncNow.addEventListener('click', async function () {
    el.syncNow.disabled = true;
    el.stateText.textContent = '同步中…';
    var status = await send({ cmd: 'sync-now' });
    render(status);
    el.syncNow.disabled = false;
  });

  el.openOptions.addEventListener('click', function () {
    if (api.runtime.openOptionsPage) api.runtime.openOptionsPage();
  });

  // Keep the MV3 service worker warm while the popup is open, and poll for status.
  var tick = setInterval(async function () {
    await send({ cmd: 'pad' });
    var status = await send({ cmd: 'status' });
    render(status);
  }, 2000);

  window.addEventListener('unload', function () { clearInterval(tick); });

  refresh();
})();
