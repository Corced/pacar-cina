// @ts-check
/* settings.js — the dashboard's Settings tab: the operator panel.
   5 s /status polling, admin sign-in first then superadmin, feature toggles
   that post when a hub is here and flip locally when it is not, people CRUD,
   upstream-key revoke, and the drop-partners control. */

(function () {
  'use strict';

  /** GET /status as this panel reads it. */
  /** @typedef {{
   *   mode?: string, port?: number | string,
   *   deploy?: { apiBase?: string, wsBase?: string, source?: string, note?: string },
   *   tokenCount?: number, userName?: string, feVersion?: string,
   *   activeSessions?: number, expiredSessions?: number, authMode?: string, wsAuth?: string,
   *   minter?: { online?: number, served?: number, inflight?: number, egressIps?: string,
   *     jobTimeoutMs?: number, spread?: string },
   *   pool?: { available: number, target: number, lowwater: number, low?: boolean,
   *     waiters?: number, waitMs?: number, consumed?: number, expired?: number, ttlMs?: number,
   *     donatedTokens?: number, donatedSessions?: number },
   *   people?: { count?: number, storage?: string | { file: string | null,
   *     db: string | null, keys?: string, note?: string }, list?: Person[] },
   *   upstream?: { configured?: boolean },
   *   chat?: { requests?: number, ok?: number, failed?: number, lastModel?: string,
   *     lastStatus?: number, poolSpent?: number, throttled?: number },
   *   chatLimit?: { inFlight: number, concurrency: number },
   *   egress?: { mode?: string, routes?: number, dead?: number, removed?: number,
 *     lastError?: string | null, note?: string, candidates?: EgressCandidate[] },
   *   donationLimit?: { verifying: number, concurrency: number, throttled?: number },
   *   chatLedger?: { recent?: { id: string, who?: string, turns?: number }[] },
   *   captcha?: {
   *     checked?: number, valid?: number, invalid?: number,
   *     mode?: string, pin?: string | null, active?: string | null, chain?: string[],
   *     noLiveSource?: boolean, poolUnverified?: number,
   *     poolVerifiedValid?: number, poolVerifiedInvalid?: number,
   *     sources?: CaptchaSource[]
   *   },
   *   upstreamKeys?: UpKeyStats,
   *   upstreamAccounts?: { rows?: AccountsRow[] },
   *   features?: { [k: string]: boolean },
   *   models?: string[],
   *   partners?: Partner[]
   * }} Status */

  /** @typedef {{ name: string, role: string, source?: string, pinned?: string, uses?: number, donations?: number }} Person */
  /** @typedef {{ id: string, label: string, upstream?: string, family?: string, scene?: string | null,
   *   state: string, why?: string | null, mints?: number, checked?: number, valid?: number,
   *   invalid?: number, unverified?: number, lastStatus?: string | null, lastAt?: number | null,
   *   evidence?: string }} CaptchaSource */
  /** @typedef {{ id: string, source: string, addedBy?: string, at?: number, uses?: number, lastUsed?: number | null, health: string, jwt?: boolean }} UpKey */
  /** @typedef {{ id: string, state: string, health: string, outcomes?: number, window?: number,
   *   deadForMs?: number, removedAt?: number | null, why?: string | null }} EgressCandidate */
  /** @typedef {{ total?: number, bySource?: { [k: string]: number }, healthy?: number, dead?: number, unverified?: number, refused?: number, uses?: number, envKey?: string, storage?: string, note?: string, rows?: UpKey[] }} UpKeyStats */
  /** @typedef {{ source: string, configured?: boolean, health?: string, hasToken?: boolean, hasRefreshCookie?: boolean, relogins?: number, coolingUntil?: number | null, loginUrl?: string | null, note?: string }} AccountsRow */
  /** @typedef {{ id: string, person?: string, ip?: string, role?: string, proto?: string, mints?: number }} Partner */

  /** @typedef {Window & typeof globalThis & {
   *   registerDashEnter?: (tabId: string, fn: () => void) => void
   * }} SettingsWindow */
  /** @type {SettingsWindow} */
  var win = /** @type {SettingsWindow} */ (window);
  var HUB = location.origin;
  var STATUS_POLL_MS = 5000;
  var started = Date.now();
  var hasHub = false;
  var authState = 'unknown';
  var roleGated = false;

  /** @param {string} id @returns {HTMLElement | null} */
  function $(id) { return document.getElementById(id); }
  /** @param {string} id @returns {HTMLInputElement | null} */
  function input(id) { return /** @type {HTMLInputElement | null} */ ($(id)); }
  /** @param {string} id @returns {HTMLSelectElement | null} */
  function select(id) { return /** @type {HTMLSelectElement | null} */ ($(id)); }
  /** @param {string} id @returns {HTMLButtonElement | null} */
  function button(id) { return /** @type {HTMLButtonElement | null} */ ($(id)); }

  /** @param {string} id @param {unknown} v */
  function setText(id, v) {
    var el = $(id);
    if (!el) return;
    el.textContent = (v === undefined || v === null || v === '') ? '—' : String(v);
  }

  /** @param {string} msg */
  function log(msg) {
    var box = $('alog');
    if (!box) return;
    var t = new Date().toISOString().slice(11, 19);
    var row = document.createElement('div');
    row.textContent = t + '  ' + msg;
    var first = box.firstElementChild;
    if (first) box.insertBefore(row, first); else box.appendChild(row);
    while (box.childElementCount > 60 && box.lastElementChild) box.removeChild(box.lastElementChild);
  }

  /** @returns {string} */
  function uptime() {
    var s = Math.floor((Date.now() - started) / 1000);
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm ' + (s % 60) + 's';
    return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  }

  /* ── admin sign-in ─────────────────────────────────────────────── */
  /** @param {string} [msg] */
  function needKey(msg) {
    authState = 'needed';
    var box = $('akeybox');
    if (!box) return;
    box.hidden = false;
    var why = $('akeywhy');
    if (why) why.textContent = msg || 'This panel needs an admin session.';
    var health = /** @type {HTMLElement} */ ($('a-health'));
    if (health) { health.className = 'pill bad'; health.innerHTML = '<span class="dot off"></span>locked'; }
    var mode = /** @type {HTMLElement} */ ($('a-mode'));
    if (mode) { mode.className = 'pill bad'; mode.textContent = 'needs admin key'; }
  }

  function grabKey() {
    var f = input('akey');
    var v = f ? f.value.trim() : '';
    var box = $('akeybox');
    if (!v) { log('no key entered'); return; }
    postSession('admin', v)
      .then(function (o) {
        if (o.s === 200) return { s: 200, d: o.d, role: 'admin' };
        if (o.s !== 401) return { s: o.s, d: o.d, role: 'admin' };
        return postSession('superadmin', v).then(function (o2) {
          return { s: o2.s, d: o2.d, role: 'superadmin' };
        });
      })
      .then(function (o) {
        if (o.s !== 200) {
          // The hub may want a solved captcha before it will sign anyone in.
          // This panel has no widget, so it says where the widget is rather
          // than reporting a good key as a bad one.
          if (o.d && o.d.captcha === 'required') {
            throw new Error('this hub needs a solved captcha: sign in on /login.html first, '
              + 'then come back — the session is shared');
          }
          throw new Error(o.d.error || ('HTTP ' + o.s));
        }
        authState = 'ok';
        if (box) box.hidden = true;
        if (f) f.value = '';
        log('signed in as ' + o.role);
        refresh();
        applyRoleGates();
      })
      .catch(function (e) {
        var why = $('akeywhy');
        var err = e instanceof Error ? e.message : String(e);
        if (why) why.textContent = 'That key was not accepted: ' + err;
        log('admin sign-in failed: ' + err);
      });
  }

  /** @param {string} role @param {string} key @returns {Promise<{ s: number, d: any }>} */
  function postSession(role, key) {
    return fetch(HUB + '/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: role, key: key }),
    }).then(function (r) { return r.json().then(function (d) { return { s: r.status, d: d }; }); });
  }

  /* ── role gates ────────────────────────────────────────────────── */
  function applyRoleGates() {
    fetch(HUB + '/session', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var add = button('pp-add');
        var nameIn = input('pp-name');
        var sel = select('pp-role');
        var superadmin = Boolean(d && d.ok && d.role === 'superadmin');
        if (add) {
          add.disabled = !superadmin;
          add.title = superadmin ? '' : 'only a superadmin may create people';
        }
        if (nameIn) nameIn.disabled = !superadmin;
        if (sel) sel.disabled = !superadmin;
        var admin = Boolean(d && d.ok && (d.role === 'admin' || d.role === 'superadmin'));
        var rcSel = select('rc-source');
        var rcIn = input('rc-cookie');
        var rcBtn = button('rc-send');
        if (rcSel) rcSel.disabled = !admin;
        if (rcIn) rcIn.disabled = !admin;
        if (rcBtn) { rcBtn.disabled = !admin; rcBtn.title = admin ? '' : 'only an admin or superadmin may set the refresh cookie'; }
        if (!admin) rcSay(['the refresh-cookie form is for an admin or superadmin session'], '');
      })
      .catch(function () { /* no hub: leave the shape */ });
  }

  /* ── panel fill ────────────────────────────────────────────────── */
  /** @param {Status} d */
  function fillStatus(d) {
    hasHub = true;

    var health = /** @type {HTMLElement} */ ($('a-health'));
    if (health) { health.className = 'pill ok'; health.innerHTML = '<span class="dot on"></span>running'; }
    var live = /** @type {HTMLElement} */ ($('a-mode'));
    if (live) { live.className = 'pill ok'; live.textContent = 'connected'; }

    setText('s-up', d.mode || 'direct');
    setText('s-listen', d.port ? ':' + d.port : '—');
    var dep = d.deploy || {};
    setText('s-ep', dep.apiBase || (location.origin + '/v1'));
    setText('s-ws', (dep.wsBase || (location.origin.replace(/^http/, 'ws'))) + '/minter/ws');
    var depNote = document.getElementById('s-deploy-note');
    if (depNote) {
      depNote.textContent = dep.source
        ? 'Address worked out from ' + dep.source + '. ' + (dep.note || '')
        : 'The hub did not report its address; using this page\'s origin.';
    }
    var snip = document.getElementById('curl-snippet');
    if (snip) {
      var api = dep.apiBase || (location.origin + '/v1');
      snip.textContent = 'curl -X POST ' + api + '/chat/completions \\\n'
        + '  -H "Content-Type: application/json" \\\n'
        + '  -H "Authorization: Bearer <AUTH_TOKEN>" \\\n'
        + '  -d \'{"model":"z.ai/glm-5.3-think","messages":[{"role":"user","content":"Hello"}],"stream":false}\'';
    }
    setText('s-store', d.tokenCount != null ? d.tokenCount + ' tokens' : '—');
    setText('s-user', d.userName);
    setText('s-fe', d.feVersion);
    setText('s-sessions', d.activeSessions != null ? d.activeSessions : '0');
    setText('s-expired', d.expiredSessions != null ? d.expiredSessions : '0');
    setText('s-authmode', d.authMode);
    setText('s-wsauth', d.wsAuth);
    setText('s-up-time', uptime());

    if (d.minter) {
      var m = d.minter;
      setText('p-online', m.online);
      setText('p-served', m.served);
      setText('p-inflight', m.inflight);
      setText('p-ips', m.egressIps);
      setText('p-timeout', m.jobTimeoutMs != null ? m.jobTimeoutMs + ' ms' : '—');
      setText('p-spread', m.spread || '—');
    }

    if (d.pool) {
      var p = d.pool;
      setText('t-avail', p.available);
      setText('t-target', p.target);
      setText('t-low', p.lowwater);
      setText('t-used', p.consumed);
      setText('t-expired', p.expired != null ? p.expired : 0);
      setText('t-ttl', p.ttlMs != null ? Math.round(p.ttlMs / 1000) + ' s' : '-');
      setText('t-donated', (p.donatedTokens || 0) + ' tokens + ' + (p.donatedSessions || 0) + ' sessions');
      var tl = document.getElementById('t-lifecycle');
      if (tl) {
        var below = p.available != null && p.lowwater != null ? p.available <= p.lowwater : !!p.low;
        tl.textContent = 'Life cycle: an entry is usable for ' + (p.ttlMs != null
          ? Math.round(p.ttlMs / 1000) + ' seconds' : 'a set time')
          + ', then the sweep moves it to expired (' + (p.expired || 0) + ' so far, '
          + (p.consumed || 0) + ' consumed). ' + (below ? 'Below low-water: the hub is asking '
          + 'partners for more now.' : 'Above low-water, so nothing extra is being asked for.')
          + ' A chat call spends the oldest entry; on an empty pool it waits up to '
          + (p.waitMs != null ? Math.round(p.waitMs / 1000) + ' s' : 'a set time')
          + ' for a fresh mint (' + (p.waiters || 0) + ' waiting now) and goes out empty otherwise.';
      }
      var pct = p.target ? Math.min(100, Math.round((p.available / p.target) * 100)) : 0;
      var bar = $('t-bar');
      if (bar) bar.style.width = pct + '%';
      var wrap = $('t-bar-wrap');
      if (wrap) wrap.className = 'bar-meter' + (p.available <= p.lowwater ? ' low' : '');
    }

    if (d.people) {
      setText('pp-count', d.people.count);
      // storage is an object when a store is configured ({file, db, keys, note})
      // and a string only in the degenerate "nothing set" case.
      if (d.people.storage) {
        setText('pp-storage', typeof d.people.storage === 'string'
          ? d.people.storage
          : [d.people.storage.file, d.people.storage.db].filter(Boolean).join(' + ')
            + ' — ' + (d.people.storage.note || ''));
      }
      if (Array.isArray(d.people.list)) fillPeople(d.people.list);
    }
    if (d.upstream) setText('u-config', d.upstream.configured ? 'yes' : 'no');
    if (d.chat) {
      setText('u-req', d.chat.requests);
      setText('u-ok', d.chat.ok);
      setText('u-bad', d.chat.failed);
      setText('u-model', d.chat.lastModel || '—');
      setText('u-status', d.chat.lastStatus == null ? '—' : d.chat.lastStatus);
      setText('u-spent', d.chat.poolSpent == null ? '—' : d.chat.poolSpent);
      setText('u-throttled', d.chat.throttled == null ? '—' : d.chat.throttled);
    }
    if (d.chatLimit) setText('u-inflight', d.chatLimit.inFlight + ' / ' + d.chatLimit.concurrency);
    if (d.egress) {
      var eg = d.egress;
      var egressMode = String(eg.mode || '');
      var active = egressMode === 'proxy' || egressMode === 'tor';
      var modeEl = $('e-mode');
      if (modeEl) {
        modeEl.className = 'pill' + (active ? ' ok' : egressMode === 'direct' ? '' : ' warn');
        var dot = document.createElement('span');
        dot.className = 'dot' + (active ? ' on' : '');
        modeEl.innerHTML = '';
        modeEl.appendChild(dot);
        modeEl.appendChild(document.createTextNode(egressMode || 'not reported'));
      }
      setText('e-routes', eg.routes);
      setText('e-dead', eg.dead);
      setText('e-removed', eg.removed == null ? '—' : eg.removed);
      var noteEl = $('e-note');
      if (noteEl) noteEl.textContent = eg.note || '';
      var errBox = $('e-err');
      if (errBox) {
        errBox.textContent = eg.lastError ? 'Last egress error: ' + eg.lastError : '';
        errBox.hidden = !eg.lastError;
      }
      fillEgressCandidates(eg);
    }
    if (d.donationLimit) {
      setText('d-verifying', d.donationLimit.verifying + ' / ' + d.donationLimit.concurrency);
      setText('d-throttled', d.donationLimit.throttled);
    }
    if (d.chatLedger && d.chatLedger.recent && d.chatLedger.recent.length) {
      var lastChat = d.chatLedger.recent[0];
      setText('u-chat', lastChat.id.slice(-8) + ' · ' + lastChat.who
        + (lastChat.turns ? ' · ' + lastChat.turns + ' turn(s)' : ''));
    }
    if (d.captcha) {
      setText('cv-count', d.captcha.checked);
      setText('cv-valid', d.captcha.valid);
      setText('cv-invalid', d.captcha.invalid);
      fillCaptchaSources(d.captcha);
    }
    if (d.upstreamKeys) fillUpKeys(d.upstreamKeys);
    if (d.upstreamAccounts) fillUpAccounts(d.upstreamAccounts);
    if (d.features) {
      var feats = d.features;
      Object.keys(feats).forEach(function (k) {
        var el = /** @type {HTMLElement} */ (document.querySelector('[data-feat="' + k + '"]'));
        if (el) setOn(el, !!feats[k]);
      });
    }
    if (Array.isArray(d.models)) {
      /** @type {string[]} */
      var bases = [];
      d.models.forEach(function (id) {
        var after = id.indexOf('/') >= 0 ? id.slice(id.indexOf('/') + 1) : id;
        var base = after;
        ['-think', '-search', '-deepresearch'].forEach(function (sfx) {
          if (base.slice(-sfx.length) === sfx) base = base.slice(0, -sfx.length);
        });
        if (bases.indexOf(base) < 0) bases.push(base);
      });
      setText('m-bases', bases.join(' · ') || '—');
      setText('m-count', d.models.length + ' ids');
    }
    if (Array.isArray(d.partners)) {
      var body = $('pt-body');
      if (!body) return;
      body.textContent = '';
      if (!d.partners.length) {
        var tr = document.createElement('tr');
        var td = document.createElement('td');
        td.colSpan = 6;
        td.style.color = 'var(--mut)';
        td.textContent = 'no partners connected';
        tr.appendChild(td);
        body.appendChild(tr);
        return;
      }
      /** @type {HTMLElement} */
      var tbody = body;
      for (var pi = 0; pi < d.partners.length; pi++) {
        var pt = d.partners[pi];
        var tr = document.createElement('tr');
        var cells = [
          [pt.id, 'mono'],
          [pt.person || '—', ''],
          [pt.ip || '—', 'mono'],
          [pt.role || 'anon', ''],
          ['v' + (pt.proto || '?'), ''],
          [pt.mints != null ? pt.mints : 0, '']
        ];
        for (var ci = 0; ci < cells.length; ci++) {
          var td = document.createElement('td');
          if (cells[ci][1]) td.className = String(cells[ci][1]);
          td.textContent = String(cells[ci][0]);
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
    }

    refreshDonations();
  }

  /** @param {Person[]} list */
  function fillPeople(list) {
    var body = $('pp-body');
    if (!body) return;
    body.textContent = '';
    if (!list.length) {
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 6;
      td.style.color = 'var(--mut)';
      td.textContent = 'no people registered';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    var tbody = body;
    list.forEach(function (p) {
      var tr = document.createElement('tr');
      var name = document.createElement('td');
      name.className = 'mono';
      name.textContent = p.name;
      tr.appendChild(name);

      var role = document.createElement('td');
      var pill = document.createElement('span');
      pill.className = 'pill ' + (p.role === 'superadmin' ? 'bad' : p.role === 'admin' ? 'warn' : 'info');
      pill.textContent = p.role;
      role.appendChild(pill);
      tr.appendChild(role);

      var src = document.createElement('td');
      src.textContent = p.source || (p.pinned ? 'pinned' : 'directory');
      tr.appendChild(src);

      var uses = document.createElement('td');
      uses.textContent = String(p.uses == null ? '—' : p.uses);
      tr.appendChild(uses);

      var don = document.createElement('td');
      don.textContent = String(p.donations == null ? '—' : p.donations);
      tr.appendChild(don);

      var acts = document.createElement('td');
      acts.style.whiteSpace = 'nowrap';
      [['Rotate', 'rotate', 'btn'], ['Revoke', 'revoke', 'btn']].forEach(function (spec) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = spec[2];
        b.textContent = spec[0];
        b.style.marginLeft = '4px';
        b.disabled = !!p.pinned;
        if (p.pinned) b.title = 'this account cannot be rotated or revoked from the API — ' + p.pinned;
        else b.addEventListener('click', function () { personAction(spec[1], p.name); });
        acts.appendChild(b);
      });
      tr.appendChild(acts);
      tbody.appendChild(tr);
    });
  }

  /** @param {string} what @param {string} name */
  function personAction(what, name) {
    if (what === 'revoke' && !window.confirm('Revoke ' + name + '? Their key, sessions and open sockets stop now.')) return;
    fetch(HUB + '/people/' + what, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: name }),
    })
      .then(function (r) { return r.json().then(function (d) { return { s: r.status, d: d }; }); })
      .then(function (o) {
        var out = $('pp-newkey');
        if (o.s !== 200) {
          log('people/' + what + ' refused for ' + name + ': ' + ((o.d && (o.d.reason || o.d.error)) || ('HTTP ' + o.s)));
          if (out) out.textContent = '';
          return;
        }
        if (what === 'rotate' && o.d.key) {
          if (out) out.textContent = name + ' new key: ' + o.d.key;
          log('rotated the key for ' + name + ' (' + o.d.sessions + ' session(s) dropped) — copy it now');
        } else {
          if (out) out.textContent = name + ' revoked';
          log('revoked ' + name + ' (' + o.d.sessions + ' session(s), ' + o.d.sockets + ' socket(s) dropped)');
        }
        refresh();
      })
      .catch(function (e) { log(what + ' failed: ' + (e instanceof Error ? e.message : String(e))); });
  }

  function createPerson() {
    var nameEl = input('pp-name');
    var roleEl = select('pp-role');
    var name = nameEl ? nameEl.value.trim() : '';
    if (!name) { log('a person needs a name'); return; }
    fetch(HUB + '/people', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: name, role: roleEl ? roleEl.value : 'partner' }),
    })
      .then(function (r) { return r.json().then(function (d) { return { s: r.status, d: d }; }); })
      .then(function (o) {
        var out = $('pp-newkey');
        if (o.s !== 201) {
          log('create refused: ' + ((o.d && o.d.error) || ('HTTP ' + o.s)));
          return;
        }
        if (out) out.textContent = o.d.name + ' created — key (shown once): ' + o.d.key;
        if (nameEl) nameEl.value = '';
        log('created person ' + o.d.name + ' (' + o.d.role + ')');
        refresh();
      })
      .catch(function (e) { log('create failed: ' + (e instanceof Error ? e.message : String(e))); });
  }

  function refreshDonations() {
    fetch('/tokens?all=1', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var pillIds = /** @type {Record<string, string>} */ ({ valid: 'd-valid', invalid: 'd-invalid', unverified: 'd-unverified' });
        if (d && d.ok && Array.isArray(d.donations)) {
          setText('d-held', d.donations.length);
          var counts = /** @type {Record<string, number>} */ ({ valid: 0, invalid: 0, unverified: 0 });
          d.donations.forEach(function (/** @type {any} */ x) {
            if (x && counts[x.status] !== undefined) counts[x.status]++;
          });
          Object.keys(pillIds).forEach(function (k) {
            setText(pillIds[k], k + ' ' + counts[k]);
          });
          var body = $('dn-body');
          if (!body) return;
          var tbody = body;
          body.textContent = '';
          if (!d.donations.length) {
            var tr = document.createElement('tr');
            var td = document.createElement('td');
            td.colSpan = 5;
            td.style.color = 'var(--mut)';
            td.textContent = 'no donations held';
            tr.appendChild(td);
            body.appendChild(tr);
            return;
          }
          d.donations.forEach(function (/** @type {any} */ x) {
            var status = String(x.status);
            var tr = document.createElement('tr');
            var st = document.createElement('span');
            st.className = 'pill ' + (status === 'valid' ? 'ok' : status === 'invalid' ? 'bad' : 'info');
            st.textContent = status;
            var cells = [
              [x.kind, ''],
              [x.fp, 'mono'],
              [x.person || '—', ''],
              [st, ''],
              [x.checkedAt ? new Date(x.checkedAt).toISOString().slice(11, 19) + ' UTC' : '—', 'mono']
            ];
            for (var ci = 0; ci < cells.length; ci++) {
              var td = document.createElement('td');
              if (cells[ci][1]) td.className = String(cells[ci][1]);
              var c0 = cells[ci][0];
              if (c0 instanceof Element) td.appendChild(c0);
              else td.textContent = String(c0);
              tr.appendChild(td);
            }
            tbody.appendChild(tr);
          });
        }
      })
      .catch(function () { /* no hub */ });
  }

  /* ── features ──────────────────────────────────────────────────── */
  /** @param {HTMLElement} el @param {boolean} on */
  function setOn(el, on) {
    el.textContent = on ? 'ON' : 'OFF';
    el.className = 'tog ' + (on ? 'on' : 'off');
  }

  // Seed the feature chips. The dashboard Settings tab ships without them; the
  // hub's known default set is web_search, enable_thinking, preview_mode. When
  // a hub answers, /status.features overrides those defaults.
  var FEATURE_DEFS = [
    { key: 'web_search', label: 'Web search' },
    { key: 'enable_thinking', label: 'Thinking' },
    { key: 'preview_mode', label: 'Preview mode' },
  ];

  /** @param {{ [k: string]: boolean } | null} fMap */
  function seedFeatures(fMap) {
    var row = $('feat-row');
    if (!row) return;
    row.textContent = '';
    var defs = FEATURE_DEFS;
    if (fMap && typeof fMap === 'object') {
      var keys = Object.keys(fMap);
      defs = keys.length ? keys.map(function (k) {
        return { key: k, label: (fMap[k] != null ? k.replace(/_/g, ' ') : k) };
      }) : defs;
    }
    for (var i = 0; i < defs.length; i++) {
      var d = defs[i];
      var kv = document.createElement('div');
      kv.className = 'kv';
      var k = document.createElement('span');
      k.className = 'k';
      k.textContent = d.label;
      kv.appendChild(k);
      var tog = document.createElement('span');
      tog.className = 'tog off';
      tog.setAttribute('data-feat', d.key);
      tog.textContent = 'OFF';
      kv.appendChild(tog);
      row.appendChild(kv);
    }
    if (fMap && typeof fMap === 'object') {
      Object.keys(fMap).forEach(function (k) {
        var el = /** @type {HTMLElement} */ (document.querySelector('[data-feat="' + k + '"]'));
        if (el) setOn(el, !!fMap[k]);
      });
    }
  }

  function refresh() {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl && ctl.abort(); }, 4000) : null;

    fetch(HUB + '/status', {
      signal: ctl ? ctl.signal : undefined,
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
      .then(function (r) {
        if (timer) clearTimeout(timer);
        var ct = r.headers.get('content-type') || '';
        if (ct.indexOf('json') === -1) throw new Error('no JSON at /status (static host)');
        if (r.status === 401) { needKey('A session is required to read this panel.'); return null; }
        if (r.status === 403) {
          authState = 'forbidden';
          needKey('Your session is not the admin role. Sign in as admin.');
          return null;
        }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (d) {
        if (!d) return;
        authState = 'ok';
        if (!roleGated) { roleGated = true; applyRoleGates(); }
        var box = $('akeybox');
        if (box) box.hidden = true;
        fillStatus(d || {});
      })
      .catch(function (e) {
        if (timer) clearTimeout(timer);
        var mode = $('a-mode');
        if (!mode || !mode.textContent.match(/static/)) {
          hasHub = false;
          var health = $('a-health');
          if (health) { health.className = 'pill warn'; health.innerHTML = '<span class="dot off"></span>no hub'; }
          if (mode) { mode.className = 'pill warn'; mode.textContent = 'static preview'; }
          log('no hub at ' + HUB + '/status — panel shows shape only');
        }
        seedFeatures(null);
      })
      .then(function () { setText('s-up-time', uptime()); });
  }

  /* ── toggles ───────────────────────────────────────────────────── */
  function wireToggles() {
    document.querySelectorAll('[data-feat]').forEach(function (node) {
      var el = /** @type {HTMLElement} */ (node);
      el.addEventListener('click', function () {
        var on = el.textContent !== 'ON';
        setOn(el, on);
        /** @type {Record<string, boolean>} */
        var body = {};
        var feat = el.getAttribute('data-feat') || '';
        body[feat] = on;
        if (!hasHub) { log('feature ' + feat + ' -> ' + (on ? 'on' : 'off') + ' (local only)'); return; }
        fetch(HUB + '/features', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body)
        }).then(function (r) {
          if (r.status === 401 || r.status === 403) {
            setOn(el, !on);
            log('feature ' + feat + ' refused (HTTP ' + r.status + '): an admin session is needed');
            return;
          }
          log('feature ' + feat + ' -> ' + (on ? 'on' : 'off'));
        }).catch(function (e) { log('feature post failed: ' + (e instanceof Error ? e.message : String(e))); });
      });
    });
  }

  /* ── captcha source registry ──────────────────────────────────────
   * The table is filled from /status, never assumed: a source the hub does not
   * list does not appear, and a source it calls idle says why. Order is a
   * whole list posted back, because a chain with gaps is not a chain. */
  /** @param {any} c */
  function fillCaptchaSources(c) {
    /** @type {CaptchaSource[]} */
    var sources = Array.isArray(c.sources) ? c.sources : [];
    /** @type {string[]} */
    var rows = Array.isArray(c.chain) ? c.chain : [];

    setText('cs-mode-now', c.mode === 'manual'
      ? 'manual' + (c.pin ? ' — pinned to ' + c.pin : ' — no pin in force')
      : 'auto');
    setText('cs-active', c.active || (c.noLiveSource ? 'none — no live source' : '—'));
    setText('cs-chain', rows.length ? rows.join(' > ') : 'empty');
    setText('cs-pool', (c.poolUnverified || 0) + ' unproven · '
      + (c.poolVerifiedValid || 0) + ' valid · ' + (c.poolVerifiedInvalid || 0) + ' invalid');

    var mode = select('cs-mode');
    if (mode) mode.value = c.mode === 'manual' ? 'manual' : 'auto';

    var pin = select('cs-pin');
    if (pin) {
      var pinSel = pin;
      var keep = c.pin || pinSel.value;
      pinSel.textContent = '';
      sources.forEach(function (/** @type {CaptchaSource} */ s) {
        var o = document.createElement('option');
        o.value = s.id;
        // An idle source cannot be pinned, so it is offered but disabled and
        // says why rather than being hidden — the reason is the useful part.
        o.textContent = s.id + (s.state === 'live' ? '' : ' (' + (s.why || 'idle') + ')');
        o.disabled = s.state !== 'live';
        pinSel.appendChild(o);
      });
      if (keep) pinSel.value = keep;
    }

    var body = $('cs-body');
    if (!body) return;
    var tbody = /** @type {HTMLElement} */ (body);
    tbody.textContent = '';
    if (!sources.length) {
      var tr0 = document.createElement('tr');
      var td0 = document.createElement('td');
      td0.colSpan = 8;
      td0.style.color = 'var(--mut)';
      td0.textContent = 'the hub listed no captcha sources';
      tr0.appendChild(td0);
      tbody.appendChild(tr0);
      return;
    }
    sources.forEach(function (/** @type {CaptchaSource} */ s, /** @type {number} */ i) {
      var tr = document.createElement('tr');

      var cell = document.createElement('td');
      var b = document.createElement('b');
      b.textContent = s.label || s.id;
      cell.appendChild(b);
      tr.appendChild(cell);

      cell = document.createElement('td');
      cell.textContent = s.family || '—';
      tr.appendChild(cell);

      cell = document.createElement('td');
      cell.className = 'mono';
      cell.textContent = s.scene || 'none';
      tr.appendChild(cell);

      cell = document.createElement('td');
      var pill = document.createElement('span');
      pill.className = 'pill ' + (s.state === 'live' ? 'ok' : 'warn');
      pill.textContent = s.state === 'live' ? 'live' : 'idle';
      if (s.why) pill.title = s.why;
      cell.appendChild(pill);
      if (s.why && s.state !== 'live') {
        var why = document.createElement('div');
        why.style.color = 'var(--mut)';
        why.style.fontSize = '12px';
        why.textContent = s.why;
        cell.appendChild(why);
      }
      tr.appendChild(cell);

      var plain = [
        [s.mints || 0, 'mono'],
        [(s.checked || 0) + (s.unverified ? ' (' + s.unverified + ' unverified)' : ''), 'mono'],
        [s.lastStatus || 'never', 'mono'],
      ];
      for (var ci = 0; ci < plain.length; ci++) {
        cell = document.createElement('td');
        if (plain[ci][1]) cell.className = String(plain[ci][1]);
        cell.textContent = String(plain[ci][0]);
        tr.appendChild(cell);
      }

      var acts = document.createElement('td');
      acts.style.whiteSpace = 'nowrap';
      // The halt button reflects halt state, not liveness: an idle source with
      // no scene is not "halted", it is unconfigured, and the row says which.
      var isHalted = /halted by the operator/.test(String(s.why || ''));
      var toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'btn';
      toggle.textContent = isHalted ? 'Resume' : 'Halt';
      toggle.addEventListener('click', function () { postSource({ action: 'halt', id: s.id, halted: !isHalted }); });
      acts.appendChild(toggle);

      var up = document.createElement('button');
      up.type = 'button';
      up.className = 'btn';
      up.textContent = '↑';
      up.title = 'move earlier in the chain';
      up.disabled = i === 0;
      up.addEventListener('click', function () { moveSource(rows, i, -1, sources); });
      acts.appendChild(up);

      var down = document.createElement('button');
      down.type = 'button';
      down.className = 'btn';
      down.textContent = '↓';
      down.title = 'move later in the chain';
      down.disabled = i === rows.length - 1;
      down.addEventListener('click', function () { moveSource(rows, i, 1, sources); });
      acts.appendChild(down);

      tr.appendChild(acts);
      tbody.appendChild(tr);
    });
  }

  /** @param {string[]} rows @param {number} i @param {number} dir @param {CaptchaSource[]} sources */
  function moveSource(rows, i, dir, sources) {
    var order = (Array.isArray(rows) ? rows : []).slice();
    var j = i + dir;
    if (j < 0 || j >= order.length) return;
    var tmp = order[i];
    order[i] = order[j];
    order[j] = tmp;
    // Idle sources sit outside the chain, so append them to keep the posted list
    // whole — the hub only reorders ids it knows and drops duplicates.
    sources.forEach(function (s) { if (order.indexOf(s.id) < 0) order.push(s.id); });
    postSource({ action: 'order', order: order });
  }

  /** @param {{ action: string, [k: string]: any }} body */
  function postSource(body) {
    if (!hasHub) { saySource(['no hub — the registry is read from /status only'], 'note'); return; }
    fetch(HUB + '/captcha/sources', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().then(function (d) { return { status: r.status, d: d }; });
    }).then(function (res) {
      if (res.status === 401 || res.status === 403) {
        saySource(['refused (HTTP ' + res.status + '): an admin session is needed'], 'bad');
        return;
      }
      if (res.status !== 200) {
        saySource([(res.d && res.d.error) || 'HTTP ' + res.status], 'bad');
        return;
      }
      saySource(['done — mode ' + res.d.mode
        + (res.d.pin ? ' (pinned ' + res.d.pin + ')' : '')
        + ', chain ' + ((res.d.chain || []).join(' > ') || 'empty')
        + ', active ' + (res.d.active || 'none')], 'ok');
      refresh();
    }).catch(function (e) {
      saySource(['post failed: ' + (e instanceof Error ? e.message : String(e))], 'bad');
    });
  }

  /** @param {string[]} lines @param {string} kind */
  function saySource(lines, kind) {
    var box = $('cs-say');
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

  function wireSources() {
    var apply = button('cs-apply');
    if (!apply) return;
    apply.addEventListener('click', function () {
      var mode = select('cs-mode');
      var pin = select('cs-pin');
      /** @type {{ action: string, mode: string, pin?: string }} */
      var body2 = { action: 'mode', mode: mode ? mode.value : 'auto' };
      if (body2.mode === 'manual') {
        if (!pin || !pin.value) {
          saySource(['manual mode needs a source to pin'], 'bad');
          return;
        }
        body2.pin = pin.value;
      }
      postSource(body2);
    });
  }

  /* ── egress routes ────────────────────────────────────────────────
   * Filled from /status only: a route the hub does not report does not appear.
   * State and health are two different facts — a route can be live and failing,
   * or dead for a window and unproven — so the row says both. */
  /** @param {any} eg */
  function fillEgressCandidates(eg) {
    var body = $('e-body');
    if (!body) return;
    var tbody = /** @type {HTMLElement} */ (body);
    /** @type {any[]} */
    var rows = Array.isArray(eg.candidates) ? eg.candidates : [];
    tbody.textContent = '';
    if (!rows.length) {
      var tr0 = document.createElement('tr');
      var td0 = document.createElement('td');
      td0.colSpan = 5;
      td0.style.color = 'var(--mut)';
      td0.textContent = 'no egress routes configured (GLM_EGRESS_ROUTES is empty)';
      tr0.appendChild(td0);
      tbody.appendChild(tr0);
      return;
    }
    rows.forEach(function (/** @type {any} */ r) {
      var tr = document.createElement('tr');

      var cell = document.createElement('td');
      cell.className = 'mono';
      cell.textContent = r.id;
      tr.appendChild(cell);

      cell = document.createElement('td');
      var pill = document.createElement('span');
      pill.className = 'pill ' + (r.state === 'live' ? 'ok' : r.state === 'dead' ? 'warn' : 'bad');
      pill.textContent = r.state;
      if (r.why) pill.title = r.why;
      cell.appendChild(pill);
      tr.appendChild(cell);

      cell = document.createElement('td');
      var hp = document.createElement('span');
      hp.className = 'pill ' + (r.health === 'ok' ? 'ok' : r.health === 'failing' ? 'bad' : '');
      hp.textContent = r.health;
      if (r.why) hp.title = r.why;
      cell.appendChild(hp);
      tr.appendChild(cell);

      cell = document.createElement('td');
      cell.className = 'mono';
      cell.textContent = String(r.outcomes || 0) + ' / ' + String(r.window || 0);
      tr.appendChild(cell);

      var acts = document.createElement('td');
      acts.style.whiteSpace = 'nowrap';
      if (r.state === 'removed') {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn';
        btn.textContent = 'Reinstate';
        btn.title = 'put this route back in rotation with a cleared history';
        btn.addEventListener('click', function () { reinstateRoute(r.id); });
        acts.appendChild(btn);
      }
      tr.appendChild(acts);
      tbody.appendChild(tr);
    });
  }

  /** @param {string} id */
  function reinstateRoute(id) {
    if (!hasHub) { sayEgress(['no hub — egress routes are read from /status only'], 'note'); return; }
    fetch(HUB + '/egress/routes', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reinstate', id: id })
    }).then(function (r) {
      return r.json().then(function (d) { return { status: r.status, d: d }; });
    }).then(function (res) {
      if (res.status === 401 || res.status === 403) {
        sayEgress(['refused (HTTP ' + res.status + '): an admin session is needed'], 'bad');
        return;
      }
      if (res.status !== 200) {
        sayEgress([(res.d && res.d.error) || 'HTTP ' + res.status], 'bad');
        return;
      }
      sayEgress([id + ' is back in rotation; its history is cleared so it starts unproven'], 'ok');
      refresh();
    }).catch(function (e) {
      sayEgress(['post failed: ' + (e instanceof Error ? e.message : String(e))], 'bad');
    });
  }

  /** @param {string[]} lines @param {string} kind */
  function sayEgress(lines, kind) {
    var box = $('e-say');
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

  /* ── upstream keys (operator view: the whole pool) ──────────────── */
  function seedUpKeys() {
    ['up-total', 'up-sources', 'up-uses', 'up-env', 'up-storage']
      .forEach(function (id) { setText(id, '—'); });
    ['up-ok', 'up-unverified', 'up-dead', 'up-refused'].forEach(function (id) {
      setText(id, id.slice(3) + ' —');
    });
    var body = $('up-body');
    if (body) {
      body.textContent = '';
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 7;
      td.style.color = 'var(--mut)';
      td.textContent = 'none contributed';
      tr.appendChild(td);
      body.appendChild(tr);
    }
  }

  /** @param {UpKeyStats} k */
  function fillUpKeys(k) {
    setText('up-total', k.total != null ? k.total : '—');
    var by = k.bySource || {};
    setText('up-sources', (by['z.ai'] || 0) + ' z.ai · ' + (by.cn || 0) + ' cn');
    setText('up-uses', k.uses != null ? k.uses : '—');
    setText('up-env', k.envKey);
    setText('up-storage', k.storage);
    setText('up-ok', 'ok ' + (k.healthy || 0));
    setText('up-unverified', 'unverified ' + (k.unverified || 0));
    setText('up-dead', 'dead ' + (k.dead || 0));
    setText('up-refused', 'refused ' + (k.refused || 0));
    if (Array.isArray(k.rows)) fillUpRows(k.rows);
  }

  /** @param {string} h @returns {HTMLElement} */
  function healthPill(h) {
    var el = document.createElement('span');
    el.className = 'pill ' + (h === 'ok' ? 'ok' : h === 'dead' || h === 'refused' ? 'bad' : h === 'unverified' ? 'info' : '');
    el.textContent = h || '—';
    if (h === 'unverified') el.title = 'not yet proven: nothing has checked this token';
    return el;
  }

  /** @param {UpKey[]} rows */
  function fillUpRows(rows) {
    var body = $('up-body');
    if (!body) return;
    var tbody = body;
    body.textContent = '';
    if (!rows.length) {
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 7;
      td.style.color = 'var(--mut)';
      td.textContent = 'none contributed';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    rows.forEach(function (k) {
      var tr = document.createElement('tr');
      var cells = [
        [k.id, 'mono'],
        [k.source, ''],
        [k.addedBy || '—', ''],
        [k.uses == null ? '—' : k.uses, ''],
        [k.lastUsed ? new Date(k.lastUsed).toISOString().slice(11, 19) + ' UTC' : '—', 'mono'],
        [healthPill(k.health), '']
      ];
      for (var ci = 0; ci < cells.length; ci++) {
        var td = document.createElement('td');
        if (cells[ci][1]) td.className = String(cells[ci][1]);
        var c0 = cells[ci][0];
        if (c0 instanceof Element) td.appendChild(c0);
        else td.textContent = String(c0);
        tr.appendChild(td);
      }
      var acts = document.createElement('td');
      acts.style.whiteSpace = 'nowrap';
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn';
      b.textContent = 'Revoke';
      b.addEventListener('click', function () { revokeUpKey(k.id); });
      acts.appendChild(b);
      tr.appendChild(acts);
      tbody.appendChild(tr);
    });
  }

  /** @param {string[]} lines @param {string} kind */
  function upSay(lines, kind) {
    var box = $('up-say');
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

  /* ── the email+password accounts (DECISION-09): state only, never a secret ── */
  /** @param {{ rows?: Array<{ source: string, configured?: boolean, health?: string,
   *    hasToken?: boolean, hasRefreshCookie?: boolean, relogins?: number, coolingUntil?: number | null, note?: string }> }} a */
  function fillUpAccounts(a) {
    var body = /** @type {HTMLElement} */ ($('ua-body'));
    if (!body) return;
    var rows = a.rows || [];
    body.textContent = '';
    if (!rows.length) {
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 7;
      td.style.color = 'var(--mut)';
      td.textContent = 'no sources declare an account';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    rows.forEach(function (r) {
      var tr = document.createElement('tr');
      var cells = [
        r.source || '—',
        r.configured ? (r.health || '—') : 'no account',
        r.hasToken ? 'yes' : 'no',
        r.hasRefreshCookie ? 'yes' : 'no',
        String(r.relogins || 0),
        r.coolingUntil && r.coolingUntil > Date.now()
          ? Math.ceil((r.coolingUntil - Date.now()) / 1000) + 's'
          : '—',
        r.note || '',
      ];
      for (var i = 0; i < cells.length; i++) {
        var td = document.createElement('td');
        if (i === 1) {
          td.className = r.health === 'ok' ? 'pill ok' : (r.health === 'dead' || r.health === 'failing') ? 'pill bad' : 'pill info';
          td.textContent = cells[i];
        } else {
          td.textContent = cells[i];
        }
        tr.appendChild(td);
      }
      body.appendChild(tr);
    });
  }

  /** @param {string[]} lines @param {string} kind */
  function rcSay(lines, kind) {
    var box = $('rc-say');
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

  /* ── refresh cookie (admin only): paste path for the declared account ── */
  function setRefreshCookie() {
    var sel = select('rc-source');
    var box = input('rc-cookie');
    var value = box ? box.value.trim() : '';
    if (box) box.value = '';
    if (!value) { rcSay(['nothing to send — paste the __Secure-owui_refresh value first'], 'bad'); return; }
    fetch(HUB + '/upstream/accounts/refresh-cookie', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: sel ? sel.value : 'z.ai', cookie: value }),
    })
      .then(function (r) { return r.json().then(function (d) { return { s: r.status, d: d }; }); })
      .then(function (o) {
        if (o.s !== 200) {
          rcSay(['cookie refused: ' + keysReason(o.s, o.d || {})], 'bad');
          log('refresh cookie not set (HTTP ' + o.s + ')');
          return;
        }
        rcSay(['cookie held for ' + ((o.d && o.d.source) || 'z.ai') + ' — memory only, never echoed; the next refusal renews the bearer'], 'ok');
        log('refresh cookie set for ' + ((o.d && o.d.source) || 'z.ai') + ' — memory only');
        refresh();
      })
      .catch(function () { rcSay(['No hub answered — nothing was sent.'], 'bad'); });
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

  /** @param {string} id */
  function revokeUpKey(id) {
    if (!window.confirm('Revoke upstream token ' + id + '? Any chat call spending it stops at once.')) return;
    fetch(HUB + '/upstream/keys/revoke', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: id }),
    })
      .then(function (r) { return r.json().then(function (d) { return { s: r.status, d: d }; }); })
      .then(function (o) {
        if (o.s !== 200) {
          upSay(['revoke refused: ' + keysReason(o.s, o.d || {})], 'bad');
          log('upstream key ' + id + ' not revoked (HTTP ' + o.s + ')');
          return;
        }
        upSay(['revoked ' + id + ' — the hub dropped it from memory'], 'ok');
        log('upstream key ' + id + ' revoked');
        refresh();
      })
      .catch(function (e) {
        upSay(['revoke not sent — no hub answered (' + (e instanceof Error ? e.message : String(e)) + ')'], 'bad');
      });
  }

  /* ── start ─────────────────────────────────────────────────────── */
  function mount() {
    // Seed feature chips and upstream-key placeholders before the first poll,
    // so the panel has its shape even on a static copy.
    seedFeatures(null);
    seedUpKeys();
    wireToggles();
    wireSources();

    var go = button('akeygo');
    if (go) go.addEventListener('click', grabKey);
    var keyIn = input('akey');
    if (keyIn) keyIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') grabKey(); });

    var clr = button('a-clear');
    if (clr) clr.addEventListener('click', function () {
      var box = $('alog'); if (box) box.textContent = '';
      log('log cleared');
    });

    var reset = button('a-reset');
    if (reset) reset.addEventListener('click', function () {
      if (!hasHub) { log('drop partners: no hub to obey this (local only)'); return; }
      fetch(HUB + '/admin/session/clear', { method: 'POST', credentials: 'same-origin' })
        .then(function (r) {
          if (r.status === 401 || r.status === 403) {
            log('drop refused (HTTP ' + r.status + '): an admin session is needed');
            return;
          }
          return r.json().then(function (d) { log('dropped ' + d.dropped + ' partner session(s)'); });
        })
        .catch(function (e) { log('drop failed: ' + (e instanceof Error ? e.message : String(e))); });
    });

    var addPerson = button('pp-add');
    if (addPerson) addPerson.addEventListener('click', createPerson);
    var nameIn = input('pp-name');
    if (nameIn) nameIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') createPerson(); });

    var rcForm = $('rc-form');
    if (rcForm) rcForm.addEventListener('submit', function (e) { e.preventDefault(); setRefreshCookie(); });

    log('Settings tab ready — admin panel, polling ' + HUB + '/status every ' + STATUS_POLL_MS / 1000 + ' s.');
    refresh();
    setInterval(refresh, STATUS_POLL_MS);
    setInterval(function () { setText('s-up-time', uptime()); }, 1000);
  }

  // The dashboard shell calls registerDashEnter('tab-settings', fn) when this
  // tab is entered. The admin panel keeps polling regardless, so we mount once
  // on first entry.
  if (win.registerDashEnter) {
    var settingsMounted = false;
    win.registerDashEnter('tab-settings', function () {
      if (!settingsMounted) {
        settingsMounted = true;
        mount();
      }
    });
  }

  try {
    if (localStorage.getItem('glm2api.dash.tab') === 'tab-settings') mount();
  } catch { /* private mode */ }
})();
