// @ts-check
/* models.js — the dashboard's Models tab.
   Reuses chat.js's CHAT object so the conversation logic is identical to the
   existing chat page, wired to the dashboard's ids instead of the chat page's.
   The dashboard loads chat.js first, then this tab mounts CHAT into the panel
   that is currently shown. */

(function () {
  'use strict';

  /** @param {string} id @returns {HTMLElement | null} */
  function $(id) { return document.getElementById(id); }

  /** @param {string} id @returns {HTMLButtonElement | null} */
  function button(id) { return /** @type {HTMLButtonElement | null} */ ($(id)); }

  /** @param {string} id @returns {HTMLInputElement | null} */
  function input(id) { return /** @type {HTMLInputElement | null} */ ($(id)); }

  /** @param {string} id @returns {HTMLSelectElement | null} */
  function select(id) { return /** @type {HTMLSelectElement | null} */ ($(id)); }

  /** @param {string} msg */
  function log(msg) {
    var el = $('log');
    if (!el) return;
    var row = document.createElement('div');
    row.textContent = new Date().toLocaleTimeString() + ' — ' + msg;
    el.appendChild(row);
  }

  /** @typedef {{ mount: () => void }} ChatAPI */
  /** @type {ChatAPI | null} */
  var CHAT = (/** @type {Window & { CHAT?: ChatAPI }} */ (window)).CHAT || null;

  // The dashboard shell calls registerDashEnter('tab-models', fn) when this
  // tab is entered; chat.js mounts CHAT into the panel that is currently shown.
  // chat.js exposes win.CHAT = { mount, ... }.
  // mount() is called once — the conversation state (chatId, history, busy)
  // lives in chat.js's closure and persists across tab switches.
  var modelsMounted = false;
  var dashWin = /** @type {Window & typeof globalThis & { registerDashEnter?: (tabId: string, fn: () => void) => void }} */ (window);
  if (dashWin.registerDashEnter) {
    dashWin.registerDashEnter('tab-models', function () {
      if (modelsMounted) return;
      modelsMounted = true;
      if (!CHAT) {
        log('chat.js was not loaded — the Models tab cannot send. Add <script src="chat.js"> above dashboard.js.');
        return;
      }
      try { CHAT.mount(); } catch (e) {
        log('chat.js mount failed: ' + (e instanceof Error ? e.message : String(e)));
      }
      log('Models tab mounted chat.js — one turn at a time, hub keeps the conversation.');
    });
  }

  // Also mount on first load if this tab was already active.
  try {
    if (localStorage.getItem('glm2api.dash.tab') === 'tab-models' && !modelsMounted && CHAT) CHAT.mount();
  } catch { /* private mode */ }
})();
