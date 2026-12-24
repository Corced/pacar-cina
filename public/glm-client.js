// @ts-check
/* glm-client.js — clean-room rebuild of the minter page's captcha client.
 *
 * What the original does (observed in capture/how-it-works.md):
 *   - exposes a global `GLM` object
 *   - mintCaptchaSerialized(): loads the Aliyun captcha SDK, runs it in a
 *     hidden off-screen container, resolves with a serialized captcha param
 *   - the minter page then ships that param back to the hub over WebSocket
 *
 * This rebuild keeps that shape. The real Aliyun SDK needs a scene config
 * from the upstream site plus its live endpoints, so this file has two modes:
 *
 *   1. REAL mode — the scene comes from GET /config on the hub that served
 *      this page ({scene, prefix, region, lang, sdkUrl}), which the hub fills
 *      from its environment with the captured originals as defaults. An
 *      embedder that sets window.GLM_MINT_SCENE first overrides that. The SDK
 *      is then loaded and the widget runs hidden, as the original page does.
 *   2. DEMO mode — no hub answered (a plain static host): it simulates one
 *      mint cycle with a realistic duration, so the page can still be
 *      exercised. It says so; it never pretends to have minted for real.
 *
 * Nothing here talks to any upstream until REAL mode is configured.
 */
(function () {
  'use strict';

  /** The scene block the widget needs: hub /config's captcha, or window.GLM_MINT_SCENE.
   *  `mode` names the Aliyun widget layout: 'popup' (a button opens the challenge,
   *  the minter's shape) or 'embed' (the challenge sits inline in the element,
   *  what z.ai's own sign-in page draws). */
  /** @typedef {{ scene: string, prefix: string, region?: string, lang?: string, sdkUrl?: string, mode?: string, from?: string }} Scene */

  /** The options object this file hands the Aliyun SDK: the same shape the z.ai
   *  site's popupCaptcha passes (no captchaVerifyCallback — that switch selects
   *  the SDK's verifyType 2.0 path, whose callback object is the failover
   *  blob F002-rejected upstream; verifyType 3.0 answers through `success`). */
  /** @typedef {{
   *   SceneId: string, prefix: string, mode: string, element: string, button?: string,
   *   region: string, language: string,
   *   success: (param: any) => void,
   *   fail: (reason: any) => void,
   *   onError: (reason: any) => void,
   *   onClose: () => void,
   *   getInstance: (i: any) => void,
   *   slideStyle: { width: number, height: number }
   * }} AliyunOptions */

  /** The surface this file puts on window; the minter page calls mintCaptchaSerialized. */
  /** @typedef {{
   *   version: string,
   *   uuid: () => string,
   *   mintCaptcha: (scene: Scene) => Promise<any>,
   *   mintCaptchaSerialized: (sceneOverride?: string) => Promise<string>,
   *   mintCaptchaIn: (host: HTMLElement, sceneOverride?: string, modeOverride?: string) => Promise<string>,
   *   GLMError: (message: string, code?: number) => Error & { code?: number }
   * }} GlmClient */

  /** window plus what this page reads off it and puts on it. */
  /** @typedef {Window & {
   *   GLM_HUB_URL?: string,
   *   GLM_MINT_SCENE?: { scene: string, prefix: string, region?: string, lang?: string, sdkUrl?: string },
   *   AliyunCaptchaConfig?: { region?: string, prefix?: string, verifyType?: string },
   *   initAliyunCaptcha?: (opts: AliyunOptions) => void,
   *   GLM?: GlmClient
   * }} ClientWindow */

  var win = /** @type {ClientWindow} */ (/** @type {unknown} */ (window));

  var SDK_URL = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
  var OFFSCREEN_STYLE = 'position:absolute;left:-99999px;top:-99999px;width:0;height:0;overflow:hidden;pointer-events:none';
  var MINT_TIMEOUT_MS = 45000;

  /* Where the widget's settings come from, in order:
   *   1. window.GLM_MINT_SCENE — an embedder that pins the scene itself wins.
   *   2. GET /config on this origin — the hub's answer, which is env-driven
   *      server-side and falls back to the captured original values.
   *   3. nothing — the page keeps working in demo mode rather than pretending.
   * So a static deploy with no hub behaves exactly as before (demo), and a hub
   * deploy runs the real widget with whatever the operator configured. */
  /** @type {Promise<Scene | null> | null} */ var configPromise = null;

  /** @returns {Promise<Scene | null>} */
  function loadConfig() {
    if (configPromise) return configPromise;
    if (win.GLM_MINT_SCENE && win.GLM_MINT_SCENE.scene) {
      var pinned = {
        scene: win.GLM_MINT_SCENE.scene,
        prefix: win.GLM_MINT_SCENE.prefix,
        region: win.GLM_MINT_SCENE.region || 'sgp',
        lang: win.GLM_MINT_SCENE.lang || 'en',
        sdkUrl: win.GLM_MINT_SCENE.sdkUrl || SDK_URL,
        from: 'window.GLM_MINT_SCENE',
      };
      if (pinned.scene && pinned.prefix) { configPromise = Promise.resolve(pinned); return configPromise; }
    }
    var base = HUB_BASE();
    configPromise = fetch(base + '/config', { headers: { accept: 'application/json' } })
      .then(function (r) {
        var ct = r.headers.get('content-type') || '';
        if (ct.indexOf('json') === -1) throw GLMError('not a hub');
        return r.json();
      })
      .then(function (d) {
        if (!d || !d.captcha || !d.captcha.scene || !d.captcha.prefix) return null;
        return {
          scene: d.captcha.scene,
          prefix: d.captcha.prefix,
          region: d.captcha.region || 'sgp',
          lang: d.captcha.lang || 'en',
          sdkUrl: d.captcha.sdkUrl || SDK_URL,
          from: 'hub /config',
        };
      })
      .catch(function () { return null; });   // no hub: demo mode, as before
    return configPromise;
  }

  // The origin this script came from, so /config is asked of the page's hub
  // and never of some other host.
  function HUB_BASE() {
    if (win.GLM_HUB_URL) return String(win.GLM_HUB_URL).replace(/\/$/, '');
    return '';
  }


  /** @param {string} message @param {number} [code] @returns {Error & { code?: number }} */
  function GLMError(message, code) {
    var e = /** @type {Error & { code?: number }} */ (new Error(message));
    e.name = 'GLMError';
    e.code = code || 502;
    return e;
  }

  /** @returns {string} */
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  /** @param {number} minSec @param {number} maxSec @returns {number} */
  function jitter(minSec, maxSec) {
    return Math.round((minSec + Math.random() * (maxSec - minSec)) * 1000);
  }

  /* ---- hidden-element plumbing (mirrors the observed DOM behaviour) ---- */

  /** The SDK parks its widget instance on this object, which is all `instance` is. */
  /** @param {Document} doc @returns {{ el: HTMLElement, btn: HTMLElement | null, instance?: any }} */
  function ensureEls(doc) {
    var el = doc.getElementById('glm-captcha-el');
    if (!el) {
      el = doc.createElement('div');
      el.id = 'glm-captcha-el';
      el.setAttribute('style', OFFSCREEN_STYLE);
      doc.body.appendChild(el);
    }
    var btn = doc.getElementById('glm-captcha-btn');
    if (!btn) {
      btn = doc.createElement('button');
      btn.id = 'glm-captcha-btn';
      btn.setAttribute('aria-hidden', 'true');
      btn.setAttribute('style', 'position:absolute;left:-99999px;top:-99999px;width:1px;height:1px;opacity:0');
      doc.body.appendChild(btn);
    }
    return { el: el, btn: btn };
  }

  /* ---- REAL mode: run the widget hidden and resolve the param ---- */

  /** @param {Scene} scene @param {{ el: HTMLElement, btn: HTMLElement | null, instance?: any }} els
   *  @param {ClientWindow} fwin the document the widget lives in (a fresh
   *  hidden iframe for the minter, the page itself for the visible sign-in one)
   *  @param {Document} fdoc
   *  @returns {Promise<any>} */
  function runWidget(scene, els, fwin, fdoc) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (!done) { done = true; reject(GLMError('captcha mint timeout')); }
      }, MINT_TIMEOUT_MS);
      /** @param {any} err @param {any} [param] */
      function settle(err, param) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve(param);
      }
      /** @param {any} why */
      function failWith(why) {
        settle(GLMError('captcha failed: ' + (why && (why.code || why.msg) || String(why || 'unknown'))));
      }
      var embed = scene.mode === 'embed';
      function click() {
        if (!done && els.btn) els.btn.click();
      }
      var fails = 0;

      // The SDK reads this when the script runs, to pick its region, appkey and
      // device endpoints; handing region/prefix to initAliyunCaptcha is too late
      // for that first pass. The site's own widget sets it before loading too.
      fwin.AliyunCaptchaConfig = { region: scene.region || 'sgp', prefix: scene.prefix };
      var s = fdoc.createElement('script');
      s.src = scene.sdkUrl || SDK_URL;
      s.onload = function () {
        try {
          // Exactly the option shape the z.ai site passes: popup keeps the
          // button-triggered popupCaptcha shape; embed is the sign-in page's
          // inline widget (no button, the element itself draws the challenge).
          // Neither passes captchaVerifyCallback: its presence selects the 2.0
          // path and makes the SDK hand back the failover object
          // {sceneId, certifyId, deviceToken, data} instead, which chat.z.ai
          // rejects (F002). verifyType 3.0 answers through `success` with the
          // btoa({certifyId, sceneId, isSign, securityToken}) blob.
          /** @type {AliyunOptions} */
          var opts = {
            SceneId: scene.scene,
            prefix: scene.prefix,
            mode: embed ? 'embed' : 'popup',
            element: '#' + els.el.id,
            region: scene.region || 'sgp',
            language: scene.lang || 'en',
            success: function (param) { settle(null, param); },
            // The site restarts the challenge on `fail` rather than rejecting;
            // two restarts then give up so a deterministic failure cannot spin.
            // Embed has no trigger button to restart it, so the widget's own UI
            // retries and the third `fail` rejects.
            fail: function (reason) {
              if (done) return;
              if (fails++ >= 2) failWith(reason);
              else if (!embed) setTimeout(click, 300);
            },
            onError: function (reason) { failWith(reason); },
            onClose: function () { settle(GLMError('captcha closed before it verified')); },
            getInstance: function (i) {
              els.instance = i;
              // Popup mode binds the challenge to button.onclick; the site
              // clicks as soon as the instance resolves, and clicking earlier
              // (before the async verifyType 3.0 init settles) gets an error.
              if (!embed) click();
            },
            slideStyle: { width: 320, height: 40 },
          };
          if (!embed && els.btn) opts.button = '#' + els.btn.id;
          /** @type {(opts: AliyunOptions) => void} */ (fwin.initAliyunCaptcha)(opts);
          // If getInstance never fires, nudge the trigger a few times at
          // growing gaps. Never a loop: each click can restart the challenge.
          var waits = [3000, 8000, 10000, 10000];
          if (!embed) (function poke(i) {
            if (done || i >= waits.length) return;
            setTimeout(function () { click(); poke(i + 1); }, waits[i]);
          })(0);
        } catch (e) {
          settle(GLMError('captcha fail: ' + (e instanceof Error ? e.message : String(e))));
        }
      };
      s.onerror = function () { settle(GLMError('Aliyun SDK load failed')); };
      fdoc.head.appendChild(s);
    });
  }

  /** @param {Scene} scene @returns {Promise<any>} */
  function mintCaptcha(scene) {
    // One fresh hidden iframe per mint: the widget takes over its document
    // after the first success, so re-initialising it in the parent page (or on
    // a new element in the same document) silently never answers again. The
    // hub saw one mint per partner page, then timeouts; a fresh document each
    // time mints every time (probe 2026-12: same page 1/3, iframe 3/3).
    return new Promise(function (resolve, reject) {
      var frame = document.createElement('iframe');
      frame.src = 'about:blank';
      frame.setAttribute('aria-hidden', 'true');
      frame.setAttribute('tabindex', '-1');
      frame.setAttribute('style', 'position:absolute;left:-99999px;top:-99999px;width:400px;height:400px;border:0');
      frame.onload = function () {
        var fwin = /** @type {ClientWindow} */ (/** @type {unknown} */ (frame.contentWindow));
        var fdoc = frame.contentDocument;
        if (!fwin || !fdoc || !fdoc.body) {
          frame.remove();
          reject(GLMError('captcha iframe unavailable'));
          return;
        }
        runWidget(scene, ensureEls(fdoc), fwin, fdoc).then(
          function (param) { frame.remove(); resolve(param); },
          function (err) { frame.remove(); reject(err); }
        );
      };
      document.body.appendChild(frame);
    });
  }

  /* ---- DEMO mode: a simulated mint cycle (no upstream calls) ---- */

  /** @returns {Promise<any>} */
  function mintCaptchaSimulated() {
    return new Promise(function (resolve) {
      setTimeout(function () {
        resolve({
          captchaVerifyParam: 'sim:' + uuid(),
          demo: true,
        });
      }, jitter(1.4, 3.8)); // realistic mint duration, jittered
    });
  }

  /* ---- public surface (what the minter page calls) ---- */

  /** @param {string} [sceneOverride] @returns {Promise<string>} */
  function mintCaptchaSerialized(sceneOverride) {
    return loadConfig().then(function (scene) {
      // A job may name the scene the hub's chain chose. Only the scene changes:
      // prefix, region, sdkUrl and appkey belong to the same Aliyun account, so
      // honouring the scene keeps the widget the hub will verify against.
      if (scene && sceneOverride && sceneOverride !== scene.scene) {
        scene = {
          scene: String(sceneOverride),
          prefix: scene.prefix,
          region: scene.region,
          lang: scene.lang,
          sdkUrl: scene.sdkUrl,
          from: 'job',
        };
      }
      if (scene && scene.scene && scene.prefix) {
        return mintCaptcha(scene).then(function (param) {
          // Already a JSON string from the SDK; re-wrapping would double-encode.
          return typeof param === 'string' ? param : JSON.stringify(param);
        });
      }
      return mintCaptchaSimulated().then(function (param) {
        return JSON.stringify(param);
      });
    });
  }

  /* The same widget, but drawn inside `host` where a person can see and solve
   * it. The minter page runs it offscreen because nobody is there; the sign-in
   * and contribution forms are the opposite case, so they get their own element
   * and button. Demo mode is refused here: a `sim:` param would only ever earn
   * a 422 (or a login refusal) from the hub, and pretending otherwise would be
   * the fake the project forbids.
   *
   * `sceneOverride` is the widget the upstream's own sign-in draws, which is
   * not necessarily the scene this hub mints with — a param solved for the
   * wrong scene is refused by the site that asked for it.
   *
   * ponytail: the SDK answers once per document, so a second solve on the same
   * page is refused with a request to reload rather than left sitting idle
   * until the mint timeout. One solve per page load covers both flows here. */
  var inlineSeq = 0;
  var inlineUsed = false;
  /** @param {HTMLElement} host @param {string} [sceneOverride] @param {string} [modeOverride] @returns {Promise<string>} */
  function mintCaptchaIn(host, sceneOverride, modeOverride) {
    if (inlineUsed) {
      return Promise.reject(GLMError('this page already solved its captcha; reload it to solve another'));
    }
    return loadConfig().then(function (scene) {
      if (scene && sceneOverride && sceneOverride !== scene.scene) {
        // Only the scene moves: prefix, region and appkey are the Aliyun
        // account's, and the SDK reads them before init.
        scene = {
          scene: String(sceneOverride),
          prefix: scene.prefix,
          region: scene.region,
          lang: scene.lang,
          sdkUrl: scene.sdkUrl,
          mode: scene.mode,
          from: 'requested scene',
        };
      }
      if (scene && modeOverride) {
        scene = {
          scene: scene.scene,
          prefix: scene.prefix,
          region: scene.region,
          lang: scene.lang,
          sdkUrl: scene.sdkUrl,
          mode: String(modeOverride),
          from: scene.from,
        };
      }
      if (!scene || !scene.scene || !scene.prefix) {
        return Promise.reject(GLMError('no captcha scene configured, so there is nothing to solve'));
      }
      var stale = host.querySelectorAll('.glm-captcha-inline');
      for (var i = 0; i < stale.length; i++) stale[i].remove();
      var n = ++inlineSeq;
      var el = document.createElement('div');
      el.id = 'glm-captcha-inline-' + n;
      el.className = 'glm-captcha-inline';
      host.appendChild(el);
      var btn = null;
      // A popup scene needs a trigger button; an embed scene draws the
      // challenge inside `el` itself, with no button to click.
      if (scene.mode !== 'embed') {
        btn = document.createElement('button');
        btn.id = 'glm-captcha-inline-btn-' + n;
        btn.className = 'glm-captcha-inline';
        btn.type = 'button';
        btn.textContent = 'solve the captcha';
        host.appendChild(btn);
      }
      var busy = btn ? [el, btn] : [el];
      return runWidget(scene, { el: el, btn: btn }, win, document).then(function (param) {
        inlineUsed = true;
        // The SDK hands back the param as a JSON string already; wrapping that
        // would double-encode it, so only an object is serialized.
        return typeof param === 'string' ? param : JSON.stringify(param);
      }, function (err) {
        // Leave nothing half-drawn for the next attempt to collide with.
        for (var j = 0; j < busy.length; j++) busy[j].remove();
        throw err;
      });
    });
  }

  win.GLM = {
    version: '0.1.0-cleanroom',
    uuid: uuid,
    mintCaptcha: mintCaptcha,
    mintCaptchaSerialized: mintCaptchaSerialized,
    mintCaptchaIn: mintCaptchaIn,
    GLMError: GLMError,
  };
})();
