import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-ignore - Node builtin has no bundled types in this minimal tsconfig.
import fs from 'node:fs';
import { handleRequest } from './index';
import { SqliteD1 } from './test_d1';
import {
  SUBMISSIONS_APPROVED_KV_KEY,
  SUBMISSIONS_PENDING_KV_KEY,
  TURNSTILE_VERIFY_URL,
  computeBuildHash,
  sha256Hex,
  type SubmissionRow,
} from './atlas';
import { PBKDF2_ITERATIONS } from './accounts';
import {
  MAX_RETAINED_REVISIONS,
  REVISION_RATE_LIMITS,
  type SubmissionRevisionRow,
} from './revisions';
import type { Env, KVNamespaceLike } from './core';

const MIGRATION_SQL =
  (fs.readFileSync('migrations/0001_init.sql', 'utf8') as string) +
  '\n' +
  (fs.readFileSync('migrations/0002_accounts.sql', 'utf8') as string) +
  '\n' +
  (fs.readFileSync('migrations/0003_submission_edits.sql', 'utf8') as string);

const ADMIN_TOKEN = 'test-admin-token-value';
const TURNSTILE_SECRET = 'test-turnstile-secret';
const DEFAULT_IP = '203.0.113.10';

const CLEAN_SUMMARY = 'A sturdy Life party that keeps the team alive through story realms.';
const CLEAN_STRATEGY =
  'Open with the Cleric shield buffs, keep the party topped up, and let the fused attackers grind down each realm boss while protecting the healer.';

// ---------------------------------------------------------------------------
// Fixtures + helpers
// ---------------------------------------------------------------------------

function makeBuild(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'build_test_1',
    name: 'Test Build',
    createdAt: '2026-12-20T12:00:00.000Z',
    updatedAt: '2026-12-20T12:00:00.000Z',
    dataVersion: '2026-12-19',
    notes: '',
    specializationId: 'spec:cleric',
    party: [
      {
        id: 'slot_1',
        creatureId: 'creature_test',
        fusionId: null,
        notes: '',
        nether: { enabled: false, note: '' },
      },
    ],
    perkRanks: {},
    anointments: [],
    ascensionAllSpecs: false,
    relics: [],
    cardTargets: {},
    guildTargets: {},
    ...overrides,
  };
}

function makeVariantBuild(tag: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = makeBuild(overrides);
  const party = Array.isArray(base.party) ? [...(base.party as Record<string, unknown>[])] : [];
  if (party[0]) party[0] = { ...party[0], creatureId: `creature_${tag}` };
  return { ...base, party };
}

function makeMeta(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Cleric Angel Wall',
    credit: 'Test Player',
    era: 'story',
    summary: CLEAN_SUMMARY,
    strategy: CLEAN_STRATEGY,
    tags: ['tanky', 'beginner-friendly'],
    ...overrides,
  };
}

function makeSubmissionBody(
  overrides: {
    build?: Record<string, unknown>;
    meta?: Record<string, unknown>;
    turnstileToken?: string;
    [key: string]: unknown;
  } = {},
): Record<string, unknown> {
  const { build, meta, turnstileToken, ...rest } = overrides;
  return {
    ...rest,
    build: build ?? makeBuild(),
    meta: makeMeta(meta ?? {}),
    turnstileToken: turnstileToken ?? 'valid-token',
  };
}

function makeRevisionBody(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    build: makeVariantBuild('revised', { id: 'build_revised', name: 'Revised Build' }),
    turnstileToken: 'valid-token',
    ...overrides,
  };
}

function makeKv(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const puts: Array<{ key: string; value: string }> = [];
  const deletes: string[] = [];
  const kv: KVNamespaceLike = {
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value) {
      store.set(key, value);
      puts.push({ key, value });
    },
    async delete(key) {
      store.delete(key);
      deletes.push(key);
    },
  };
  return { kv, store, puts, deletes };
}

function makeD1(): SqliteD1 {
  return new SqliteD1(MIGRATION_SQL);
}

function makeEnv(db: SqliteD1, kv?: KVNamespaceLike, extra: Partial<Env> = {}): Env {
  return {
    IRU_KV: kv,
    ATLAS_DB: db,
    GITHUB_OWNER: 'IrulanSB',
    ATLAS_REPO: 'siralim-atlas',
    FE_REPO: 'FE-Field-Guide',
    CACHE_TTL_SECONDS: '3600',
    ALLOWED_ORIGIN: '*',
    ADMIN_TOKEN,
    TURNSTILE_SECRET,
    TURNSTILE_SITE_KEY: 'test-site-key',
    ...extra,
  };
}

function req(path: string, init?: RequestInit): Request {
  return new Request(`https://iru-api.example${path}`, init);
}

function jsonReq(
  path: string,
  method: string,
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return req(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': DEFAULT_IP, ...headers },
    body: JSON.stringify(body),
  });
}

function adminHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${ADMIN_TOKEN}`, 'CF-Connecting-IP': DEFAULT_IP, ...extra };
}

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${token}`, 'CF-Connecting-IP': DEFAULT_IP, ...extra };
}

