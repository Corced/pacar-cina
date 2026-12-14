// @ts-check
/* roles.js - the sign-in page's key field and the exchange behind it.
 *
 * Only login.html loads this now. The three single-purpose role pages it used
 * to mount (partner/user/admin) were replaced by the dashboard's tabs, each of
 * which carries its own copy of what it needs; what is left here is the one
 * flow that cannot be a tab, because it runs before there is a session.
 *
 * Everything here runs in the browser. The hub is the only thing that issues a
 * session, and this script must not pretend otherwise: when no hub answers it
 * says so instead of drawing a fake sign-in.
 */
const ROLES = (() => {

  /** window plus the switches a deployment can set before this script loads. */
  /** @typedef {Window & typeof globalThis & {
   *   GLM_HUB_URL?: string,
   *   GLM?: {
   *     mintCaptchaSerialized: () => Promise<any>,
   *     mintCaptchaIn: (host: HTMLElement) => Promise<string>,
   *   }
   * }} RolesWindow */

  var win = /** @type {RolesWindow} */ (/** @type {unknown} */ (window));

  const KEY = 'glm2api.role';
  const HUB = win.GLM_HUB_URL ? String(win.GLM_HUB_URL).replace(/\/$/, '') : '';

  /* The page each role opens after signing in. Every role gets the same 8-tab
   * dashboard; which tabs do anything is decided by the role gates on the routes
   * behind them, not by which page you land on. Kept in step with ROLE_HOME in
   * server/hub.mjs, which does the same after "/". */
  /** @type {Record<string, string>} */
  const HOME = {
    user: '/dashboard.html',
    partner: '/dashboard.html',
    admin: '/dashboard.html',
    superadmin: '/dashboard.html',
  };

  /* Is a hub on this origin? Asked once, cached, so the page can say which mode
   * it is in rather than guessing. A static host answers /session with HTML,
   * so the content-type is the tell. */
  /** @typedef {{ present: boolean, role: string | null }} HubProbe */

  /** @type {Promise<HubProbe> | null} */
  let hubProbe = null;
  /** @returns {Promise<HubProbe>} */
  function hub() {
    if (hubProbe) return hubProbe;
    hubProbe = fetch((HUB || '') + '/session', { headers: { accept: 'application/json' } })
      .then((r) => {
        const ct = r.headers.get('content-type') || '';
        if (ct.indexOf('json') === -1) throw new Error('not a hub');
        return r.json();
      })
      .then((d) => ({ present: true, role: d.role || null }))
      .catch(() => ({ present: false, role: null }));
    return hubProbe;
  }

  /** @param {string} r */
  function remember(r) {
    try { localStorage.setItem(KEY, r); } catch { /* private mode: fine */ }
  }

  /* ── login ─────────────────────────────────────────────────── */
  /* Where a gated page wanted to go. A deliberate redirect target from the hub,
   * so it is checked to be a same-origin path: anything absolute is ignored. */
  /** @param {string} fallback @returns {string} */
  function loginNext(fallback) {
    try {
      var q = new URLSearchParams(location.search).get('next');
      if (!q) return fallback;
      var dec = decodeURIComponent(q);
      return dec.charAt(0) === '/' && dec.charAt(1) !== '/' ? dec : fallback;
    } catch { return fallback; }
  }

  /* One key field and no role list. A page that lists the roles tells every
   * visitor how many there are and what each may do; the key already names its
   * role, so the hub resolves it (POST /session with {key} and no role). A
   * visitor with no key is the open role, which grants nothing but lending an
   * address. */
  function mountLogin() {
    var form = /** @type {HTMLFormElement | null} */ (document.getElementById('keyform'));
    var input = /** @type {HTMLInputElement} */ (document.getElementById('keyinput'));
    var guest = document.getElementById('keyguest');

    // Enter comes free: the box is a real <form>, which is also what password
    // managers and the browser's own "field outside a form" warning look for.
    if (form) form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      signIn(input ? input.value.trim() : '');
    });
    if (guest) guest.addEventListener('click', function (ev) { ev.preventDefault(); signIn(''); });

    // Say up front which mode this page is in.
    hub().then((h) => {
      if (h.present) {
        setSignNote('A hub answered on this origin. Paste the key you were given, or continue '
          + 'without one.', 'ok');
        // A hub that gates sign-in runs the widget on submit, not on load: the
        // Aliyun widget is a click, and an invisible one that never settles
        // would otherwise tie up the page for every visitor who only looks.
        fetch((HUB || '') + '/config', { headers: { accept: 'application/json' } })
          .then((r) => r.json())
          .then((c) => {
            if (c && c.captcha && c.captcha.loginRequired) {
              setSignNote('This hub asks every sign-in to solve a captcha. Paste your key, or '
                + 'continue without one.', 'ok');
            }
          })
          .catch(() => { /* /config absent: the gate is off and the POST will say so */ });
      } else {
        setSignNote('No hub on this origin, so nothing can be signed in here. Start it with '
          + '"npm run hub" and reload.', 'warn');
      }
    });
  }

  /* Solve the login widget and trade the param for a single-use ticket that
   * POST /session accepts. The widget is drawn where the person can see it —
   * the minter page's offscreen variant exists for a browser nobody is sitting
   * at, which is the opposite of a sign-in. */
  /** @returns {Promise<string>} a ticket, or a rejection when the widget will not solve */
  function solveLoginCaptcha() {
    const glm = win.GLM;
    if (!glm || typeof glm.mintCaptchaIn !== 'function') {
      return Promise.reject(new Error('the captcha widget did not load'));
    }
    const host = document.getElementById('captchahost');
    if (!host) return Promise.reject(new Error('the sign-in page has no place to put the captcha'));
    return Promise.resolve()
      .then(() => glm.mintCaptchaIn(host))
      .then((raw) => {
        // mintCaptchaIn resolves JSON-stringified param, as minter.js sends it.
        const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
        return fetch((HUB || '') + '/captcha/login/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ param: text }),
        });
      })
      .then((res) => res.json().then((d) => ({ status: res.status, d })))
      .then(({ status, d }) => {
        if (status === 200 && d && d.ticket) return d.ticket;
        // 422 = Aliyun said invalid, 503 = Aliyun unreachable. Both mean "not
        // solved"; the hub refuses to invent a ticket, so neither may we.
        throw new Error('captcha not accepted' + (d && d.status ? ' (' + d.status + ')' : ''));
      });
  }

  /** @param {string} key — the key, or '' for the open role */
  function signIn(key) {
    setSignNote('Asking the hub for a session…', 'mut');
    /** @type {{ key?: string, captchaTicket?: string }} */
    var body = {};
    if (key) body.key = key;
    // No name field: the key already says who the caller is, and the hub reads
    // the person off it. A name offered by a page would be checked, never
    // believed, so there is nothing for one to add here.
    var first = fetch((HUB || '') + '/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then((res) => res.json().then((d) => ({ status: res.status, d })));

    return first
      .then(({ status, d }) => {
        // The gate: a hub with it on refuses the key-only attempt with 401 and
        // says so plainly. Solve the widget, then retry the same body once with
        // the ticket — all three roles take this one path, and a re-auth after
        // an interruption does too, because it is the same POST.
        if (status === 401 && d && d.captcha === 'required') {
          setSignNote('Solve the captcha to continue…', 'mut');
          return solveLoginCaptcha().then((t) => fetch((HUB || '') + '/session', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...body, captchaTicket: t }),
          }).then((res) => res.json().then((dd) => ({ status: res.status, d: dd }))));
        }
        return { status, d };
      })
      .then(({ status, d }) => {
        if (status !== 200) throw new Error(d.error || ('HTTP ' + status));
        remember(d.role);
        setSignNote('Signed in as ' + d.role
          + (d.name ? ' (' + d.name + ')' : '') + '. ' + d.note + '.', 'ok');
        var go = document.getElementById('keygo');
        if (go) go.textContent = 'signed in';
        // A gated page sent us here with ?next=…; go there now that we may.
        // Otherwise go to the page this role owns, because signing in on the
        // front door and being left staring at it looks like nothing happened.
        var dest = loginNext(HOME[d.role] || '');
        if (dest) setTimeout(function () { location.href = dest; }, 350);
      })
      .catch((e) => setSignNote('Hub refused the session: ' + e.message, 'bad'));
  }

  /** @param {string} text @param {string} kind */
  function setSignNote(text, kind) {
    const el = document.getElementById('signnote');
    if (!el) return;
    el.textContent = text;
    el.className = kind === 'ok' ? 'note' : 'note';
    el.style.color = kind === 'bad' ? 'var(--bad)'
      : kind === 'warn' ? 'var(--warn)'
      : kind === 'ok' ? 'var(--ok)' : 'var(--mut)';
  }

  return { mountLogin };
})();
