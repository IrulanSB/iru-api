# iru-api

Shared **zero-cost backend hub** for IrulanSB static sites, running as one Cloudflare Worker + Workers KV + hourly Cron Trigger on the free plan.

It serves:

- **Siralim Atlas votes proxy** — read-only GitHub issue reactions with safe pending-submission previews (plus compatibility aliases used by the Atlas frontend).
- **Root homepage live data** — latest releases, last-updated timestamps, and the top-voted approved Shared build for Siralim Atlas + Fire Emblem Field Guide.
- **Anonymous daily visit counters** — aggregate only; no IP, cookies, user-agent or path stored.
- **Generic reusable GitHub repo feeds** — allowlisted repositories can read bounded releases, roadmap/feature voting issues, and single issue details.
- **Hourly cache warm-up** — Cron Trigger pre-populates the KV cache documents used by the pages above.

No GitHub Actions/CI, no paid services, no custom domain, no cookies. Optional username accounts + cloud builds (Workstream D Phase 1) and owned submissions + admin-reviewed edit revisions (Workstream D Phase 2, bearer tokens only) are documented below; guests keep anonymous submissions. The Worker is deployed manually by the repo owner (`npx wrangler deploy`) on `*.workers.dev`.

---

## v4.0.0 backend-native Atlas API (D1 + Turnstile)

In addition to the legacy GitHub-backed endpoints, the Worker now owns native Atlas submissions, anonymous ballots and moderation queues in **Cloudflare D1** (`ATLAS_DB` binding, schema in `migrations/0001_init.sql`). KV (`IRU_KV`) is only a throttled read cache for the pending/approved feeds (automatic writes are limited to once per cache key per 10 minutes unless an admin explicitly rebuilds the cache), keeping writes far below the free 1,000/day KV limit.

Public endpoints:

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v1/atlas/submissions` | Submit a build (`{ build, meta, turnstileToken }`); Turnstile + hashed-IP D1 rate limit + structural payload validation + duplicate `buildHash` block + deterministic content filter. Clean -> `pending`, suspicious -> held (`in_review`), severe -> `422` generic error. Siralim build-rule blockers/warnings (duplicate signature creatures, over-capacity gems, invalid fusions, unset `specializationId: null`, bad relic/artifact/trait ids, etc.) are not rejected: the full build is stored intact for owner/reviewer triage. |
| `GET` | `/v1/atlas/submissions?status=approved` | Approved public feed (`GET /v1/atlas/approved` alias). Default when `status` is omitted; full published build + slug + votes + evidence/reviewer fields. |
| `GET` | `/v1/atlas/submissions?status=in_review` | Public review queue (aliases `pending`, `review`): `pending` + `in_review` rows only, preview-only shape, never declined/needs_changes/approved. Shares the `/v1/atlas/pending` cache. |
| `GET` | `/v1/atlas/submissions?status=declined` | Declined public rows only (no admin-only fields, preview instead of full build; full build available from the detail endpoint). `needs_changes` works the same way. Aliases: `rejected` → declined, `published` → approved. Unknown statuses return `400 invalid_status`. |
| `GET` | `/v1/atlas/submissions/{id}` | Public submission detail (also accepts a slug; newest approved revision wins when a slug is reused). Truthful `status` + reviewer note for declined/needs_changes/approved. |
| `GET` | `/v1/atlas/pending` | Aggregate-only public pending/in-review feed (no builds, internal flags or reason codes); never includes declined, needs_changes or approved rows. |
| `POST` | `/v1/atlas/submissions/{id}/vote` | Anonymous ballot (`{ vote: "up"|"down"|null, reaction?, ballotToken?, turnstileToken? }`); Turnstile required on the first ballot, Worker returns an HMAC-signed ballot token; one ballot per submission via upsert. |
| `POST` | `/v1/atlas/submissions/{id}/reaction` | Optional one emoji reaction per ballot (`heart`, `laugh`, `hooray`, `confused`, `rocket`, `eyes`). |
| `GET` | `/v1/atlas/votes?ids={id1},{id2}` | Vote/reaction summaries by submission id (legacy `?issues=` still works). Send `ballotToken` query param or `X-Ballot-Token` header to include the ballot's own vote. |
| `GET` | `/v1/atlas/submissions/{id}/votes` | Single submission vote summary + ballot own state (also `/v1/atlas/votes/summary?ids=...`). |

Admin endpoints (`Authorization: Bearer <ADMIN_TOKEN>` or `X-Admin-Token`, constant-time compared; `ADMIN_TOKEN` unset -> `503`; failed auth is rate-limited per IP at 20 failures / 15 min -> `429` with `Retry-After`, and `Cache-Control: no-store` is set on every admin response):

- `GET /v1/admin/queue?status=pending|in_review|review|held|needs_changes|declined|approved|all&limit=&offset=` (`review` = `pending` + `in_review`; aliases `published` -> approved, `rejected` -> declined; each row includes a bounded `preview`; `counts` includes `review`)
- `GET /v1/admin/submissions/{id}` (includes `filterReasonCodes`, `held`, build, votes)
- `PATCH /v1/admin/submissions/{id}` (`status`, `title`, `reviewer_note`, `reviewer`, `slug`, `evidence`, `revision_number`, `revision_history`, `supersedes`, `held`, `filter_reason_codes`, `clear_filter_reasons`)
  - `status=approved` **publishes live immediately** in D1 (no local commit, git push or deploy): auto-generates a unique kebab-case `slug` from the title (or reuses the superseded approved slug for revisions), sets `held=0`, `reviewed_at`, `approved_at`, and invalidates the pending + approved KV caches (D1 cache version bump + best-effort KV delete). An explicit `slug` already used by another submission returns `409 slug_taken`.
  - `status=declined` or `needs_changes` requires a non-empty `reviewer_note` (new or already stored); clears `held` and `approved_at` so the row disappears from public pending/approved feeds.
  - `title` is an optional single-line tweak (1-70 chars, no control characters).
- `DELETE /v1/admin/submissions/{id}`
- `POST /v1/admin/submissions/{id}/merge` (`{ targetId }` to merge the path submission into the target, or `{ sourceId }` to merge that duplicate into the path submission)
- `POST /v1/admin/rebuild-cache` (forces pending + approved KV cache writes)
- `GET /v1/admin/stats`

Public submission and first-ballot writes return `503` when `TURNSTILE_SECRET` is not configured (account auth/revisions do not require Turnstile). `/health` exposes `turnstileSiteKey`/`turnstileRequired` when Turnstile is configured. Secrets (`ADMIN_TOKEN`, `TURNSTILE_SECRET`, `BALLOT_SECRET`, optional `GITHUB_TOKEN`) are set with `npx wrangler secret put <NAME>` and never committed.

### Owner publish flow

The primary owner flow is the in-app **Owner** page on the Siralim Atlas site (`#/owner`, linked from the footer next to Changelog): enter `ADMIN_TOKEN` once on the owner's browser, review the live queue, and click **Approve & publish** (optional title/slug tweak) — the Worker writes D1 and invalidates the public caches, so the build appears in Shared builds on the live site immediately with no terminal, local server, git commit or deploy step. **Decline**, **Needs changes**, **Delete** and **Merge duplicate** also work directly from that page. The local Node console (`tools/owner-console`) and Python pipeline (`pipeline/submission_queue.py`, `pipeline/publish_submission.py`) remain available as offline/fallback tooling; their local git commit is no longer required for publication.

The Atlas owner tools (`pipeline/submission_queue.py`, `pipeline/publish_submission.py`) talk to the admin API with:

- `IRU_API_URL` — Worker base URL, e.g. `https://iru-api.iru-api.workers.dev` (or `--api-url`).
- `ADMIN_TOKEN` — the Worker admin secret (sent as `Authorization: Bearer`). For local development it falls back to reading `C:\Windows\Temp\opencode\iru-api\.admin-token.txt` (override with `IRU_API_TOKEN_FILE`).

When neither `IRU_API_URL` nor `--api-url` is set, the queue/publisher keep their legacy GitHub issue CLI behavior. `GET /v1/admin/queue?status=...`, `GET/PATCH/DELETE /v1/admin/submissions/{id}`, `POST /v1/admin/submissions/{id}/merge` and `POST /v1/admin/rebuild-cache` are the endpoints used by the pipeline.

### Content-quality filter lexicon attribution

