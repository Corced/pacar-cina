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

  // The "Start here" card shows the steps this role may take — the routes
  // enforce the same split; this is only the signpost. A hidden step is
  // convenience, not a gate.
  /** @param {string} role */
  function applyStartHere(role) {
    var el = $('sh-role');
    if (el) el.textContent = role || 'not signed in';
    var nodes = document.querySelectorAll('[data-for]');
    for (var i = 0; i < nodes.length; i++) {
      var n = /** @type {HTMLElement} */ (nodes[i]);
      var roles = (n.getAttribute('data-for') || '').split(/\s+/);
      var ok = roles.indexOf(role) !== -1
        || (roles.indexOf('signed-in') !== -1 && Boolean(role));
      n.hidden = !ok;
    }
  }

  /** @param {string} tabId */
  function goto(tabId) {
    pick(tabId);
    rememberTab(tabId);
  }

  // Poll /session every 5s for panels that want a live hub indicator.
  function startSessionWatch() {
    function check() {
      fetch(HUB + '/session', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
        .then(function (r) {
          var ct = r.headers.get('content-type') || '';
          if (ct.indexOf('json') === -1) return;
          return r.json();
        })
        .then(function (d) {
          if (!d || typeof d !== 'object') return;
          var role = d.role || '';
          applyStartHere(role);
          var pill = $('dash-role-pill');
          if (pill) {
            pill.textContent = role ? ('signed in as ' + role) : 'signed in';
            pill.className = 'pill' + (role ? ' info' : '');
          }
        })
        .catch(function () {
          var pill = $('dash-role-pill');
          if (pill) { pill.textContent = 'no hub'; pill.className = 'pill warn'; }
        });
    }
    check();
    setInterval(check, TAB_INTERVAL_MS);
  }

  /* ---- start ---- */

  wireTabs();
  wirePersistentTabs();
  // In-page shortcut buttons on the "Start here" card.
  var gotos = document.querySelectorAll('[data-goto]');
  for (var g = 0; g < gotos.length; g++) {
    var gb = /** @type {HTMLElement} */ (gotos[g]);
    (function (el) {
      el.addEventListener('click', function () { goto(el.getAttribute('data-goto') || 'tab-overview'); });
    })(gb);
  }
  restoreTab();
  staticNote();
  startSessionWatch();
  log('dashboard shell ready — 8 tabs, one shell, one nav slot filled by the hub.');
})();
