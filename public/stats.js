// @ts-check
/* stats.js — the dashboard's Stats tab.
   Reuses user.js's USER object so the self-report poll is identical to the
   existing user page, wired to the dashboard's ids. */

(function () {
  'use strict';

  /** @param {string} id @returns {HTMLElement | null} */
  function $(id) { return document.getElementById(id); }

  /** @param {string} msg */
  function log(msg) {
    var el = $('log');
    if (!el) return;
    var row = document.createElement('div');
    row.textContent = new Date().toLocaleTimeString() + ' — ' + msg;
    el.appendChild(row);
  }

  /** @typedef {{ mount: () => void, refresh: () => void }} UserAPI */
  /** @type {UserAPI | null} */
  var USER = (/** @type {Window & { USER?: UserAPI }} */ (window)).USER || null;

  // Mount when this tab is shown; user.js keeps its own 5 s interval.
  // mount() is called once — the polling interval lives in user.js's closure.
  var statsMounted = false;
  var dashWin = /** @type {Window & typeof globalThis & { registerDashEnter?: (tabId: string, fn: () => void) => void }} */ (window);
  if (dashWin.registerDashEnter) {
    dashWin.registerDashEnter('tab-stats', function () {
      if (statsMounted) return;
      statsMounted = true;
      if (!USER) {
        log('user.js was not loaded — the Stats tab cannot read /status/self. Add <script src="user.js"> above dashboard.js.');
        return;
      }
      try { USER.mount(); } catch (e) {
        log('user.js mount failed: ' + (e instanceof Error ? e.message : String(e)));
      }
      log('Stats tab mounted user.js — reports /status/self every 5 s, nothing it cannot read.');
    });
  }

  // Also mount on first load if this tab was already active.
  try {
    if (localStorage.getItem('glm2api.dash.tab') === 'tab-stats' && !statsMounted && USER) USER.mount();
  } catch { /* private mode */ }
})();
