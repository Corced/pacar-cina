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

  /** The scene block the widget needs: hub /config's captcha, or window.GLM_MINT_SCENE. */
  /** @typedef {{ scene: string, prefix: string, region?: string, lang?: string, sdkUrl?: string, from?: string }} Scene */

  /** The options object this file hands the Aliyun SDK: exactly the fields it sets. */
  /** @typedef {{
   *   SceneId: string, prefix: string, mode: string, element: string, button: string,
   *   region: string, language: string,
   *   captchaVerifyCallback: (param: any) => void,
   *   onBizResultCallback: () => void,
   *   getInstance: (i: any) => void,
   *   slideStyle: { width: number, height: number }
   * }} AliyunOptions */

  /** The surface this file puts on window; the minter page calls mintCaptchaSerialized. */
  /** @typedef {{
   *   version: string,
   *   uuid: () => string,
   *   mintCaptcha: (scene: Scene) => Promise<any>,
   *   mintCaptchaSerialized: (sceneOverride?: string) => Promise<string>,
   *   mintCaptchaIn: (host: HTMLElement) => Promise<string>,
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
  /** @returns {{ el: HTMLElement, btn: HTMLElement, instance?: any }} */
  function ensureEls() {
    var el = document.getElementById('glm-captcha-el');
    if (!el) {
      el = document.createElement('div');
      el.id = 'glm-captcha-el';
      el.setAttribute('style', OFFSCREEN_STYLE);
      document.body.appendChild(el);
    }
    var btn = document.getElementById('glm-captcha-btn');
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'glm-captcha-btn';
      btn.setAttribute('aria-hidden', 'true');
      btn.setAttribute('style', 'position:absolute;left:-99999px;top:-99999px;width:1px;height:1px;opacity:0');
      document.body.appendChild(btn);
    }
    return { el: el, btn: btn };
  }

  /** @param {string} [url] @returns {Promise<void>} */
  function loadSdk(url) {
    return new Promise(function (resolve, reject) {
      if (win.initAliyunCaptcha) return resolve();
      var s = document.createElement('script');
      s.src = url || SDK_URL;
      s.onload = function () {
        if (win.initAliyunCaptcha) resolve();
        else reject(GLMError('initAliyunCaptcha missing after SDK load'));
      };
      s.onerror = function () { reject(GLMError('Aliyun SDK load failed')); };
      document.head.appendChild(s);
    });
  }

  /* ---- REAL mode: run the widget hidden and resolve the param ---- */

  /** @param {Scene} scene @param {{ el: HTMLElement, btn: HTMLElement, instance?: any }} els
   *  @returns {Promise<any>} */
  function runWidget(scene, els) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (!done) { done = true; reject(GLMError('captcha mint timeout')); }
      }, MINT_TIMEOUT_MS);

      // The SDK reads this when the script runs, to pick its region, appkey and
      // device endpoints; handing region/prefix to initAliyunCaptcha is too late
      // for that first pass. The reference widget sets it before loading too.
      win.AliyunCaptchaConfig = { region: scene.region || 'sgp', prefix: scene.prefix };
      loadSdk(scene.sdkUrl).then(function () {
        try {
          /** @type {(opts: AliyunOptions) => void} */ (win.initAliyunCaptcha)({
            SceneId: scene.scene,
            prefix: scene.prefix,
            mode: 'popup',
            element: '#' + els.el.id,
            button: '#' + els.btn.id,
            region: scene.region || 'sgp',
            language: scene.lang || 'en',
            captchaVerifyCallback: function (param) {
              if (done) return;
              done = true;
              clearTimeout(timer);
              // The SDK calls this with its failover object when init failed
              // ({sceneId, certifyId, failover, err:{code}}). That is an error,
              // not a param: resolving it would put garbage in the pool.
              var err = param && param.err;
              if (err) reject(GLMError('captcha init failed: ' + (err.code || err.msg || 'unknown')));
              else resolve(param);
            },
            onBizResultCallback: function () {},
            getInstance: function (i) { els.instance = i; },
            slideStyle: { width: 320, height: 40 },
          });
          // Popup mode starts nothing until its trigger is clicked: the SDK only
          // binds the challenge to button.onclick, and only after its async init
          // exchange settles. Click a few times at growing gaps, never in a loop:
          // each click can restart the challenge, so retries are bounded.
          var waits = [1500, 8000, 10000, 10000];
          (function poke(i) {
            if (done || i >= waits.length) return;
            setTimeout(function () {
              if (done) return;
              els.btn.click();
              poke(i + 1);
            }, waits[i]);
          })(0);
        } catch (e) {
          if (!done) { done = true; clearTimeout(timer); reject(GLMError('captcha fail: ' + (e instanceof Error ? e.message : String(e)))); }
        }
      }).catch(function (e) {
        if (!done) { done = true; clearTimeout(timer); reject(e); }
      });
    });
  }

  /** @param {Scene} scene @returns {Promise<any>} */
  function mintCaptcha(scene) {
    return runWidget(scene, ensureEls());
  }

  /* ---- DEMO mode: a simulated mint cycle (no upstream calls) ---- */

  /** @returns {Promise<any>} */
  function mintCaptchaSimulated() {
    ensureEls(); // keep the same hidden DOM in place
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
   * page is the opposite case, so it gets its own element and button. Demo mode
   * is refused here: a `sim:` param would only ever earn a 422 from the hub,
   * and pretending otherwise would be the fake the project forbids. */
  /** @param {HTMLElement} host @returns {Promise<string>} */
  function mintCaptchaIn(host) {
    return loadConfig().then(function (scene) {
      if (!scene || !scene.scene || !scene.prefix) {
        return Promise.reject(GLMError('no captcha scene configured, so there is nothing to solve'));
      }
      var el = document.createElement('div');
      el.id = 'glm-captcha-inline';
      host.appendChild(el);
      var btn = document.createElement('button');
      btn.id = 'glm-captcha-inline-btn';
      btn.type = 'button';
      btn.textContent = 'solve the captcha';
      host.appendChild(btn);
      return runWidget(scene, { el: el, btn: btn }).then(function (param) {
        // The SDK hands back the param as a JSON string already; wrapping that
        // would double-encode it, so only an object is serialized.
        return typeof param === 'string' ? param : JSON.stringify(param);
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