`src/filter.ts` is a deterministic (no AI) filter that normalizes Unicode NFKC, strips zero-width/control characters, collapses whitespace, lowercases, folds homoglyphs and common leet substitutions, and scans every free-text field with heuristics for links/domains, repeated characters, excessive caps/emoji, phone/email/social handles and length limits. Its disallowed-term lexicon is a local asset (`src/assets/lexicon.json`) generated by `npm run lexicon` (`scripts/fetch-lexicon.mjs`) from the open-source **LDNOOBW — List of Dirty, Naughty, Obscene, and Otherwise Bad Words** multilingual lists (https://github.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words), licensed **CC BY 4.0**. See `NOTICE.md` for full source/license attribution. Matched terms are never echoed in responses, logs or tests; severe matches return a generic `422`, suspicious content is held as `in_review` with reason codes visible only to admins.

---

## Workstream D Phase 1 — accounts + cloud builds (D1, bearer sessions)

Phase 1 adds optional username accounts and per-user cloud builds alongside anonymous submissions (submission ownership, owner edit revisions and admin review are added by Phase 2 below and are additive/forward-compatible). Share codes and local device builds remain unchanged — cloud builds are additive.

**No cookies are used or set.** GitHub Pages (`irulansb.github.io`) and `*.workers.dev` are cross-site, so every authenticated request sends `Authorization: Bearer <token>`; the Worker never relies on cookies. All auth/`/v1/me` responses are `Cache-Control: no-store` with the existing CORS allowlist (`ALLOWED_ORIGIN`; a non-wildcard allowlist echoes a matching `Origin` + `Vary: Origin`; preflight allows `GET, POST, PUT, PATCH, DELETE, OPTIONS` and `Content-Type, Accept, Authorization, X-Admin-Token, X-Ballot-Token`).

### Migration (`migrations/0002_accounts.sql`)

Additive migration — `0001_init.sql` is untouched and every statement uses `IF NOT EXISTS`. No new bindings or secrets are needed (`ATLAS_DB`, `TURNSTILE_SECRET`, `ADMIN_TOKEN`/fallback rate-limit secret, `ALLOWED_ORIGIN` are existing).

```bash
# Local development database (safe, local only):
npx wrangler d1 migrations apply ATLAS_DB --local
# Remote D1 (manual owner action; NOT run by tests/agents):
npx wrangler d1 migrations apply ATLAS_DB --remote
```

Schema:

- **`users`**: `id TEXT PRIMARY KEY` (`usr_` + 24 hex), `username TEXT NOT NULL COLLATE NOCASE UNIQUE` (canonical lowercase, 3–24 chars `[A-Za-z0-9_]`), `display_name TEXT NOT NULL DEFAULT ''` (trimmed/collapsed, ≤60 chars, defaults to username), `password_hash TEXT NOT NULL` (64 hex), `password_salt TEXT NOT NULL` (32 hex = 16 random bytes), `pbkdf2_iterations INTEGER NOT NULL DEFAULT 100000`, `recovery_codes_json TEXT NOT NULL DEFAULT '[]'` (JSON array of `{ "hash": "<sha256 hex>", "usedAt": null | "<ISO>" }` — hashes only, raw codes never stored), `created_at`, `updated_at`, `disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))`.
- **`sessions`**: `token_hash TEXT PRIMARY KEY` (`sha256(token)` hex; raw bearer token never stored), `user_id TEXT NOT NULL`, `created_at`, `expires_at` (ISO, 30 days after creation), `last_seen_at`, `revoked_at TEXT NULL`; indexes `idx_sessions_user(user_id)`, `idx_sessions_expires(expires_at)`.
- **`user_builds`**: composite `PRIMARY KEY (user_id, id)` (client-generated id `[A-Za-z0-9_-]{8,64}`, namespaced per user), `title TEXT NOT NULL`, `build_json TEXT NOT NULL`, `meta_json TEXT NOT NULL DEFAULT '{}'`, `version INTEGER NOT NULL DEFAULT 1`, `size_bytes INTEGER NOT NULL DEFAULT 0` (UTF-8 bytes of `build_json`), `created_at`, `updated_at`, `deleted_at TEXT NULL`; index `idx_user_builds_user_updated(user_id, updated_at)`. Every query is parameterized and scoped by `user_id`; tombstones keep `deleted_at` set and clear `build_json`/`meta_json`/`size_bytes` so quota is freed.

### Auth contract (`/v1/auth/*`, `/v1/me`)

Common rules:

- Request bodies are JSON objects up to 8 KB. Malformed/non-object JSON → `400 invalid_json`; oversized body → `413 payload_too_large`; missing/invalid fields → `400` with `fieldErrors` (`{ ok:false, error, message, fieldErrors }`).
- Register/login/recover do **not** require Turnstile or `TURNSTILE_SECRET`: they are protected by credential/PBKDF2 checks, single-use recovery codes and D1 rate limits. Legacy `turnstileToken` fields on those endpoints are ignored. Only public UGC writes (submissions and first ballots) require siteverify; logout/password/me/builds/revisions use bearer auth + rate limits.
- Rate limits reuse the existing D1 `rate_limits` table with keys `bucket:sha256(secret:bucket:subject):windowStart`; subjects are the client IP, normalized username or user id (`ADMIN_TOKEN` or fallback `iru-api-rate-limit` as hash secret), so raw IPs/usernames are never stored. Rate-limited responses are `429 { ok:false, error:"rate_limited", message, retryAfter }` with a `Retry-After` header.
- Generic auth errors: login returns the same `401 invalid_credentials` body for unknown username and wrong password (unknown usernames still run a dummy PBKDF2 derivation so latency is comparable); recover returns the same `401 invalid_recovery` body for unknown user, wrong/used code, disabled user or lost race.
- Public user object (returned by register/login/recover/me):
  `{ "id": "usr_…", "username": "alice_01", "displayName": "Alice", "createdAt": "<ISO>", "updatedAt": "<ISO>" }`

| Method | Path | Auth | Body | Success response | Notes |
| --- | --- | --- | --- | --- | --- |
| `POST` | `/v1/auth/register` | Rate limits | `{ username, password, displayName? }` | `201 { ok:true, token, expiresAt, user, recoveryCodes:[10] }` | username 3–24 `[A-Za-z0-9_]` stored lowercase, case-insensitive unique; password 8–128 chars; `displayName` optional ≤60 chars (default username). Recovery codes are shown **once**. Rate limit: 10/hour + 30/day per hashed IP. Errors: `400 invalid_registration`, `409 username_taken` (`fieldErrors.username`), `413`, `429`, `503`. |
| `POST` | `/v1/auth/login` | Rate limits | `{ username, password }` | `200 { ok:true, token, expiresAt, user }` | username trimmed + lowercased (case-insensitive); no recovery codes returned. Rate limit: 30/10 min + 200/day per hashed IP; 10/10 min + 30/hour per normalized username. Errors: `400 invalid_request`, `401 invalid_credentials` (generic), `403 account_disabled` (only after a correct password for a disabled account), `429`, `503`. |
| `POST` | `/v1/auth/logout` | Bearer | none | `200 { ok:true, revoked: boolean }` | Sets `sessions.revoked_at`. Idempotent: any well-formed bearer token (already revoked, expired or unknown) returns `200`; `revoked:true` only when this call revoked an active session. Missing/malformed header → `401 unauthorized`. |
| `POST` | `/v1/auth/recover` | Rate limits | `{ username, recoveryCode, newPassword }` | `200 { ok:true, token, expiresAt, user, recoveryCodes:[10 fresh] }` | Recovery code is case-insensitive (dashes/spaces ignored). Verifies an unused SHA-256 code hash in constant time, sets the new password, replaces **all** recovery codes (old codes become invalid), revokes every existing session and **auto-logs-in** with a fresh session. Single-use guarded by `UPDATE users ... WHERE id = ? AND recovery_codes_json = ?` (concurrent redemption: one wins, the other gets `401`). Rate limit: 10/10 min + 30/day per hashed IP; 10/10 min per normalized username. Errors: `400 invalid_request`, `401 invalid_recovery` (generic), `429`, `503`. |
| `POST` | `/v1/auth/password` | Bearer | `{ currentPassword, newPassword }` | `200 { ok:true, revokedOtherSessions: number }` | Verifies current password, sets the new password (8–128 chars, must differ from current), keeps the current session and revokes all other sessions of the user; recovery codes are unchanged. Rate limit: 10/10 min per hashed IP + 10/10 min per user id. Errors: `400 invalid_request`, `401 unauthorized`/`invalid_session`, `403 account_disabled`, `403 invalid_password`, `429`. |
| `GET` | `/v1/me` | Bearer | none | `200 { ok:true, user, usage, limits }` | `usage: { buildsCount, bytesUsed, tombstonedCount, totalBuilds }` (first two count active rows only). `limits: { maxActiveBuilds:50, maxActiveBytes:2097152, maxBuildBytes:131072, maxMetaBytes:16384, maxTitleLength:120, maxImportItems:50, maxPageSize:200 }`. |

Session/token semantics: login/register/recover create a 256-bit random base64url token (43 chars); only `sha256(token)` hex is stored in `sessions.token_hash`; expiry is 30 days from creation (`expiresAt`). Every Bearer request joins `sessions` + `users`, rejects missing/malformed headers with `401 unauthorized`, unknown/expired/revoked tokens with `401 invalid_session`, and disabled accounts with `403 account_disabled`. `last_seen_at` is refreshed at most once every 5 minutes. Passwords use PBKDF2-SHA256, 100,000 iterations, 16-byte random salt per user and 32-byte derived key, compared in constant time. Recovery codes are 10 single-use codes of 16 chars from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` (80 bits), formatted `XXXX-XXXX-XXXX-XXXX`; only SHA-256 hashes are stored.

### Cloud builds contract (`/v1/me/builds*`)

All endpoints require a valid, non-revoked bearer session (same `401`/`403` rules as `GET /v1/me`) and return `Cache-Control: no-store`. Every SQL statement filters by the session user's `user_id`; another user's build id behaves exactly like a missing id (`404 build_not_found`, never `403`, so existence is not leaked). Because ids are namespaced per user (`PRIMARY KEY (user_id, id)`), two users may independently use the same client-generated id without touching each other's rows. D1 is unavailable (`ATLAS_DB` unbound) → `503 database_unavailable`.

Build item shape (all build endpoints):

```json
{ "id": "build_0001", "title": "My Build", "build": { }, "meta": { }, "version": 1,
  "createdAt": "2026-12-27T00:00:00.000Z", "updatedAt": "2026-12-27T00:00:00.000Z", "deletedAt": null }
```

Tombstones (`deletedAt` non-null) keep `id`, `title`, `version`, `createdAt`, `updatedAt`, `deletedAt` and return `build: null`, `meta: null` (payload cleared, quota freed).

Validation (PUT body / each import item):

- `id`: `[A-Za-z0-9_-]{8,64}`; path violations → `400 invalid_id`, import item violations → `itemErrors`.
- `title`: required string, trimmed, control chars → space, whitespace collapsed, ≤120 chars (may be empty after normalization) → `400 invalid_build` `fieldErrors.title`.
- `build`: required JSON object (not array/null), serialized UTF-8 JSON ≤131072 bytes (`size_bytes`) → `400 invalid_build` `fieldErrors.build` or `413 build_too_large`.
- `meta`: optional JSON object, default `{}`, serialized UTF-8 JSON ≤16384 bytes → `400 invalid_build` `fieldErrors.meta` or `413 meta_too_large`.
- `baseVersion`: optional positive integer or `null`; absent/`null` = create intent; anything else → `400 invalid_build` `fieldErrors.baseVersion`.
- Body caps: single PUT ≤192 KB (`413 payload_too_large`); import ≤4 MB; DELETE body ≤1 KB. Malformed/non-object JSON → `400 invalid_json`.

| Method | Path | Body / query | Success response | Errors / notes |
| --- | --- | --- | --- | --- |
| `GET` | `/v1/me/builds?since=<ISO-8601 or ms>` | optional `since` | `200 { ok:true, items:[item…], latestUpdatedAt, hasMore, nextSince }` | Returns active builds **and tombstones** with `updated_at >= since` (inclusive), ordered `updated_at ASC, id ASC`, capped at 200 per page. Absent/empty `since` = full snapshot. `latestUpdatedAt` = max `updated_at` across all the user's rows (tombstones included), never lower than `since`; `null` only when the user has no rows and no cursor. When `hasMore` is `true`, fetch the next page with `since=nextSince` (last item's `updatedAt`; the boundary item is re-delivered because `since` is inclusive — merge by `id`+`version`). Store `latestUpdatedAt` after the final page and send it as `since` on the next sync. Invalid cursor → `400 invalid_since`. |
| `GET` | `/v1/me/builds/{id}` | none | `200 { ok:true, item }` | Active build or tombstone. `400 invalid_id`; `404 build_not_found`. |
| `PUT` | `/v1/me/builds/{id}` | `{ title, build, meta?, baseVersion? }` | Create (`baseVersion` absent/`null`): `201 { ok:true, created:true, item }` (version 1). Update (`baseVersion` matches current version of an active row): `200 { ok:true, created:false, item }` (version+1, `updatedAt` bumped, `createdAt` preserved; `meta` omitted resets to `{}`). | Create on an existing id (active or tombstone), update with stale `baseVersion`, update of a tombstone or lost concurrent race → `409 { ok:false, error:"version_conflict", message, server:<current item> }`. Update of a missing id → `404 build_not_found`. Quotas (active rows only): 50th+1 build → `409 build_quota_exceeded`; active `build_json` bytes >2,097,152 → `413 storage_quota_exceeded` (both include `limits:{maxActiveBuilds,maxActiveBytes}` and `usage:{buildsCount,bytesUsed}`). Quota guards are atomic in SQL; updates use `UPDATE ... WHERE user_id=? AND id=? AND version=? AND deleted_at IS NULL` + byte guard so concurrent writers can never silently overwrite. Other errors: `400 invalid_build|invalid_json|invalid_id`, `401`, `403`, `413 payload_too_large|build_too_large|meta_too_large`. |
| `DELETE` | `/v1/me/builds/{id}` | optional `{ baseVersion }` JSON body (≤1 KB) or `?baseVersion=` query (body wins) | Active row: `200 { ok:true, alreadyDeleted:false, item:<tombstone> }` — `deleted_at`/`updated_at` = now, `version+1`, payload cleared, quota freed. Already tombstoned: `200 { ok:true, alreadyDeleted:true, item }` (idempotent; version not bumped; stale `baseVersion` retries also succeed). | Stale `baseVersion` on an active row → `409 version_conflict` with active `server` copy. Missing row → `404 build_not_found`. Tombstoned ids cannot be resurrected by PUT (`409 version_conflict` with tombstone `server`). Bad `baseVersion` → `400 invalid_request`; malformed JSON → `400 invalid_json`; oversized body → `413 payload_too_large`. |
| `POST` | `/v1/me/builds/import` | `{ builds:[{ id, title, build, meta? }, …] }` | `200 { ok:true, created:[item…], skipped:[{ id, reason:"exists"\|"deleted"\|"duplicate_id"\|"quota_exceeded", server: item\|null }…], counts:{ received, created, skipped } }` | Bulk upload of local device builds: 1–50 items, total `build_json` bytes ≤2,097,152, same per-item validation as PUT (no `baseVersion`). Idempotent: existing ids (active → `exists`, tombstone → `deleted`) are skipped and reported with the current `server` copy; duplicate ids inside one request create the first and skip later ones as `duplicate_id` (with `server` = created/existing item); new items are inserted in one D1 batch of guarded `INSERT OR IGNORE ... SELECT` statements at version 1. `skipped` preserves request order. Some invalid item → `400 invalid_import` with `itemErrors:[{ index, id?, error, message, fieldErrors? }]` (or `413` if any item exceeds size caps); nothing inserted. Non-array/empty/>50 → `400 invalid_import` `fieldErrors.builds`. Total >2 MB or active byte quota → `413 storage_quota_exceeded`; active count would exceed 50 → `409 build_quota_exceeded` (pre-checked before inserting anything); `401`/`403`. |

Common error body shape: `{ "ok": false, "error": "<code>", "message": "<human readable>" }` plus endpoint-specific `fieldErrors`, `server`, `limits`, `usage`, `itemErrors` or `retryAfter` as noted above. `GET /` lists the new endpoints (`authRegister`, `authLogin`, `authLogout`, `authRecover`, `authPassword`, `me`, `myBuilds`, `myBuild`, `myBuildsImport`) when `ATLAS_DB` is bound.

### Phase 1 security/consistency notes

- **No secrets in storage/logs:** raw passwords, bearer tokens and recovery codes are never stored, logged, echoed after their one-time response, or placed in URLs; D1 stores PBKDF2 hashes/salts, SHA-256 token hashes, and SHA-256 recovery-code hashes only. No KV writes are made for accounts/builds (no free-tier KV budget impact).
- **Constant-time comparisons:** password hash verification and recovery-code hash matching use constant-time XOR comparison; unknown-user logins still perform a dummy PBKDF2 derivation.
- **Ownership:** all `user_builds` reads/writes/deletes are parameterized and scoped by `user_id` from the session; cross-user ids return `404`.
- **Concurrency:** conditional `UPDATE ... WHERE version = ?`, `INSERT OR IGNORE ... SELECT ... WHERE <quota>`, conditional tombstone update and optimistic recovery-code consumption prevent lost updates, duplicate redemption and quota races; rejected writers receive `409` with the server copy (`401` for recovery races).
- **Forward compatibility (Phase 2):** migration `0003_submission_edits.sql` adds `submissions.owner_user_id` plus `submission_revisions` and reuses session authentication; see the Phase 2 section below for the ownership/revision contract.

---

## Workstream D Phase 2 — owned submissions + admin-reviewed edit revisions (D1)

Phase 2 lets logged-in users own their submissions and propose edit revisions that an admin reviews before they go live; guests can still submit anonymously. Locked behavior:

- Guest submissions (`POST /v1/atlas/submissions` without `Authorization`) remain anonymous (`owner_user_id NULL`) and can never be edited later.
- Logged-in submissions are owned by the session user; **pending/in-review revisions never change the live approved build/feed**.
- Admin approves/declines/requests changes in the Owner console; **approved edits replace the live build IN PLACE** keeping the same `id`, `slug`, `created_at` and votes/reactions (the existing public URL stays valid). Never-approved original submissions become `approved`/published normally when a revision is approved.
- Content filter, structural validation and per-IP/user rate limits apply to every revision (bearer-authenticated owner write; no Turnstile); approved updates invalidate the public list caches immediately.

### Migration (`migrations/0003_submission_edits.sql`)

Additive migration ordered after `0001_init.sql` + `0002_accounts.sql` (existing tables/rows keep their data). New tables/indexes use `IF NOT EXISTS`; SQLite has no `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so the two `ALTER TABLE submissions` statements are one-shot and rely on Wrangler/D1's `d1_migrations` tracking. Do not edit 0001/0002 and do not re-run raw SQL manually.

```bash
# Local development database (safe, local only):
npx wrangler d1 migrations apply ATLAS_DB --local
# Remote D1 (manual owner action; NOT run by tests/agents):
npx wrangler d1 migrations apply ATLAS_DB --remote
```

Schema additions:

- **`submissions`**: `owner_user_id TEXT NULL` (`usr_...`, NULL for anonymous/legacy rows; indexed by `idx_submissions_owner_user_id`) and `meta_json TEXT NOT NULL DEFAULT '{}'` (normalized meta snapshot copied from an approved revision). Public endpoints never include owner fields.
- **`submission_revisions`**: `id TEXT PRIMARY KEY` (`rev_` + 20 hex), `submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE`, `revision_number INTEGER NOT NULL`, content columns `build_json`, `title`, `credit`, `era`, `summary`, `strategy`, `extras_json`, `tags_json`, `evidence_json`, `meta_json`, `build_hash`, `status` (`pending`/`in_review`/`needs_changes`/`approved`/`declined`/`superseded`), `held INTEGER 0|1`, `filter_reason_codes`, `reviewer_note`, `reviewer`, `reviewed_at`, `approved_at`, `created_by_user_id`, `created_at`, `updated_at`; `UNIQUE (submission_id, revision_number)`.
- Indexes: `idx_submission_revisions_submission(submission_id)`, `idx_submission_revisions_status_created(status, created_at)`, and partial unique index `idx_submission_revisions_one_open ON submission_revisions(submission_id) WHERE status IN ('pending', 'in_review')` enforcing **at most one open revision per submission** (the app checks too and returns `409 open_revision_exists`).
- Retention: at most 20 revision rows are kept per submission; when an approval prunes older rows (and for the replaced live version), compact summaries are appended to `submissions.revision_history_json` (last 20 entries kept).

### Public submission create with optional bearer

`POST /v1/atlas/submissions` is unchanged for guests (Turnstile, hashed-IP D1 rate limits, structural validation incl. `specializationId: null`, 160 KiB body cap, content filter, duplicate `build_hash` → `409 duplicate_submission`). It now accepts an optional `Authorization: Bearer <session>` header:

- Valid session → row stored with `owner_user_id = user.id`.
- No `Authorization` header → guest submission, `owner_user_id NULL` (existing behavior).
- Invalid/expired/revoked bearer (or malformed `Authorization`) → `401 { ok:false, error:"invalid_session" }`; nothing is stored anonymously. Disabled account → `403 account_disabled`.
- Public create/detail/feed responses never expose `owner_user_id`/`ownerUserId`.

### Owner endpoints (`/v1/me/submissions*`)

All require a valid bearer session (`401 unauthorized`/`invalid_session`, `403 account_disabled`), return `Cache-Control: no-store`, scope every query by `owner_user_id = session.user.id`, and return `404 submission_not_found` for missing/guest/other-user ids (never `403`, so existence is not leaked). D1 unbound → `503 database_unavailable`.

| Method | Path | Body / query | Success response | Errors / notes |
| --- | --- | --- | --- | --- |
| `GET` | `/v1/me/submissions?limit=&offset=` | optional paging (`limit` default 50, 1–200; `offset` 0–100000) | `200 { ok:true, submissions:[{ id, title, status, slug, reviewerNote, approvedAt, createdAt, updatedAt, revisionNumber, openRevision:{ id, status, revisionNumber, createdAt, updatedAt, reviewerNote }|null, latestRevision:{ id, status, revisionNumber, title, createdAt, updatedAt, reviewerNote, reviewedAt, approvedAt }|null }], count, hasMore, limit, offset }` | Ordered `updated_at DESC, id DESC`; `openRevision` is the pending/in_review revision (if any); `latestRevision` is the highest-numbered revision row. `400 invalid_limit`/`invalid_offset`. |
| `GET` | `/v1/me/submissions/{id}` | none | `200 { ok:true, submission:{ live row fields incl. build, meta, extras, tags, evidence, reviewerNote/reviewer/reviewedAt/approvedAt, revisionNumber, revisionHistory, openRevision }, revisions:[{ id, submissionId, revisionNumber, status, title, credit, era, summary, strategy, tags, extras, meta, build, evidence, reviewerNote, reviewer, reviewedAt, approvedAt, createdAt, updatedAt }] }` | Revisions ordered newest first; includes full build content + reviewer notes so the UI can edit. Missing/other-user/guest → `404`. |
| `POST` | `/v1/me/submissions/{id}/revisions` | `{ build, title?, credit?, era?, summary?, strategy?, extras?, tags?, evidence? }` (optional legacy `turnstileToken` ignored) | `201 { ok:true, revision:{ id, submissionId, revisionNumber, status, title, credit, era, summary, strategy, tags, extras, meta, build, evidence, reviewerNote, reviewer, reviewedAt, approvedAt, createdAt, updatedAt } }` | Body cap 176 KiB (`413 payload_too_large`); build ≤131072 bytes via the reused submission validator (`400 invalid_revision` + `fieldErrors`; malformed JSON → `400 invalid_json`). Omitted metadata fields fall back to the live row; `extras` may only contain the normal optional meta keys (unknown key → `fieldErrors["extras.<key>"]`), `evidence` is an object ≤8192 bytes or null (omitted preserves live evidence). No Turnstile required. Rate limits (D1, hashed IP + user id): 30 / 10 min and 120 / day per IP **and** per user → `429` + `Retry-After`. Content filter reruns over all free text: severe → `422 content_rejected` (generic, nothing stored); suspicious → revision created as `in_review` with `held=1` + reason codes stored (admin-only); clean → `pending`. `revision_number = max(submissions.revision_number, existing max) + 1`. At most one open revision: second attempt → `409 open_revision_exists` (with `openRevision`). Allowed for owned submissions in any status. **Never modifies the `submissions` row or public feeds/caches.** |
| `POST` | `/v1/me/submissions/{id}/revisions` (config/limits) | — | — | `404 submission_not_found` for non-owner/guest; `401`/`403` auth; `405` wrong method. |

### Admin revision endpoints (`/v1/admin/revision-queue`, `/v1/admin/revisions/{id}`)

Same admin middleware as `/v1/admin/*` (`Authorization: Bearer <ADMIN_TOKEN>` or `X-Admin-Token`, constant-time compare, `503 admin_unavailable` when unset, failed-auth rate limit 20 / 15 min per IP, `WWW-Authenticate: Bearer` on 401, `Cache-Control: no-store` on every response). Existing `/v1/admin/queue`, `/v1/admin/submissions*`, `/v1/admin/stats`, `/v1/admin/rebuild-cache` endpoints are unchanged.

| Method | Path | Body / query | Success response | Errors / notes |
| --- | --- | --- | --- | --- |
| `GET` | `/v1/admin/revision-queue?limit=&offset=` | optional paging (`limit` default 50, 1–200; `offset` 0–100000) | `200 { ok:true, generatedAt, counts:{ pending, in_review, review, approved, needs_changes, declined, superseded, held, all }, revisions:[ revision summary + preview + submission summary ], count, limit, offset }` | Open revisions only (`status IN ('pending','in_review')`), newest first (`created_at DESC, id DESC`). `counts.review = pending + in_review`; `counts.held` counts open held revisions. Each item includes `id, submissionId, revisionNumber, status, held, filterReasonCodes, buildHash, title, credit, era, summary, strategy, tags, extras, meta, preview, reviewerNote, reviewer, reviewedAt, approvedAt, createdAt, updatedAt, createdByUserId` and `submission` (admin submission summary with votes/preview, or null if missing). `400 invalid_limit`/`invalid_offset`; `405`. |
| `GET` | `/v1/admin/revisions/{id}` | none | `200 { ok:true, generatedAt, revision:{ …summary + build + evidence }, submission:<admin detail of live row incl. build/preview/votes>, revisionHistory:[…], revisions:[all revision summaries for that submission] }` | Full revision build/meta/fields + live submission row for client-side diff + history. `404 revision_not_found`/`submission_not_found`. |
| `PATCH` | `/v1/admin/revisions/{id}` | `{ status:"approved"\|"needs_changes"\|"declined", note?, reviewer? }` (`note` aliases `reviewer_note`/`reviewerNote`; body ≤64 KiB) | `200 { ok:true, published:boolean, revision:<full updated revision>, submission?:<admin detail> }` | `approved`: verifies the revision is still open, re-runs structural validation (`422 invalid_revision` + `fieldErrors` if corrupted), recomputes `build_hash` and rejects collisions with any other live submission (`409 duplicate_build_hash`; the same submission's own hash is ignored), then applies in **one D1 batch** guarded by `WHERE status IN ('pending','in_review')`: copies `build_json/build_hash/title/credit/era/summary/strategy/extras_json/tags_json/evidence_json/meta_json` into the existing `submissions` row, sets `status='approved'`, `held=0`, `filter_reason_codes='[]'`, `approved_at`/`reviewed_at`, `reviewer`, `reviewer_note` (`note` when provided; otherwise preserved for already-approved rows and cleared for first-time approvals), bumps `revision_number = revision.revision_number`, updates `revision_history_json` (summarizes replaced live revision + pruned rows, capped at 20), keeps `id`/`slug`/`created_at`/votes/reactions; generates a normal unique slug only when a never-approved submission had no slug. Marks the revision `approved` with `approved_at`, supersedes any other open revisions, and invalidates pending + approved list caches (D1 `cache_meta` version bump + best-effort KV delete). `needs_changes`/`declined`: updates only the revision `status`, `reviewer_note`, `reviewer`, `reviewed_at`, `updated_at` — live submission row, public feeds and caches stay untouched; owner sees the note and may submit a fresh revision. Conditional updates guard concurrent decisions: exactly one wins, others get `409 revision_not_open` (with current `status`). Other errors: `400 invalid_patch` + `fieldErrors`, `404`, `401`, `429`, `503`. |

### Phase 2 security/consistency notes

- **Ownership hidden:** public endpoints never expose owner fields; owner endpoints return `404` for missing, guest or other-user submissions.
- **No premature publish:** pending/in-review/needs_changes/declined revisions live only in `submission_revisions`; public approved/pending feeds and detail read only `submissions`, and caches are invalidated only on approval (or existing submission mutations).
- **In-place identity:** approval updates the existing row in a guarded batch so the public URL (`slug`), submission `id` and vote/reaction rows stay valid; `submission_revisions` keeps history bounded with archived summaries.
- **Input defenses:** every revision is bearer-authenticated and passes per-IP/user rate limits, structural validation (build ≤131072 bytes, body ≤176 KiB), duplicate-hash check at approval, and the deterministic content filter (no Turnstile needed); `superseded`/`pending`/`in_review` cannot be set through the admin decision endpoint.
- **No new secrets/bindings:** reuses `ATLAS_DB`, `IRU_KV`, `TURNSTILE_SECRET`, `ADMIN_TOKEN`; no cookies; raw IPs/user ids are only stored hashed in rate-limit keys.

---

## v4.8 Phase B — cloud backup upgrade (`BACKUP_DB`: versions, trash, idempotent sync)

Phase B adds automatic cloud backup on a **separate D1 database** `iru-api-backups` (binding `BACKUP_DB`, migrations dir `migrations_backup`, 2nd of the 10 free D1 databases) so backup storage is isolated from the community `ATLAS_DB`. Users/sessions still authenticate against `ATLAS_DB`; all backup data lives in `BACKUP_DB`. Legacy `/v1/me/builds*` endpoints stay response-compatible for already-deployed v4.7 clients but now use `BACKUP_DB` with raised limits, version snapshots and 30-day trash. Existing Phase 1 `ATLAS_DB.user_builds` rows are lazily copied into `BACKUP_DB` the first time a user has no backup rows (best-effort, source rows untouched).

All backup endpoints require a valid bearer session (`401 unauthorized`/`invalid_session`, `403 account_disabled`), return `Cache-Control: no-store`, scope every query by the session `user_id` (another user's build/version/trash id returns `404`, never `403`), and return `503 database_unavailable` when `BACKUP_DB` is unbound.

### Release setup (manual owner action; no agents/tests run these remotely)

`wrangler.toml` ships with a valid-format placeholder `BACKUP_DB` `database_id` (`00000000-0000-0000-0000-000000000000`) so local tests and `npx wrangler deploy --dry-run` work offline.

```bash
# 1. Create the dedicated backup database (2nd free D1 DB); copy printed database_id.
npx wrangler d1 create iru-api-backups
# 2. Replace the placeholder database_id in wrangler.toml [[d1_databases]] binding BACKUP_DB.
# 3. Apply the backup schema to the new database.
npx wrangler d1 migrations apply BACKUP_DB --remote
# 4. Deploy the Worker (ATLAS_DB/0003 must already be applied).
npx wrangler deploy
```

Local-only verification can load `migrations_backup/0001_cloud_backup.sql` + `migrations_backup/0002_backup_dedupe.sql` into the Node sqlite test adapter; do not run remote migrations or deploys for ordinary tests. Apply `0002_backup_dedupe.sql` to `BACKUP_DB` before deploying the Worker that reads `backup_builds.content_hash`.

### Migration backup schema (`migrations_backup/0001_cloud_backup.sql`)

- **`backup_builds`**: composite PK `(user_id, id)`; active rows `deleted_at NULL`; 30-day trash rows `deleted_at` + `trash_expires_at` non-NULL with payload retained; tiny tombstones `deleted_at` non-NULL, `trash_expires_at NULL`, `build_json`/`meta_json` = `'null'` (payload cleared; capped 500/account). Columns: `title, build_json, meta_json, version, build_bytes, meta_bytes, created_at, updated_at, deleted_at, trash_expires_at` plus nullable `content_hash` added by **`migrations_backup/0002_backup_dedupe.sql`** (additive `ALTER TABLE`; no backfill script — existing NULL rows are lazily hashed in memory from stored JSON on read/put and persisted on the next real write; no extra index since lookups use the PK). Canonical hash: `sha256_hex(UTF-8(stableStringify([normalizedTitle, build, meta])))` — recursively sorted object keys (UTF-16 code-unit order), array order preserved, non-finite numbers → `null`, meta defaulting to `{}` (stable across clients; see `backupContentHash` in `src/backup.ts`).
- **`backup_versions`**: composite PK `(user_id, build_id, version)`; each snapshot stores `title, build_json, meta_json, build_bytes, meta_bytes, created_at, updated_at`. Last 5 kept per build; saves within 15 minutes coalesce into the current version row. Rows are deleted when a trashed build is permanently purged.
- **`backup_mutations`**: PK `(user_id, client_mutation_id)`; stores `op, build_id, status, result_json, created_at, expires_at` (7-day idempotency retention). Replays return the stored per-item result without re-applying or charging credits again.
- **`backup_accounts`**: per-account counters (`active_builds, active_bytes, versions_rows, versions_bytes, trash_rows, trash_bytes, tombstone_rows, rows_total`), cached usage, and UTC-day budget counters (`day, daily_credits, daily_sync_calls`).
- **`backup_meta`**: singleton row `id = 1` with global `total_bytes/total_active_bytes/total_versions_bytes/total_trash_bytes/total_rows`, manual `paused`/`paused_reason`/`paused_at`, global `day` + daily counters, and `last_cleanup_at`.
- **Indexes**: `idx_backup_builds_user_updated(user_id, updated_at)`, partial `idx_backup_builds_trash_expires(trash_expires_at) WHERE trash_expires_at IS NOT NULL`, partial `idx_backup_builds_tombstones(user_id, updated_at) WHERE deleted_at IS NOT NULL AND trash_expires_at IS NULL`, `idx_backup_versions_user_updated`, `idx_backup_versions_user_build`, `idx_backup_mutations_expires`.

### Limits, quotas and free-tier guards

Active quota bytes count **build_json + meta_json** (`build_bytes + meta_bytes`); history and trash are counted separately. All mutations are pre-checked and re-guarded in conditional SQL (`INSERT ... SELECT ... WHERE`, `UPDATE ... WHERE` with quota subqueries) like Phase 1.

| Limit | Value |
| --- | --- |
| Active builds / active bytes | 150 builds / 4 MiB (`4194304`) build+meta bytes |
| Per-build build / meta size | 256 KiB (`262144`) / 32 KiB (`32768`); title ≤120 chars |
| Account total | 16 MiB (`16777216`) = active 4 MiB + history 8 MiB + trash 4 MiB |
| Version history | last 5 versions per build, 8 MiB cap, 15-minute coalesce |
| Trash | 30-day retention, 4 MiB cap; 500 tombstones/account |
| Per-account daily budget | 200 write credits (create/new version/restore = 8, coalesced update within the 15-minute window = 2, delete/purge = 4, identical no-op put and non-writing failures/already-deleted/already-purged = 0; legacy import = flat 8) + 2000 `POST /v1/me/backup/sync` calls/day |
| Global daily write budget | 60,000 write credits/day (leaves room in the 100k D1 rows-written free limit for community/auth/votes); coalesced updates still charge the full 8-credit write weight globally, and failed/no-op reservations are refunded |
| Global storage guard | soft pause at 250 MiB, hard fail-closed at 300 MiB (D1 free limit 500 MB/DB) |

Daily counters reset at UTC midnight (`day` compared against the current UTC date; stale-day counts read as 0 and are reset in the guarded UPDATE). Limits are exported as `BUILD_LIMITS` (raised base limits) and `BACKUP_LIMITS` / `publicBackupLimits()` in `src/backup_store.ts`; `/v1/me` and `/v1/me/backup/usage` return `maxActiveBuilds:150, maxActiveBytes:4194304, maxBuildBytes:262144, maxMetaBytes:32768, maxTitleLength:120, maxImportItems:50, maxPageSize:200, maxVersionsPerBuild:5, versionCoalesceMinutes:15, trashRetentionDays:30, maxTotalBytes:16777216, maxHistoryBytes:8388608, maxTrashBytes:4194304, maxTombstones:500, maxMutationsPerSync:10, dailyWriteCredits:200, dailySyncCalls:2000, saveCreditCost:8, coalescedSaveCreditCost:2, deleteCreditCost:4`.

### Cloud backup endpoints (`/v1/me/backup/*`, `/v1/me/builds/:id/versions*`, `/v1/me/trash*`)

| Method | Path | Body / query | Success response | Errors / notes |
| --- | --- | --- | --- | --- |
| `POST` | `/v1/me/backup/sync` | `{ since?, mutations:[{ clientMutationId, op:"put"\|"delete"\|"restore"\|"purge", buildId, baseVersion?, title?, build?, meta?, version?, fromTrash? }] }`; optional `mutations` (0–10), body ≤2 MiB | `200 { ok:true, results:[{ clientMutationId, status, ok, item?, server?, error?, message?, fieldErrors?, limits?, usage?, scope?, created?, unchanged?, coalesced?, alreadyDeleted?, restored?, restoredFrom?, purged?, alreadyPurged? }], items:[Legacy build item…], latestUpdatedAt, hasMore, nextSince, usage, limits, global, daily }` | Mutations apply in order; per-item failures do not abort the batch (`400 invalid_build/invalid_id/invalid_mutation`, `404 build_not_found`, `409 version_conflict` + `server` copy, `409 not_in_trash` + `server`, `410 version_expired`, `413 build_too_large/meta_too_large/storage_quota_exceeded` + `scope:"active"\|"history"\|"trash"\|"total"` + `limits`/`usage`, `409 build_quota_exceeded` + `limits`/`usage`). Success `status:200` (`created/alreadyDeleted/restored/restoredFrom/purged/alreadyPurged` flags plus additive `unchanged:true` for identical active-content no-op puts — returns the current item/version, skips the mutation-result row, 0 credits/0 mutation writes — and `coalesced:true` for a 2-credit update that overwrote the ≤15-min version row). Pre-planning reserves credits only for predicted writes (in one combined account sync-call+credits UPDATE), then reconciles actual outcomes and refunds account+global credits on races/no-ops/failures; already-deleted/purged and non-writing failures cost 0. `clientMutationId` = 1–128 chars `[A-Za-z0-9_.:-]`. Idempotent via `backup_mutations` (replay returns stored result; duplicate ids in one batch share the first result; no second credit charge). Body errors: `400 invalid_json`, `400 invalid_sync` (bad/non-array/>10 mutations), `400 invalid_since`, `413 payload_too_large`. `items` uses the same inclusive-`since` delta/pagination contract as `GET /v1/me/builds` (trash/tombstones appear as legacy tombstone items with `build:null, meta:null, deletedAt`). |
| `GET` | `/v1/me/backup/usage` | none | `200 { ok:true, usage:{ buildsCount, bytesUsed, versionsCount, versionsBytes, trashCount, trashBytes, tombstoneCount, tombstonedCount, totalBuilds, totalBytes, rows }, limits, global:{ ok, paused, resetsAt, reason? }, daily:{ creditsRemaining, creditsUsed, creditsLimit, syncCallsRemaining, syncCallsUsed, syncCallsLimit, resetsAt } }` | `bytesUsed` = active build+meta bytes; `totalBytes` = active+versions+trash; `rows` = `backup_builds` rows (active+trash+tombstone) + `backup_versions` rows. `GET /v1/me` returns the same `usage`, `limits`, `global`, `daily` plus `user`. |
| `GET` | `/v1/me/builds/:id/versions` | none | `200 { ok:true, buildId, currentVersion, deletedAt, items:[{ buildId, version, title, sizeBytes, buildBytes, metaBytes, createdAt, updatedAt, current }], count, limits:{ maxVersionsPerBuild, versionCoalesceMinutes, maxHistoryBytes } }` | `400 invalid_id`; `404 build_not_found` (missing/other user). Versions ordered newest first. |
| `GET` | `/v1/me/builds/:id/versions/:version` | path version positive int | `200 { ok:true, item:{ buildId, version, title, build, meta, sizeBytes, buildBytes, metaBytes, createdAt, updatedAt } }` | `400 invalid_id/invalid_version`; `404 build_not_found/version_not_found`. |
| `POST` | `/v1/me/builds/:id/restore` | `{ version? \| fromTrash:true, baseVersion, clientMutationId }` (exactly one source; body ≤8 KB) | `200 { ok:true, restored:true, restoredFrom:{ version? \| fromTrash:true }, item: build item }` — increments build version, creates a new non-coalesced history snapshot | `409 version_conflict` + `server` (stale `baseVersion`, active build for `fromTrash`, deleted build for version restore); `410 version_expired` (pruned version, expired/purged trash; expired trash is lazily purged to a tombstone; includes `server` when trashed/tombstone); `400 invalid_request` + `fieldErrors`; `404 build_not_found`; budget/global errors below. Idempotent by `clientMutationId` (replays stored result). Costs 8 credits. |
| `GET` | `/v1/me/trash` | none | `200 { ok:true, items:[{ id, title, version, sizeBytes, buildBytes, metaBytes, createdAt, updatedAt, deletedAt, expiresAt }], count }` | Unexpired trash only (`trash_expires_at > now`), newest deleted first, capped at 500. Expired rows are hidden and purged by cron/lazy restore. |
| `GET` | `/v1/me/trash/:id` | none | `200 { ok:true, item:{ id, title, build, meta, version, sizeBytes, buildBytes, metaBytes, createdAt, updatedAt, deletedAt, expiresAt } }` | `400 invalid_id`; `404 trash_not_found` (missing/other user/active); `410 version_expired` (expired trash or already-purged tombstone). |
| `DELETE` | `/v1/me/trash/:id` | none | `200 { ok:true, purged:boolean, alreadyPurged:boolean, item:<tombstone item> }` | Purges trash now: clears payload, deletes that build's versions, leaves a tiny tombstone, trims tombstones beyond 500/account. `404 trash_not_found` for missing/other user/active. Already-purged tombstone returns `200 alreadyPurged:true` (no credit charge). Expired trash may still be purged. Costs 4 credits. |

Version/history behavior: a create inserts version 1; saves within 15 minutes of the latest version row's `updated_at` update that row to the new build version/content (one coalesced version); otherwise a new version row is inserted and the oldest rows beyond the last 5 are deleted. Restores always insert a new version row (no coalesce) and prune to last 5. Deleting a build (legacy DELETE or sync `delete`) moves it to trash, bumps `version` by 1, sets `trash_expires_at = now + 30 days`, and hides payload behind the legacy tombstone shape (`build:null, meta:null, deletedAt`). Purging (sync `purge`, `DELETE /v1/me/trash/:id`, trash expiry) clears the payload, deletes the build's versions, and keeps a tombstone; sync `purge` on an active build returns `409 not_in_trash` with `server`, and on a tombstone returns `200 alreadyPurged:true`.

### Budget, pause and error shapes

Common error body: `{ ok:false, error, message, ...extra }`.

- Quota errors keep the Phase 1 shape: `409 build_quota_exceeded` (`limits:{maxActiveBuilds:150,maxActiveBytes:4194304}`, `usage`), `413 storage_quota_exceeded` (`scope:"active"\|"history"\|"trash"\|"total"`, `limits`, `usage`), `413 build_too_large` / `meta_too_large` (`fieldErrors`).
- Per-account daily budget exhausted: `429 { ok:false, error:"sync_budget_exceeded", reason:"credits"\|"sync_calls", message, retryAfter, resetsAt, usage, limits, global, daily }` with `Retry-After` header (seconds to next UTC midnight; `resetsAt` = next UTC midnight ISO). Returned before applying any mutations; the sync call + reserved credits for predicted writes are charged in one combined UPDATE, and reservations are refunded (account + global) when actual outcomes write nothing.
- Global guard (manual `paused=1`, total bytes ≥ 250 MiB soft / ≥ 300 MiB hard, or global daily 60k credits exhausted) or mapped D1 free-tier limit SQL error: `503 { ok:false, error:"cloud_backup_paused", message, reason?, retryAfter, resetsAt, global:{ ok:false, paused:true, resetsAt, reason? }, usage?, limits?, daily? }` with `Retry-After` header. Writes fail closed; reads (`GET /v1/me`, `/v1/me/backup/usage`, version/trash reads, pull-only sync with no new mutations) remain available and report `global.paused:true`.
- D1 free-limit SQL errors (`D1_ERROR`, daily rows read/written, database full/size limit, rate limit patterns) are caught in backup handlers and globally in the router and mapped to `503 cloud_backup_paused` (`reason:"d1_limit"`) instead of `500`.

### Legacy `/v1/me/builds*` compatibility

Same paths, response shapes, status codes and `since`/import semantics as Phase 1 documented above, now backed by `BACKUP_DB` with raised limits (150 active / 4 MiB active build+meta / 256 KiB build / 32 KiB meta / import max 4 MiB active bytes, body cap 8 MB) and requiring `BACKUP_DB` (`503 database_unavailable` if unbound). `PUT`/import create version 1 snapshots and updates create versions with 15-minute coalesce; `DELETE` moves to trash and returns the same tombstone item shape (`version+1`, `build:null`, `meta:null`, `deletedAt`), idempotent for already-trashed/tombstoned rows; trashed/tombstoned ids still return `409 version_conflict` on PUT; import is flat 8 credits; save = 8 credits (coalesced update = 2 account credits / 8 global; identical no-op = 0), delete = 4 credits (non-writing failures/already-deleted = 0, refunded); budget/pause errors use the shapes above. `/v1/me` keeps `usage.buildsCount/bytesUsed/tombstonedCount/totalBuilds` (active `bytesUsed` now includes meta bytes; `tombstonedCount` = trash + tombstones; `totalBuilds` = all build rows) and adds the extended usage/limits/global/daily fields.

### Hourly cron cleanup

The existing `17 * * * *` cron calls `runBackupCleanup(BACKUP_DB)` after KV warm-up (non-fatal; skipped when `BACKUP_DB` is unbound). Per run bounds: delete up to 500 expired `backup_mutations` (7-day retention), convert up to 100 expired trash rows to tombstones (deleting their version rows), prune versions beyond the last 5 for up to 100 builds / 500 rows, trim tombstone excess above 500/account (up to 500 per account for up to 100 accounts), reset stale global daily counters, and reconcile `backup_meta` totals from actual rows + `last_cleanup_at`. Bounded so hourly runs stay far inside free D1 write budgets.

---

## v5 community videos (owner-curated YouTube catalog, migration `0004_videos.sql`)

Community videos are **owner-curated only**: there are no public submissions, pending/review states or status segments — every row in `videos` is public and only the admin token can create, edit or delete rows. Signed-in accounts can flag a video for review; flags never appear on public endpoints and there are no public flag counts.

Additive migration `migrations/0004_videos.sql` (all statements `IF NOT EXISTS`; apply after `0003_submission_edits.sql` with `npx wrangler d1 migrations apply ATLAS_DB --local|--remote`, remote is a manual owner action):

- **`videos`**: `id TEXT PRIMARY KEY` (11-character YouTube video id), `title TEXT NOT NULL`, `creator TEXT NOT NULL`, `creator_url TEXT` (nullable), `description TEXT NOT NULL DEFAULT ''`, `category TEXT NOT NULL CHECK (category IN ('guides','builds','runs','news','community'))`, `duration_seconds INTEGER` (nullable), `recorded_on TEXT` (nullable `YYYY-MM-DD`), `tags TEXT NOT NULL DEFAULT '[]'` (JSON array of short strings), `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`; index `idx_videos_recorded(recorded_on DESC, created_at DESC)`.
- **`video_flags`**: `id TEXT PRIMARY KEY` (`flg_` + 20 hex), `video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE`, `account_id TEXT NOT NULL` (`usr_...`), `reason TEXT NOT NULL CHECK (reason IN ('outdated','wrong-metadata','broken-link','other'))`, `note TEXT` (nullable), `created_at`, `updated_at`, `UNIQUE (video_id, account_id)`; indexes `idx_video_flags_video(video_id)`, `idx_video_flags_account(account_id)`.

Canonical public video fields (camelCase): `id, title, creator, creatorUrl, description, category, durationSeconds, recordedOn, tags, addedAt, updatedAt`. Public list is sorted by `recorded_on DESC` (nulls last), then `created_at DESC`, then `id` tie-break.

| Method | Path | Auth | Body / notes | Success |
| --- | --- | --- | --- | --- |
| `GET` | `/v1/videos` | Public | Optional `refresh=1`. KV-cached under `v1:videos:list` with a short 300 s TTL (`cache_meta` key `videos_list`); response adds `generatedAt, cached, stale, ttlSeconds` alongside `ok, videos`. Public items never include flags or flag counts. | `200 { ok:true, videos:[PublicVideo…] }` |
| `POST` | `/v1/videos/:id/flag` | Bearer session | `{ reason:'outdated'\|'wrong-metadata'\|'broken-link'\|'other', note? }`; body ≤4 KB; note trimmed ≤500 chars; one flag per `(video_id, account_id)` via upsert (repeat flag updates `reason`/`note`/`updated_at`, same id/created_at). Per-account D1 rate limits (10 / 10 min, 40 / day, hashed subject) plus per-IP (60 / 10 min, 200 / day); `429` + `Retry-After`. `401 unauthorized`/`invalid_session`, `403 account_disabled`, `400 invalid_id`/`invalid_flag`/`invalid_json`, `404 video_not_found`, `413`. | `200 { ok:true, flagged:true }` |
| `GET` | `/v1/admin/videos` | Admin | Admin shape = public fields + `flags:[{ id, videoId, accountId, accountName, reason, note, createdAt }]` (account display name, else username, else `null`); all videos regardless of flags; ordered like the public list. | `200 { ok:true, videos:[AdminVideo…] }` |
| `POST` | `/v1/admin/videos` | Admin | `{ youtubeId? \| url? \| youtubeUrl?, title?, creator?, creatorUrl?, description?, category, durationSeconds?, recordedOn?, tags? }` (`youtubeUrl` is the Owner console alias for `url`; precedence `youtubeId > url > youtubeUrl`; field errors target whichever supplied field was chosen). Parses `watch?v=`, `youtu.be/`, `shorts/`, `embed/`, `live/` URLs or bare 11-char ID; rejects non-YouTube/invalid with `400 invalid_video` + `fieldErrors`. Missing `title`/`creator`/`creatorUrl` are auto-filled from YouTube oEmbed `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=<id>&format=json` (server-side fetch, 3 s timeout, failure handled gracefully); if title/creator are still missing after oEmbed failure → `422 video_metadata_unavailable` with `fieldErrors`. Duplicate id → `409 video_exists`. Validation: title ≤200, creator ≤100, creatorUrl http(s) ≤500, description ≤2000, integer duration 0–86400, real `YYYY-MM-DD` date, ≤12 tags × ≤32 chars (trimmed, deduped case-insensitively), category in the 5 allowed values. Invalidates the public cache; responds `{ ok:true, video }` with `flags:[]`. | `200 { ok:true, video:AdminVideo }` |
| `PATCH` | `/v1/admin/videos/:id` | Admin | Partial updates of `title, creator, creatorUrl, description, category, durationSeconds, recordedOn, tags`; `null` clears nullable fields (`creatorUrl`, `durationSeconds`, `recordedOn`; `description:null` → `''`; `tags:null` → `[]`), and `tags:[]` stores an empty array (Owner console sends null for cleared optionals and `[]` for tags). `404 video_not_found`; `400 invalid_video` + `fieldErrors` or no supported fields. Invalidates public cache and returns updated admin video (with current `flags`). | `200 { ok:true, video:AdminVideo }` |
| `DELETE` | `/v1/admin/videos/:id` | Admin | Deletes the video row and all its `video_flags` rows in one D1 batch; invalidates the public cache; `404 video_not_found` if missing. | `200 { ok:true }` |
| `DELETE` | `/v1/admin/video-flags/:flagId` | Admin | Resolves/removes one flag; invalidates the public cache; `404 flag_not_found` if missing. | `200 { ok:true }` |

All admin responses reuse `verifyAdminRequest` (Bearer `ADMIN_TOKEN` or `X-Admin-Token`, constant-time compare, `503 admin_unavailable` when unset, failed-auth rate limit 20 / 15 min per IP, `WWW-Authenticate: Bearer` on 401) and `Cache-Control: no-store`. Every admin write (create/patch/delete/flag delete) bumps the D1 cache version and best-effort deletes `v1:videos:list`, so the next public read is fresh. The public list handler reads D1 only on cache miss (plus the single `cache_meta` version row), and `GET /` lists the new endpoints (`videos`, `videoFlag`, `adminVideos`, `adminVideo`, `adminVideoFlag`).

---

## Architecture

```text
Static sites on GitHub Pages (no server, no secrets)
  Siralim Atlas             Root / homepage           FE Field Guide / future apps
  https://irulansb.github.io/siralim-atlas/
                            https://irulansb.github.io/
  https://irulansb.github.io/FE-Field-Guide/
        |                         |                            |
        +---------- api-config.json { "apiBaseUrl": "" } -----+
                   (empty = live backend disabled; apps degrade
                    gracefully to bundled/snapshot/offline data)
                                   |
                                   | HTTPS + CORS (ALLOWED_ORIGIN, default "*")
                                   v
                 Cloudflare Worker  "iru-api"  (*.workers.dev, free plan)
        +--------------------------+-------------------------------------+
        | GET  /v1/atlas/votes...  | GET  /v1/site/summary               |
        | GET  /v1/atlas/pending   | POST /v1/site/hit  GET /v1/site/stats|
        | GET  /votes... /pending  | GET  /v1/repos/:repo/releases       |
        | GET  /health, /          | GET  /v1/repos/:repo/issues[/:num]   |
        +--------------------------+-------------------------------------+
                                   |
                    Consolidated JSON cache documents in KV
                    binding IRU_KV (30-day retention, 1-hour fresh TTL)
                    v1:atlas:votes | v1:atlas:pending | v1:site:summary
                    v1:site:hits   | v1:repo:<repo>:releases
                    v1:repo:<repo>:issues:<hash> | v1:repo:<repo>:issue:<n>
                                   |
              +--------------------+---------------------+
              |                                          |
      GitHub REST API (api.github.com)          raw.githubusercontent.com
      public repo metadata/releases/issues      IrulanSB/siralim-atlas/main/
      /reactions; optional read-only PAT         public/data/sharedBuilds.json
      GITHUB_TOKEN (60/h -> 5,000/h)             -> fallback: GitHub Pages
                                                   /siralim-atlas/data/sharedBuilds.json
                                   ^
                                   |
                 Cron Trigger  "17 * * * *"  (hourly at :17 UTC)
                 warms pending + approved votes, summary, Atlas/FE feeds
                 (~8-9 KV puts/run worst case = under ~220 writes/day)
```

- **Source of truth is GitHub for the legacy GitHub-backed endpoints and D1 (`ATLAS_DB`) for the v4 native Atlas submissions/votes/reactions/admin queue.** For legacy endpoints the Worker only makes read-only public `GET` requests (plus the anonymous site-hit counter in KV). It never writes to GitHub.
- **KV is used as consolidated cache documents**, not one fresh + one stale key per issue. Each document has a long retention (30 days) and individual `capturedAt` timestamps; entries older than `CACHE_TTL_SECONDS` (3600 s) are refreshed on demand and served as `stale: true` if GitHub fails.
- **Static apps never hold a GitHub token.** They only know the Worker base URL from `api-config.json`.

---

## Repository files

| Path | Purpose |
| --- | --- |
| `wrangler.toml` | Worker name `iru-api`, KV binding `IRU_KV`, D1 bindings `ATLAS_DB` (`iru-api-atlas`, `migrations/`) and `BACKUP_DB` (`iru-api-backups`, `migrations_backup/`, placeholder id until owner creates the DB), `[vars]` incl. public `TURNSTILE_SITE_KEY`, hourly cron `17 * * * *`, secret notes |
| `migrations/0001_init.sql` | D1 schema: `submissions` (unique `build_hash`, status/reviewer note/revision/hold + reason codes), `votes`, `reactions`, `rate_limits`, `cache_meta` |
| `migrations/0002_accounts.sql` | Additive Phase 1 D1 schema: `users` (unique NOCASE `username`, PBKDF2 hash/salt/iterations, recovery-code hashes, `disabled`), `sessions` (`token_hash` PK, expiry/revocation/last_seen, user index), `user_builds` (composite `(user_id, id)` PK, JSON payloads, `version`, `size_bytes`, tombstones, `(user_id, updated_at)` index) |
| `migrations/0003_submission_edits.sql` | Additive Phase 2 D1 schema: `submissions.owner_user_id` + index, `submissions.meta_json`, `submission_revisions` (content snapshot, `status` incl. `superseded`, `held`/reason codes, reviewer fields, `created_by_user_id`, `(submission_id, revision_number)` unique), `(status, created_at)` index and partial unique one-open-revision index |
| `migrations/0004_videos.sql` | Additive v5 D1 schema: owner-curated `videos` catalog (YouTube id PK, canonical metadata, category/duration/recorded_on/tags, timestamps) and `video_flags` (per-account unique flags with reason/note, video FK cascade, indexes) |
| `migrations_backup/0001_cloud_backup.sql` | v4.8 Phase B backup D1 schema (`BACKUP_DB`): `backup_builds` (active/trash/tombstones), `backup_versions` (last 5), `backup_mutations` (7-day idempotency), `backup_accounts` (counters + daily budgets), `backup_meta` (global bytes/budgets/paused) + indexes |
| `migrations_backup/0002_backup_dedupe.sql` | Additive backup dedupe migration: nullable `backup_builds.content_hash` (existing rows stay NULL and are lazily hashed from stored JSON; no backfill script/index) |
| `src/core.ts` | Pure helpers: GitHub headers, reaction normalization, packet extraction + bounded pending preview, query parsing/sanitization, allowlist, cache document validation, release/issue/sharedBuilds/top-voted helpers, CORS/JSON responses (allow methods include `PUT`), `Link` pagination |
| `src/index.ts` | Worker `fetch` + `scheduled` handlers, legacy GitHub/Pages reads, consolidated KV cache logic, legacy + D1-backed Atlas routes, `/v1/auth/*` + `/v1/me` + `/v1/me/builds*` routes, Phase 2 `/v1/me/submissions*` + `/v1/admin/revision-queue` + `/v1/admin/revisions/{id}` routes, v4.8 `/v1/me/backup/*` + `/v1/me/builds/{id}/versions*` + `/v1/me/builds/{id}/restore` + `/v1/me/trash*` routes, cron warm-up + backup cleanup, D1 limit-error 503 mapping |
| `src/atlas.ts` | v4 Atlas backend: submissions (Turnstile + rate limits + validation + duplicate block + deterministic filter), anonymous HMAC ballots/votes/reactions, admin queue/detail/patch/delete/merge/rebuild-cache, D1 read-through KV list cache; exports shared Turnstile/rate-limit/body/serializer/slug helpers |
| `src/accounts.ts` | Workstream D Phase 1 accounts: PBKDF2 password hashing, 256-bit bearer sessions (SHA-256 token hashes, 30-day expiry), 10 single-use recovery codes, hashed-IP/username rate limits (no Turnstile on auth), `/v1/auth/*` + `/v1/me` handlers (extended usage/limits/global/daily), re-exports raised `BUILD_LIMITS`/`BACKUP_LIMITS` |
| `src/builds.ts` | Legacy-compatible `/v1/me/builds*` handlers backed by `BACKUP_DB` (raised limits, version snapshots, delete-to-trash, flat-8 import budget, `since` sync + pagination) |
| `src/backup_store.ts` | v4.8 backup limits/budgets (incl. `coalescedSaveCreditCost:2`), `BACKUP_DB` binding helper, schema row types, usage aggregation, global guard status, atomic per-account/global budget consumption + refunds, account/global counter reconciliation, D1 limit-error detection, lazy `user_builds` migration |
| `src/backup.ts` | v4.8 cloud backup core/handlers: canonical content hash + lazy hashing, no-op dedupe, guarded create/update/delete-to-trash/restore/purge, version coalesce/prune/restore, sync pre-planning/charging/refunds, idempotent sync batches, usage endpoint, version/trash endpoints, restore endpoint, budget/pause responses, bounded hourly cleanup |
| `src/revisions.ts` | Workstream D Phase 2 owned submissions + edit revisions: owner list/detail/revision-create handlers, content filter/rate limits/validation reuse (no Turnstile on authenticated revisions), revision serializers, admin revision queue/detail/decision with guarded in-place approval batch, cache invalidation, revision history cap/archiving |
| `src/videos.ts` | v5 community videos: public KV-cached list + camelCase serializer, signed-in flag upsert with D1 rate limits, admin CRUD/flags router, YouTube URL/ID parsing, server-side oEmbed autofill with timeout/fallback, validation + cache invalidation |
| `src/filter.ts` + `src/assets/lexicon.json` | Deterministic content-quality filter + bundled LDNOOBW lexicon asset (see `NOTICE.md`); regenerated with `npm run lexicon` (`scripts/fetch-lexicon.mjs`) |
| `src/core.test.ts` | 54 Vitest unit tests for core helpers (includes ported Siralim Atlas votes worker tests) |
| `src/index.test.ts` | 56 Vitest endpoint tests with mocked `fetch` + in-memory KV (votes/pending/all legacy endpoints/cron/CORS/errors) |
| `src/atlas.test.ts` | 23 Vitest D1-backed tests (node:sqlite adapter in `src/test_d1.ts`) covering submissions (including rule-blocked builds stored for review), filter holds/rejects, ballots, admin API, live publish/slug/cache invalidation, public status feeds, auth rate limits, CORS allowlist, rate limits |
| `src/filter.test.ts` | 13 Vitest filter/normalization/heuristics tests |
| `src/accounts.test.ts` | 32 Vitest tests for password/recovery/session crypto, registration validation/uniqueness (no Turnstile requirement)/rate limits, enumeration-safe login, session auth/expiry/revocation, idempotent logout, recovery single-use + concurrent redemption + session revocation, password change, CORS/no-store, DB-unavailable 503s |
| `src/builds.test.ts` | 19 Vitest tests for legacy cloud-build compatibility on BACKUP_DB: auth gating, validation/size caps (256 KiB/32 KiB), create/update/delete-to-trash, version conflicts + concurrent writers, IDOR cross-user isolation, `since` sync + 200-item pagination, 150-build and 4 MiB quotas, idempotent import + conflict details, legacy no-op/coalesce/conflict budget refunds, end-to-end register→builds |
| `src/backup.test.ts` | 30 Vitest v4.8 tests (offline sqlite adapter + `migrations_backup/0001_cloud_backup.sql` + `0002_backup_dedupe.sql`): auth/usage/legacy migration, version coalesce/prune/restore, trash expiry/preview/purge + tombstone cap, sync partial batches/idempotent replay/conflicts, quotas (builds/active/history/trash/per-build/meta), per-account credits + sync-call budgets + UTC reset, global soft/hard/daily guards + 429/503 shapes, D1 limit-error mapping, bounded cleanup + cron hook, canonical hash/no-op dedupe/lazy hashing/coalesced 8->2->8 pricing/zero-cost failures/race refunds/migration apply + v4.13 compatibility |
| `src/revisions.test.ts` | 17 Vitest Phase 2 tests: guest vs owned submissions, invalid bearer 401, owner list/detail isolation + pagination, revision validation/filter holds+rejects/rate limits (no Turnstile requirement), 409 open-revision lock + DB partial unique index, pending/needs_changes/declined leaving live feeds/detail untouched, admin auth/no-store, revision queue/detail, in-place approval preserving id/slug/votes + cache invalidation, first-time publish via revision, duplicate hash blocking + own-hash allowance, concurrent double-approve guard, 20-revision retention cap + history archiving |
| `src/videos.test.ts` | 23 Vitest v5 tests: `0004_videos.sql` apply/idempotence + constraints, public list sorting/camelCase/KV cache+TTL+invalidation, admin auth/no-store, YouTube parsing, `youtubeUrl` alias + `youtubeId > url > youtubeUrl` precedence, create validation + mocked oEmbed (success/500/rejection/timeout) + 422, duplicate 409, patch/clear/404 incl. Owner console null/`[]` payload, delete + flag cascade + cache invalidation, flag auth/upsert dedupe/validation/404/rate limit/account names, single flag delete/404, admin list all videos, legacy endpoints unaffected (268 tests total across 9 files) |
| `package.json` + `package-lock.json` | Scripts: `test`, `typecheck`, `dev`, `deploy`, `lexicon`; devDependencies only (TypeScript, Vitest, Wrangler) |
| `tsconfig.json`, `vitest.config.ts` | Typecheck + test config |
| `.dev.vars.example` | Copy to `.dev.vars` (gitignored) for local secrets (`GITHUB_TOKEN`, `ADMIN_TOKEN`, `TURNSTILE_SECRET`, `BALLOT_SECRET`, `TURNSTILE_SITE_KEY`) |
| `.gitignore` | Ignores `node_modules/`, `.wrangler/`, `.dev.vars`, `.env*`, build/coverage output, and local secret files (`.admin-token*`, `.ballot-secret*`, `.turnstile*`, `.iru-api-token*`) |
| `NOTICE.md` | CC BY 4.0 attribution for the LDNOOBW disallowed-term lexicon |

There is **no `.github/workflows/`**, no build/deploy automation, and no runtime npm dependency. The Worker uses only standard Web APIs (`fetch`, `Request`, `Response`, `URL`, `TextEncoder`) and a minimal local KV interface.

---

## Static app configuration (`api-config.json`)

Each static app can ship a runtime file:

```json
{ "apiBaseUrl": "" }
```

- Empty `""` means **live backend disabled** — the app uses its bundled/snapshot/offline data and never calls the Worker.
- After deploying, copy the printed `https://iru-api.<your-subdomain>.workers.dev` URL into that file (no trailing slash), e.g.:

```json
{ "apiBaseUrl": "https://iru-api.your-subdomain.workers.dev" }
```

- If the Worker is unreachable or returns an error, static apps should degrade gracefully to their snapshot/offline fallback. All API responses are JSON with CORS enabled (`ALLOWED_ORIGIN="*"` by default).
- The root site, Siralim Atlas and FE Field Guide each keep their own `api-config.json`; this repository does not modify those apps.

---

## Endpoint overview

Base URL after deploy: `https://iru-api.<your-subdomain>.workers.dev`.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Smoke-test/service info |
| `GET` | `/` | Service + endpoint index |
| `GET` | `/v1/atlas/votes?issues=12,34` | Siralim Atlas issue reaction counts |
| `GET` | `/v1/atlas/votes/{issueNumber}` | Single-issue vote envelope |
| `GET` | `/v1/atlas/pending` | Open pending submission issues + previews + votes |
| `GET` | `/votes`, `/votes/{issueNumber}`, `/pending` | Compatibility aliases for Atlas frontend/base worker |
| `GET` | `/v1/site/summary` | Root homepage live project data |
| `POST` | `/v1/site/hit` | Anonymous aggregate page-hit increment |
| `GET` | `/v1/site/stats` | Read-only daily/total hit stats |
| `GET` | `/v1/repos/{repo}/releases?limit=10` | Allowlisted repo releases |
| `GET` | `/v1/repos/{repo}/issues?labels=...&state=open&sort=reactions&limit=20` | Allowlisted repo roadmap/feature voting feed |
| `GET` | `/v1/repos/{repo}/issues/{number}` | Single allowlisted repo issue detail |

All endpoints support `OPTIONS` preflight (`204`, `Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS`, `Access-Control-Allow-Headers: Content-Type, Accept, Authorization, X-Admin-Token, X-Ballot-Token`, max-age 86400). Supported methods vary per route (for example `POST` on `/v1/site/hit`, `/v1/atlas/submissions` and `/v1/auth/*`; `GET`/`PUT`/`DELETE` on `/v1/me/builds/{id}`); unsupported methods return `405` JSON with an `Allow` header. Unknown paths return `404` JSON.

Common response headers on every response:

- `Content-Type: application/json; charset=utf-8` (except `204` preflight)
- `Cache-Control: no-store`
- `Access-Control-Allow-Origin` per `ALLOWED_ORIGIN` (wildcard by default; restricted allowlist echoes a matching `Origin` + `Vary: Origin`, otherwise no CORS header)
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`

Common response fields:

- `ok`: boolean.
- `generatedAt` / `time`: ISO-8601 UTC timestamp for this response.
- `cached`: `true` when data came from a cached KV document (fresh hit or stale fallback) with no live GitHub/Pages fetch.
- `stale`: `true` when old cached data was served after an upstream failure (or, for `/pending`, a row's votes are stale; for live summary, some joined votes were stale). Most endpoints always include a boolean `stale`.
- `ttlSeconds`: configured fresh-cache TTL (`CACHE_TTL_SECONDS`, default `3600`).
- `warning`: human-readable note when stale cache fallback was used.
- `refresh=1` (or `refresh=true`): bypasses the fresh KV cache for that endpoint and forces live GitHub/Pages reads, while still falling back to cached data on failure. Use sparingly — it causes live GitHub API calls and KV rewrites. For `/v1/site/summary`, `refresh=1` refreshes project/release/sharedBuilds data but only refreshes *stale* vote entries; fresh vote entries are reused.
- Unexpected exceptions return `500` `{ "ok": false, "error": "internal_error", "message": "Unexpected worker error." }` with no stack trace or secret.

---

## Endpoints

### `GET /health`

```json
{
  "ok": true,
  "service": "iru-api",
  "version": "1.0.0",
  "repo": "IrulanSB/siralim-atlas",
  "cacheTtlSeconds": 3600,
  "kvRetentionSeconds": 2592000,
  "time": "2026-12-22T12:00:00.000Z"
}
```

### `GET /`

Returns service/version info, `allowedRepos`, and an `endpoints` index object. Useful as a browser smoke check.

---

## Siralim Atlas votes

### How voting works

1. A player submits a build through the Atlas **Submit a build** issue form. The issue is labeled `submission` and `status:pending` and contains a bounded public submission packet.
2. Readers react on the GitHub issue: 👍 (`+1`) counts as `up` (+1), 👎 (`-1`) counts as `down` (−1). Other GitHub reactions (`heart`, `laugh`, `hooray`, `confused`, `rocket`, `eyes`) are reported separately; **comments are never fetched or parsed as votes**.
3. `total` = sum of all tracked reaction counts. `net` = `up - down`.
4. When a submission is approved, the published Shared build in `sharedBuilds.json` keeps the same submission `issueNumber`, so the same reactions carry over from **In review** to the approved build with no migration.
5. No accounts, cookies, tracking, write endpoints or GitHub auth flow exist in the Worker. GitHub remains the source of truth.
6. Pending previews expose only allowlisted, length-bounded public metadata from the packet (`title`, `name`, `credit`, `stage`, `rd`, `tags`, `summary`, `strategy`, bounded commentary, up to 6 party slots, `partyCount`). Raw bodies, build notes, slot notes, artifacts/gems and the complete packet are never returned.

### `GET /v1/atlas/votes?issues=12,34`

Aliases: `GET /votes?issues=12,34`.

- Accepts comma-separated and/or repeated `issues` parameters (`?issues=12,34` or `?issues=12&issues=34`). Each must be a positive integer; duplicates collapse preserving order. Max **100** issue tokens per request.
- Missing/empty/invalid values return `400` `{ "ok": false, "error": "invalid_issues", "message": "..." }`.
- Options: `refresh=1` (or `true`) bypasses fresh cache entries.
- Per issue: fresh KV entry (`capturedAt` within 3600 s) → served with `stale: false`; missing/stale entry → GitHub `GET /repos/{owner}/{repo}/issues/{n}/reactions?per_page=100`, following `Link: rel="next"` for up to **5 pages** (100 reactions/page, so at most 500 reactions counted per issue).
- Successful live reads update the single `v1:atlas:votes` document with one KV put per request (not one put per issue).
- GitHub `404` → zero counts with `error: "not_found"`; `410` → zero counts with `error: "gone"`; those issues are not cached (and an existing cached entry is removed in the next consolidated write).
- GitHub `403`/`429`/5xx/network failure → serve cached counts if present with `stale: true`, original `capturedAt`, and `warning: "GitHub request failed (<code>); serving stale cached counts."`; otherwise zero counts with `error` (`rate_limited`, `github_error` or `network_error`).
- Batch status: `200` with per-issue error entries on partial failures (including all 404/410); `503` `{ "ok": false, "error": "upstream_unavailable", ... }` if **every** requested issue failed upstream and no cached entry existed. The `votes` map is still present in the 503 body.
- Concurrency is batched at 8, with per-request dedupe.

Response:

```json
{
  "ok": true,
  "generatedAt": "2026-12-22T12:00:00.000Z",
  "cached": false,
  "stale": false,
  "ttlSeconds": 3600,
  "repo": "IrulanSB/siralim-atlas",
  "votes": {
    "12": {
      "issueNumber": 12,
      "up": 2,
      "down": 1,
      "heart": 1,
      "laugh": 0,
      "hooray": 0,
      "confused": 0,
      "rocket": 1,
      "eyes": 0,
      "total": 5,
      "net": 1,
      "capturedAt": "2026-12-22T12:00:00.000Z",
      "stale": false
    }
  }
}
```

Optional vote fields: `warning` (stale fallback) and `error` (`not_found`, `gone`, `rate_limited`, `github_error`, `network_error`) when counts are unavailable (all zero).

### `GET /v1/atlas/votes/{issueNumber}`

Aliases: `/votes/{issueNumber}`. Same envelope as the batch endpoint with exactly one key in `votes`. Invalid numbers return `400` `{ "ok": false, "error": "invalid_issue", "message": "Issue number must be a positive integer." }`. Supports `refresh=1`.

### `GET /v1/atlas/pending`

Alias: `GET /pending`.

- GitHub query: `GET /repos/{owner}/{repo}/issues?labels=submission,status:pending&state=open&per_page=100&sort=created&direction=desc`, following `Link: rel="next"` for at most **2 pages** (200 issues max).
- Pull requests returned by the issues endpoint are excluded; duplicates are removed; rows are sorted newest-created first (issue number descending as tie-break) and capped at **40** rows.
- Reactions for those rows come from the shared `v1:atlas:votes` document: fresh entries are reused; stale/missing entries are fetched with concurrency 8. A pending refresh writes at most **2 KV documents** (votes doc if changed + pending doc), each with 30-day retention.
- The response is cached in `v1:atlas/pending` for `CACHE_TTL_SECONDS` (1 hour). `refresh=1` bypasses the pending cache and per-issue fresh vote entries, refetching both and overwriting both docs.
- GitHub list failure: returns cached pending list (even if expired, up to 30-day KV retention) with `cached: true`, `stale: true`, and `warning: "GitHub request failed (<code>); serving stale cached pending list."`; if no cached pending doc exists, returns `503` `{ "ok": false, "error": "upstream_unavailable", "message": "GitHub API is unavailable and no cached pending list was found.", ..., "pending": [] }`.
- Row shape: `{ issueNumber, title, url, htmlUrl, author, createdAt, updatedAt, comments?, labels, votes, preview?, parseError? }`.
  - `url` and `htmlUrl` are the public GitHub issue URL; `author` is the issue author login (`"unknown"` if missing); `comments` is omitted if GitHub doesn't return a non-negative number.
  - `preview` is bounded safe metadata; `parseError` appears instead when the packet is missing/malformed/unsupported. Raw issue bodies and complete packets never appear in responses or KV.
  - `votes` uses the same normalized reaction shape as `/votes`, including `stale`/`warning`/`error` when applicable.

Packet extraction accepts raw JSON, fenced ```` ```json ```` / `~~~json` blocks, `<submission_packet>` tags, a `### Submission packet` issue-form section (plain or fenced), and JSON embedded in markdown. Formats `formatVersion` 1 and 2 are supported. Truncated/malformed packets never throw; they become a bounded `parseError`.

Pending preview bounds: `title` 120, `credit` 80, `submissionId` 80, ids 120, `specName` 80, `stage` 32, `summary`/`description` 280, `strategy` 700, commentary fields 240, tags up to 8 × 40, content warnings up to 10 × 200, party always 6 slots of `{ creatureId, fusionId }` (nulls for unresolved slots; `partyCount` counts non-null `creatureId` slots).

---

## Root homepage live data

### `GET /v1/site/summary`

Returns live project metadata for the two current static sites, cached in `v1:site:summary` for 1 hour (KV retained 30 days). `refresh=1` bypasses the summary cache.

```json
{
  "ok": true,
  "generatedAt": "2026-12-22T12:00:00.000Z",
  "cached": false,
  "stale": false,
  "ttlSeconds": 3600,
  "projects": {
    "atlas": {
      "id": "atlas",
      "name": "Siralim Atlas",
      "homepageUrl": "https://irulansb.github.io/siralim-atlas/",
      "repo": "siralim-atlas",
      "latestRelease": {
        "tag": "v2.1.0",
        "name": "Siralim Atlas v2.1.0",
        "url": "https://github.com/IrulanSB/siralim-atlas/releases/tag/v2.1.0",
        "publishedAt": "2026-12-22T15:22:12.000Z"
      },
      "updatedAt": "2026-12-22T15:22:11.000Z",
      "topVotedBuild": {
        "slug": "beta-build",
        "name": "Beta Build",
        "specName": "Pyromancer",
        "net": 3,
        "up": 3,
        "down": 0,
        "total": 5,
        "url": "https://irulansb.github.io/siralim-atlas/#/?shared=beta-build"
      }
    },
    "fe-field-guide": {
      "id": "fe-field-guide",
      "name": "Fire Emblem Field Guide",
      "homepageUrl": "https://irulansb.github.io/FE-Field-Guide/",
      "repo": "FE-Field-Guide",
      "latestRelease": null,
      "updatedAt": "2026-12-21T18:04:56.000Z"
    }
  }
}
```

Data rules:

- **`latestRelease`** — GitHub `GET /repos/{owner}/{repo}/releases/latest`; if that is unavailable/404 or invalid, falls back to the first non-draft, non-prerelease release in `GET /repos/{owner}/{repo}/releases?per_page=30`. Empty/no releases → `null`. Shape: `{ tag, name, url, publishedAt }` (`publishedAt` can be `null` if GitHub has no date).
- **`updatedAt`** — repo `pushed_at`, falling back to `updated_at` from `GET /repos/{owner}/{repo}`; `null` if neither is a valid date.
- **`topVotedBuild`** (Atlas only) — parsed from the current `sharedBuilds.json`:
  - Primary URL: `https://raw.githubusercontent.com/IrulanSB/siralim-atlas/main/public/data/sharedBuilds.json`.
  - Fallback URL: `https://irulansb.github.io/siralim-atlas/data/sharedBuilds.json` (derived from `ATLAS_SITE_URL`).
  - Neither request ever sends `GITHUB_TOKEN`; the token is only sent to `api.github.com`.
  - Builds without a valid positive `issueNumber` are skipped; builds with zero total votes are omitted.
  - Each candidate `issueNumber` is joined with reaction counts from the consolidated `v1:atlas:votes` document. Fresh entries are reused; stale/missing entries are fetched (concurrency 8). If a fetch fails, a cached entry is used as stale (and the live summary response sets `stale: true` + `warning`); otherwise counts are zero and the build is omitted.
  - Highest **net** wins; ties break by **up** desc, **total** desc, then **name** asc (case-insensitive, then case-sensitive), then slug asc. `url` is `${ATLAS_SITE_URL}#/?shared=${encodeURIComponent(slug)}`. `slug` falls back to `id` without the `shared:` prefix; `name` falls back to `buildName`/slug; `specName` from the build record or `build.specName` else `null`.
  - No qualifying builds → `topVotedBuild: null`. The `fe-field-guide` project does not include a `topVotedBuild` key.
- **Caching & fallback** — one summary doc (plus one votes doc write if votes were fetched) per refresh. Fresh cache hit returns `cached: true, stale: false` without any GitHub/Pages calls. If any required repo/release/sharedBuilds fetch fails while a cached summary exists (even expired, within 30-day retention), returns `200` with `cached: true`, `stale: true`, the cached projects and a `warning`. With no cached summary, returns `503`:

```json
{
  "ok": false,
  "error": "upstream_unavailable",
  "message": "GitHub/Pages data is unavailable and no cached site summary was found.",
  "generatedAt": "2026-12-22T12:00:00.000Z",
  "cached": false,
  "stale": false,
  "ttlSeconds": 3600,
  "projects": {}
}
```

Note: `/v1/site/summary` does not require the repos to be in `ALLOWED_REPOS`; it uses `ATLAS_REPO`/`FE_REPO` directly. `ALLOWED_REPOS` governs the generic `/v1/repos/:repo/*` endpoints. `refresh=1` forces repo metadata/releases/sharedBuilds reads, while joined vote entries are only refreshed if stale; after a summary was built with stale votes, a fresh cached summary hit reports `cached: true, stale: false` because the summary snapshot itself is fresh.

---

## Anonymous visit counter

### `POST /v1/site/hit`

Body: optional JSON object `{ "path"?: "/..." }` (max **1024 UTF-8 bytes**). Empty body and `{}` are accepted. `path`, if present, must be a string starting with `/` and at most 256 characters without control characters. The path is **validated but never stored or returned**. Content-Type is not required (works with `navigator.sendBeacon` / `fetch(..., { method: 'POST', body: '{}' })`).

- Increments today's UTC count and the cumulative total in the single KV doc `v1:site:hits` (`{ version, day, today, total, updatedAt }`, 30-day KV retention).
- On a UTC day rollover, `today` resets to 1 while `total` keeps accumulating.
- Response: `{ "ok": true, "today": 1, "total": 1, "day": "2026-12-22" }`.
- Errors: invalid JSON / non-object / bad `path` → `400` `{ "ok": false, "error": "invalid_body" | "invalid_path", ... }`; body over 1 KB → `413` `{ "ok": false, "error": "payload_too_large", ... }`.
- No IP address, cookies, user-agent, referrer or full request metadata is read or stored. No GitHub call is made.
- KV is not atomic and the write is best-effort: concurrent hits near-simultaneously can lose an increment, and if KV write fails the response still reports the computed counts. This is intentionally a lightweight aggregate counter, not billing/analytics-grade.

### `GET /v1/site/stats`

Read-only; never increments or writes KV.

```json
{ "ok": true, "today": 3, "total": 10, "day": "2026-12-22" }
```

If no hit doc exists or it is corrupt, returns zeros. If the stored doc is from an earlier UTC day, `today` is `0` and `total` is preserved until the next hit.

---

## Generic repository endpoints (allowlisted repos)

`ALLOWED_REPOS` defaults to:

```text
siralim-atlas,FE-Field-Guide,IrulanSB.github.io,iru-api
```

- Values are comma-separated repo names under `GITHUB_OWNER` (optionally `owner/repo`; entries for another owner are ignored). Matching is case-insensitive, and responses/keys use the canonical name from the allowlist (e.g. requesting `fe-field-guide` returns `repo: "FE-Field-Guide"` and caches under `v1:repo:FE-Field-Guide:...`).
- Invalid repo path segments → `400` `{ "ok": false, "error": "invalid_repo", ... }`. Valid-looking repos not in the allowlist → `403` `{ "ok": false, "error": "repo_not_allowed", ... }`. No KV or GitHub call happens for rejected requests.
- This is an **allowlist for this Worker's proxy**, not an authentication boundary; all exposed GitHub data is already public. Do not add private repositories or grant write-scoped tokens.

### `GET /v1/repos/{repo}/releases?limit=10`

- `limit`: integer 1–30, default 10. Invalid values → `400` `invalid_limit`.
- Reads GitHub `GET /repos/{owner}/{repo}/releases/latest` and `GET /repos/{owner}/{repo}/releases?per_page=30` together; caches normalized results in one doc `v1:repo:<repo>:releases` (30-day retention, 1-hour fresh TTL). `limit` slices the cached list and does not affect the cache key.
- `latest`: normalized `/releases/latest`; if that fails/404/invalid, the first non-draft non-prerelease release from the list; `null` when none.
- Release list items: `{ id: number|null, tag, name, url, publishedAt: string|null, prerelease: boolean, draft: boolean, bodyExcerpt }`. `bodyExcerpt` is bounded to **600 characters** (control characters cleaned, `…` when truncated); missing name falls back to tag; non-GitHub release URLs fall back to a constructed `https://github.com/{owner}/{repo}/releases/tag/{tag}` URL.
- Empty repo/404 latest + empty list → `200` with `latest: null, releases: []` and is cached.
- Response: `{ ok: true, repo, generatedAt, cached, stale, ttlSeconds, latest, releases }`.
- Fresh cache hit → no GitHub calls/writes. `refresh=1` forces a refresh. Upstream failure with a cached doc → `200` with `cached: true`, `stale: true`, `warning: "GitHub request failed (<code>); serving stale cached releases."`, cached data sliced by `limit`. Upstream failure with no cached doc → `503` `{ ok: false, error: "upstream_unavailable", message: "GitHub API is unavailable and no cached releases were found.", repo, generatedAt, cached: false, stale: false, ttlSeconds, latest: null, releases: [] }`.

### `GET /v1/repos/{repo}/issues`

Query parameters:

| Param | Values / default | Notes |
| --- | --- | --- |
| `labels` | comma-separated; default none | Max 5 unique labels (case-insensitive dedupe). Each label trimmed, 1–40 chars, must match `[A-Za-z0-9][A-Za-z0-9 _.:/-]{0,39}`. Repeated `labels` params are accepted. Empty segments are ignored. GitHub combines labels with AND. |
| `state` | `open` (default), `closed`, `all` | Case-insensitive. |
| `sort` | `reactions` (default), `created`, `updated` | Case-insensitive. |
| `limit` | 1–30, default 20 | Response row cap. |

Invalid query values return `400` `{ "ok": false, "error": "invalid_query", "message": "..." }` without calling GitHub.

Behavior:

- Fetches one GitHub issues page: `per_page=50`, `sort=updated` (or `created` for `sort=created`), `direction=desc`, with the labels/state filters. Pull requests (`pull_request` field) are excluded; issues are deduped; at most **50** candidates are scanned per request (a bounded single page, not the entire issue history).
- `sort=reactions`: reactions are fetched for every scanned candidate (concurrency 8), then sorted by `net` desc, `up` desc, `total` desc, `updatedAt` desc, `number` desc, and sliced to `limit`.
- `sort=created` / `sort=updated`: candidates are sorted locally by timestamp desc (number desc tie-break), sliced to `limit`, and only those returned rows have reactions fetched.
- Each issue uses the same GitHub reactions endpoint and normalization as Atlas votes (`+1`/`up`, `-1`/`down`, eight reactions, `total`, `net`), up to 5 pages of 100 reactions per issue. Any list/reaction fetch failure fails the refresh; cached data may then be served as stale.
- Row shape: `{ number, title, url, htmlUrl, author, createdAt, updatedAt, state, labels, comments, reactions, net }`.
  - `url`/`htmlUrl` are constructed public GitHub issue URLs; `author` is the login or `"unknown"`; `comments` is 0 if missing/invalid; `labels` up to 20 bounded names; `title` up to 256 chars; issue bodies are never included in feed rows.
  - `reactions` is the full normalized reaction object including `total` and `net`; `net` is repeated at the top level.
- Cached in one doc under `v1:repo:<repo>:issues:<hash>`, where `<hash>` is an 8-hex FNV-1a hash of the canonical query (`labels` lowercased, `state`, `sort`, `limit`). Different limits/sorts/labels use different cache docs. 30-day retention, 1-hour fresh TTL.
- Response: `{ ok: true, repo, query: { labels, state, sort, limit }, generatedAt, cached, stale, ttlSeconds, issues }` where `query.labels` is the normalized array. `refresh=1` forces a live refresh.
- Stale fallback: `200` with `cached: true`, `stale: true`, `warning: "GitHub request failed (<code>); serving stale cached issues."`, cached issues. No cache: `503` `{ ok: false, error: "upstream_unavailable", message: "GitHub API is unavailable and no cached issue feed was found.", repo, query, generatedAt, cached: false, stale: false, ttlSeconds, issues: [] }`.

### `GET /v1/repos/{repo}/issues/{number}`

Single issue detail: fetches GitHub `GET /repos/{owner}/{repo}/issues/{number}` and its reactions (same 5-page cap/normalization). PRs and missing issues return `404` `{ ok: false, error: "issue_not_found", message: "Issue not found.", repo, issueNumber }`. Invalid number → `400` `invalid_issue`; disallowed repo → `403` `repo_not_allowed`.

- Response: `{ ok: true, repo, generatedAt, cached, stale, ttlSeconds, issue }`, where `issue` has the feed row fields plus `bodyExcerpt` bounded to **800 characters**.
- Cached in `v1:repo:<repo>:issue:<number>` (30-day retention, 1-hour fresh TTL), one doc write per refresh. Fresh hit → no GitHub call. `refresh=1` bypasses fresh cache.
- Upstream failure with cached doc → `200` with `cached: true`, `stale: true`, `warning: "GitHub request failed (<code>); serving stale cached issue."`; no cache → `503` `{ ok: false, error: "upstream_unavailable", message: "GitHub API is unavailable and no cached issue was found.", repo, generatedAt, cached: false, stale: false, ttlSeconds, issue: null }`. If GitHub returns an unparseable issue payload, returns `502` `upstream_unavailable`.

---

## Cache model, KV write budget and cost safety

The Worker is designed to fit Cloudflare free tiers and specifically to avoid the base votes Worker's "fresh + stale key per issue" write pattern.

### Consolidated KV documents

| Key | Value shape (summary) | Writer(s) |
| --- | --- | --- |
| `v1:atlas:votes` | `{ version:1, repo, updatedAt, entries: { "<issueNumber>": { up, down, heart, laugh, hooray, confused, rocket, eyes, total, net, capturedAt } } }` | votes batches/single, pending, summary, cron |
| `v1:atlas:pending` | `{ version:1, repo, capturedAt, pending: PendingVoteItem[] }` | pending |
| `v1:site:summary` | `{ version:1, capturedAt, data: { projects: { atlas, "fe-field-guide" } } }` | summary, cron |
| `v1:site:hits` | `{ version:1, day, today, total, updatedAt }` | ONLY `POST /v1/site/hit` (cron never touches it) |
| `v1:repo:<repo>:releases` | `{ version:1, repo, capturedAt, latest, releases: RepoRelease[] }` | generic releases, cron |
| `v1:repo:<repo>:issues:<8-hex-hash>` | `{ version:1, repo, capturedAt, query, issues: RepoIssue[] }` | generic issues, cron default queries |
| `v1:repo:<repo>:issue:<number>` | `{ version:1, repo, capturedAt, issue: RepoIssueDetail }` | generic single issue |

- Every KV `put` uses `expirationTtl = 2592000` (30 days), far below KV's 25 MB value limit for these bounded docs.
- Freshness is **per entry/document `capturedAt`** checked against `CACHE_TTL_SECONDS` (default 3600 s), not KV key expiry. An entry with `now - capturedAt <= 3600 s` is fresh; older is stale.
- On a stale/missing entry the Worker attempts a live GitHub refresh. On success it updates the document in memory and does **one consolidated put** per touched document at the end of the request. On failure, old data remains in the doc and is served with `stale: true` (if no old entry exists, zero-count error entries are returned and nothing is written).
- The `repo` field inside votes/pending caches is checked against the configured `GITHUB_OWNER/ATLAS_REPO`; a repo change invalidates old cached docs rather than mixing counts. Generic repo caches are keyed by canonical repo name.
- Malformed/wrong-version/wrong-repo KV payloads are ignored and refetched. KV read/write failures are tolerated best-effort; responses still succeed when GitHub is reachable.
- `refresh=1` bypasses fresh reads for that endpoint and rewrites the doc once (still falling back to cached old data if GitHub fails).
- Write count examples:
  - Cold `/v1/atlas/votes?issues=12,34,56`: **1** KV put (votes doc), not 6 (fresh+stale per issue).
  - Cold `/v1/atlas/pending` with 40 rows: **≤2** puts (votes doc + pending doc), not 81.
  - Cold `/v1/site/summary` with N voted builds: **≤2** puts (votes doc if changed + summary doc).
  - Any fresh cache-hit response: **0** puts and **0** GitHub calls.

### Free-tier budget

Cloudflare free plan allowances (check current Cloudflare docs/pricing for exact limits, which may change):

- Workers: 100,000 requests/day, free `*.workers.dev` URL, Cron Triggers included, limit of **50 subrequests per invocation** on the free plan.
- Workers KV: 100,000 reads/day, 1,000 writes/day, 1,000 deletes/day, 1,000 lists/day.
- GitHub REST API: 60 requests/hour unauthenticated per source IP (shared Cloudflare egress IPs, so production can hit limits), or 5,000 requests/hour with `GITHUB_TOKEN`.

KV write budget:

| Source | Writes |
| --- | --- |
| Cron warm-up `17 * * * *` | Worst case **8** puts/run (pending votes + pending doc = 2; approved votes doc = 1; summary = 1; Atlas/FE releases = 2; Atlas/FE default issue feeds = 2) → **192/day**. If a candidate vote fetch needs a change during summary or an extra approved-build batch of 100 adds a write, still typically **≤9/run ≈ 216/day**. No site-hit writes occur in cron. |
| `POST /v1/site/hit` | **1 write per hit** (single `v1:site:hits` doc). This is user traffic; at >~700 hits/day it becomes the largest write consumer. |
| Live requests (expired caches / `refresh=1`) | At most 1 write per touched cache doc per request (cold pending/summary ≤2), bounded by the 1-hour TTL and by how often pages call `refresh=1`. |

The cron warm-up refreshes even if a page was just served (`refresh=1` on warmed endpoints), guaranteeing hourly freshness for pending, approved votes, summary, and default Atlas/FE releases/issues feeds. It calls generic feed endpoints with **no labels** and default `state=open&sort=reactions&limit=20`; arbitrary label/sort/limit queries are not warmed. Running the worker sequentially within cron avoids KV write races between steps.

**Cost caveats / limits:**

- **Site-hit spam** can burn KV writes (1 per POST) because the endpoint is public and unauthenticated. If abuse becomes a concern, disable/rate-limit `POST /v1/site/hit` at the Cloudflare edge/dashboard or stop calling it; the rest of the Worker reads cached data with far fewer writes.
- **Free-plan subrequest ceiling (50/invocation)** can be reached in worst-case invocations: `/v1/atlas/pending` with many rows (up to 40 issues × 5 reaction pages + 2 list pages), generic `sort=reactions` feeds (up to 50 issues × reaction pages), and the hourly cron that warms several endpoints sequentially. Normal small-community volumes (a handful of pending/approved builds and issues, one reaction page each) fit comfortably; with unusually large feeds, some requests/cron steps may log upstream failures and serve stale/none. `GITHUB_TOKEN` does not raise Cloudflare's per-invocation subrequest cap — it only raises GitHub's rate limit.
- **KV is eventually consistent and non-atomic.** Read-modify-write of consolidated docs can lose updates when two invocations rewrite the same doc concurrently (e.g., two vote refreshes or concurrent hit increments). Caches self-heal on the next refresh; the hit counter is best-effort.
- **No WAF/rate-limiting rules** are configured by this repo. Consider Cloudflare dashboard rate limiting or restricting `ALLOWED_ORIGIN` if needed (CORS is not an auth boundary; non-browser clients can still call the public URL).

---

## Cron Trigger

`wrangler.toml`:

```toml
[triggers]
crons = ["17 * * * *"]
```

At :17 UTC every hour, `scheduled()` runs `runScheduledWarmup(env)` sequentially:

1. `/v1/atlas/pending?refresh=1` — pending issues list + pending votes (≤2 puts).
2. Fetches `sharedBuilds.json`, collects valid unique `issueNumber`s, and calls `/v1/atlas/votes?issues=...&refresh=1` in chunks of at most 100 (1 put per non-empty chunk; usually 1).
3. `/v1/site/summary?refresh=1` — repo metadata/releases/sharedBuilds; joined votes are already fresh from steps 1–2 (1 put, no extra reaction calls normally).
4. `/v1/repos/<ATLAS_REPO>/releases?refresh=1` and `/v1/repos/<FE_REPO>/releases?refresh=1` (1 put each).
5. `/v1/repos/<ATLAS_REPO>/issues?refresh=1` and `/v1/repos/<FE_REPO>/issues?refresh=1` with default query (1 put each).

Each step is wrapped and failure-isolated: upstream failures return 503/stale responses, remaining steps still run, and `scheduled()` resolves cleanly without throwing. Cron never writes site hits/stats. `runScheduledWarmup(env)` is exported for tests and returns per-step `{ target, status, ok }` results.

---

## Deploy guide (your Cloudflare account, free plan)

Prerequisites: a free Cloudflare account, Node.js/npm, and this repository cloned locally. No GitHub Actions/CI are needed, and tests never deploy.

1. **Install dev tooling and verify locally**

   ```bash
   npm install
   npm test
   npm run typecheck
   ```

2. **Log in to Cloudflare** (one-time browser OAuth; alternatively set `CLOUDFLARE_API_TOKEN` in your shell):

   ```bash
   npx wrangler login
   ```

3. **Create the KV namespace and paste its id into `wrangler.toml`**

   ```bash
   npx wrangler kv namespace create IRU_KV
   ```

   Replace `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` in `wrangler.toml` with the printed `id`. Optional: create a preview namespace (`npx wrangler kv namespace create IRU_KV --preview`) and set `preview_id` for `wrangler dev --remote`.

4. **Create a fine-grained, read-only GitHub token (recommended)**

   GitHub Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token:

   - **Resource owner:** `IrulanSB`
   - **Repository access:** Only select repositories — at minimum `siralim-atlas` and `FE-Field-Guide`; also include other repos you plan to expose via `ALLOWED_REPOS` (e.g. `IrulanSB.github.io`, `iru-api`).
   - **Repository permissions:** **Metadata: Read-only** (mandatory), **Issues: Read-only** (issue lists, reactions, issue details), **Contents: Read-only** (releases endpoints). No write permissions are needed.
   - A classic token with no scopes (public read-only) also works, as does running with no token (lower rate limits).

   Store it as a Worker secret — never in `wrangler.toml`, `[vars]`, or the repo:

   ```bash
   npx wrangler secret put GITHUB_TOKEN
   # paste the token when prompted
   ```

   Unauthenticated access still works without a token, but expect shared Cloudflare egress IP rate limits (60 requests/hour), especially with cron warm-ups.

5. **Apply D1 migrations, then deploy**

   For an existing deployment, apply the additive ATLAS_DB migrations first (owner action; safe `IF NOT EXISTS`/one-shot DDL, existing tables untouched). For v4.8 Phase B also create the separate backup database (`iru-api-backups`, 2nd of 10 free D1 databases), replace the placeholder `BACKUP_DB` `database_id` in `wrangler.toml` with the id printed by `d1 create`, then apply its schema and deploy:

   ```bash
   npx wrangler d1 migrations apply ATLAS_DB --remote
   npx wrangler d1 create iru-api-backups   # paste printed database_id into wrangler.toml BACKUP_DB
   npx wrangler d1 migrations apply BACKUP_DB --remote --config wrangler.toml
   npx wrangler deploy
   ```

   Wrangler prints the free URL, e.g. `https://iru-api.your-subdomain.workers.dev`. No routes or custom domains are configured. Optional dry-run bundle check (does not upload): `npx wrangler deploy --dry-run`.

6. **Smoke-test and watch logs**

   ```bash
   curl https://iru-api.your-subdomain.workers.dev/health
   curl "https://iru-api.your-subdomain.workers.dev/v1/atlas/votes?issues=12"
   curl https://iru-api.your-subdomain.workers.dev/v1/site/summary
   curl -X POST -H "Content-Type: application/json" -d '{"path":"/"}' https://iru-api.your-subdomain.workers.dev/v1/site/hit
   curl https://iru-api.your-subdomain.workers.dev/v1/site/stats
   curl "https://iru-api.your-subdomain.workers.dev/v1/repos/FE-Field-Guide/releases?limit=5"
   curl "https://iru-api.your-subdomain.workers.dev/v1/repos/FE-Field-Guide/issues?labels=enhancement&sort=reactions&limit=20"
   npx wrangler tail
   ```

7. **Point the static apps at the Worker**

   Update the relevant runtime `api-config.json` in Siralim Atlas, the root site and FE Field Guide:

   ```json
   { "apiBaseUrl": "https://iru-api.your-subdomain.workers.dev" }
   ```

   Then rebuild/redeploy those static GitHub Pages sites with their existing local scripts. Leave `{ "apiBaseUrl": "" }` to keep live backend disabled and use snapshot/offline fallback.

8. **Hourly cron** starts automatically once deployed. You can inspect executions in the Cloudflare dashboard (Workers → `iru-api` → Logs / Triggers) or via `npx wrangler tail`. Cron runs at :17 UTC; GitHub slowness may delay a run slightly. No GitHub Actions or deploy workflow exists.

---

## Configuration

Edit `[vars]` in `wrangler.toml` (or the Cloudflare dashboard vars) and redeploy:

| Variable | Default in `wrangler.toml` | Notes |
| --- | --- | --- |
| `GITHUB_OWNER` | `"IrulanSB"` | GitHub owner for all API reads. Must match `[A-Za-z0-9-]{1,39}`; invalid falls back to default. |
| `ATLAS_REPO` | `"siralim-atlas"` | Repo for Atlas votes/pending/summary; changes invalidate votes/pending docs (repo mismatch) and change generic summaries. |
| `FE_REPO` | `"FE-Field-Guide"` | Repo for FE project metadata/summary and default cron warm-up. Verified actual repo: `IrulanSB/FE-Field-Guide` (Pages URL works). |
| `ALLOWED_REPOS` | `"siralim-atlas,FE-Field-Guide,IrulanSB.github.io,iru-api"` | Generic `/v1/repos/:repo/*` allowlist; comma-separated names, optional `owner/repo` under `GITHUB_OWNER`. Case-insensitive. |
| `CACHE_TTL_SECONDS` | `"3600"` | Fresh cache TTL (1 hour). Non-positive/invalid → `3600`; values below 60 are clamped to 60 (KV minimum). KV retention remains 30 days. |
| `ALLOWED_ORIGIN` | `"https://irulansb.github.io,http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173,http://localhost:3000,http://127.0.0.1:3000"` | CORS origin allowlist: `"*"` or comma-separated origins. Matching echoes the request `Origin` + `Vary: Origin`; non-matching/no-Origin gets no CORS header. `OPTIONS` preflight returns `204` with `Authorization`/`Content-Type` headers and `GET, POST, PUT, PATCH, DELETE, OPTIONS`. Not an auth boundary (bearer session tokens are required for `/v1/me*`). |
| `ATLAS_SITE_URL` | `"https://irulansb.github.io/siralim-atlas/"` | Homepage URL in summary and base for sharedBuilds Pages fallback; normalized to trailing slash. |
| `FE_SITE_URL` | `"https://irulansb.github.io/FE-Field-Guide/"` | Homepage URL for FE project in summary; normalized to trailing slash. |

Secrets (never in `[vars]` or committed):

| Secret | Required | Notes |
| --- | --- | --- |
| `GITHUB_TOKEN` | No (recommended) | Sent only as `Authorization: Bearer …` to `https://api.github.com`. Never included in responses, KV values, warnings or errors. Not sent to `raw.githubusercontent.com` or GitHub Pages. Fine-grained read-only scopes as above. |

No KV binding rename, routes, custom domains, R2, Durable Objects or paid add-ons are used. Binding name is `IRU_KV`.

---

## Local development

From the repository root:

```bash
npm install
npm test
npm run typecheck
npx wrangler dev
```

- Wrangler runs the Worker locally (default `http://localhost:8787`) with a simulated local KV namespace. The placeholder id in `wrangler.toml` is fine for local work; if your Wrangler version complains, create a real namespace first or use a preview namespace id.
- For a GitHub token locally, copy `.dev.vars.example` to `.dev.vars` (gitignored) and fill `GITHUB_TOKEN=github_pat_...`:

  ```bash
  copy .dev.vars.example .dev.vars
  ```

- Try endpoints with `curl http://localhost:8787/health`, etc. Local tests and `wrangler dev` never deploy anything.
- For local accounts/cloud builds, apply migrations to the local D1 databases first: `npx wrangler d1 migrations apply ATLAS_DB --local` and `npx wrangler d1 migrations apply BACKUP_DB --local` (local-only; tests use the in-memory `node:sqlite` adapter instead). Never run `--remote` from tests or agents.
- `npm test` runs Vitest with mocked `fetch`, in-memory KV and in-memory D1 (`src/test_d1.ts`); no network is needed.
- `npm run deploy` / `npx wrangler deploy` is the only deployment action and requires your Cloudflare login and a real KV namespace id. `npx wrangler deploy --dry-run` bundles/validates config without uploading.

Optional environment flags while developing: `WRANGLER_HIDE_BANNER=true`, `WRANGLER_SEND_METRICS=false` (Wrangler telemetry is opt-out).

---

## Using the generic endpoints from FE Field Guide / future apps

1. Add the public repo name to `ALLOWED_REPOS` (unless it is already one of the defaults) and deploy.
2. In the app, read `api-config.json` and only enable live data when `apiBaseUrl` is non-empty. Always fall back gracefully on network/HTTP errors:

```ts
type ApiConfig = { apiBaseUrl?: string };

async function getApiConfig(): Promise<ApiConfig> {
  try {
    const res = await fetch('./api-config.json', { cache: 'no-store' });
    if (!res.ok) return { apiBaseUrl: '' };
    const json = (await res.json()) as ApiConfig;
    return typeof json.apiBaseUrl === 'string' ? json : { apiBaseUrl: '' };
  } catch {
    return { apiBaseUrl: '' };
  }
}

async function loadReleasesAndRoadmap() {
  const { apiBaseUrl } = await getApiConfig();
  if (!apiBaseUrl) return null; // bundled/snapshot/offline fallback
  const base = apiBaseUrl.replace(/\/+$/, '');
  try {
    const [releasesRes, issuesRes] = await Promise.all([
      fetch(`${base}/v1/repos/FE-Field-Guide/releases?limit=5`),
      fetch(`${base}/v1/repos/FE-Field-Guide/issues?labels=enhancement,roadmap&state=open&sort=reactions&limit=20`),
    ]);
    if (!releasesRes.ok || !issuesRes.ok) return null;
    return { releases: await releasesRes.json(), roadmap: await issuesRes.json() };
  } catch {
    return null;
  }
}
```

Root homepage examples:

- Fetch `GET ${apiBaseUrl}/v1/site/summary` on load; if unavailable show static project cards.
- Call `POST ${apiBaseUrl}/v1/site/hit` once per page view with `{ "path": location.pathname }` (or `{}`) using `fetch`/`sendBeacon`; read `GET /v1/site/stats` for display. Failures are silent.
- Siralim Atlas continues to call `${apiBaseUrl}/v1/atlas/pending` and `${apiBaseUrl}/v1/atlas/votes?issues=...` (or aliases `/pending`, `/votes?issues=...`).

Never put `GITHUB_TOKEN` or other secrets in static apps; the Worker base URL is public.

---

## Privacy and security

- **Read-only public data:** only GitHub `GET` requests (`repos`, `releases`, `issues`, `reactions`) plus public static JSON (`raw.githubusercontent.com` / Pages fallback) and the KV hit counter. No GitHub writes, no accounts, no cookies, no tracking scripts, no IP/UA/path storage.
- **Bounded payloads:** pending previews allowlist public metadata and caps; raw issue bodies never returned; release/issue feed bodies never returned; `bodyExcerpt` bounded (600/800 chars); titles/authors/labels bounded; pending capped at 40 rows / 2 pages; issues scan capped at 50 / 1 page; reactions capped at 5 pages; notes/gear/extra packet content stripped from previews.
- **Token safety:** `GITHUB_TOKEN` is read only from Worker env/secret, used only in `Authorization: Bearer` to `api.github.com`, never logged/echoed/stored in KV/warnings; `Link` next URLs are validated to stay on `https://api.github.com`; raw/Pages requests never carry the token. Unexpected errors return a generic 500 without stack traces or secrets.
- **Cache poisoning:** KV docs are validated before use (version, repo, query, timestamps, shapes, bounds); malformed docs are ignored/refetched, not served. KV writes are performed only by this Worker; cache payloads contain only bounded public data.
- **Headers:** all responses are `no-store` JSON with `nosniff`, `no-referrer`, `DENY` framing and `default-src 'none'` CSP. CORS defaults to `*` because data is public read-only; tighten `ALLOWED_ORIGIN` if desired (not an auth boundary).
- **Hit counter privacy:** only aggregate counts per UTC day and total; request path/body is validated and discarded; IP/cookie/user-agent are never read or stored. Do not add analytics identifiers.
- **Accounts (Phase 1):** optional username+password accounts use no cookies; sessions are 256-bit bearer tokens stored only as SHA-256 hashes in D1 (30-day expiry, revocation, `last_seen_at` throttled to 5 min). Passwords use PBKDF2-SHA256 (100,000 iterations, 16-byte random salt, 32-byte key, constant-time compare). Ten 80-bit single-use recovery codes are stored only as SHA-256 hashes and shown once; recovery replaces all codes, revokes every session and auto-logs-in. Register/login/recover do not require Turnstile; they rely on credential/PBKDF2/recovery-code checks and hashed-IP/username D1 rate limits (`429` + `Retry-After`); raw IPs/usernames are never stored in rate-limit keys. Login/recovery errors are generic and enumeration-safe. Cloud build rows are strictly scoped by `user_id` (cross-user ids return `404`), bodies are capped, all SQL is parameterized, and concurrent writes are guarded by version/optimistic conditions (`409 version_conflict` + server copy).
- **Abuse/cost:** `POST /v1/site/hit` and expensive `sort=reactions` queries are public. Monitor Cloudflare usage; disable hit calls or restrict origin/edge rules if needed. Free-tier write budget is documented above.

---

## Tests and verification

```bash
npm install
npm test          # 213 tests across 7 files: 54 core + 56 index + 23 atlas + 13 filter + 32 accounts + 18 builds + 17 revisions
npm run typecheck # tsc --noEmit, zero errors
npx wrangler deploy --dry-run   # optional: bundles the Worker without uploading
```

Coverage highlights:

- `src/core.test.ts` (54 tests): GitHub headers/token handling; reaction normalization (arrays/aggregated/legacy/invalid values, total/net math, tie cases); packet extraction (raw/fenced/tags/issue-form/embedded/v1/v2/malformed/truncated); pending preview safety/bounds/alternate shapes; issue number/slug/URL parsing; `issues` param validation; `Link` pagination + origin checks; consolidated votes/hits cache document parsing; TTL boundary freshness; hit body validation + 1 KB bytes; label/query/limit validation; release normalization + latest fallback + cache docs; issue normalization/sorting/cache docs; sharedBuilds candidate extraction + top-voted tie-breaks/URL encoding; CORS/JSON/preflight helpers.
- `src/index.test.ts` (56 tests): health/root/config; votes cold→cache→TTL refresh (single doc + long TTL), token non-leak, batches/aliases/dedupe, pagination + 5-page cap, off-origin link safety, stale fallback 403/500, refresh bypass + fallback, 503 all-fail vs 200 partial, network errors, 404/410 no-cache + cache removal, corrupt KV / KV failures; fixes validation/methods/OPTIONS/CORS/500; pending previews/raw-secret non-exposure, votes reuse, pagination/PR exclusion, 40-row cap, concurrency 8, refresh, stale fallback/503, corrupt/odd inputs; site hit privacy/no metadata, increments, day rollover, stats no-write, corrupt/failed KV, 400/413 validation; site summary full live join (release fallback, repo metadata, top-voted tie/selection), cache hit + refresh, stale/fresh vote reuse, zero-vote omission, Pages fallback, stale fallback/503, corrupt cache; generic releases allowlist/limits/case canonicalization, normalization/limit slicing/cache, latest fallback/empty repos, stale/503, refresh/corrupt; generic issues reaction sort/PR exclusion/one-doc cache, cache hit/refresh/corrupt, query validation, created-sort slice-only reactions, list/reaction failure stale/503; single issue detail/cache, validation/404/PR, stale/503; cron full warm-up with exact 8-put key list and failure isolation + `scheduled()` resolution.

- `src/accounts.test.ts` (32 tests): PBKDF2 100k/salt/verify helpers; recovery-code format/uniqueness/hash-only storage/normalization; 256-bit token hashing; username/password validation; registration success (hashed password/recovery codes/session token, no-store), default displayName, field validation, case-insensitive uniqueness, no Turnstile requirement/secret, hashed-IP rate limit, malformed/oversized bodies, 405/404; login success (case-insensitive, no recovery codes), identical generic `invalid_credentials` for wrong password vs unknown username, Turnstile 403/503, payload validation, disabled account 403 for login + live session, per-username and per-IP rate limits; `/v1/me` 401s for missing/malformed/unknown/expired/revoked tokens, profile/usage/limits, idempotent logout, `last_seen_at` throttling; recovery (generic errors, chaotic-case code, fresh codes, auto-login, old session revocation, old password/codes invalid, replay + concurrent single-use race, Turnstile/validation failures don't consume codes, IP rate limit); password change (other sessions revoked, current kept, wrong/weak/same validation, rate limit); CORS allowlist + `Vary: Origin` + no-store; 503 without D1 and endpoint index.
- `src/builds.test.ts` (18 tests): auth gating (missing/unknown/expired/revoked sessions) on every build endpoint; create 201/normalized title/default meta/usage; id/title/build/meta/baseVersion/malformed JSON/body-cap validation; exact 131072-byte build and 16384-byte meta boundaries; update with `baseVersion`, 409 `version_conflict` + server copy on create-over-existing/stale/missing; concurrent PUT race (one 200, one 409 with winner copy) and concurrent create race; IDOR isolation across two users (404 read/update/delete, independent same-id rows); tombstones (version+1, payload cleared, quota freed, idempotent repeat + stale retry, baseVersion conflict, no resurrection via PUT, query/body baseVersion); `since` ISO/ms cursors, tombstones in delta, future cursor, invalid cursors, 200-item pagination with `hasMore`/`nextSince`; 50-build quota + delete frees slot; 2 MB quota on create and update + delete frees bytes; import idempotency (exists/deleted/duplicate_id reasons + server copies, no overwrite), per-item validation/itemErrors, 2 MB total rejection, 49+2 quota pre-check; register→builds→login multi-device→logout integration; 405/Allow/CORS preflight/no-store.
- `src/revisions.test.ts` (17 tests): guest submissions 201 with NULL owner + random-user revise 404 IDOR; owned submission via bearer + no owner leak publicly; invalid/expired/malformed bearer 401 `invalid_session` with nothing stored; duplicate `build_hash` 409 unchanged; owner list/detail isolation, pagination bounds and D1-unavailable 503s; revision validation/build-size/body-cap/malformed JSON (no Turnstile requirement), filter severe 422 vs suspicious held `in_review` + reason codes, `specializationId: null`, metadata fallback/extras/tags/evidence, 409 open revision lock + DB partial unique index, per-IP/user rate limits with hashed keys; pending/needs_changes/declined revisions leaving approved feed/detail identical and caches untouched, owner note visibility + resubmission; admin revision queue/detail auth + no-store; in-place approval keeping id/slug/created_at/votes with revision_number bump, meta_json copy, history summary, cache invalidation and fresh feed/detail; first-time publish via revision slug generation; duplicate hash vs another live submission 409 `duplicate_build_hash` + own-hash allowed; concurrent double-approve [200,409] guard; 20-revision retention cap with archived summaries in `revision_history_json`.

There are no tests that hit the network or deploy the Worker; D1 migrations are exercised only against the in-memory `node:sqlite` adapter.

---

## Troubleshooting, rate limits and caveats

- **`403`/`429` from GitHub or `upstream_unavailable`:** unauthenticated GitHub is 60 requests/hour per IP and Cloudflare egress IPs are shared. Add a fine-grained read-only `GITHUB_TOKEN` secret (5,000 requests/hour) and make sure its repository access includes the repos being read and permissions include Metadata/Issues/Contents read-only for releases. Cached data is served `stale: true` within 30-day retention; a cold cache returns 503/zero-error entries.
- **Cron didn't refresh everything:** cron runs at :17 UTC; only the default no-label open/reactions/limit=20 query is warmed for generic issues. Queries with labels/custom sorts/limits refresh lazily on request. Logs are available via `npx wrangler tail` or the Cloudflare dashboard.
- **`repo_not_allowed` (403):** add the repo name to `ALLOWED_REPOS` (under `GITHUB_OWNER`) and redeploy. Summary projects are configured via `ATLAS_REPO`/`FE_REPO`, not allowlist.
- **`invalid_query` (400):** labels must be ≤5 unique trimmed labels matching `[A-Za-z0-9][A-Za-z0-9 _.:/-]{0,39}`, `state` in `open|closed|all`, `sort` in `reactions|created|updated`, `limit` 1–30. Labels are comma-separated (spaces inside labels are allowed).
- **400/413 on `/v1/site/hit`:** send valid JSON object body under 1024 bytes, or no body; `path` if included must start with `/` and be ≤256 chars without control characters.
- **No CORS header / browser blocked:** if `ALLOWED_ORIGIN` is an allowlist, the site's exact origin must be listed (include scheme and host, e.g. `https://irulansb.github.io`, not a path). Wildcard `"*"` avoids this. Preflight returns 204 even when origin is denied, just without `Access-Control-Allow-Origin`.
- **KV placeholder error on deploy:** run `npx wrangler kv namespace create IRU_KV` and paste the printed id into `wrangler.toml`; a preview id is optional for remote dev. For local `wrangler dev`, simulated KV works with the placeholder.
- **Site hit counter looks low under load:** KV is non-atomic/eventually consistent and the counter is best-effort; daily counts reset at UTC midnight (not local midnight). Stats omit the current day's stored value until the first hit after a rollover.
- **Summary `stale: true` with `cached: false`:** the summary was rebuilt live, but one or more joined build vote counts came from stale cache after GitHub reaction errors. `topVotedBuild` reflects those cached counts; a subsequent refresh can update them.
- **`draft` releases:** GitHub's public API with a read-only token doesn't expose draft releases; normalized records include the `draft` flag, and `latest` ignores drafts/prerelease candidates from the list fallback. Release lists are limited to the first 30 returned by GitHub.
- **Generic issue feed isn't exhaustive:** it scans a single GitHub page of at most 50 issues (`per_page=50`), excludes PRs, scores those candidates, and returns up to 30. It is a lightweight roadmap/feature voting feed, not a full search index. For complete history, a GitHub token and/or a future paging extension would be needed.
- **Reaction cap:** up to 500 reactions per issue (5 pages × 100). Issues with more are truncated; this is far beyond normal community vote volume.
- **Pending cap:** scans at most 2 pages/200 matching open issues and returns the newest 40; older pending issues remain visible on GitHub directly. Packet parse failures never break pending rows — they return a bounded `parseError`.
- **Stale fallback retention:** KV docs expire after 30 days without a refresh; after expiry, stale fallback is no longer available and a cold upstream failure yields 503/error entries.
- **KV write/concurrency limits:** live requests with `refresh=1` or expired docs write; hit posts write every time. Under high concurrency, last-writer-wins can drop individual cache updates/counts. Check Cloudflare's current free-tier limits before large launches; this repo does not configure paid plans, rate limiting or alerts.
- **Token scope/leak checks:** never commit `.dev.vars`, never put `GITHUB_TOKEN` in `[vars]`, and never put tokens in frontend `api-config.json`. The Worker only exposes public data; its allowlist/CORS settings are not authentication.

---

## Verification summary

- `npm test`: **268 passing** across 9 files (54 core + 56 index + 24 atlas + 13 filter + 32 accounts + 19 builds + 17 revisions + 30 backup + 23 videos).
- `npm run typecheck`: clean (`tsc --noEmit`, zero errors).
- `npx wrangler deploy --dry-run`: bundles cleanly offline with `ATLAS_DB`, `BACKUP_DB` (placeholder id) and `IRU_KV` bindings.
- Phase 1 migration `migrations/0002_accounts.sql`, Phase 2 migration `migrations/0003_submission_edits.sql`, v5 `migrations/0004_videos.sql`, Phase B `migrations_backup/0001_cloud_backup.sql` and dedupe migration `migrations_backup/0002_backup_dedupe.sql` are additive and were **not** applied to remote D1; the `iru-api-backups` database was **not** created, the Worker was **not** deployed, and no live API calls were made. Remote DB creation, placeholder id replacement, migrations and deploy remain manual owner steps (see Deploy guide step 5).
