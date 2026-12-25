# iru-api

Shared **zero-cost backend hub** for IrulanSB static sites, running as one Cloudflare Worker + Workers KV + hourly Cron Trigger on the free plan.

It serves:

- **Siralim Atlas votes proxy** — read-only GitHub issue reactions with safe pending-submission previews (plus compatibility aliases used by the Atlas frontend).
- **Root homepage live data** — latest releases, last-updated timestamps, and the top-voted approved Shared build for Siralim Atlas + Fire Emblem Field Guide.
- **Anonymous daily visit counters** — aggregate only; no IP, cookies, user-agent or path stored.
- **Generic reusable GitHub repo feeds** — allowlisted repositories can read bounded releases, roadmap/feature voting issues, and single issue details.
- **Hourly cache warm-up** — Cron Trigger pre-populates the KV cache documents used by the pages above.

No GitHub Actions/CI, no paid services, no custom domain, no accounts or cookies. The Worker is deployed manually by the repo owner (`npx wrangler deploy`) on `*.workers.dev`.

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

Public write endpoints return `503` when `TURNSTILE_SECRET` is not configured. `/health` exposes `turnstileSiteKey`/`turnstileRequired` when Turnstile is configured. Secrets (`ADMIN_TOKEN`, `TURNSTILE_SECRET`, `BALLOT_SECRET`, optional `GITHUB_TOKEN`) are set with `npx wrangler secret put <NAME>` and never committed.

### Owner publish flow

The primary owner flow is the in-app **Owner** page on the Siralim Atlas site (`#/owner`, linked from the footer next to Changelog): enter `ADMIN_TOKEN` once on the owner's browser, review the live queue, and click **Approve & publish** (optional title/slug tweak) — the Worker writes D1 and invalidates the public caches, so the build appears in Shared builds on the live site immediately with no terminal, local server, git commit or deploy step. **Decline**, **Needs changes**, **Delete** and **Merge duplicate** also work directly from that page. The local Node console (`tools/owner-console`) and Python pipeline (`pipeline/submission_queue.py`, `pipeline/publish_submission.py`) remain available as offline/fallback tooling; their local git commit is no longer required for publication.

The Atlas owner tools (`pipeline/submission_queue.py`, `pipeline/publish_submission.py`) talk to the admin API with:

- `IRU_API_URL` — Worker base URL, e.g. `https://iru-api.iru-api.workers.dev` (or `--api-url`).
- `ADMIN_TOKEN` — the Worker admin secret (sent as `Authorization: Bearer`). For local development it falls back to reading `C:\Windows\Temp\opencode\iru-api\.admin-token.txt` (override with `IRU_API_TOKEN_FILE`).

When neither `IRU_API_URL` nor `--api-url` is set, the queue/publisher keep their legacy GitHub issue CLI behavior. `GET /v1/admin/queue?status=...`, `GET/PATCH/DELETE /v1/admin/submissions/{id}`, `POST /v1/admin/submissions/{id}/merge` and `POST /v1/admin/rebuild-cache` are the endpoints used by the pipeline.

### Content-quality filter lexicon attribution

