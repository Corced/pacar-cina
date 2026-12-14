// @ts-check
/* dashboard.js — one shared shell for the 8-tab dashboard.
   dashboard.html loads this once; each tab panel is hidden until its button
   is picked. Logging, hub probing and the upstream-key form are shared, so
   the same honest-degrade behaviour as the existing pages is reused. */

(function () {
  'use strict';

  /** @param {string} id @returns {HTMLElement | null} */
  function $(id) { return document.getElementById(id); }

  /** @param {string} id @returns {HTMLButtonElement | null} */
  function btn(id) { return /** @type {HTMLButtonElement | null} */ ($(id)); }

  /** @param {string} id @returns {HTMLInputElement | null} */
  function input(id) { return /** @type {HTMLInputElement | null} */ ($(id)); }

  /** @param {string} id @returns {HTMLSelectElement | null} */
  function select(id) { return /** @type {HTMLSelectElement | null} */ ($(id)); }

  /** window plus the tab-enter registry this shell owns. */
  /** @typedef {Window & typeof globalThis & {
   *   registerDashEnter?: (tabId: string, fn: () => void) => void
   * }} DashWindow */
  var win = /** @type {DashWindow} */ (window);
  var HUB = location.origin;
  var TAB_INTERVAL_MS = 5000;

  /** Last active tab id, so a refresh keeps showing the same tab. */
  var lastTab = 'tab-overview';

  /** Shared log, same shape as the existing pages. */
  /** @type {string[]} */
  var LINES = [];
  /** @param {string} text */
  function log(text) {
    LINES.unshift(new Date().toLocaleTimeString() + ' — ' + text);
    if (LINES.length > 40) LINES.pop();
    var el = $('log');
    if (!el) return;
    el.innerHTML = LINES.map(function (l) { return '<div>' + l + '</div>'; }).join('');
  }

  /** Hub present check, same honest probe as the existing pages. */
  /** @returns {Promise<'hub' | 'static'>} */
  function hubMode() {
    return fetch(HUB + '/session', { headers: { accept: 'application/json' } })
      .then(function (r) {
        var ct = r.headers.get('content-type') || '';
        if (ct.indexOf('json') === -1) return 'static';
        return r.json().then(function (d) { return (d && d.role) ? 'hub' : 'static'; });
      })
      .catch(function () { return 'static'; });
  }

  /* ---- tab switching ---- */

  var enterHooks = Object.create(null);   // tabId -> [fn, ...]

  /** @param {string} tabId @param {() => void} fn */
  function registerDashEnter(tabId, fn) {
    var hooks = enterHooks[tabId];
    if (!hooks) { hooks = []; enterHooks[tabId] = hooks; }
    hooks.push(fn);
  }

  // Expose for tab scripts that load after this shell.
  win.registerDashEnter = registerDashEnter;

  /** @param {string} tabId */
  function pick(tabId) {
    lastTab = tabId;
    var btns = document.querySelectorAll('.tab-btn');
    for (var i = 0; i < btns.length; i++) {
      var b = /** @type {HTMLButtonElement} */ (btns[i]);
      b.classList.toggle('active', b.dataset.tab === tabId);
    }
    var panels = document.querySelectorAll('.tab-panel');
    for (var j = 0; j < panels.length; j++) {
      var p = /** @type {HTMLElement} */ (panels[j]);
      p.classList.toggle('active', p.dataset.tab === tabId);
    }
    var hooks = enterHooks[tabId];
    if (hooks) {
      for (var k = 0; k < hooks.length; k++) hooks[k]();
    }
  }

  // Wire the tab bar buttons.
  function wireTabs() {
    var bars = document.querySelectorAll('.tab-bar');
    for (var i = 0; i < bars.length; i++) {
      var bar = bars[i];
      var buttons = bar.querySelectorAll('.tab-btn');
      for (var j = 0; j < buttons.length; j++) {
        var b = /** @type {HTMLButtonElement} */ (buttons[j]);
        (function (btn) {
          btn.addEventListener('click', function () { pick(btn.dataset.tab || ''); });
        })(b);
      }
    }
  }

  // Restore the last tab on load, falling back to overview. The saved value is
  // a panel id (`tab-settings`), which is what pick() takes; the check is that
  // such a panel exists, not that another element is named after it.
  function restoreTab() {
    try {
      var saved = localStorage.getItem('glm2api.dash.tab');
      if (saved && document.querySelector('.tab-panel[data-tab="' + saved + '"]')) pick(saved);
    } catch { /* private mode: safe */ }
  }

  // Persist the last tab so a reload stays on the same tab.
  /** @param {string} tabId */
  function rememberTab(tabId) {
    try { localStorage.setItem('glm2api.dash.tab', tabId); } catch { /* private mode: fine */ }
  }

  // Clicking a tab button now also persists it.
  function wirePersistentTabs() {
    var btns = document.querySelectorAll('.tab-btn');
    for (var i = 0; i < btns.length; i++) {
      var b = /** @type {HTMLButtonElement} */ (btns[i]);
      (function (btn) {
        // The click handler set above already calls pick(); we piggyback here.
        btn.addEventListener('click', function () { rememberTab(btn.dataset.tab || ''); });
      })(b);
    }
  }

  /* ---- hub-aware panels ---- */

  /** Show a yellow note when this origin is serving the static dashboard with no hub. */
  function staticNote() {
    var el = $('no-hub-note');
    if (!el) return;
    var note = el;
    hubMode().then(function (mode) {
      if (mode === 'static') {
        note.hidden = false;
        log('No hub on this origin — dashboard is a static shell. Sign in does not work here.');
      } else {
        note.hidden = true;
        log('Hub answers on this origin — signed-in features may work.');
      }
    });
  }

  // Poll /session every 5s for panels that want a live hub indicator.
  function startSessionWatch() {
    setInterval(function () {
      fetch(HUB + '/session', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
        .then(function (r) {
          var ct = r.headers.get('content-type') || '';
          if (ct.indexOf('json') === -1) return;
          return r.json();
        })
        .then(function (d) {
          if (!d || typeof d !== 'object') return;
          var pill = $('dash-role-pill');
          if (pill) {
            var role = d.role || '';
            pill.textContent = role ? ('signed in as ' + role) : 'signed in';
            pill.className = 'pill' + (role ? ' info' : '');
          }
        })
        .catch(function () {
          var pill = $('dash-role-pill');
          if (pill) { pill.textContent = 'no hub'; pill.className = 'pill warn'; }
        });
    }, TAB_INTERVAL_MS);
  }

  /* ---- upstream key form (shared, same honest behaviour as partner / admin) ---- */

  /** @param {string[]} lines @param {string} kind */
  function upSay(lines, kind) {
    var box = $('uk-say');
    if (!box) return;
    box.textContent = '';
    var color = kind === 'bad' ? 'var(--bad)' : kind === 'ok' ? 'var(--ok)' : 'var(--mut)';
    for (var i = 0; i < lines.length; i++) {
      var row = document.createElement('div');
      row.textContent = lines[i];
      row.style.color = color;
      box.appendChild(row);
    }
  }

  /** @param {string} h @returns {HTMLElement} */
  function healthTag(h) {
    var el = document.createElement('span');
    el.className = 'tag' + (h === 'ok' ? ' ok'
      : h === 'dead' || h === 'refused' ? ' bad'
        : h === 'unverified' ? ' info' : '');
    el.textContent = h || '—';
    if (h === 'unverified') el.title = 'not yet proven: nothing has checked this token';
    return el;
  }

  /** @param {number} status @param {any} d @returns {string} */
  function keysReason(status, d) {
    var e = d && d.error;
    var why = typeof e === 'string' ? e : (e && (e.message || e.type)) || '';
    if (status === 409) {
      return why + (d && d.id ? ' (id ' + d.id + ', health ' + d.health + ')' : '');
    }
    return why || ('HTTP ' + status);
  }

  /** @param {any[]} rows */
  function fillKeys(rows) {
    var body = $('uk-body');
    if (!body) return;
    body.textContent = '';
    if (!rows || !rows.length) {
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 5;
      td.style.color = 'var(--mut)';
      td.textContent = 'nothing of yours is held';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    for (var i = 0; i < rows.length; i++) {
      var k = rows[i];
      var tr = document.createElement('tr');
      var idCell = document.createElement('td');
      idCell.className = 'mono';
      idCell.textContent = k.id;
      tr.appendChild(idCell);
      var srcCell = document.createElement('td');
      srcCell.textContent = k.source;
      tr.appendChild(srcCell);
      var healthCell = document.createElement('td');
      healthCell.appendChild(healthTag(k.health));
      tr.appendChild(healthCell);
      var usesCell = document.createElement('td');
      usesCell.textContent = String(k.uses == null ? '—' : k.uses);
      tr.appendChild(usesCell);
      var actsCell = document.createElement('td');
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn';
      b.textContent = 'Revoke';
      (function (id) {
        b.addEventListener('click', function () { revokeKey(id); });
      })(k.id);
      actsCell.appendChild(b);
      tr.appendChild(actsCell);
      body.appendChild(tr);
    }
  }

  /** Refreshes the caller's own upstream keys from /status/self. */
  function refreshKeys() {
    fetch(HUB + '/status/self', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !Array.isArray(d.myKeys)) return;
        fillKeys(d.myKeys);
      })
      .catch(function () { /* no hub: leave the placeholder */ });
  }

  /** @param {string} id */
  function revokeKey(id) {
    if (!window.confirm('Revoke upstream token ' + id + '? Any chat call spending it stops at once.')) return;
    fetch(HUB + '/upstream/keys/revoke', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: id }),
    })
      .then(function (r) { return r.json().then(function (d) { return { status: r.status, d: d }; }); })
      .then(function (o) {
        if (o.status !== 200) {
          upSay(['revoke refused: ' + keysReason(o.status, o.d)], 'bad');
          log('Upstream token ' + id + ' was not revoked (HTTP ' + o.status + ').');
          return;
        }
        upSay(['revoked ' + id + ' — the hub dropped it from memory'], 'ok');
        log('Revoked upstream token ' + id + '.');
        refreshKeys();
      })
      .catch(function () { upSay(['No hub answered — nothing was revoked.'], 'bad'); });
  }

  /** Contributes a bearer token for the chosen upstream source. */
  function contributeKey() {
    var sel = /** @type {HTMLSelectElement | null} */ (select('uk-source'));
    var box = /** @type {HTMLInputElement | null} */ (input('uk-key'));
    var key = box ? box.value.trim() : '';
    if (!key) { upSay(['nothing to send — paste a token first'], 'bad'); return; }
    fetch(HUB + '/upstream/keys', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: sel ? sel.value : 'z.ai', key: key }),
    })
      .then(function (r) { return r.json().then(function (d) { return { status: r.status, d: d }; }); })
      .then(function (o) {
        var d = o.d || {};
        if (o.status === 200 && d && d.ok) {
          if (box) box.value = ''; // a token never stays on screen
          upSay(['held as ' + d.id + ' for ' + d.source + ' — health: ' + d.health].concat(checksOf(d)), '');
          log('Contributed an upstream token for ' + d.source + ': held as ' + d.id + ', health ' + d.health + '.');
          refreshKeys();
          return;
        }
        upSay([keysReason(o.status, d)].concat(checksOf(d)), 'bad');
        log('The hub refused an upstream token: ' + keysReason(o.status, d) + ' (nothing was stored).');
      })
      .catch(function () {
        upSay(['No hub on this origin — nothing was sent, and the token was not read anywhere.'], 'bad');
        log('No hub listening: the upstream token was not sent anywhere.');
        if (box) box.value = '';
      });
  }

  /** @param {any} d @returns {string[]} */
  function checksOf(d) {
    if (!d || !Array.isArray(d.checks)) return [];
    var out = [];
    for (var i = 0; i < d.checks.length; i++) {
      var x = d.checks[i];
      if (typeof x === 'string') out.push(x);
    }
    return out;
  }

  function wireUpstreamForm() {
    var form = $('uk-form');
    if (!form) return;
    form.addEventListener('submit', function (e) { e.preventDefault(); contributeKey(); });
    refreshKeys();
  }

  /* ---- start ---- */

  wireTabs();
  wirePersistentTabs();
  restoreTab();
  staticNote();
  startSessionWatch();
  wireUpstreamForm();
  log('dashboard shell ready — 8 tabs, one shell, one nav slot filled by the hub.');
})();
