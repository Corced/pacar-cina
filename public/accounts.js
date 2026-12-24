// @ts-check
/* accounts.js — the dashboard's Accounts tab.
   The donation flow plus the shared upstream bearer tokens. It keeps the same
   honest behaviour the old partner page had: nothing is sent when there is no
   hub, the token input is cleared the moment the gate answers, and the upstream
   pool shows metadata only. */

(function () {
  'use strict';

  /** window plus the AudioContext switches a browser may expose. */
  /** @typedef {Window & typeof globalThis & {
   *   webkitAudioContext?: typeof AudioContext
   * }} AccountsWindow */

  /** @type {AccountsWindow} */
  var win = /** @type {AccountsWindow} */ (window);

  /** @param {string} id @returns {HTMLElement | null} */
  function $(id) { return document.getElementById(id); }

  /** @param {string} id @returns {HTMLInputElement | null} */
  function input(id) { return /** @type {HTMLInputElement | null} */ ($(id)); }

  /** @param {string} id @returns {HTMLSelectElement | null} */
  function select(id) { return /** @type {HTMLSelectElement | null} */ ($(id)); }

  /** @param {string} id @returns {HTMLButtonElement | null} */
  function button(id) { return /** @type {HTMLButtonElement | null} */ ($(id)); }

  var HUB = location.origin;

  /** @typedef {{ id: string, source: string, uses: number | null, health: string }} UpKey */

  /** @param {string} msg */
  function log(msg) {
    var el = $('log');
    if (!el) return;
    var row = document.createElement('div');
    row.textContent = new Date().toLocaleTimeString() + ' — ' + msg;
    // el.firstChild is a ChildNode | null; insertBefore wants a Node. Use the
    // element-child form so the type checker is happy and the runtime is the
    // same when there is a first child.
    var first = el.firstElementChild;
    if (first) el.insertBefore(row, first); else el.appendChild(row);
    while (el.childElementCount > 40 && el.lastElementChild) el.removeChild(el.lastElementChild);
  }

  /* ── background-mode arm, same trick as the partner page ───────── */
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

  /* ── role pill, same shape as the partner page ─────────────────── */
  var who = $('who');
  if (who) {
    who.className = 'who';
    who.textContent = 'no role chosen';
  }

  /* ── uptime counter ────────────────────────────────────────────── */
  var uptimeStart = Date.now();
  var uptimeEl = $('uptime');
  if (uptimeEl) {
    var upBox = uptimeEl;
    setInterval(function () {
      var s = Math.floor((Date.now() - uptimeStart) / 1000);
      upBox.textContent = s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's';
    }, 1000);
  }

  /* ── shared upstream bearer tokens (same block as partner/admin) ─ */
  /* ok / unverified / dead / refused are the whole vocabulary. */

  /** @param {string} h @returns {HTMLElement} */
  function healthTag(h) {
    var el = document.createElement('span');
    el.className = 'tag ' + (h === 'ok' ? 'ok'
      : h === 'dead' || h === 'refused' ? 'bad'
        : h === 'unverified' ? 'info' : 'mut');
    el.textContent = h || '—';
    if (h === 'unverified') el.title = 'not yet proven: nothing has checked this token';
    return el;
  }

  /** @param {string[]} lines @param {string} kind */
  function keysSay(lines, kind) {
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

  /** @param {number} status @param {any} d @returns {string} */
  function keysReason(status, d) {
    var e = d && d.error;
    var why = typeof e === 'string' ? e : (e && (e.message || e.type)) || '';
    if (status === 409) {
      return why + (d && d.id ? ' (id ' + d.id + ', health ' + d.health + ')' : '');
    }
    return why || ('HTTP ' + status);
  }

  /** @param {UpKey[]} rows */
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
      var id = document.createElement('td');
      id.className = 'mono';
      id.textContent = k.id;
      tr.appendChild(id);
      var src = document.createElement('td');
      src.textContent = k.source;
      tr.appendChild(src);
      var health = document.createElement('td');
      health.appendChild(healthTag(k.health));
      tr.appendChild(health);
      var uses = document.createElement('td');
      uses.textContent = String(k.uses == null ? '—' : k.uses);
      tr.appendChild(uses);
      var acts = document.createElement('td');
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn';
      b.textContent = 'Revoke';
      (function (id) { b.addEventListener('click', function () { revokeKey(id); }); })(k.id);
      acts.appendChild(b);
      tr.appendChild(acts);
      body.appendChild(tr);
    }
  }

  function refreshKeys() {
    fetch(HUB + '/status/self', { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } })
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
          keysSay(['revoke refused: ' + keysReason(o.status, o.d)], 'bad');
          log('Upstream token ' + id + ' was not revoked (HTTP ' + o.status + ').');
          return;
        }
        keysSay(['revoked ' + id + ' — the hub dropped it from memory'], 'ok');
        log('Revoked upstream token ' + id + '.');
        refreshKeys();
      })
      .catch(function () { keysSay(['No hub answered — nothing was revoked.'], 'bad'); });
  }

  function contributeKey() {
    var sel = select('uk-source');
    var box = input('uk-key');
    var key = box ? box.value.trim() : '';
    if (!key) { keysSay(['nothing to send — paste a token first'], 'bad'); return; }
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
          if (box) box.value = '';
          keysSay(['held as ' + d.id + ' for ' + d.source + ' — health: ' + d.health].concat(checksOf(d)), '');
          log('Contributed an upstream token for ' + d.source + ': held as ' + d.id + ', health ' + d.health + '.');
          refreshKeys();
          return;
        }
        keysSay([keysReason(o.status, d)].concat(checksOf(d)), 'bad');
        log('The hub refused an upstream token: ' + keysReason(o.status, d) + ' (nothing was stored).');
      })
      .catch(function () {
        keysSay(['No hub on this origin — nothing was sent, and the token was not read anywhere.'], 'bad');
        log('No hub listening: the upstream token was not sent anywhere.');
        if (box) box.value = '';
      });
  }

  var ukForm = $('uk-form');
  if (ukForm) ukForm.addEventListener('submit', function (e) { e.preventDefault(); contributeKey(); });
  refreshKeys();

  /* ── contributed accounts: the same open door, for the email+password kind ── */
  /** @typedef {{ id: string, source: string, health: string, hasToken?: boolean,
   *   relogins?: number, coolingUntil?: number | null }} MyAccount */

  var uaStatus = $('ua-say');
  /** @param {string} text @param {string} kind */
  function uaSay(text, kind) {
    if (!uaStatus) return;
    uaStatus.textContent = text;
    uaStatus.style.color = kind === 'bad' ? 'var(--bad)' : kind === 'ok' ? 'var(--ok)' : 'var(--mut)';
  }

  /** @param {MyAccount[]} rows */
  function fillMyAccounts(rows) {
    var body = $('ua-my-body');
    if (!body) return;
    body.textContent = '';
    if (!rows || !rows.length) {
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 5;
      td.style.color = 'var(--mut)';
      td.textContent = 'no contributed account of yours is held';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    for (var i = 0; i < rows.length; i++) {
      var a = rows[i];
      var tr = document.createElement('tr');
      var id = document.createElement('td');
      id.className = 'mono';
      id.textContent = a.id;
      tr.appendChild(id);
      var src = document.createElement('td');
      src.textContent = a.source;
      tr.appendChild(src);
      var health = document.createElement('td');
      health.appendChild(healthTag(a.health));
      tr.appendChild(health);
      var rel = document.createElement('td');
      rel.textContent = String(a.relogins == null ? '—' : a.relogins);
      tr.appendChild(rel);
      var acts = document.createElement('td');
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn';
      b.textContent = 'Revoke';
      (function (id) { b.addEventListener('click', function () { revokeAccount(id); }); })(a.id);
      acts.appendChild(b);
      tr.appendChild(acts);
      body.appendChild(tr);
    }
  }

  function refreshMyAccounts() {
    fetch(HUB + '/status/self', { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !Array.isArray(d.myAccounts)) return;
        fillMyAccounts(d.myAccounts);
      })
      .catch(function () { /* no hub: leave the placeholder */ });
  }

  /** @param {string} id */
  function revokeAccount(id) {
    if (!window.confirm('Revoke contributed account ' + id + '? Its live session is dropped from the hub at once.')) return;
    fetch(HUB + '/upstream/accounts/revoke', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: id }),
    })
      .then(function (r) { return r.json().then(function (d) { return { status: r.status, d: d }; }); })
      .then(function (o) {
        if (o.status !== 200) {
          uaSay('revoke refused: ' + keysReason(o.status, o.d), 'bad');
          log('Contributed account ' + id + ' was not revoked (HTTP ' + o.status + ').');
          return;
        }
        uaSay('revoked ' + id + ' — the hub dropped the account and its session', 'ok');
        log('Revoked contributed account ' + id + '.');
        refreshMyAccounts();
      })
      .catch(function () { uaSay('No hub answered — nothing was revoked.', 'bad'); });
  }

  /* The scene the upstream's own sign-in draws. A param solved for another
   * scene is refused by the site that asked for it. Probed in the live
   * chat.z.ai bundle (prod-fe-1.2.111): AuthPage imports `C as q` from
   * captcha-D0LVr3lQ.js and calls initAliyunCaptcha({SceneId: q.SCENE_ID,
   * mode: q.MODE, element: '#captcha-element'}) — q is the embed scene
   * `36qgs6xb`, mode `embed`, no button. `didk33e0` (else `xswyjefn`) is the
   * chat completion popup (`ChatPage` imports it as `b`), not sign-in. See
   * docs/research/2026-12-22-live-zai-probe-log.md. */
  /** @type {Record<string, string>} */
  var ACCOUNT_SCENE = { 'z.ai': '36qgs6xb', cn: '' };

  /** @param {string} source @returns {string} */
  function captchaSceneFor(source) {
    var pinned = (glmWin.GLM_MINT_SCENE && glmWin.GLM_MINT_SCENE.scene) || '';
    // A param solved for the wrong scene is refused, so the sign-in scene
    // wins over a mint-scene pin: account login is the one flow that needs
    // the upstream's own sign-in widget.
    return String(ACCOUNT_SCENE[source] || pinned || '');
  }

  /** @param {string} source @returns {string} */
  function captchaModeFor(source) {
    // The z.ai sign-in page draws the challenge inline (mode 'embed'), with
    // no trigger button; popup is the minter's shape and stays the default.
    return ACCOUNT_SCENE[source] === '36qgs6xb' ? 'embed' : '';
  }

  /** @typedef {AccountsWindow & {
   *   GLM_MINT_SCENE?: { scene?: string },
   *   GLM?: { mintCaptchaIn: (host: HTMLElement, sceneOverride?: string, modeOverride?: string) => Promise<string> }
   * }} AccountGlmWindow */
  var glmWin = /** @type {AccountGlmWindow} */ (win);

  var uaBusy = false;
  var uaCaptchaHost = $('ua-captcha');

  function contributeAccount() {
    if (uaBusy) return;             // the widget is visible; a double tap must not send twice
    var sel = select('ua-source');
    var mail = input('ua-email');
    var pass = input('ua-password');
    var email = mail ? mail.value.trim() : '';
    var password = pass ? pass.value : '';
    var source = sel ? sel.value : 'z.ai';
    if (!email || !password) { uaSay('nothing to send — the hub needs both the email and the password', 'bad'); return; }
    uaBusy = true;
    uaSay('solve the captcha below — the credentials are sent only after it verifies', '');
    var solving = (glmWin.GLM && typeof glmWin.GLM.mintCaptchaIn === 'function' && uaCaptchaHost)
      ? glmWin.GLM.mintCaptchaIn(uaCaptchaHost, captchaSceneFor(source), captchaModeFor(source))
      : Promise.reject(new Error('the captcha widget did not load'));
    solving
      .then(function (param) {
        uaSay('asking the hub to log in and prove the account…', '');
        return fetch(HUB + '/upstream/accounts', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          // The solved param comes along so the login spends what the person
          // just solved, not an entry the pool had minted behind the scenes.
          body: JSON.stringify({ source: source, email: email, password: password, captchaParam: param }),
        });
      })
      .then(function (r) { return r.json().then(function (d) { return { status: r.status, d: d }; }); })
      .then(function (o) {
        uaBusy = false;
        var d = o.d || {};
        if (pass) pass.value = '';
        if (o.status === 200 && d && d.ok) {
          if (mail) mail.value = '';
          uaSay('held as ' + d.id + ' for ' + d.source + ' — the login answered, health: ' + d.health
            + (checksOf(d).length ? ' — ' + checksOf(d).join(' · ') : ''), 'ok');
          log('Contributed an account for ' + d.source + ': held as ' + d.id + '.');
          refreshMyAccounts();
          return;
        }
        if (o.status === 501) {
          // The hub cannot take this kind at all: the format checks passed and
          // would only bury the one thing to know under fragment soup.
          uaSay(keysReason(o.status, d), 'bad');
        } else if (d && d.operatorFix) {
          // The input was fine; the hub's declared login URL is not a login
          // endpoint. The error says it in one sentence — the passing format
          // checks would only bury that.
          uaSay(keysReason(o.status, d), 'bad');
        } else {
          uaSay(keysReason(o.status, d)
            + (checksOf(d).length ? ' — ' + checksOf(d).join(' · ') : ''), 'bad');
        }
        log('The hub refused a contributed account: ' + keysReason(o.status, d) + ' (nothing was stored).');
      })
      .catch(function (e) {
        uaBusy = false;
        var why = e && e.message ? e.message : 'the captcha did not solve';
        uaSay('nothing was sent: ' + why + '. Reload the page and solve the widget again.', 'bad');
        log('A contributed account was not sent: ' + why + '.');
        if (pass) pass.value = '';
      });
  }
  var uaForm = $('ua-form');
  if (uaForm) uaForm.addEventListener('submit', function (e) { e.preventDefault(); contributeAccount(); });
  refreshMyAccounts();

  /* ── donations ─────────────────────────────────────────────────── */
  var donateStatus = $('donate-status');
  /** @param {string} text @param {string} kind */
  function say(text, kind) {
    if (!donateStatus) return;
    donateStatus.textContent = text;
    donateStatus.style.color = kind === 'bad' ? 'var(--bad)' : kind === 'ok' ? 'var(--ok)' : 'var(--mut)';
  }

  var addForm = $('addform');
  if (addForm) {
    addForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var kind = (select('kind') || {}).value || 'token';
      var box = input('secret');
      if (!box || !box.value.trim()) { say('Nothing to add — paste a ' + kind + ' first.', 'bad'); return; }
      fetch(HUB + '/tokens', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: kind, value: box.value }),
      })
        .then(function (r) { return r.json().then(function (d) { return { status: r.status, body: d }; }, function () { return { status: r.status, body: null }; }); })
        .then(function (o) {
          if (o.status === 200 && o.body && o.body.ok) {
            say(o.body.duplicate
              ? 'Already held (fingerprint ' + o.body.fp + ') — nothing added twice.'
              : 'Handed to the hub (fingerprint ' + o.body.fp + '). ' + o.body.donated + ' held. It is being checked with Aliyun now — the answer appears in \"Yours\" below in a moment.', 'ok');
            log('Donated a ' + kind + ' — the hub kept the fingerprint only.');
            if (box) box.value = '';
            refreshContrib();
            return;
          }
          if (o.status === 401) { say('The hub refused: sign in at login.html first (partner key needed).', 'bad'); log('Donation refused — no partner session.'); return; }
          if (o.status === 403) { say('The hub refused: donating is for the partner or admin role.', 'bad'); log('Donation refused — wrong role.'); return; }
          if (o.status === 429) {
            var err = (o.body && o.body.error) || {};
            say('The hub is still checking ' + (err.limit || 4) + ' of your donations with Aliyun — wait '
              + (err.retry_after_seconds || 2) + 's, then paste again. Nothing was added.', 'bad');
            log('Donation refused — too many checks in flight for this account.');
            return;
          }
          var why = o.body && o.body.error;
          say('The hub refused: ' + (typeof why === 'string' ? why : (why && why.message) || ('HTTP ' + o.status)), 'bad');
          log('Donation refused — value kept out of the pool.');
        })
        .catch(function () {
          say('No hub on this origin — nothing was sent, and the value was discarded.', 'bad');
          log('No hub listening: the paste was not read anywhere.');
          if (box) box.value = '';
        });
    });
  }

  function refreshContrib() {
    fetch(HUB + '/tokens', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var t = $('c-tokens');
        var s = $('c-sessions');
        if (d && d.ok) {
          if (t) t.textContent = String(d.tokens);
          if (s) s.textContent = String(d.sessions);
          say((d.held || 0) + ' held: ' + (d.valid || 0) + ' valid, ' + (d.invalid || 0) + ' invalid, '
            + (d.unverified || 0) + ' unverified. ' + (d.note || ''), '');
        } else if (t && s) {
          t.textContent = '—'; s.textContent = '—';
        }
      })
      .catch(function () { /* no hub: leave the dashes */ });
    fetch(HUB + '/tokens?mine=1', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var box = $('c-mine');
        if (!box) return;
        if (d && d.ok && d.mine && d.mine.length) {
          box.textContent = d.mine.map(function (/** @type {any} */ m) {
            return String(m.kind) + ' ' + String(m.fp).slice(0, 8) + '…: ' + m.status;
          }).join(' · ');
        } else {
          box.textContent = (d && d.ok) ? 'nothing of yours held yet' : '';
        }
      })
      .catch(function () { /* no hub */ });
  }
  refreshContrib();

  log('Accounts tab ready - donations and upstream keys.');
})();
