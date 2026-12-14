# Changelog

This file carries the existing project history and adds the current spec-driven reorg entry.

---

## Existing history

[CARRIED FROM EXISTING PROJECT HISTORY — to be merged from the project's prior changelog rather than rewritten here. If the project has no prior changelog file, start the history from the project's documented milestones and gap closures, not from invented entries.]

If there is an existing changelog to carry, paste it above this section before committing. If there is none, replace this paragraph with the earliest verifiable milestones from the project, each tied to a real change or a real record in `docs/archive/HANDOFF.md`.

---

## 0.1.0 — spec-driven reorg

### Added
- `requirements.md`, `design.md`, `tasks.md`, `deploy.md`, `maintain.md`, and an SD1-shaped `AGENTS.md` for the active build.
- Captcha module and egress module added to scope, per the handoff §10 and §11.
- 8-tab dashboard shape added to scope, replacing the existing `public/` pages.
- Telemetry integrity fixes added to scope, per the handoff §13.
- Upstream boundary requirement added: the adapter must only use upstream access the operator is authorized to add to the pool, and must not impersonate the upstream's consumer web product.
- Python 3.12 + FastAPI + uvicorn recorded as a documented alternative target, per the handoff §4.
- Human-captcha sign-in gate (`TASK-02b`): `GLM_LOGIN_CAPTCHA=1` requires a solved Aliyun widget on `POST /session` for `admin`, `partner`, and `user` alike, and on a re-auth after an interrupted session. `POST /captcha/login/verify` trades a solved param for a single-use, 3-minute, address-bound ticket; only an Aliyun `code 100` mints one. Off by default, so a bare `{key}` sign-in is unchanged. `GET /config` publishes `captcha.loginRequired` and `check-config.mjs` proves both modes against a stand-in Aliyun.

### Changed
- The 8-tab dashboard is now the signed-in home for every role: `ROLE_HOME` in `server/hub.mjs` and `ROLES.HOME` in `public/roles.js` both send `user`, `partner`, `admin` and `superadmin` to `/dashboard.html`, and `/` follows the same map.
- `public/settings.js` says why a sign-in was refused when the hub answers `captcha: "required"`, pointing at `/login.html` rather than reporting a good key as a bad one.
- The Settings tab's upstream-token card reads `up-*` ids of its own: it and the Accounts form had both been declared with `uk-*`, so a page could only ever bind the first one.
- Active build persistence stays on `GLM_STATE_FILE` for people and unexpired minted params.
- Active build stays on the existing Node.js stack and zero-runtime-dependency constraint.

### Fixed
- No behavior fixed in this entry; this entry records scope, not closed gaps.

### Deprecated
- No feature deprecated in this entry.

### Removed
- `public/admin.html`, `public/partner.html` and `public/user.html` with `public/admin.js` and `public/admin.css`, once their content was proved to live in the dashboard: the Accounts tab carries the donation form and this address's upstream keys, the Stats tab carries the `/status/self` proof, and the Settings tab carries the operator panel, the gap table and the Roles table. A stale bookmark to any of the three is a 302 to `/dashboard.html`, not a 404.
- The cross-role page redirect (`PAGE_ROLE`, `roleFitsPage`, `?wrongrole=`) — with one page there is no page another role could open. The retired-page redirect above replaces it.
- `roles.js`'s partner/user/admin page mounts, with the helpers only they used: the page now only sign in needs.

### Security
- Upstream boundary added to requirements and design.
- No new credential or secret handling invented; the active build keeps its existing role-key, session, and `GLM_STATE_FILE` model.

---

## Rules for this file

- Every doc update gets a commit.
- Commit message format: `docs(<file>): <what changed and why>`.
- Never update a doc without updating `CHANGELOG.md`.
- Do not claim a gap closed unless it is recorded in `docs/archive/HANDOFF.md` or the project's own evidence ledger.
