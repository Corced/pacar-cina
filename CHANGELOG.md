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
- Human-captcha sign-in gate (`TASK-02b`): `GLM_LOGIN_CAPTCHA=1` requires a solved Aliyun widget on `POST /session` for `admin`, `partner`, and `user` alike, and on a re-auth after an interrupted session. `POST /captcha/login/verify` trades a solved param for a single-use, 3-minute, address-bound ticket; only an Aliyun `code 100` mints one. Off by default, so a bare `{key}` sign-in is unchanged. `GET /config` publishes `captcha.loginRequired` and `check-config.mjs` proves both modes against a stand-in Aliyun.
- Upstream boundary requirement added: the adapter must only use upstream access the operator is authorized to add to the pool, and 
- Python 3.12 + FastAPI + uvicorn recorded as a documented alternative target, per the handoff §4.

### Changed
- Active build persistence stays on `GLM_STATE_FILE` for people and unexpired minted params.
- Active build stays on the existing Node.js stack and zero-runtime-dependency constraint.

### Fixed
- No behavior fixed in this entry; this entry records scope, not closed gaps.

### Deprecated
- No feature deprecated in this entry.

### Removed
- No feature removed in this entry. The 8-tab dashboard is in scope as a replacement for the existing `public/` pages, but removal is part of the reorg work, not this entry.

### Security
- Upstream boundary added to requirements and design.
- No new credential or secret handling invented; the active build keeps its existing role-key, session, and `GLM_STATE_FILE` model.

---

## Rules for this file

- Every doc update gets a commit.
- Commit message format: `docs(<file>): <what changed and why>`.
- Never update a doc without updating `CHANGELOG.md`.
- Do not claim a gap closed unless it is recorded in `docs/archive/HANDOFF.md` or the project's own evidence ledger.