function installTurnstileMock() {
  const calls: Array<{ secret: string | null; response: string | null }> = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === TURNSTILE_VERIFY_URL) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const secret = form.get('secret');
      const response = form.get('response');
      calls.push({ secret, response });
      return new Response(
        JSON.stringify({
          success: secret === TURNSTILE_SECRET && response === 'valid-token',
          'error-codes': [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch in revision tests: ${url}`);
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls };
}

/** Seeds a user + live session directly (skips PBKDF2/Turnstile). */
async function seedUser(
  db: SqliteD1,
  username: string,
): Promise<{ userId: string; token: string }> {
  const userId = `usr_${(await sha256Hex(`user:${username}`)).slice(0, 24)}`;
  const token = `seedtoken_${(await sha256Hex(`token:${username}`)).slice(0, 40)}`;
  const tokenHash = await sha256Hex(token);
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  db.raw
    .prepare(
      `INSERT INTO users (id, username, display_name, password_hash, password_salt, pbkdf2_iterations, recovery_codes_json, created_at, updated_at, disabled)
       VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, 0)`,
    )
    .run(
      userId,
      username.toLowerCase(),
      username,
      '0'.repeat(64),
      '0'.repeat(32),
      PBKDF2_ITERATIONS,
      now,
      now,
    );
  db.raw
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
    .run(tokenHash, userId, now, expires, now);
  return { userId, token };
}

async function submitAs(
  env: Env,
  body: Record<string, unknown>,
  token?: string | null,
  rawAuthorization?: string,
  ip: string = DEFAULT_IP,
): Promise<{ status: number; json: any; res: Response }> {
  const headers: Record<string, string> = { 'CF-Connecting-IP': ip };
  if (rawAuthorization !== undefined) headers.Authorization = rawAuthorization;
  else if (token) headers.Authorization = `Bearer ${token}`;
  const res = await handleRequest(jsonReq('/v1/atlas/submissions', 'POST', body, headers), env);
  return { status: res.status, json: await res.json(), res };
}

async function getOwnList(
  env: Env,
  token: string | null,
  query = '',
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; res: Response }> {
  const merged = { ...headers };
  if (token) merged.Authorization = `Bearer ${token}`;
  const res = await handleRequest(req(`/v1/me/submissions${query}`, { headers: merged }), env);
  return { status: res.status, json: await res.json(), res };
}

async function getOwnDetail(
  env: Env,
  token: string | null,
  id: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; res: Response }> {
  const merged = { ...headers };
  if (token) merged.Authorization = `Bearer ${token}`;
  const res = await handleRequest(req(`/v1/me/submissions/${id}`, { headers: merged }), env);
  return { status: res.status, json: await res.json(), res };
}

async function createRevision(
  env: Env,
  token: string | null,
  id: string,
  body: unknown,
  headers: Record<string, string> = {},
  raw = false,
): Promise<{ status: number; json: any; res: Response }> {
  const merged: Record<string, string> = {
    'Content-Type': 'application/json',
    'CF-Connecting-IP': DEFAULT_IP,
    ...headers,
  };
  if (token) merged.Authorization = `Bearer ${token}`;
  const res = await handleRequest(
    req(`/v1/me/submissions/${id}/revisions`, {
      method: 'POST',
      headers: merged,
      body: raw ? (body as string) : JSON.stringify(body),
    }),
    env,
  );
  return { status: res.status, json: await res.json(), res };
}

async function adminRequest(
  env: Env,
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = adminHeaders(),
): Promise<{ status: number; json: any; res: Response }> {
  const res = await handleRequest(
    body === undefined
      ? req(path, { method, headers })
      : jsonReq(path, method, body, headers),
    env,
  );
  return { status: res.status, json: await res.json(), res };
}

async function approveSubmissionDirect(
  env: Env,
  id: string,
  patch: Record<string, unknown> = {},
): Promise<{ status: number; json: any }> {
  const res = await handleRequest(
    jsonReq(`/v1/admin/submissions/${id}`, 'PATCH', { status: 'approved', ...patch }, adminHeaders()),
    env,
  );
  return { status: res.status, json: await res.json() };
}

async function createOwnedSubmission(
  env: Env,
  token: string,
  overrides: {
    build?: Record<string, unknown>;
    meta?: Record<string, unknown>;
    turnstileToken?: string;
  } = {},
): Promise<any> {
  const created = await submitAs(env, makeSubmissionBody(overrides), token);
  expect(created.status).toBe(201);
  return created.json.submission;
}

function getSubmissionRow(db: SqliteD1, id: string): SubmissionRow & Record<string, any> {
  return db.raw.prepare('SELECT * FROM submissions WHERE id = ?').get(id);
}

function listRevisions(db: SqliteD1, submissionId: string): SubmissionRevisionRow[] {
  return db.raw
    .prepare('SELECT * FROM submission_revisions WHERE submission_id = ? ORDER BY revision_number ASC')
    .all(submissionId);
}

function seedVote(db: SqliteD1, submissionId: string, ballotId: string, value: 'up' | 'down'): void {
  const now = new Date().toISOString();
  db.raw
    .prepare(
      `INSERT INTO votes (submission_id, ballot_id, value, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(submissionId, ballotId, value, now, now);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Public POST /v1/atlas/submissions with optional bearer
// ---------------------------------------------------------------------------

describe('POST /v1/atlas/submissions ownership', () => {
  it('keeps guest submissions anonymous (owner_user_id NULL) and blocks random users from revising them (404)', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const random = await seedUser(db, 'random_user');

    const guest = await submitAs(env, makeSubmissionBody());
    expect(guest.status).toBe(201);
    const row = getSubmissionRow(db, guest.json.submission.id);
    expect(row.owner_user_id ?? null).toBeNull();
    expect(JSON.stringify(guest.json)).not.toContain('owner_user_id');
    expect(JSON.stringify(guest.json)).not.toContain('ownerUserId');

    // Random authenticated user cannot list, view or revise the guest submission.
    const list = await getOwnList(env, random.token);
    expect(list.status).toBe(200);
    expect(list.json.submissions).toEqual([]);
    expect((await getOwnDetail(env, random.token, row.id)).status).toBe(404);
    const revise = await createRevision(env, random.token, row.id, makeRevisionBody());
    expect(revise.status).toBe(404);
    expect(revise.json.error).toBe('submission_not_found');
    expect(listRevisions(db, row.id)).toHaveLength(0);
  });

  it('assigns owner_user_id for a valid bearer session and never leaks the owner publicly', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');

    const created = await submitAs(env, makeSubmissionBody(), alice.token);
    expect(created.status).toBe(201);
    const id = created.json.submission.id as string;
    const row = getSubmissionRow(db, id);
    expect(row.owner_user_id).toBe(alice.userId);
    const serialized = JSON.stringify(created.json);
    expect(serialized).not.toContain(alice.userId);
    expect(serialized).not.toContain('owner_user_id');
    expect(serialized).not.toContain('ownerUserId');

    // Public detail also never exposes the owner.
    const detailRes = await handleRequest(req(`/v1/atlas/submissions/${id}`), env);
    const detailJson: any = await detailRes.json();
    expect(JSON.stringify(detailJson)).not.toContain(alice.userId);
    expect(JSON.stringify(detailJson)).not.toContain('owner');
  });

  it('rejects an invalid or expired bearer with 401 invalid_session and stores nothing anonymous', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');
    const expiredToken = 'expired-token-value';
    const expiredHash = await sha256Hex(expiredToken);
    db.raw
      .prepare(
        `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        expiredHash,
        alice.userId,
        '2026-01-01T00:00:00.000Z',
        '2026-01-02T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
      );

    for (const [label, rawAuth] of [
      ['unknown', 'Bearer not-a-real-session'],
      ['expired', `Bearer ${expiredToken}`],
      ['malformed', 'Basic dXNlcjpwYXNz'],
    ] as const) {
      const res = await submitAs(env, makeSubmissionBody(), undefined, rawAuth);
      expect(res.status, label).toBe(401);
      expect(res.json.error, label).toBe('invalid_session');
    }
    const count = db.raw.prepare('SELECT COUNT(*) AS c FROM submissions').get();
    expect(Number(count.c)).toBe(0);
  });

  it('keeps duplicate build_hash 409 behavior unchanged for new submissions', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');
    const bob = await seedUser(db, 'bob');

    const first = await submitAs(env, makeSubmissionBody(), alice.token);
    expect(first.status).toBe(201);
    const dupGuest = await submitAs(env, makeSubmissionBody());
    expect(dupGuest.status).toBe(409);
    expect(dupGuest.json).toMatchObject({ ok: false, error: 'duplicate_submission' });
    const dupBob = await submitAs(env, makeSubmissionBody(), bob.token);
    expect(dupBob.status).toBe(409);
    expect(dupBob.json.error).toBe('duplicate_submission');
  });
});

// ---------------------------------------------------------------------------
// Owner list + detail isolation
// ---------------------------------------------------------------------------

describe('owner submission endpoints', () => {
  it('requires a valid bearer session and scopes lists/details to the owner', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');
    const bob = await seedUser(db, 'bob');

    const subA = await createOwnedSubmission(env, alice.token, {
      build: makeBuild({ id: 'owned_a' }),
      meta: { title: 'Alice Build' },
    });
    const subB = await createOwnedSubmission(env, bob.token, {
      build: makeVariantBuild('owned_b', { id: 'owned_b' }),
      meta: { title: 'Bob Build' },
    });
    const guest = await submitAs(
      env,
      makeSubmissionBody({
        build: makeVariantBuild('guest_c', { id: 'owned_c' }),
        meta: { title: 'Guest Build' },
      }),
    );
    expect(guest.status).toBe(201);

    // Missing/malformed bearer.
    expect((await getOwnList(env, null)).status).toBe(401);
    expect((await getOwnList(env, null)).json.error).toBe('unauthorized');
    expect((await getOwnList(env, 'bogus')).status).toBe(401);
    expect((await getOwnList(env, 'bogus')).json.error).toBe('invalid_session');
    expect((await getOwnDetail(env, null, subA.id)).status).toBe(401);

    const listA = await getOwnList(env, alice.token);
    expect(listA.status).toBe(200);
    expect(listA.res.headers.get('cache-control')).toBe('no-store');
    expect(listA.json.submissions.map((s: any) => s.id)).toEqual([subA.id]);
    expect(listA.json.submissions[0]).toMatchObject({
      id: subA.id,
      title: 'Alice Build',
      status: 'pending',
      slug: null,
      revisionNumber: 1,
      openRevision: null,
      latestRevision: null,
    });
    expect(JSON.stringify(listA.json)).not.toContain(alice.userId);

    const listB = await getOwnList(env, bob.token);
    expect(listB.json.submissions.map((s: any) => s.id)).toEqual([subB.id]);

    // Cross-user and guest ids behave like missing ids (404).
    expect((await getOwnDetail(env, bob.token, subA.id)).status).toBe(404);
    expect((await getOwnDetail(env, alice.token, guest.json.submission.id)).status).toBe(404);

    const detailA = await getOwnDetail(env, alice.token, subA.id);
    expect(detailA.status).toBe(200);
    expect(detailA.json.submission).toMatchObject({
      id: subA.id,
      title: 'Alice Build',
      status: 'pending',
    });
    expect(detailA.json.submission).not.toHaveProperty('owner');
    expect(detailA.json.submission.build.specializationId).toBe('spec:cleric');
    expect(detailA.json.submission.meta.title).toBe('Alice Build');
    expect(detailA.json.revisions).toEqual([]);
    expect(JSON.stringify(detailA.json)).not.toContain(alice.userId);

    // Safe pagination.
    const subA2 = await createOwnedSubmission(env, alice.token, {
      build: makeVariantBuild('owned_a2', { id: 'owned_a2' }),
      meta: { title: 'Alice Build 2' },
    });
    await createOwnedSubmission(env, alice.token, {
      build: makeVariantBuild('owned_a3', { id: 'owned_a3' }),
      meta: { title: 'Alice Build 3' },
    });
    const page1 = await getOwnList(env, alice.token, '?limit=2');
    expect(page1.status).toBe(200);
    expect(page1.json.submissions).toHaveLength(2);
    expect(page1.json.hasMore).toBe(true);
    expect(page1.json.limit).toBe(2);
    const page2 = await getOwnList(env, alice.token, '?limit=2&offset=2');
    expect(page2.json.submissions).toHaveLength(1);
    expect(page2.json.hasMore).toBe(false);
    const seen = new Set([
      ...page1.json.submissions.map((s: any) => s.id),
      ...page2.json.submissions.map((s: any) => s.id),
    ]);
    expect(seen.has(subA.id)).toBe(true);
    expect(seen.has(subA2.id)).toBe(true);
    expect(seen.size).toBe(3);

    expect((await getOwnList(env, alice.token, '?limit=abc')).status).toBe(400);
    expect((await getOwnList(env, alice.token, '?limit=abc')).json.error).toBe('invalid_limit');
    expect((await getOwnList(env, alice.token, '?offset=-1')).status).toBe(400);
    expect((await getOwnList(env, alice.token, '?offset=-1')).json.error).toBe('invalid_offset');
  });

  it('returns 503 database_unavailable when ATLAS_DB is not bound', async () => {
    const env: Env = { ALLOWED_ORIGIN: '*', TURNSTILE_SECRET };
    for (const [path, method] of [
      ['/v1/me/submissions', 'GET'],
      ['/v1/me/submissions/sub_123', 'GET'],
      ['/v1/me/submissions/sub_123/revisions', 'POST'],
      ['/v1/admin/revision-queue', 'GET'],
      ['/v1/admin/revisions/rev_123', 'GET'],
    ] as const) {
      const res = await handleRequest(
        req(path, {
          method,
          headers: { 'Content-Type': 'application/json' },
          ...(method === 'POST' ? { body: '{}' } : {}),
        }),
        env,
      );
      expect(res.status, `${method} ${path}`).toBe(503);
      expect((await res.json() as any).error).toBe('database_unavailable');
    }
  });
});

// ---------------------------------------------------------------------------
// Revision creation: validation, filter, Turnstile, lock, rate limits
// ---------------------------------------------------------------------------

describe('POST /v1/me/submissions/:id/revisions', () => {
  it('validates payload, Turnstile, content filter holds/rejects and never mutates the live row', async () => {
    const db = makeD1();
    const kv = makeKv();
    const env = makeEnv(db, kv.kv);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');
    const sub = await createOwnedSubmission(env, alice.token);

    // Missing build -> 400 with fieldErrors.
    const missingBuild = await createRevision(env, alice.token, sub.id, {
      title: 'No build',
      turnstileToken: 'valid-token',
    });
    expect(missingBuild.status).toBe(400);
    expect(missingBuild.json.error).toBe('invalid_revision');
    expect(missingBuild.json.fieldErrors.build).toBeTruthy();

    // Unknown extras key -> 400.
    const badExtras = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      extras: { notAField: 'x' },
    }));
    expect(badExtras.status).toBe(400);
    expect(badExtras.json.fieldErrors['extras.notAField']).toBeTruthy();

    // Unknown meta key through top-level legacy shape is not accepted via extras either.
    const nonObjectExtras = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      extras: 'nope',
    }));
    expect(nonObjectExtras.status).toBe(400);
    expect(nonObjectExtras.json.fieldErrors.extras).toBeTruthy();

    // Build over 131072 bytes -> structural validation error.
    const oversizedBuild = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      build: { ...makeBuild(), padding: 'x'.repeat(131072) },
    }));
    expect(oversizedBuild.status).toBe(400);
    expect(oversizedBuild.json.fieldErrors.build).toBeTruthy();

    // Oversized body (>176 KiB) -> 413.
    const hugeBody = JSON.stringify(makeRevisionBody({ extra: 'x'.repeat(180 * 1024) }));
    const tooLarge = await createRevision(env, alice.token, sub.id, hugeBody, {}, true);
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.json.error).toBe('payload_too_large');

    // Malformed JSON -> 400 invalid_json.
    const malformed = await createRevision(env, alice.token, sub.id, '{not-json', {}, true);
    expect(malformed.status).toBe(400);
    expect(malformed.json.error).toBe('invalid_json');

    // Turnstile required: bad/missing token -> 403; unset secret -> 503.
    const badToken = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      turnstileToken: 'wrong-token',
    }));
    expect(badToken.status).toBe(403);
    expect(badToken.json.error).toBe('turnstile_failed');
    const missingToken = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      turnstileToken: '',
    }));
    expect(missingToken.status).toBe(403);
    const noSecretEnv = makeEnv(db, kv.kv, { TURNSTILE_SECRET: undefined });
    const unavailable = await createRevision(noSecretEnv, alice.token, sub.id, makeRevisionBody());
    expect(unavailable.status).toBe(503);
    expect(unavailable.json.error).toBe('turnstile_unavailable');

    // Severe content (excessive links) -> generic 422, nothing stored.
    const links = Array.from({ length: 6 }, (_, i) => `https://spam${i}.example.com`).join(' ');
    const rejected = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      strategy: `${CLEAN_STRATEGY} ${links}`,
    }));
    expect(rejected.status).toBe(422);
    expect(rejected.json).toMatchObject({ ok: false, error: 'content_rejected' });
    expect(JSON.stringify(rejected.json)).not.toContain('example.com');
    expect(listRevisions(db, sub.id)).toHaveLength(0);

    // Suspicious content (one link) -> held in_review with reason codes stored.
    const heldBody = makeRevisionBody({
      strategy: `${CLEAN_STRATEGY} See https://example.com/guide for details.`,
    });
    const held = await createRevision(env, alice.token, sub.id, heldBody);
    expect(held.status).toBe(201);
    expect(held.json.revision.status).toBe('in_review');
    expect(JSON.stringify(held.json)).not.toContain('links_present');
    expect(held.json.revision).not.toHaveProperty('held');
    expect(held.json.revision).not.toHaveProperty('filterReasonCodes');
    const rows = listRevisions(db, sub.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('in_review');
    expect(Number(rows[0].held)).toBe(1);
    expect(rows[0].filter_reason_codes).toContain('links_present');
    expect(rows[0].revision_number).toBe(2);
    expect(rows[0].created_by_user_id).toBe(alice.userId);

    // Live submission row is untouched (same build/title/status/updated_at/revision).
    const liveBefore = getSubmissionRow(db, sub.id);
    expect(liveBefore.status).toBe('pending');
    expect(liveBefore.title).toBe('Cleric Angel Wall');
    expect(liveBefore.revision_number).toBe(1);
    expect(liveBefore.updated_at).toBe(sub.updatedAt);
    expect(JSON.parse(liveBefore.build_json)).toEqual(makeBuild());

    // Open revision lock: second revision -> 409 open_revision_exists.
    const second = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      build: makeVariantBuild('second', { id: 'build_second' }),
    }));
    expect(second.status).toBe(409);
    expect(second.json.error).toBe('open_revision_exists');
    expect(second.json.openRevision).toMatchObject({
      id: rows[0].id,
      status: 'in_review',
      revisionNumber: 2,
    });
    expect(listRevisions(db, sub.id)).toHaveLength(1);

    // DB-level partial unique index also blocks a second open revision.
    expect(() =>
      db.raw
        .prepare(
          `INSERT INTO submission_revisions (
             id, submission_id, revision_number, build_json, title, credit, era, summary, strategy,
             extras_json, tags_json, evidence_json, meta_json, build_hash, status, held,
             filter_reason_codes, created_by_user_id, created_at, updated_at
           ) VALUES ('rev_raw', ?, 99, '{}', 't', 'c', '', '', '', '{}', '[]', NULL, '{}', 'h', 'pending', 0, '[]', ?, 't', 't')`,
        )
        .run(sub.id, alice.userId)
    ).toThrow(/unique/i);
  });

  it('falls back to live metadata for omitted fields, accepts specializationId null and applies provided extras/tags/evidence', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');
    const sub = await createOwnedSubmission(env, alice.token, {
      meta: { title: 'Original Title', tags: ['old-tag'], turnOrder: 'Live turn order' },
    });

    const noSpecBuild = makeVariantBuild('nospec', {
      id: 'build_nospec',
      specializationId: null,
    });
    const res = await createRevision(env, alice.token, sub.id, {
      build: noSpecBuild,
      title: 'Updated Title',
      tags: ['new-tag'],
      extras: { turnOrder: 'New turn order', realmDepth: 120, experimental: true },
      evidence: { notes: 'Screenshot attached' },
      turnstileToken: 'valid-token',
    });
    expect(res.status).toBe(201);
    const rev = res.json.revision;
    expect(rev).toMatchObject({
      submissionId: sub.id,
      revisionNumber: 2,
      status: 'pending',
      title: 'Updated Title',
      credit: 'Test Player',
      era: 'story',
      summary: CLEAN_SUMMARY,
      strategy: CLEAN_STRATEGY,
      tags: ['new-tag'],
    });
    expect(rev.build.specializationId).toBeNull();
    expect(rev.extras.turnOrder).toBe('New turn order');
    expect(rev.extras.realmDepth).toBe(120);
    expect(rev.extras.experimental).toBe(true);
    expect(rev.meta.turnOrder).toBe('New turn order');
    expect(rev.evidence).toEqual({ notes: 'Screenshot attached' });

    const row = listRevisions(db, sub.id)[0];
    expect(row.title).toBe('Updated Title');
    expect(row.credit).toBe('Test Player');
    expect(row.evidence_json).toBe(JSON.stringify({ notes: 'Screenshot attached' }));
    expect(JSON.parse(row.meta_json).title).toBe('Updated Title');
    // Live row still untouched.
    expect(getSubmissionRow(db, sub.id).title).toBe('Original Title');

    // Owner list exposes openRevision + latestRevision.
    const list = await getOwnList(env, alice.token);
    expect(list.json.submissions[0].openRevision).toMatchObject({
      id: rev.id,
      status: 'pending',
      revisionNumber: 2,
      reviewerNote: null,
    });
    expect(list.json.submissions[0].latestRevision).toMatchObject({
      id: rev.id,
      status: 'pending',
      revisionNumber: 2,
    });
    // Owner detail includes live build + revisions with build content.
    const detail = await getOwnDetail(env, alice.token, sub.id);
    expect(detail.status).toBe(200);
    expect(detail.json.submission.build).toEqual(makeBuild());
    expect(detail.json.submission.openRevision.id).toBe(rev.id);
    expect(detail.json.revisions).toHaveLength(1);
    expect(detail.json.revisions[0].build.specializationId).toBeNull();
    expect(detail.json.revisions[0].extras.turnOrder).toBe('New turn order');
  });

  it('rate limits revision creation per IP/user and never stores raw IP or user ids in rate limit keys', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');
    const sub = await createOwnedSubmission(env, alice.token);

    const limit = REVISION_RATE_LIMITS.ip10m.limit;
    let lastStatus = 0;
    let lastJson: any = null;
    for (let i = 0; i < limit + 1; i += 1) {
      // Invalid body after the rate-limit check is enough to exercise the limiter.
      const res = await createRevision(env, alice.token, sub.id, {});
      lastStatus = res.status;
      lastJson = res.json;
      if (i < limit) expect(res.status).toBe(400);
    }
    expect(lastStatus).toBe(429);
    expect(lastJson.error).toBe('rate_limited');
    expect(lastJson.retryAfter).toBeGreaterThan(0);

    const keys = db.raw.prepare('SELECT bucket_key FROM rate_limits').all() as Array<{ bucket_key: string }>;
    const serialized = JSON.stringify(keys);
    expect(serialized).not.toContain(DEFAULT_IP);
    expect(serialized).not.toContain(alice.userId);
  });
});

