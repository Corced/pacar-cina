// @ts-check
/* debug.js — the dashboard's Debug tab.
   A read-only mirror of /status (admin only) and /status/self (any role). It
   polls every 5 s and fills the honest-number panels with what the hub sent.
   Without an admin session, the admin-only blocks stay dashes and say why —
   the same rule every other page here follows. */

(function () {
  'use strict';

  /** window plus the AudioContext switches a browser may expose. */
  /** @typedef {Window & typeof globalThis & {
   *   webkitAudioContext?: typeof AudioContext,
   *   registerDashEnter?: (tabId: string, fn: () => void) => void
   * }} DebugWindow */

  /** @type {DebugWindow} */
  var win = /** @type {DebugWindow} */ (window);

  /** @param {string} id @returns {HTMLElement | null} */
  function $(id) { return document.getElementById(id); }

  /** @param {string} id @param {unknown} v */
  function set(id, v) {
    var el = $(id);
    if (!el) return;
    el.textContent = (v === undefined || v === null || v === '') ? '—' : String(v);
  }

  /** @param {string} msg */
  function log(msg) {
    var el = $('log');
    if (!el) return;
    var row = document.createElement('div');
    row.textContent = new Date().toLocaleTimeString() + ' — ' + msg;
    var first = el.firstElementChild;
    if (first) el.insertBefore(row, first); else el.appendChild(row);
    while (el.childElementCount > 40 && el.lastElementChild) el.removeChild(el.lastElementChild);
  }

  var HUB = location.origin;
  var POLL_MS = 5000;

  // Which admin-only blocks are we allowed to read? Determined by /session.
  /** @type {boolean | null} */ var adminOk = null;

  // Background-mode arm, same as the partner page.
  var armed = false;
  var ac = /** @type {AudioContext | null} */ (null), osc = null;
  function arm() {
    if (armed) { paintArm(); return; }
    try {
      var AC = win.AudioContext || win.webkitAudioContext;
      if (!AC) { armed = false; paintArm(); return; }
      ac = ac || new AC();
      if (ac.state === 'suspended') ac.resume();
      osc = ac.createOscillator();
      var g = ac.createGain();
      g.gain.value = 0.01;
      osc.frequency.value = 30;
      osc.connect(g); g.connect(ac.destination);
      osc.start();
      armed = true;
    } catch { armed = false; }
    paintArm();
  }
  function paintArm() {
    var el = $('arm');
    if (!el) return;
    if (armed) {
      el.className = 'warnbox';
      el.style.background = 'rgba(63,185,80,.1)';
      el.style.borderColor = 'rgba(63,185,80,.35)';
      el.style.color = 'var(--ok)';
      el.innerHTML = '<b>Background mode armed.</b> This tab will keep running while you work elsewhere.';
    } else {
      el.innerHTML = '<b style="color:var(--bad)">Tap anywhere to arm background mode</b> — until then this tab may be throttled or frozen when you switch away.';
    }
  }
  ['pointerdown', 'touchstart', 'keydown', 'click'].forEach(function (e) {
    win.addEventListener(e, arm, { passive: true });
  });
  paintArm();

  // Role pill.
  var who = $('who');
  if (who) { who.className = 'who'; who.textContent = 'no role chosen'; }

  // ── /session probe ──────────────────────────────────────────────────
  function probeSession() {
    fetch(HUB + '/session', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(function (r) { return r.json().catch(function () { return null; }); })
      .then(function (d) {
        adminOk = !!(d && d.ok && d.role && (d.role === 'admin' || d.role === 'superadmin'));
        if (who) {
          who.className = 'who' + (d && d.role ? ' ' + d.role : '');
          who.textContent = d && d.role ? d.role : 'no session';
        }
        if (!adminOk) log('Debug tab: /status is admin-only for this hub — the admin-only panels below are dashes.');
      })
      .catch(function () {
        adminOk = false;
        log('Debug tab: no hub answered /session, so the admin-only panels are dashes.');
      });
  }

  // ── /status (admin) + /status/self (any) ─────────────────────────────
  /** @param {any} d */
  function fillSelf(d) {
    var you = d.you || null;
    var pool = d.poolNow || null;

    set('d-s-self-role', d.role || null);
    set('d-s-self-name', you ? (you.name || null) : null);
    set('d-s-self-addr', you ? you.address : null);
    var off = (you && typeof you.offered === 'boolean') ? you.offered : null;
    var pill = $('d-s-self-offered');
    if (pill) {
      pill.className = 'pill' + (off === true ? ' ok' : off === null ? ' warn' : '');
      pill.textContent = off === true ? 'offered' : off === false ? 'not offered' : 'not reported';
    }
    set('d-s-self-sockets', num(you, 'sockets'));
    set('d-s-self-mints', num(you, 'mints'));
    var since = num(you, 'since');
    set('d-s-self-since', since ? new Date(since).toLocaleString() : null);

    set('d-s-self-tokens', num(pool, 'tokens'));
    set('d-s-self-target', num(pool, 'target'));
    set('d-s-self-low', num(pool, 'lowwater'));
    set('d-s-self-inflight', num(pool, 'inflight'));
    set('d-s-self-online', num(pool, 'online'));
    set('d-s-self-minted', num(pool, 'minted'));
    set('d-s-self-failed', num(pool, 'failed'));
  }

  /** @param {any} obj @param {string} key @returns {number | null} */
  function num(obj, key) {
    if (!obj) return null;
    var v = obj[key];
    return (typeof v === 'number' && isFinite(v)) ? v : null;
  }

  /** @param {any} d */
  function fillStatus(d) {
    if (!d || typeof d !== 'object') return;

    // Hub block (admin only).
    if (adminOk) {
      set('d-s-mode', d.mode || 'direct');
      set('d-s-listen', d.port != null ? ':' + d.port : '—');
      var dep = d.deploy || {};
      set('d-s-ep', dep.apiBase || (location.origin + '/v1'));
      set('d-s-ws', (dep.wsBase || (location.origin.replace(/^http/, 'ws'))) + '/minter/ws');
      set('d-s-store', d.tokenCount != null ? d.tokenCount + ' tokens' : '—');
      set('d-s-user', d.userName || '—');
      set('d-s-fe', d.feVersion || '—');
      set('d-s-sessions', d.activeSessions != null ? d.activeSessions : '0');
      set('d-s-expired', d.expiredSessions != null ? d.expiredSessions : '0');
      set('d-s-authmode', d.authMode || '—');
      set('d-s-wsauth', d.wsAuth || '—');

      if (d.minter) {
        var m = d.minter;
        set('d-p-online', m.online);
        set('d-p-served', m.served);
        set('d-p-inflight', m.inflight);
        set('d-p-ips', m.egressIps || '—');
        set('d-p-timeout', m.jobTimeoutMs != null ? m.jobTimeoutMs + ' ms' : '—');
        set('d-p-spread', m.spread || '—');
      }

      if (d.pool) {
        var p = d.pool;
        set('d-t-avail', p.available);
        set('d-t-target', p.target);
        set('d-t-low', p.lowwater);
        set('d-t-used', p.consumed);
        set('d-t-expired', p.expired != null ? p.expired : 0);
        set('d-t-ttl', p.ttlMs != null ? Math.round(p.ttlMs / 60000) + ' min' : '—');
        set('d-t-donated', (p.donatedTokens || 0) + ' tokens + ' + (p.donatedSessions || 0) + ' sessions');
        var tl = $('d-t-lifecycle');
        if (tl) {
          var below = p.available != null && p.lowwater != null ? p.available <= p.lowwater : !!p.low;
          tl.textContent = 'Life cycle: an entry is usable for ' + (p.ttlMs != null
            ? Math.round(p.ttlMs / 60000) + ' minutes' : 'a set time')
            + ', then the sweep moves it to expired (' + (p.expired || 0) + ' so far, '
            + (p.consumed || 0) + ' consumed). ' + (below ? 'Below low-water: the hub is asking '
            + 'partners for more now.' : 'Above low-water, so nothing extra is being asked for.')
            + ' Nothing spends an entry yet — there is no live upstream to spend it on.';
        }
        var pct = p.target ? Math.min(100, Math.round((p.available / p.target) * 100)) : 0;
        var bar = $('d-t-bar');
        if (bar) bar.style.width = pct + '%';
        var wrap = $('d-t-bar-wrap');
        if (wrap) wrap.className = 'bar-meter' + (p.available <= p.lowwater ? ' low' : '');
      }

      if (d.upstream) set('d-u-config', d.upstream.configured ? 'yes' : 'no');
      if (d.chat) {
        set('d-u-req', d.chat.requests);
        set('d-u-ok', d.chat.ok);
        set('d-u-bad', d.chat.failed);
        set('d-u-model', d.chat.lastModel || '—');
        set('d-u-status', d.chat.lastStatus == null ? '—' : d.chat.lastStatus);
        set('d-u-spent', d.chat.poolSpent == null ? '—' : d.chat.poolSpent);
        set('d-u-throttled', d.chat.throttled == null ? '—' : d.chat.throttled);
      }
      if (d.chatLimit) set('d-u-inflight', d.chatLimit.inFlight + ' / ' + d.chatLimit.concurrency);
      if (d.egress) {
        var eg = d.egress;
        var egressMode = String(eg.mode || '');
        var active = egressMode === 'proxy' || egressMode === 'tor';
        var modeEl = $('d-e-mode');
        if (modeEl) {
          modeEl.className = 'pill' + (active ? ' ok' : egressMode === 'direct' ? '' : ' warn');
          var dot = document.createElement('span');
          dot.className = 'dot' + (active ? ' on' : '');
          modeEl.innerHTML = '';
          modeEl.appendChild(dot);
          modeEl.appendChild(document.createTextNode(egressMode || 'not reported'));
        }
        set('d-e-routes', eg.routes);
        set('d-e-dead', eg.dead);
        var noteEl = $('d-e-note');
        if (noteEl) noteEl.textContent = eg.lastError ? 'Last egress error: ' + eg.lastError : '';
      }
      if (d.donationLimit) {
        set('d-d-verifying', d.donationLimit.verifying + ' / ' + d.donationLimit.concurrency);
        set('d-d-throttled', d.donationLimit.throttled);
      }
      if (d.captcha) {
        set('d-cv-count', d.captcha.checked);
        set('d-cv-valid', d.captcha.valid);
        set('d-cv-invalid', d.captcha.invalid);
      }

      // Partners list (admin only).
      if (Array.isArray(d.partners)) {
        var body = $('d-pt-body');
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
        for (var i = 0; i < d.partners.length; i++) {
          var p = d.partners[i];
          var tr = document.createElement('tr');
          var cells = [
            [p.id, 'mono'],
            [p.person || '—', ''],
            [p.ip || '—', 'mono'],
            [p.role || 'anon', ''],
            ['v' + (p.proto || '?'), ''],
            [p.mints != null ? p.mints : 0, '']
          ];
          for (var j = 0; j < cells.length; j++) {
            var td = document.createElement('td');
            if (cells[j][1]) td.className = cells[j][1];
            td.textContent = String(cells[j][0]);
            tr.appendChild(td);
          }
          body.appendChild(tr);
        }
      }
    }

    // Model catalog summary (any role that can read /status).
    if (Array.isArray(d.models)) {
      var bases = [];
      for (var i = 0; i < d.models.length; i++) {
        var id = d.models[i];
        var after = id.indexOf('/') >= 0 ? id.slice(id.indexOf('/') + 1) : id;
        var base = after;
        ['-think', '-search', '-deepresearch'].forEach(function (sfx) {
          if (base.slice(-sfx.length) === sfx) base = base.slice(0, -sfx.length);
        });
        if (bases.indexOf(base) < 0) bases.push(base);
      }
      set('d-m-bases', bases.join(' · ') || '—');
      set('d-m-count', d.models.length + ' ids');
    }
  }

  function refresh() {
    fetch(HUB + '/status', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(function (r) {
        var ct = r.headers.get('content-type') || '';
        if (ct.indexOf('json') === -1) throw new Error('no JSON at /status');
        if (r.status === 401) { log('Debug: /status returned 401 — no session, or not admin.'); return null; }
        if (r.status === 403) { log('Debug: /status returned 403 — not the admin role.'); return null; }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (d) {
        if (d) fillStatus(d);
      })
      .catch(function (e) {
        log('Debug: /status not readable — ' + (e && e.message ? e.message : 'unreachable'));
      });

    fetch(HUB + '/status/self', { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } })
      .then(function (r) {
        return r.text().then(function (t) {
          var d = null;
          try { d = JSON.parse(t); } catch { /* static host */ }
          return { status: r.status, d: d };
        });
      })
      .then(function (o) {
        if (!o.d || typeof o.d !== 'object') {
          log('Debug: /status/self did not answer JSON — self block stays dashes.');
          return;
        }
        if (o.status !== 200 || !o.d.ok) {
          log('Debug: /status/self returned HTTP ' + o.status + ' — self block stays dashes.');
          return;
        }
        fillSelf(o.d);
      })
      .catch(function () {
        log('Debug: /status/self not reachable — self block stays dashes.');
      });
  }

  if (win.registerDashEnter) {
    win.registerDashEnter('tab-debug', function () {
      probeSession();
      refresh();
    });
  }

  probeSession();
  refresh();
  setInterval(refresh, POLL_MS);

  log('Debug tab ready — reads /status and /status/self every 5 s, admin-only panels are dashes without an admin session.');
})();
