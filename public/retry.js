// @ts-check
/* retry.js — the dashboard's Retry rules tab.
   This tab is explanatory only. It mirrors the rules the hub already applies
   to donations and upstream-key contributions, written out so an operator and
   a partner can read the same flow from one place. No poll, no send. */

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

  log('Retry rules tab ready — this tab explains the rules, not configures them.');
})();