// ---------------------------------------------------------------------------
// Pending revisions never affect public approved feeds/detail
// ---------------------------------------------------------------------------

describe('pending revisions leave public feeds/detail untouched', () => {
  it('keeps approved feed and detail identical while a revision is open or rejected', async () => {
    const db = makeD1();
    const kv = makeKv();
    const env = makeEnv(db, kv.kv);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');
    const sub = await createOwnedSubmission(env, alice.token);

    const approved = await approveSubmissionDirect(env, sub.id, { title: 'Cleric Angel Wall' });
    expect(approved.status).toBe(200);
    const slug = approved.json.submission.slug as string;
    expect(slug).toBe('cleric-angel-wall');
    seedVote(db, sub.id, 'ballot_a', 'up');
    seedVote(db, sub.id, 'ballot_b', 'up');
    seedVote(db, sub.id, 'ballot_c', 'down');

    // Prime the approved cache and capture baseline public responses.
    const feedBeforeRes = await handleRequest(req('/v1/atlas/submissions?status=approved'), env);
    const feedBefore: any = await feedBeforeRes.json();
    expect(feedBefore.cached).toBe(false);
    const detailBeforeRes = await handleRequest(req(`/v1/atlas/submissions/${slug}`), env);
    const detailBefore: any = await detailBeforeRes.json();
    const putsAfterPrime = kv.puts.length;
    const deletesAfterPrime = kv.deletes.length;

    // Propose a clean revision.
    const rev = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      build: makeVariantBuild('pending_rev', { id: 'build_pending_rev', name: 'Pending Rev' }),
      title: 'Changed Title That Must Not Appear Yet',
    }));
    expect(rev.status).toBe(201);
    expect(rev.json.revision.status).toBe('pending');
    const revId = rev.json.revision.id as string;

    // Public approved feed is still served from the un-invalidated cache and identical.
    const feedAfter: any = await (await handleRequest(req('/v1/atlas/submissions?status=approved'), env)).json();
    expect(feedAfter.cached).toBe(true);
    expect(feedAfter.submissions).toEqual(feedBefore.submissions);
    expect(JSON.stringify(feedAfter.submissions)).not.toContain('Changed Title That Must Not Appear Yet');
    expect(kv.puts.length).toBe(putsAfterPrime);
    const detailAfter: any = await (await handleRequest(req(`/v1/atlas/submissions/${slug}`), env)).json();
    // Detail is read live, so only the vote capturedAt timestamp may differ.
    expect(detailAfter.submission.votes.capturedAt).toBeTruthy();
    expect({ ...detailAfter.submission, votes: { ...detailAfter.submission.votes, capturedAt: null } }).toEqual({
      ...detailBefore.submission,
      votes: { ...detailBefore.submission.votes, capturedAt: null },
    });
    expect(detailAfter.build).toEqual(detailBefore.build);
    // Public pending feed never shows revisions (separate table).
    const pendingFeed: any = await (await handleRequest(req('/v1/atlas/pending'), env)).json();
    expect(JSON.stringify(pendingFeed.pending)).not.toContain('Changed Title That Must Not Appear Yet');

    // Admin requests changes: revision closed with note, live row/feed still untouched.
    const needs = await adminRequest(env, `/v1/admin/revisions/${revId}`, 'PATCH', {
      status: 'needs_changes',
      note: 'Please explain turn order.',
      reviewer: 'Owner',
    });
    expect(needs.status).toBe(200);
    expect(needs.json.published).toBe(false);
    expect(needs.json.revision).toMatchObject({
      id: revId,
      status: 'needs_changes',
      reviewerNote: 'Please explain turn order.',
      reviewer: 'Owner',
    });
    expect(needs.json.revision.reviewedAt).toBeTruthy();
    expect(needs.json.revision.approvedAt).toBeNull();

    const liveAfter = getSubmissionRow(db, sub.id);
    expect(liveAfter.status).toBe('approved');
    expect(liveAfter.title).toBe('Cleric Angel Wall');
    expect(liveAfter.slug).toBe(slug);
    expect(liveAfter.revision_number).toBe(1);
    expect(JSON.parse(liveAfter.build_json)).toEqual(makeBuild());
    expect(kv.deletes.slice(deletesAfterPrime)).not.toContain(SUBMISSIONS_APPROVED_KV_KEY);
    expect(kv.deletes.slice(deletesAfterPrime)).not.toContain(SUBMISSIONS_PENDING_KV_KEY);

    const feedAfterNeeds: any = await (await handleRequest(req('/v1/atlas/submissions?status=approved'), env)).json();
    expect(feedAfterNeeds.cached).toBe(true);
    expect(feedAfterNeeds.submissions).toEqual(feedBefore.submissions);
    const detailAfterNeeds: any = await (await handleRequest(req(`/v1/atlas/submissions/${slug}`), env)).json();
    expect({ ...detailAfterNeeds.submission, votes: { ...detailAfterNeeds.submission.votes, capturedAt: null } }).toEqual({
      ...detailBefore.submission,
      votes: { ...detailBefore.submission.votes, capturedAt: null },
    });

    // Owner sees the note and the lock is released for a fresh revision.
    const ownerList = await getOwnList(env, alice.token);
    expect(ownerList.json.submissions[0].openRevision).toBeNull();
    expect(ownerList.json.submissions[0].latestRevision).toMatchObject({
      id: revId,
      status: 'needs_changes',
      reviewerNote: 'Please explain turn order.',
    });
    const ownerDetail = await getOwnDetail(env, alice.token, sub.id);
    expect(ownerDetail.json.revisions[0]).toMatchObject({
      id: revId,
      status: 'needs_changes',
      reviewerNote: 'Please explain turn order.',
    });

    // Fresh revision after needs_changes; then decline it; live still untouched.
    const rev2 = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      build: makeVariantBuild('second_rev', { id: 'build_second_rev' }),
      extras: { turnOrder: 'Turn order explained.' },
    }));
    expect(rev2.status).toBe(201);
    expect(rev2.json.revision.revisionNumber).toBe(3);
    const declined = await adminRequest(
      env,
      `/v1/admin/revisions/${rev2.json.revision.id}`,
      'PATCH',
      { status: 'declined', note: 'Still not right.', reviewer: 'Owner' },
    );
    expect(declined.status).toBe(200);
    expect(declined.json.published).toBe(false);
    expect(declined.json.revision.status).toBe('declined');
    const liveAfterDecline = getSubmissionRow(db, sub.id);
    expect(liveAfterDecline.status).toBe('approved');
    expect(liveAfterDecline.title).toBe('Cleric Angel Wall');
    expect(liveAfterDecline.revision_number).toBe(1);
    const ownerList2 = await getOwnList(env, alice.token);
    expect(ownerList2.json.submissions[0].latestRevision).toMatchObject({
      status: 'declined',
      reviewerNote: 'Still not right.',
    });
    expect(ownerList2.json.submissions[0].openRevision).toBeNull();

    // Owner can still submit a fresh revision after a decline.
    const rev3 = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      build: makeVariantBuild('third_rev', { id: 'build_third_rev' }),
    }));
    expect(rev3.status).toBe(201);
    expect(rev3.json.revision.status).toBe('pending');
  });
});

