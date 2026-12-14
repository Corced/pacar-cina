// @ts-check
/* overview.js — the dashboard's Overview tab.
   This tab is a static landing page with one honest log line, so there is
   nothing to poll or send. The shell logs "ready"; this tab adds a second
   line so the activity area looks alive on load. */

(function () {
  'use strict';

  /** @param {string} id @returns {HTMLElement | null} */
  function $(id) { return document.getElementById(id); }

  /** @param {string} text */
  function log(text) {
    var el = $('log');
    if (!el) return;
    var row = document.createElement('div');
    row.textContent = new Date().toLocaleTimeString() + ' — ' + text;
    el.appendChild(row);
  }

  // The shell already said "dashboard shell ready". This tab adds a friendly
  // second line and arms the background-mode hint the Accounts/Stats/debug tabs
  // also carry, since they all share the same warning text.
  log('Overview tab ready — the shell holds 8 tabs; this is the landing page.');

  var dashWin = /** @type {Window & typeof globalThis & { registerDashEnter?: (tabId: string, fn: () => void) => void }} */ (window);
  if (dashWin.registerDashEnter) dashWin.registerDashEnter('tab-overview', function () {
    log('Overview tab entered.');
  });
})();