`src/filter.ts` is a deterministic (no AI) filter that normalizes Unicode NFKC, strips zero-width/control characters, collapses whitespace, lowercases, folds homoglyphs and common leet substitutions, and scans every free-text field with heuristics for links/domains, repeated characters, excessive caps/emoji, phone/email/social handles and length limits. Its disallowed-term lexicon is a local asset (`src/assets/lexicon.json`) generated by `npm run lexicon` (`scripts/fetch-lexicon.mjs`) from the open-source **LDNOOBW — List of Dirty, Naughty, Obscene, and Otherwise Bad Words** multilingual lists (https://github.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words), licensed **CC BY 4.0**. See `NOTICE.md` for full source/license attribution. Matched terms are never echoed in responses, logs or tests; severe matches return a generic `422`, suspicious content is held as `in_review` with reason codes visible only to admins.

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
| `wrangler.toml` | Worker name `iru-api`, KV binding `IRU_KV`, D1 binding `ATLAS_DB` (`iru-api-atlas`), `[vars]` incl. public `TURNSTILE_SITE_KEY`, hourly cron `17 * * * *`, secret notes |
| `migrations/0001_init.sql` | D1 schema: `submissions` (unique `build_hash`, status/reviewer note/revision/hold + reason codes), `votes`, `reactions`, `rate_limits`, `cache_meta` |
| `src/core.ts` | Pure helpers: GitHub headers, reaction normalization, packet extraction + bounded pending preview, query parsing/sanitization, allowlist, cache document validation, release/issue/sharedBuilds/top-voted helpers, CORS/JSON responses, `Link` pagination |
| `src/index.ts` | Worker `fetch` + `scheduled` handlers, legacy GitHub/Pages reads, consolidated KV cache logic, legacy + D1-backed Atlas routes, cron warm-up |
| `src/atlas.ts` | v4 Atlas backend: submissions (Turnstile + rate limits + validation + duplicate block + deterministic filter), anonymous HMAC ballots/votes/reactions, admin queue/detail/patch/delete/merge/rebuild-cache, D1 read-through KV list cache |
| `src/filter.ts` + `src/assets/lexicon.json` | Deterministic content-quality filter + bundled LDNOOBW lexicon asset (see `NOTICE.md`); regenerated with `npm run lexicon` (`scripts/fetch-lexicon.mjs`) |
| `src/core.test.ts` | 54 Vitest unit tests for core helpers (includes ported Siralim Atlas votes worker tests) |
| `src/index.test.ts` | 56 Vitest endpoint tests with mocked `fetch` + in-memory KV (votes/pending/all legacy endpoints/cron/CORS/errors) |
| `src/atlas.test.ts` | 23 Vitest D1-backed tests (node:sqlite adapter in `src/test_d1.ts`) covering submissions (including rule-blocked builds stored for review), filter holds/rejects, ballots, admin API, live publish/slug/cache invalidation, public status feeds, auth rate limits, CORS allowlist, rate limits |
| `src/filter.test.ts` | 13 Vitest filter/normalization/heuristics tests (146 tests total across 4 files) |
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

All endpoints support `OPTIONS` preflight (`204`, `Access-Control-Allow-Methods: GET, POST, OPTIONS`, `Access-Control-Allow-Headers: Content-Type, Accept`, max-age 86400). Only `POST /v1/site/hit` accepts `POST`; other non-`GET`/`OPTIONS` requests return `405` JSON with an `Allow` header. Unknown paths return `404` JSON.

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

5. **Deploy**

   ```bash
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
| `ALLOWED_ORIGIN` | `"https://irulansb.github.io,http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173,http://localhost:3000,http://127.0.0.1:3000"` | CORS origin allowlist: `"*"` or comma-separated origins. Matching echoes the request `Origin` + `Vary: Origin`; non-matching/no-Origin gets no CORS header. `OPTIONS` preflight returns `204` with `Authorization`/`Content-Type` headers and `GET, POST, PATCH, DELETE, OPTIONS`. Not an auth boundary. |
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
- `npm test` runs Vitest with mocked `fetch` and in-memory KV; no network is needed.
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
- **Abuse/cost:** `POST /v1/site/hit` and expensive `sort=reactions` queries are public. Monitor Cloudflare usage; disable hit calls or restrict origin/edge rules if needed. Free-tier write budget is documented above.

---

## Tests and verification

```bash
npm install
npm test          # 110 tests: 54 core + 56 index
npm run typecheck # tsc --noEmit, zero errors
npx wrangler deploy --dry-run   # optional: bundles the Worker without uploading
```

Coverage highlights:

- `src/core.test.ts` (54 tests): GitHub headers/token handling; reaction normalization (arrays/aggregated/legacy/invalid values, total/net math, tie cases); packet extraction (raw/fenced/tags/issue-form/embedded/v1/v2/malformed/truncated); pending preview safety/bounds/alternate shapes; issue number/slug/URL parsing; `issues` param validation; `Link` pagination + origin checks; consolidated votes/hits cache document parsing; TTL boundary freshness; hit body validation + 1 KB bytes; label/query/limit validation; release normalization + latest fallback + cache docs; issue normalization/sorting/cache docs; sharedBuilds candidate extraction + top-voted tie-breaks/URL encoding; CORS/JSON/preflight helpers.
- `src/index.test.ts` (56 tests): health/root/config; votes cold→cache→TTL refresh (single doc + long TTL), token non-leak, batches/aliases/dedupe, pagination + 5-page cap, off-origin link safety, stale fallback 403/500, refresh bypass + fallback, 503 all-fail vs 200 partial, network errors, 404/410 no-cache + cache removal, corrupt KV / KV failures; fixes validation/methods/OPTIONS/CORS/500; pending previews/raw-secret non-exposure, votes reuse, pagination/PR exclusion, 40-row cap, concurrency 8, refresh, stale fallback/503, corrupt/odd inputs; site hit privacy/no metadata, increments, day rollover, stats no-write, corrupt/failed KV, 400/413 validation; site summary full live join (release fallback, repo metadata, top-voted tie/selection), cache hit + refresh, stale/fresh vote reuse, zero-vote omission, Pages fallback, stale fallback/503, corrupt cache; generic releases allowlist/limits/case canonicalization, normalization/limit slicing/cache, latest fallback/empty repos, stale/503, refresh/corrupt; generic issues reaction sort/PR exclusion/one-doc cache, cache hit/refresh/corrupt, query validation, created-sort slice-only reactions, list/reaction failure stale/503; single issue detail/cache, validation/404/PR, stale/503; cron full warm-up with exact 8-put key list and failure isolation + `scheduled()` resolution.

There are no tests that hit the network or deploy the Worker.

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

- `npm test`: **110 passing** (54 core + 56 index).
- `npm run typecheck`: clean.
- `npx wrangler deploy --dry-run`: bundles successfully (99.34 KiB / 21.13 KiB gzip) with `IRU_KV`, vars and cron config recognized.
- The Worker is **not deployed** by this repo or its tests; deployment is a manual owner step.