// ---------------------------------------------------------------------------
// Admin revision queue/detail/auth + in-place approval
// ---------------------------------------------------------------------------

describe('admin revision review + in-place approval', () => {
  it('gates revision admin endpoints with the existing admin auth middleware and no-store', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();

    for (const [path, method] of [
      ['/v1/admin/revision-queue', 'GET'],
      ['/v1/admin/revisions/rev_missing', 'GET'],
      ['/v1/admin/revisions/rev_missing', 'PATCH'],
    ] as const) {
      const noAuth = await handleRequest(req(path, { method }), env);
      expect(noAuth.status, `${method} ${path}`).toBe(401);
      expect(noAuth.headers.get('cache-control')).toBe('no-store');
      expect(noAuth.headers.get('www-authenticate')).toBe('Bearer');
      const wrong = await handleRequest(
        req(path, { method, headers: { Authorization: 'Bearer wrong' } }),
        env,
      );
      expect(wrong.status).toBe(401);
    }
    const xToken = await handleRequest(
      req('/v1/admin/revision-queue', { headers: { 'X-Admin-Token': ADMIN_TOKEN } }),
      env,
    );
    expect(xToken.status).toBe(200);
    expect(xToken.headers.get('cache-control')).toBe('no-store');

    expect((await adminRequest(env, '/v1/admin/revision-queue', 'POST', {})).status).toBe(405);
    expect((await adminRequest(env, '/v1/admin/revisions/missing', 'GET')).json.error).toBe(
      'revision_not_found',
    );
    expect((await adminRequest(env, '/v1/admin/revisions/missing', 'PATCH', { status: 'approved' })).status).toBe(
      404,
    );
    expect((await adminRequest(env, '/v1/admin/revision-queue?limit=bad')).status).toBe(400);
  });

  it('approves a revision onto the same submission row in place, keeping id/slug/votes and invalidating caches', async () => {
    const db = makeD1();
    const kv = makeKv();
    const env = makeEnv(db, kv.kv);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');
    const sub = await createOwnedSubmission(env, alice.token);

    const approved = await approveSubmissionDirect(env, sub.id, { title: 'Cleric Angel Wall' });
    expect(approved.status).toBe(200);
    const slug = approved.json.submission.slug as string;
    seedVote(db, sub.id, 'ballot_up_1', 'up');
    seedVote(db, sub.id, 'ballot_up_2', 'up');
    seedVote(db, sub.id, 'ballot_down_1', 'down');
    const liveBefore = getSubmissionRow(db, sub.id);
    const originalCreatedAt = liveBefore.created_at;
    const originalApprovedAt = liveBefore.approved_at;

    // Prime the public approved feed KV cache.
    const prime: any = await (await handleRequest(req('/v1/atlas/submissions?status=approved'), env)).json();
    expect(prime.cached).toBe(false);
    expect(prime.submissions[0].build).toEqual(makeBuild());
    const kvPutsBefore = kv.puts.length;

    // Create a clean edit revision.
    const revisedBuild = makeVariantBuild('inplace', { id: 'build_inplace', name: 'In-place Build' });
    const createdRev = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      build: revisedBuild,
      title: 'Cleric Angel Wall Revised',
      credit: 'Alice',
      summary: 'Updated summary for the in-place revision.',
      strategy: `${CLEAN_STRATEGY} Updated strategy line.`,
      tags: ['revised', 'tanky'],
      extras: { turnOrder: 'Turn one updated.' },
      evidence: { source: 'screenshot' },
    }));
    expect(createdRev.status).toBe(201);
    const revId = createdRev.json.revision.id as string;

    // Queue lists the open revision with live submission summary + counts.
    const queue = await adminRequest(env, '/v1/admin/revision-queue');
    expect(queue.status).toBe(200);
    expect(queue.json.counts).toMatchObject({
      pending: 1,
      in_review: 0,
      review: 1,
      held: 0,
    });
    expect(queue.json.revisions).toHaveLength(1);
    expect(queue.json.revisions[0]).toMatchObject({
      id: revId,
      submissionId: sub.id,
      revisionNumber: 2,
      status: 'pending',
      title: 'Cleric Angel Wall Revised',
    });
    expect(queue.json.revisions[0].submission).toMatchObject({
      id: sub.id,
      status: 'approved',
      slug,
      title: 'Cleric Angel Wall',
      revisionNumber: 1,
    });
    expect(queue.json.revisions[0].preview.title).toBe('Cleric Angel Wall Revised');

    // Admin detail returns full revision build/meta + live submission build/history.
    const detail = await adminRequest(env, `/v1/admin/revisions/${revId}`);
    expect(detail.status).toBe(200);
    expect(detail.json.revision.build).toEqual(revisedBuild);
    expect(detail.json.revision.meta.title).toBe('Cleric Angel Wall Revised');
    expect(detail.json.revision.extras).toMatchObject({ turnOrder: 'Turn one updated.' });
    expect(detail.json.revision.evidence).toEqual({ source: 'screenshot' });
    expect(detail.json.revision.buildHash).toBe(await computeBuildHash(revisedBuild));
    expect(detail.json.submission.build).toEqual(makeBuild());
    expect(detail.json.submission.slug).toBe(slug);
    expect(detail.json.revisionHistory).toEqual([]);
    expect(detail.json.revisions.map((r: any) => r.id)).toEqual([revId]);

    // Approve in place.
    const decision = await adminRequest(env, `/v1/admin/revisions/${revId}`, 'PATCH', {
      status: 'approved',
      note: 'Updated build approved.',
      reviewer: 'Owner',
    });
    expect(decision.status).toBe(200);
    expect(decision.json.published).toBe(true);
    expect(decision.json.revision).toMatchObject({
      id: revId,
      status: 'approved',
      reviewerNote: 'Updated build approved.',
      reviewer: 'Owner',
    });
    expect(decision.json.revision.approvedAt).toBeTruthy();
    expect(decision.json.submission).toMatchObject({
      id: sub.id,
      status: 'approved',
      slug,
      title: 'Cleric Angel Wall Revised',
      credit: 'Alice',
      revisionNumber: 2,
      reviewer: 'Owner',
      reviewerNote: 'Updated build approved.',
      held: false,
    });
    expect(decision.json.submission.build).toEqual(revisedBuild);

    // DB row: same id/slug/created_at/owner, new build content, bumped revision.
    const liveAfter = getSubmissionRow(db, sub.id);
    expect(liveAfter.id).toBe(sub.id);
    expect(liveAfter.slug).toBe(slug);
    expect(liveAfter.created_at).toBe(originalCreatedAt);
    expect(liveAfter.owner_user_id).toBe(alice.userId);
    expect(liveAfter.status).toBe('approved');
    expect(liveAfter.title).toBe('Cleric Angel Wall Revised');
    expect(liveAfter.revision_number).toBe(2);
    expect(liveAfter.build_hash).toBe(await computeBuildHash(revisedBuild));
    expect(JSON.parse(liveAfter.build_json)).toEqual(revisedBuild);
    expect(JSON.parse(liveAfter.meta_json ?? '{}').title).toBe('Cleric Angel Wall Revised');
    expect(liveAfter.evidence_json).toBe(JSON.stringify({ source: 'screenshot' }));
    expect(liveAfter.approved_at).not.toBe(originalApprovedAt);
    const history = JSON.parse(liveAfter.revision_history_json);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      revision: 1,
      submissionId: sub.id,
      title: 'Cleric Angel Wall',
      buildHash: liveBefore.build_hash,
      source: 'owner_edit',
    });
    // Only one submissions row exists; no new row/slug was created.
    const subCount = db.raw.prepare('SELECT COUNT(*) AS c FROM submissions').get();
    expect(Number(subCount.c)).toBe(1);
    // Revision row marked approved; approved_at set.
    const revRow = db.raw.prepare('SELECT * FROM submission_revisions WHERE id = ?').get(revId);
    expect(revRow.status).toBe('approved');
    expect(revRow.approved_at).toBeTruthy();
    expect(revRow.reviewer_note).toBe('Updated build approved.');

    // Votes/reactions preserved on the same submission id.
    const voteRows = db.raw
      .prepare('SELECT value, COUNT(*) AS c FROM votes WHERE submission_id = ? GROUP BY value ORDER BY value')
      .all(sub.id);
    expect(voteRows).toEqual([
      { value: 'down', c: 1 },
      { value: 'up', c: 2 },
    ]);

    // Cache invalidated: KV delete + cache_meta bump + next approved feed is a fresh cache miss.
    expect(kv.deletes).toContain(SUBMISSIONS_APPROVED_KV_KEY);
    expect(kv.deletes).toContain(SUBMISSIONS_PENDING_KV_KEY);
    const metaApproved = db.raw
      .prepare('SELECT version FROM cache_meta WHERE key = ?')
      .get('submissions_approved');
    expect(Number(metaApproved.version)).toBeGreaterThanOrEqual(2);

    const feed: any = await (await handleRequest(req('/v1/atlas/submissions?status=approved'), env)).json();
    expect(feed.cached).toBe(false);
    expect(kv.puts.length).toBeGreaterThan(kvPutsBefore);
    expect(feed.submissions).toHaveLength(1);
    expect(feed.submissions[0]).toMatchObject({
      id: sub.id,
      slug,
      title: 'Cleric Angel Wall Revised',
      revision: 2,
      publishedRevision: 2,
    });
    expect(feed.submissions[0].build).toEqual(revisedBuild);
    expect(feed.submissions[0].votes).toMatchObject({ up: 2, down: 1, net: 1 });
    expect(feed.submissions[0].revisionHistory).toHaveLength(1);
    expect(JSON.stringify(feed)).not.toContain(alice.userId);

    // Public detail by id and by unchanged slug serves the updated content.
    for (const key of [sub.id, slug]) {
      const detailPublic: any = await (await handleRequest(req(`/v1/atlas/submissions/${key}`), env)).json();
      expect(detailPublic.submission).toMatchObject({
        id: sub.id,
        slug,
        title: 'Cleric Angel Wall Revised',
        revision: 2,
        publishedRevision: 2,
      });
      expect(detailPublic.submission.build).toEqual(revisedBuild);
      expect(detailPublic.submission.votes).toMatchObject({ up: 2, down: 1 });
      expect(JSON.stringify(detailPublic)).not.toContain(alice.userId);
    }

    // Queue is now empty; revision decision is final.
    const queueAfter = await adminRequest(env, '/v1/admin/revision-queue');
    expect(queueAfter.json.revisions).toHaveLength(0);
    expect(queueAfter.json.counts.review).toBe(0);
    const again = await adminRequest(env, `/v1/admin/revisions/${revId}`, 'PATCH', {
      status: 'declined',
      note: 'too late',
    });
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('revision_not_open');

    // Owner sees the live row updated and revision closed.
    const ownerDetail = await getOwnDetail(env, alice.token, sub.id);
    expect(ownerDetail.json.submission.title).toBe('Cleric Angel Wall Revised');
    expect(ownerDetail.json.submission.revisionNumber).toBe(2);
    expect(ownerDetail.json.submission.openRevision).toBeNull();
    expect(ownerDetail.json.revisions[0].status).toBe('approved');
  });

  it('publishes a non-approved original submission when its revision is approved (slug generated as normal)', async () => {
    const db = makeD1();
    const kv = makeKv();
    const env = makeEnv(db, kv.kv);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');
    const sub = await createOwnedSubmission(env, alice.token, {
      meta: { title: 'Draft Build' },
    });

    // Original is declined with a note; owner revises it.
    const declinedOriginal = await adminRequest(env, `/v1/admin/submissions/${sub.id}`, 'PATCH', {
      status: 'declined',
      reviewer_note: 'Original draft was incomplete.',
      reviewer: 'Owner',
    });
    expect(declinedOriginal.status).toBe(200);
    expect(declinedOriginal.json.submission.slug).toBeNull();

    const rev = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      build: makeVariantBuild('firstpublish', { id: 'build_firstpublish' }),
      title: 'Published Via Revision',
    }));
    expect(rev.status).toBe(201);
    expect(rev.json.revision.revisionNumber).toBe(2);

    // Public approved feed does not include it yet.
    const feedBefore: any = await (await handleRequest(req('/v1/atlas/submissions?status=approved'), env)).json();
    expect(feedBefore.submissions).toHaveLength(0);

    const decision = await adminRequest(env, `/v1/admin/revisions/${rev.json.revision.id}`, 'PATCH', {
      status: 'approved',
      reviewer: 'Owner',
    });
    expect(decision.status).toBe(200);
    expect(decision.json.published).toBe(true);
    expect(decision.json.submission).toMatchObject({
      id: sub.id,
      status: 'approved',
      title: 'Published Via Revision',
      slug: 'published-via-revision',
      revisionNumber: 2,
    });
    const live = getSubmissionRow(db, sub.id);
    expect(live.status).toBe('approved');
    expect(live.slug).toBe('published-via-revision');
    expect(live.approved_at).toBeTruthy();
    // Old declined note is cleared on approval when no new note is supplied.
    expect(live.reviewer_note).toBeNull();
    expect(live.revision_number).toBe(2);

    const feedAfter: any = await (await handleRequest(req('/v1/atlas/submissions?status=approved'), env)).json();
    expect(feedAfter.cached).toBe(false);
    expect(feedAfter.submissions.map((s: any) => s.id)).toEqual([sub.id]);
    expect(feedAfter.submissions[0].slug).toBe('published-via-revision');
    const bySlug: any = await (await handleRequest(req('/v1/atlas/submissions/published-via-revision'), env)).json();
    expect(bySlug.submission.id).toBe(sub.id);
    // Declined public feed no longer lists it as declined.
    const declinedFeed: any = await (await handleRequest(req('/v1/atlas/submissions?status=declined'), env)).json();
    expect(declinedFeed.submissions).toHaveLength(0);
  });

  it('blocks approval with 409 duplicate_build_hash when another live submission already has that build; own hash is allowed', async () => {
    const db = makeD1();
    const kv = makeKv();
    const env = makeEnv(db, kv.kv);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');
    const other = await createOwnedSubmission(env, alice.token);
    const approvedOther = await approveSubmissionDirect(env, other.id, { title: 'Other Build' });
    expect(approvedOther.status).toBe(200);
    const otherBuild = makeVariantBuild('shared_hash', { id: 'build_other_live' });

    // Revise the other submission to use the shared build content.
    const otherRev = await createRevision(env, alice.token, other.id, makeRevisionBody({
      build: otherBuild,
    }));
    expect(otherRev.status).toBe(201);
    const otherApproved = await adminRequest(env, `/v1/admin/revisions/${otherRev.json.revision.id}`, 'PATCH', {
      status: 'approved',
    });
    expect(otherApproved.status).toBe(200);
    const liveOther = getSubmissionRow(db, other.id);
    const otherHash = liveOther.build_hash as string;
    expect(otherHash).toBe(await computeBuildHash(otherBuild));

    // Second owned submission tries a revision with the exact same build.
    const target = await createOwnedSubmission(env, alice.token, {
      build: makeVariantBuild('target_owner', { id: 'build_target_owner' }),
      meta: { title: 'Target Build' },
    });
    const targetRev = await createRevision(env, alice.token, target.id, makeRevisionBody({
      build: { ...otherBuild, id: 'different_local_id', name: 'Different root name' },
    }));
    expect(targetRev.status).toBe(201);

    const deletesBeforeBlocked = kv.deletes.length;
    const blocked = await adminRequest(env, `/v1/admin/revisions/${targetRev.json.revision.id}`, 'PATCH', {
      status: 'approved',
      note: 'attempt',
    });
    expect(blocked.status).toBe(409);
    expect(blocked.json.error).toBe('duplicate_build_hash');
    // Live target row unchanged; revision remains open; caches untouched.
    const targetLive = getSubmissionRow(db, target.id);
    expect(targetLive.title).toBe('Target Build');
    expect(targetLive.revision_number).toBe(1);
    expect(targetLive.status).toBe('pending');
    const revRow = db.raw.prepare('SELECT status FROM submission_revisions WHERE id = ?').get(
      targetRev.json.revision.id,
    );
    expect(revRow.status).toBe('pending');
    expect(kv.deletes.slice(deletesBeforeBlocked)).not.toContain(SUBMISSIONS_APPROVED_KV_KEY);

    // Changing only metadata (same build as its own live row) is allowed for a
    // different submission that owns that build; own-hash is ignored.
    const ownHashRev = await createRevision(env, alice.token, other.id, makeRevisionBody({
      build: { ...otherBuild, id: 'local_only_change', createdAt: '2026-12-21T00:00:00.000Z' },
      title: 'Other Build Retitled',
    }));
    // Wait: the blocked target revision is still open on target, not other, so other can create.
    expect(ownHashRev.status).toBe(201);
    const ownHashApprove = await adminRequest(env, `/v1/admin/revisions/${ownHashRev.json.revision.id}`, 'PATCH', {
      status: 'approved',
      note: 'Retitled',
    });
    expect(ownHashApprove.status).toBe(200);
    expect(getSubmissionRow(db, other.id).title).toBe('Other Build Retitled');
    expect(getSubmissionRow(db, other.id).revision_number).toBe(3);
  });

  it('guards concurrent double approval so only one request applies the revision', async () => {
    const db = makeD1();
    const kv = makeKv();
    const env = makeEnv(db, kv.kv);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');
    const sub = await createOwnedSubmission(env, alice.token);
    await approveSubmissionDirect(env, sub.id, { title: 'Concurrent Build', slug: 'concurrent-build' });

    const rev = await createRevision(env, alice.token, sub.id, makeRevisionBody({
      build: makeVariantBuild('concurrent', { id: 'build_concurrent' }),
      title: 'Concurrent Build Revised',
    }));
    expect(rev.status).toBe(201);
    const revId = rev.json.revision.id as string;

    const [a, b] = await Promise.all([
      adminRequest(env, `/v1/admin/revisions/${revId}`, 'PATCH', {
        status: 'approved',
        note: 'first',
        reviewer: 'OwnerA',
      }),
      adminRequest(env, `/v1/admin/revisions/${revId}`, 'PATCH', {
        status: 'approved',
        note: 'second',
        reviewer: 'OwnerB',
      }),
    ]);
    const statuses = [a.status, b.status].sort((x, y) => x - y);
    expect(statuses).toEqual([200, 409]);
    const winner = a.status === 200 ? a : b;
    const loser = a.status === 200 ? b : a;
    expect(winner.json.published).toBe(true);
    expect(loser.json.error).toBe('revision_not_open');

    const live = getSubmissionRow(db, sub.id);
    expect(live.revision_number).toBe(2);
    expect(live.slug).toBe('concurrent-build');
    expect(live.title).toBe('Concurrent Build Revised');
    const history = JSON.parse(live.revision_history_json);
    expect(history).toHaveLength(1);
    expect(history[0].revision).toBe(1);
    const revRow = db.raw.prepare('SELECT * FROM submission_revisions WHERE id = ?').get(revId);
    expect(revRow.status).toBe('approved');
    expect(revRow.reviewer_note).toBe(winner === a ? 'first' : 'second');
  });

  it('caps retained revisions at 20 and summarizes older superseded/approved revisions in revision_history_json', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const alice = await seedUser(db, 'alice');
    const sub = await createOwnedSubmission(env, alice.token);

    const totalRevisions = MAX_RETAINED_REVISIONS + 1; // 21 created+approved revisions
    for (let i = 0; i < totalRevisions; i += 1) {
      const created = await createRevision(env, alice.token, sub.id, makeRevisionBody({
        build: makeVariantBuild(`cap_${i}`, { id: `build_cap_${i}` }),
        title: `Cap Build ${i}`,
        turnstileToken: 'valid-token',
      }));
      expect(created.status, `revision ${i}`).toBe(201);
      const decision = await adminRequest(
        env,
        `/v1/admin/revisions/${created.json.revision.id}`,
        'PATCH',
        { status: 'approved', note: `Approved ${i}`, reviewer: 'Owner' },
      );
      expect(decision.status, `approve ${i}`).toBe(200);
    }

    const rows = listRevisions(db, sub.id);
    expect(rows).toHaveLength(MAX_RETAINED_REVISIONS);
    // Live starts at revision 1; 21 revisions => live revision 22; oldest kept = 3.
    const live = getSubmissionRow(db, sub.id);
    expect(Number(live.revision_number)).toBe(totalRevisions + 1);
    expect(Number(rows[0].revision_number)).toBe(3);
    expect(Number(rows[rows.length - 1].revision_number)).toBe(totalRevisions + 1);

    const history = JSON.parse(live.revision_history_json) as Array<Record<string, unknown>>;
    expect(history.length).toBeLessThanOrEqual(20);
    const archived = history.filter((entry) => typeof entry.archivedAt === 'string');
    expect(archived.length).toBeGreaterThanOrEqual(1);
    expect(archived.some((entry) => entry.revision === 2 && entry.status === 'approved')).toBe(true);
    // Every retained row survived as the newest 20 revisions.
    expect(rows.every((row) => row.status === 'approved')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Helper sanity: hash ignores root identity fields (documents duplicate check)
// ---------------------------------------------------------------------------

describe('revision build hash semantics', () => {
  it('recomputes the build hash ignoring root id/name/notes fields', async () => {
    const base = makeVariantBuild('hashcheck');
    const h1 = await computeBuildHash(base);
    const h2 = await computeBuildHash({
      ...base,
      id: 'other_local_id',
      name: 'Other Name',
      notes: 'ignored root notes',
    });
    expect(h1).toBe(h2);
    const h3 = await computeBuildHash(makeVariantBuild('hashcheck_other'));
    expect(h1).not.toBe(h3);
  });
});
