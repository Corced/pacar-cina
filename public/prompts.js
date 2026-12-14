// @ts-check
/* prompts.js — the dashboard's Prompts tab.
   Prompt templates live in this browser's localStorage only. Saving does not
   touch the hub; clicking "Use" copies the model id and prompt back to the
   Models tab's composer. That is the honest state until the hub has a place
   for them. */

(function () {
  'use strict';

  /** window plus the shell's tab-enter registry. */
  /** @typedef {Window & typeof globalThis & {
   *   registerDashEnter?: (tabId: string, fn: () => void) => void
   * }} PromptsWindow */

  /** @type {PromptsWindow} */
  var win = /** @type {PromptsWindow} */ (window);

  /** @param {string} id @returns {HTMLElement | null} */
  function $(id) { return document.getElementById(id); }

  /** @param {string} id @returns {HTMLInputElement | null} */
  function input(id) { return /** @type {HTMLInputElement | null} */ ($(id)); }

  /** @param {string} id @returns {HTMLElement | null} */
  function el(id) { return $(id); }

  /** @param {string} msg */
  function log(msg) {
    var el = $('log');
    if (!el) return;
    var row = document.createElement('div');
    row.textContent = new Date().toLocaleTimeString() + ' — ' + msg;
    el.appendChild(row);
  }

  /** @typedef {{ name: string, model: string, prompt: string }} Prompt */

  var LS = 'glm2api.dash.prompts';
  /** @type {Prompt[]} */
  var prompts = [];

  function load() {
    try {
      var raw = localStorage.getItem(LS);
      if (raw) prompts = JSON.parse(raw);
    } catch { prompts = []; }
    if (!Array.isArray(prompts)) prompts = [];
  }

  function save() {
    try { localStorage.setItem(LS, JSON.stringify(prompts)); } catch { /* private mode */ }
  }

  function render() {
    var body = $('pr-body');
    if (!body) return;
    body.textContent = '';
    if (!prompts.length) {
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 4;
      td.style.color = 'var(--mut)';
      td.textContent = 'no saved prompts yet';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    for (var i = 0; i < prompts.length; i++) {
      var p = prompts[i];
      if (!p) continue;
      var tr = document.createElement('tr');
      var nameTd = document.createElement('td');
      nameTd.style.fontWeight = '600';
      nameTd.textContent = p.name;
      tr.appendChild(nameTd);

      var modelTd = document.createElement('td');
      modelTd.className = 'mono';
      modelTd.textContent = p.model || '—';
      tr.appendChild(modelTd);

      var promptTd = document.createElement('td');
      promptTd.style.maxWidth = '280px';
      promptTd.style.overflow = 'hidden';
      promptTd.style.textOverflow = 'ellipsis';
      promptTd.style.whiteSpace = 'nowrap';
      promptTd.textContent = p.prompt || '—';
      tr.appendChild(promptTd);

      var acts = document.createElement('td');
      var useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = 'btn';
      useBtn.textContent = 'Use';
      (function (idx) {
        useBtn.addEventListener('click', function () { usePrompt(idx); });
      })(i);
      acts.appendChild(useBtn);

      var delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn';
      delBtn.textContent = 'Del';
      (function (idx) {
        delBtn.addEventListener('click', function () { deletePrompt(idx); });
      })(i);
      acts.appendChild(delBtn);

      tr.appendChild(acts);
      body.appendChild(tr);
    }
  }

  /** @param {number} idx */
  function usePrompt(idx) {
    var p = prompts[idx];
    if (!p) return;
    var modelEl = input('model');
    var modelFree = input('modelfree');
    if (modelFree && !modelFree.hidden) {
      modelFree.value = p.model || '';
    } else if (modelEl) {
      modelEl.value = p.model || '';
    }
    var msg = input('msg');
    if (msg) msg.value = p.prompt || '';
    log('Copied "' + p.name + '" to the Models tab — send it from there.');
  }

  /** @param {number} idx */
  function deletePrompt(idx) {
    var p = prompts[idx];
    if (!p) return;
    if (!window.confirm('Delete "' + p.name + '"? This only removes it from this browser.')) return;
    prompts.splice(idx, 1);
    save();
    render();
    log('Deleted "' + p.name + '".');
  }

  function savePrompt() {
    var nameEl = input('pr-name');
    var modelEl = input('pr-model');
    var promptEl = input('pr-prompt');
    var name = nameEl ? nameEl.value.trim() : '';
    var model = modelEl ? modelEl.value.trim() : '';
    var prompt = promptEl ? promptEl.value : '';
    if (!name) { log('A prompt needs a name.'); return; }
    prompts.push({ name: name, model: model, prompt: prompt });
    save();
    render();
    // clear the form
    if (nameEl) nameEl.value = '';
    if (modelEl) modelEl.value = '';
    if (promptEl) promptEl.value = '';
    log('Saved prompt "' + name + '" — stored in this browser only.');
  }

  function clearForm() {
    var nameEl = input('pr-name');
    var modelEl = input('pr-model');
    var promptEl = input('pr-prompt');
    if (nameEl) nameEl.value = '';
    if (modelEl) modelEl.value = '';
    if (promptEl) promptEl.value = '';
  }

  if (win.registerDashEnter) {
    win.registerDashEnter('tab-prompts', function () {
      load();
      render();

      var form = $('pr-form');
      if (form) form.addEventListener('submit', function (e) { e.preventDefault(); savePrompt(); });
      var clr = $('pr-clear');
      if (clr) clr.addEventListener('click', clearForm);
    });
  }

  log('Prompts tab ready — templates live in this browser\'s localStorage only.');
})();
