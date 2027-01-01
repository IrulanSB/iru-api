import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-ignore - Node builtin has no bundled types in this minimal tsconfig.
import fs from 'node:fs';
import { handleRequest } from './index';
import { SqliteD1 } from './test_d1';
import { TURNSTILE_VERIFY_URL, sha256Hex } from './atlas';
import { BUILD_LIMITS, PBKDF2_ITERATIONS } from './accounts';
import type { Env } from './core';

const MIGRATION_SQL =
  (fs.readFileSync('migrations/0001_init.sql', 'utf8') as string) +
  '\n' +
  (fs.readFileSync('migrations/0002_accounts.sql', 'utf8') as string) +
  '\n' +
  (fs.readFileSync('migrations_backup/0001_cloud_backup.sql', 'utf8') as string) +
  '\n' +
  (fs.readFileSync('migrations_backup/0002_backup_dedupe.sql', 'utf8') as string);
const TURNSTILE_SECRET = 'test-turnstile-secret';
const MAX_BUILD = BUILD_LIMITS.maxBuildBytes; // 262144
const MAX_META = BUILD_LIMITS.maxMetaBytes; // 32768
const MAX_ACTIVE_BYTES = BUILD_LIMITS.maxActiveBytes; // 4194304
const MAX_ACTIVE_BUILDS = BUILD_LIMITS.maxActiveBuilds; // 150

function makeD1(): SqliteD1 {
  return new SqliteD1(MIGRATION_SQL);
}

function makeEnv(db: SqliteD1, extra: Partial<Env> = {}): Env {
  return {
    ATLAS_DB: db,
    BACKUP_DB: db,
    ALLOWED_ORIGIN: '*',
    ADMIN_TOKEN: 'test-admin-token-value',
    TURNSTILE_SECRET,
    ...extra,
  };
}

function req(path: string, init?: RequestInit): Request {
  return new Request(`https://iru-api.example${path}`, init);
}

function auth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/** Exact-size JSON object: {"data":"xxx..."} has 11 bytes of overhead. */
function sizedBuild(bytes: number, key = 'data'): Record<string, unknown> {
  const overhead = JSON.stringify({ [key]: '' }).length;
  return { [key]: 'x'.repeat(bytes - overhead) };
}

function sizedMeta(bytes: number): Record<string, unknown> {
  const overhead = JSON.stringify({ note: '' }).length;
  return { note: 'y'.repeat(bytes - overhead) };
}

function buildBytes(build: unknown): number {
  return new TextEncoder().encode(JSON.stringify(build)).length;
}

function makeId(n: number): string {
  return `build_${String(n).padStart(4, '0')}`;
}

function makeBuild(tag: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `local_${tag}`,
    name: `Build ${tag}`,
    specializationId: 'spec:cleric',
    party: [{ creatureId: `creature_${tag}` }],
    ...extra,
  };
}

function makePutBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Test Build',
    build: makeBuild('one'),
    meta: { source: 'local' },
    ...overrides,
  };
}

/** Seeds a user + live session directly (skips PBKDF2/Turnstile for build-only tests). */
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
    .run(userId, username.toLowerCase(), username, '0'.repeat(64), '0'.repeat(32), PBKDF2_ITERATIONS, now, now);
  db.raw
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
    .run(tokenHash, userId, now, expires, now);
  // These legacy contract tests exercise quantities past the new daily write
  // budget; pre-credit the account so budget limits do not interfere.
  db.raw
    .prepare(
      `INSERT OR IGNORE INTO backup_accounts (user_id, day, daily_credits, daily_sync_calls, updated_at)
       VALUES (?, ?, -1000000, -1000000, ?)`,
    )
    .run(userId, now.slice(0, 10), now);
  return { userId, token };
}

async function putBuild(
  env: Env,
  token: string,
  id: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; res: Response }> {
  const res = await handleRequest(
    req(`/v1/me/builds/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...auth(token), ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    env,
  );
  return { status: res.status, json: await res.json(), res };
}

async function getBuild(
  env: Env,
  token: string | null,
  id: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; res: Response }> {
  const res = await handleRequest(
    req(`/v1/me/builds/${id}`, { headers: { ...(token ? auth(token) : {}), ...headers } }),
    env,
  );
  return { status: res.status, json: await res.json(), res };
}

async function deleteBuild(
  env: Env,
  token: string | null,
  id: string,
  body?: unknown,
  query = '',
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; res: Response }> {
  const hasBody = body !== undefined;
  const res = await handleRequest(
    req(`/v1/me/builds/${id}${query}`, {
      method: 'DELETE',
      headers: {
        ...(token ? auth(token) : {}),
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(hasBody ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    }),
    env,
  );
  return { status: res.status, json: await res.json(), res };
}

async function listBuilds(
  env: Env,
  token: string | null,
  query = '',
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; res: Response }> {
  const res = await handleRequest(
    req(`/v1/me/builds${query}`, { headers: { ...(token ? auth(token) : {}), ...headers } }),
    env,
  );
  return { status: res.status, json: await res.json(), res };
}

async function importBuilds(
  env: Env,
  token: string | null,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; res: Response }> {
  const res = await handleRequest(
    req('/v1/me/builds/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? auth(token) : {}), ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    env,
  );
  return { status: res.status, json: await res.json(), res };
}

async function getMeData(
  env: Env,
  token: string,
): Promise<{ status: number; json: any }> {
  const res = await handleRequest(req('/v1/me', { headers: auth(token) }), env);
  return { status: res.status, json: await res.json() };
}

function installTurnstileMock() {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === TURNSTILE_VERIFY_URL) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const secret = form.get('secret');
      const response = form.get('response');
      return new Response(
        JSON.stringify({ success: secret === TURNSTILE_SECRET && response === 'valid-token', 'error-codes': [] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch in build tests: ${url}`);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Auth gating
// ---------------------------------------------------------------------------

describe('cloud builds authentication', () => {
  it('requires a valid non-revoked bearer session on every build endpoint', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'alice');

    const unauthenticated: Array<{ status: number; json: any }> = [
      await listBuilds(env, null),
      await getBuild(env, null, 'build_0001'),
      await getBuild(env, null, 'bad id'),
      await putBuild(env, '', 'build_0001', makePutBody()),
      await deleteBuild(env, null, 'build_0001'),
      await importBuilds(env, null, { builds: [] }),
    ];
    for (const res of unauthenticated) {
      expect(res.status).toBe(401);
      expect(res.json.error).toBe('unauthorized');
    }

    const unknown: Array<{ status: number; json: any }> = [
      await listBuilds(env, 'not-a-real-token'),
      await getBuild(env, 'not-a-real-token', 'build_0001'),
      await putBuild(env, 'not-a-real-token', 'build_0001', makePutBody()),
      await deleteBuild(env, 'not-a-real-token', 'build_0001'),
      await importBuilds(env, 'not-a-real-token', { builds: [] }),
    ];
    for (const res of unknown) {
      expect(res.status).toBe(401);
      expect(res.json.error).toBe('invalid_session');
    }

    // Expired session -> 401.
    db.raw.prepare('UPDATE sessions SET expires_at = ? WHERE user_id = ?').run('2020-01-01T00:00:00.000Z', userId);
    const expiredList = await listBuilds(env, token);
    expect(expiredList.status).toBe(401);
    expect(expiredList.json.error).toBe('invalid_session');

    // Revoked session -> 401.
    db.raw.prepare('UPDATE sessions SET expires_at = ?, revoked_at = ? WHERE user_id = ?').run(
      new Date(Date.now() + 3600_000).toISOString(),
      new Date().toISOString(),
      userId,
    );
    const revokedList = await listBuilds(env, token);
    expect(revokedList.status).toBe(401);
    expect(revokedList.json.error).toBe('invalid_session');
  });
});

// ---------------------------------------------------------------------------
// PUT create + validation + size caps
// ---------------------------------------------------------------------------

describe('PUT /v1/me/builds/:id (create + update)', () => {
  it('creates a build (201) with normalized title, returns it and reflects usage in /v1/me', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const build = makeBuild('one');
    const created = await putBuild(env, token, 'build_0001', {
      title: '  My   Build\tName  ',
      build,
    });
    expect(created.status).toBe(201);
    expect(created.res.headers.get('Cache-Control')).toBe('no-store');
    expect(created.json.ok).toBe(true);
    expect(created.json.created).toBe(true);
    expect(created.json.item).toMatchObject({
      id: 'build_0001',
      title: 'My Build Name',
      build,
      meta: {},
      version: 1,
      deletedAt: null,
    });
    expect(Date.parse(created.json.item.createdAt)).toBeGreaterThan(0);
    expect(created.json.item.updatedAt).toBe(created.json.item.createdAt);

    const fetched = await getBuild(env, token, 'build_0001');
    expect(fetched.status).toBe(200);
    expect(fetched.res.headers.get('Cache-Control')).toBe('no-store');
    expect(fetched.json).toEqual({ ok: true, item: created.json.item });

    const me = await getMeData(env, token);
    expect(me.status).toBe(200);
    expect(me.json.usage).toMatchObject({
      buildsCount: 1,
      bytesUsed: buildBytes(build) + buildBytes({}),
      tombstonedCount: 0,
      totalBuilds: 1,
    });
  });

  it('validates id format, title, build, meta, baseVersion and malformed JSON', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');

    // Invalid id formats -> 400 invalid_id.
    for (const badId of ['short', 'bad id!!', 'bad.slug', 'a'.repeat(65)]) {
      const encoded = encodeURIComponent(badId);
      const res = await putBuild(env, token, encoded, makePutBody());
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('invalid_id');
    }

    const id = 'build_0001';
    // Missing / non-object build.
    const noBuild = await putBuild(env, token, id, { title: 'x' });
    expect(noBuild.status).toBe(400);
    expect(noBuild.json.error).toBe('invalid_build');
    expect(noBuild.json.fieldErrors.build).toBeTruthy();
    const arrayBuild = await putBuild(env, token, id, { title: 'x', build: [1, 2] });
    expect(arrayBuild.status).toBe(400);
    expect(arrayBuild.json.fieldErrors.build).toBeTruthy();
    // Title must be a string and <=120 normalized chars.
    const numericTitle = await putBuild(env, token, id, { title: 42, build: makeBuild('one') });
    expect(numericTitle.status).toBe(400);
    expect(numericTitle.json.fieldErrors.title).toBeTruthy();
    const longTitle = await putBuild(env, token, id, { title: 't'.repeat(121), build: makeBuild('one') });
    expect(longTitle.status).toBe(400);
    expect(longTitle.json.fieldErrors.title).toBeTruthy();
    const longTitleSpaces = await putBuild(env, token, id, {
      title: `  ${'t'.repeat(60)}   ${'u'.repeat(61)}  `,
      build: makeBuild('one'),
    });
    expect(longTitleSpaces.status).toBe(400);
    expect(longTitleSpaces.json.fieldErrors.title).toBeTruthy();
    // Meta must be an object (or omitted/null).
    const badMeta = await putBuild(env, token, id, { title: 'x', build: makeBuild('one'), meta: ['a'] });
    expect(badMeta.status).toBe(400);
    expect(badMeta.json.fieldErrors.meta).toBeTruthy();
    const badMetaString = await putBuild(env, token, id, { title: 'x', build: makeBuild('one'), meta: 'nope' });
    expect(badMetaString.status).toBe(400);
    expect(badMetaString.json.fieldErrors.meta).toBeTruthy();
    // baseVersion must be a positive integer or null/absent.
    for (const badBase of [0, -1, 1.5, '1', true]) {
      const res = await putBuild(env, token, id, { title: 'x', build: makeBuild('one'), baseVersion: badBase });
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('invalid_build');
      expect(res.json.fieldErrors.baseVersion).toBeTruthy();
    }
    // Malformed JSON.
    const malformed = await putBuild(env, token, id, '{not json');
    expect(malformed.status).toBe(400);
    expect(malformed.json.error).toBe('invalid_json');
    const arrayJson = await putBuild(env, token, id, '[]');
    expect(arrayJson.status).toBe(400);
    expect(arrayJson.json.error).toBe('invalid_json');
    // Oversized request body -> 413 payload_too_large.
    const oversized = await putBuild(env, token, id, {
      title: 'x',
      build: { data: 'x'.repeat(400 * 1024) },
    });
    expect(oversized.status).toBe(413);
    expect(oversized.json.error).toBe('payload_too_large');

    // Nothing was created by any invalid request.
    const list = await listBuilds(env, token);
    expect(list.json.items).toEqual([]);
    expect((await getBuild(env, token, id)).status).toBe(404);
  });

  it('accepts 120-char titles and enforces the exact 262144-byte build / 32768-byte meta caps', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');

    const maxTitle = 'a'.repeat(120);
    const okTitle = await putBuild(env, token, 'build_0001', { title: maxTitle, build: makeBuild('one') });
    expect(okTitle.status).toBe(201);
    expect(okTitle.json.item.title).toBe(maxTitle);

    const exactBuild = sizedBuild(MAX_BUILD);
    expect(buildBytes(exactBuild)).toBe(MAX_BUILD);
    const okBig = await putBuild(env, token, 'build_0002', { title: 'Big', build: exactBuild });
    expect(okBig.status).toBe(201);
    expect(buildBytes(okBig.json.item.build)).toBe(MAX_BUILD);

    const tooBig = await putBuild(env, token, 'build_0003', {
      title: 'Too big',
      build: sizedBuild(MAX_BUILD + 1),
    });
    expect(tooBig.status).toBe(413);
    expect(tooBig.json.error).toBe('build_too_large');
    expect(tooBig.json.fieldErrors.build).toBeTruthy();

    const exactMeta = sizedMeta(MAX_META);
    expect(buildBytes(exactMeta)).toBe(MAX_META);
    const okMeta = await putBuild(env, token, 'build_0004', { title: 'Meta', build: makeBuild('one'), meta: exactMeta });
    expect(okMeta.status).toBe(201);
    expect(okMeta.json.item.meta).toEqual(exactMeta);

    const tooMuchMeta = await putBuild(env, token, 'build_0005', {
      title: 'Meta too big',
      build: makeBuild('one'),
      meta: sizedMeta(MAX_META + 1),
    });
    expect(tooMuchMeta.status).toBe(413);
    expect(tooMuchMeta.json.error).toBe('meta_too_large');
    expect(tooMuchMeta.json.fieldErrors.meta).toBeTruthy();

    // Max build + max meta together still fit inside the 192 KB PUT body cap.
    const both = await putBuild(env, token, 'build_0006', {
      title: 'Both',
      build: sizedBuild(MAX_BUILD, 'b'),
      meta: sizedMeta(MAX_META),
    });
    expect(both.status).toBe(201);

    // Rejected payloads were never stored.
    expect((await getBuild(env, token, 'build_0003')).status).toBe(404);
    expect((await getBuild(env, token, 'build_0005')).status).toBe(404);
  });

  it('updates only with the matching baseVersion, returns 409 version_conflict with the server copy and never overwrites silently', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const id = 'build_0001';
    const created = await putBuild(env, token, id, {
      title: 'Original',
      build: makeBuild('one'),
      meta: { a: 1 },
    });
    expect(created.status).toBe(201);
    const v1 = created.json.item;

    // Create intent on an existing id -> 409 with server copy.
    const duplicateCreate = await putBuild(env, token, id, {
      title: 'Overwrite attempt',
      build: makeBuild('two'),
    });
    expect(duplicateCreate.status).toBe(409);
    expect(duplicateCreate.json.error).toBe('version_conflict');
    expect(duplicateCreate.json.server).toEqual(v1);
    expect((await getBuild(env, token, id)).json.item).toEqual(v1);

    // Matching baseVersion -> 200 version 2.
    const updated = await putBuild(env, token, id, {
      title: 'Updated',
      build: makeBuild('two'),
      meta: { a: 2 },
      baseVersion: 1,
    });
    expect(updated.status).toBe(200);
    expect(updated.json.created).toBe(false);
    expect(updated.json.item).toMatchObject({
      id,
      title: 'Updated',
      build: makeBuild('two'),
      meta: { a: 2 },
      version: 2,
      createdAt: v1.createdAt,
      deletedAt: null,
    });
    expect(Date.parse(updated.json.item.updatedAt)).toBeGreaterThanOrEqual(Date.parse(v1.updatedAt));
    const v2 = updated.json.item;

    // Stale baseVersion -> 409 with the current server copy; row unchanged.
    const stale = await putBuild(env, token, id, {
      title: 'Stale writer',
      build: makeBuild('three'),
      baseVersion: 1,
    });
    expect(stale.status).toBe(409);
    expect(stale.json.ok).toBe(false);
    expect(stale.json.error).toBe('version_conflict');
    expect(stale.json.server).toEqual(v2);
    expect((await getBuild(env, token, id)).json.item).toEqual(v2);

    // Omitted meta on update resets meta to {} (full replace semantics).
    const noMeta = await putBuild(env, token, id, {
      title: 'Updated again',
      build: makeBuild('three'),
      baseVersion: 2,
    });
    expect(noMeta.status).toBe(200);
    expect(noMeta.json.item.version).toBe(3);
    expect(noMeta.json.item.meta).toEqual({});

    // Updating a non-existent id -> 404 build_not_found.
    const missing = await putBuild(env, token, 'build_9999', {
      title: 'Missing',
      build: makeBuild('x'),
      baseVersion: 1,
    });
    expect(missing.status).toBe(404);
    expect(missing.json.error).toBe('build_not_found');
  });

  it('serializes concurrent PUTs: one writer wins and the other receives 409 with the winning copy', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const id = 'build_race_01';
    const created = await putBuild(env, token, id, { title: 'Base', build: makeBuild('base') });
    expect(created.status).toBe(201);

    const [a, b] = await Promise.all([
      putBuild(env, token, id, { title: 'Writer A', build: makeBuild('a'), baseVersion: 1 }),
      putBuild(env, token, id, { title: 'Writer B', build: makeBuild('b'), baseVersion: 1 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? a : b;
    const loser = a.status === 200 ? b : a;
    expect(winner.json.item.version).toBe(2);
    expect(loser.json.error).toBe('version_conflict');
    expect(loser.json.server).toEqual(winner.json.item);
    expect((await getBuild(env, token, id)).json.item).toEqual(winner.json.item);
    const row: any = db.raw.prepare('SELECT version, title FROM backup_builds WHERE id = ?').get(id);
    expect(Number(row.version)).toBe(2);
    expect(row.title).toBe(winner.json.item.title);

    // Concurrent creates (no baseVersion) for the same new id: one 201, one 409.
    const newId = 'build_race_02';
    const [c, d] = await Promise.all([
      putBuild(env, token, newId, { title: 'Create C', build: makeBuild('c') }),
      putBuild(env, token, newId, { title: 'Create D', build: makeBuild('d') }),
    ]);
    expect([c.status, d.status].sort()).toEqual([201, 409]);
    const createWinner = c.status === 201 ? c : d;
    const createLoser = c.status === 201 ? d : c;
    expect(createLoser.json.error).toBe('version_conflict');
    expect(createLoser.json.server).toEqual(createWinner.json.item);
  });
});

// ---------------------------------------------------------------------------
// Ownership isolation (IDOR)
// ---------------------------------------------------------------------------

describe('cloud build ownership isolation (IDOR)', () => {
  it('scopes every read/write/delete to the session user; another user id behaves as missing', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const alice = await seedUser(db, 'alice');
    const bob = await seedUser(db, 'bob');
    const id = 'build_shared_01';

    const aliceCreated = await putBuild(env, alice.token, id, {
      title: 'Alice Build',
      build: makeBuild('alice'),
      meta: { owner: 'alice' },
    });
    expect(aliceCreated.status).toBe(201);
    const aliceV1 = aliceCreated.json.item;

    // Bob cannot see Alice's build in his list.
    const bobList = await listBuilds(env, bob.token);
    expect(bobList.json.items).toEqual([]);
    expect(bobList.json.latestUpdatedAt).toBeNull();

    // Bob cannot read, update or delete Alice's build (404, not 403).
    const bobGet = await getBuild(env, bob.token, id);
    expect(bobGet.status).toBe(404);
    expect(bobGet.json.error).toBe('build_not_found');
    const bobPutExisting = await putBuild(env, bob.token, id, {
      title: 'Bob overwrite',
      build: makeBuild('bob'),
      baseVersion: 1,
    });
    expect(bobPutExisting.status).toBe(404);
    expect(bobPutExisting.json.error).toBe('build_not_found');
    const bobDelete = await deleteBuild(env, bob.token, id);
    expect(bobDelete.status).toBe(404);
    expect(bobDelete.json.error).toBe('build_not_found');
    // Alice's row is untouched.
    expect((await getBuild(env, alice.token, id)).json.item).toEqual(aliceV1);

    // Because ids are namespaced per user, Bob creating the same client id gets
    // his own independent row and never touches Alice's.
    const bobCreated = await putBuild(env, bob.token, id, {
      title: 'Bob Build',
      build: makeBuild('bob'),
      meta: { owner: 'bob' },
    });
    expect(bobCreated.status).toBe(201);
    expect(bobCreated.json.item.version).toBe(1);
    expect((await getBuild(env, alice.token, id)).json.item).toEqual(aliceV1);

    const bobUpdated = await putBuild(env, bob.token, id, {
      title: 'Bob Build v2',
      build: makeBuild('bob2'),
      baseVersion: 1,
    });
    expect(bobUpdated.status).toBe(200);
    expect(bobUpdated.json.item.version).toBe(2);
    expect((await getBuild(env, alice.token, id)).json.item).toEqual(aliceV1);

    const bobDeleted = await deleteBuild(env, bob.token, id);
    expect(bobDeleted.status).toBe(200);
    expect(bobDeleted.json.item.deletedAt).not.toBeNull();
    expect((await getBuild(env, alice.token, id)).json.item).toEqual(aliceV1);

    const aliceAfter = await listBuilds(env, alice.token);
    expect(aliceAfter.json.items).toHaveLength(1);
    expect(aliceAfter.json.items[0]).toMatchObject({ id, title: 'Alice Build', version: 1, deletedAt: null });
    const bobAfter = await listBuilds(env, bob.token);
    expect(bobAfter.json.items).toHaveLength(1);
    expect(bobAfter.json.items[0]).toMatchObject({ id, title: 'Bob Build v2', version: 3 });
    expect(bobAfter.json.items[0].deletedAt).not.toBeNull();
    const rows: any[] = db.raw.prepare('SELECT user_id, id FROM backup_builds ORDER BY user_id').all();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.user_id))).toEqual(new Set([alice.userId, bob.userId]));
  });
});

// ---------------------------------------------------------------------------
// DELETE / tombstones
// ---------------------------------------------------------------------------

describe('DELETE /v1/me/builds/:id (tombstones)', () => {
  it('tombstones with version+1, clears the payload, frees quota, is idempotent and guards baseVersion', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const id = 'build_0001';
    const build = makeBuild('one');
    const created = await putBuild(env, token, id, { title: 'Delete Me', build, meta: { keep: false } });
    expect(created.status).toBe(201);
    expect((await getMeData(env, token)).json.usage).toMatchObject({
      buildsCount: 1,
      bytesUsed: buildBytes(build) + buildBytes({ keep: false }),
      tombstonedCount: 0,
      totalBuilds: 1,
    });

    // Wrong baseVersion -> 409 with active server copy; build stays active.
    const stale = await deleteBuild(env, token, id, { baseVersion: 5 });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe('version_conflict');
    expect(stale.json.server).toMatchObject({ id, version: 1, deletedAt: null });
    expect((await getBuild(env, token, id)).json.item.deletedAt).toBeNull();

    // Matching baseVersion -> tombstone: version 2, payload cleared.
    const deleted = await deleteBuild(env, token, id, { baseVersion: 1 });
    expect(deleted.status).toBe(200);
    expect(deleted.json.ok).toBe(true);
    expect(deleted.json.alreadyDeleted).toBe(false);
    expect(deleted.json.item).toMatchObject({
      id,
      title: 'Delete Me',
      build: null,
      meta: null,
      version: 2,
      createdAt: created.json.item.createdAt,
      deletedAt: deleted.json.item.updatedAt,
    });
    expect(deleted.json.item.deletedAt).not.toBeNull();

    // Active quota is freed immediately; payload is retained in the 30-day trash.
    const me = await getMeData(env, token);
    expect(me.json.usage).toMatchObject({
      buildsCount: 0,
      bytesUsed: 0,
      tombstonedCount: 1,
      totalBuilds: 1,
      trashCount: 1,
    });
    const row: any = db.raw
      .prepare(
        'SELECT build_json, meta_json, build_bytes, meta_bytes, deleted_at, trash_expires_at, version FROM backup_builds WHERE id = ?',
      )
      .get(id);
    expect(row.build_json).not.toBe('null');
    expect(row.deleted_at).not.toBeNull();
    expect(row.trash_expires_at).not.toBeNull();
    expect(Number(row.version)).toBe(2);

    // GET single and list both return the tombstone.
    const fetched = await getBuild(env, token, id);
    expect(fetched.status).toBe(200);
    expect(fetched.json.item).toEqual(deleted.json.item);
    const list = await listBuilds(env, token);
    expect(list.json.items).toEqual([deleted.json.item]);

    // Idempotent repeat delete (no body, and with stale baseVersion retry).
    const again = await deleteBuild(env, token, id);
    expect(again.status).toBe(200);
    expect(again.json.alreadyDeleted).toBe(true);
    expect(again.json.item).toEqual(deleted.json.item);
    const retryStale = await deleteBuild(env, token, id, { baseVersion: 1 });
    expect(retryStale.status).toBe(200);
    expect(retryStale.json.alreadyDeleted).toBe(true);
    expect(retryStale.json.item.version).toBe(2);

    // Tombstoned ids cannot be silently resurrected by PUT.
    const putWithBase = await putBuild(env, token, id, { title: 'Revive', build, baseVersion: 2 });
    expect(putWithBase.status).toBe(409);
    expect(putWithBase.json.error).toBe('version_conflict');
    expect(putWithBase.json.server).toEqual(deleted.json.item);
    const putWithoutBase = await putBuild(env, token, id, { title: 'Revive', build });
    expect(putWithoutBase.status).toBe(409);
    expect(putWithoutBase.json.error).toBe('version_conflict');
    expect(putWithoutBase.json.server).toEqual(deleted.json.item);

    // Unknown id -> 404; bad baseVersion -> 400; malformed JSON -> 400.
    expect((await deleteBuild(env, token, 'build_missing_1')).status).toBe(404);
    const badVersion = await deleteBuild(env, token, id, { baseVersion: 0 });
    expect(badVersion.status).toBe(400);
    expect(badVersion.json.error).toBe('invalid_request');
    const badJson = await deleteBuild(env, token, id, '{not json');
    expect(badJson.status).toBe(400);
    expect(badJson.json.error).toBe('invalid_json');
  });

  it('accepts baseVersion via JSON body or ?baseVersion= query and rejects a stale active-build delete', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const id = 'build_0002';
    expect((await putBuild(env, token, id, makePutBody())).status).toBe(201);

    const conflict = await deleteBuild(env, token, id, undefined, '?baseVersion=9');
    expect(conflict.status).toBe(409);
    expect(conflict.json.error).toBe('version_conflict');

    const ok = await deleteBuild(env, token, id, undefined, '?baseVersion=1');
    expect(ok.status).toBe(200);
    expect(ok.json.alreadyDeleted).toBe(false);
    expect(ok.json.item.version).toBe(2);

    // Already tombstoned ids stay idempotent (no re-validation of baseVersion);
    // a malformed query on an active build returns 400.
    const id2 = 'build_0003';
    expect((await putBuild(env, token, id2, makePutBody())).status).toBe(201);
    const invalidQuery = await deleteBuild(env, token, id2, undefined, '?baseVersion=abc');
    expect(invalidQuery.status).toBe(400);
    expect(invalidQuery.json.error).toBe('invalid_request');
  });
});

// ---------------------------------------------------------------------------
// List / since / pagination
// ---------------------------------------------------------------------------

describe('GET /v1/me/builds?since=', () => {
  it('returns items with latestUpdatedAt, propagates updates and tombstones via ISO/ms since cursors', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    expect((await putBuild(env, token, 'build_0001', { title: 'One', build: makeBuild('one') })).status).toBe(201);
    expect((await putBuild(env, token, 'build_0002', { title: 'Two', build: makeBuild('two') })).status).toBe(201);

    const initial = await listBuilds(env, token);
    expect(initial.status).toBe(200);
    expect(initial.res.headers.get('Cache-Control')).toBe('no-store');
    expect(initial.json.ok).toBe(true);
    expect(initial.json.items.map((i: any) => i.id)).toEqual(['build_0001', 'build_0002']);
    expect(initial.json.items[0]).toMatchObject({ id: 'build_0001', title: 'One', build: makeBuild('one'), meta: {}, version: 1, deletedAt: null });
    expect(initial.json.hasMore).toBe(false);
    expect(initial.json.nextSince).toBeNull();
    const cursor = initial.json.latestUpdatedAt as string;
    expect(cursor).toBe(initial.json.items[1].updatedAt);

    // Change one build and tombstone the other after the cursor.
    expect((await putBuild(env, token, 'build_0001', { title: 'One v2', build: makeBuild('one2'), baseVersion: 1 })).status).toBe(200);
    expect((await deleteBuild(env, token, 'build_0002', { baseVersion: 1 })).status).toBe(200);

    const delta = await listBuilds(env, token, `?since=${encodeURIComponent(cursor)}`);
    expect(delta.status).toBe(200);
    const byId = new Map<string, any>(delta.json.items.map((item: any) => [item.id, item]));
    expect(byId.get('build_0001')).toMatchObject({ id: 'build_0001', title: 'One v2', version: 2, deletedAt: null });
    expect(byId.get('build_0002')).toMatchObject({ id: 'build_0002', title: 'Two', version: 2, build: null, meta: null });
    expect(byId.get('build_0002').deletedAt).not.toBeNull();
    expect(delta.json.latestUpdatedAt >= cursor).toBe(true);
    expect(delta.json.hasMore).toBe(false);

    // Millisecond cursor produces the same delta.
    const deltaMs = await listBuilds(env, token, `?since=${Date.parse(cursor)}`);
    expect(deltaMs.status).toBe(200);
    expect(new Set(deltaMs.json.items.map((i: any) => i.id))).toEqual(new Set(['build_0001', 'build_0002']));

    // Future cursor returns nothing and keeps the cursor monotonic.
    const future = '2999-01-01T00:00:00.000Z';
    const none = await listBuilds(env, token, `?since=${encodeURIComponent(future)}`);
    expect(none.status).toBe(200);
    expect(none.json.items).toEqual([]);
    expect(none.json.hasMore).toBe(false);
    expect(none.json.latestUpdatedAt).toBe(future);

    // Invalid cursors -> 400 invalid_since.
    for (const bad of ['not-a-date', '2026-13-99', '-5', 'yesterday']) {
      const res = await listBuilds(env, token, `?since=${encodeURIComponent(bad)}`);
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('invalid_since');
    }

    // Empty since param behaves like no cursor.
    const empty = await listBuilds(env, token, '?since=');
    expect(empty.status).toBe(200);
    expect(empty.json.items).toHaveLength(2);
  });

  it('caps pages at 200 items, sets hasMore/nextSince and paginates with the inclusive since cursor', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'pagination');
    const insert = db.raw.prepare(
      `INSERT INTO backup_builds (user_id, id, title, build_json, meta_json, version, build_bytes, meta_bytes, created_at, updated_at, deleted_at, trash_expires_at)
       VALUES (?, ?, ?, ?, '{}', 1, ?, 2, ?, ?, NULL, NULL)`,
    );
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    for (let i = 0; i < 205; i += 1) {
      const ts = new Date(base + i * 1000).toISOString();
      const buildJson = JSON.stringify({ n: i });
      insert.run(userId, makeId(i), `Build ${i}`, buildJson, buildJson.length, ts, ts);
    }

    const page1 = await listBuilds(env, token);
    expect(page1.status).toBe(200);
    expect(page1.json.items).toHaveLength(200);
    expect(page1.json.hasMore).toBe(true);
    expect(page1.json.nextSince).toBe(page1.json.items[199].updatedAt);
    expect(page1.json.latestUpdatedAt).toBe(new Date(base + 204 * 1000).toISOString());

    const page2 = await listBuilds(env, token, `?since=${encodeURIComponent(page1.json.nextSince)}`);
    expect(page2.status).toBe(200);
    expect(page2.json.hasMore).toBe(false);
    expect(page2.json.nextSince).toBeNull();
    // Inclusive boundary: item 199 is re-delivered alongside 200..204.
    expect(page2.json.items.map((i: any) => i.id)).toEqual([makeId(199), makeId(200), makeId(201), makeId(202), makeId(203), makeId(204)]);
    const union = new Set([...page1.json.items, ...page2.json.items].map((i: any) => i.id));
    expect(union.size).toBe(205);
  });
});

// ---------------------------------------------------------------------------
// Quotas
// ---------------------------------------------------------------------------

describe('cloud build quotas', () => {
  it('enforces the 150 active build limit (409 build_quota_exceeded) and frees it on delete', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    for (let i = 0; i < MAX_ACTIVE_BUILDS; i += 1) {
      const res = await putBuild(env, token, makeId(i), { title: `Build ${i}`, build: { n: i } });
      expect(res.status).toBe(201);
    }
    const over = await putBuild(env, token, makeId(MAX_ACTIVE_BUILDS), { title: 'One too many', build: { n: 50 } });
    expect(over.status).toBe(409);
    expect(over.json.error).toBe('build_quota_exceeded');
    expect(over.json.limits).toEqual({ maxActiveBuilds: MAX_ACTIVE_BUILDS, maxActiveBytes: MAX_ACTIVE_BYTES });
    expect(over.json.usage.buildsCount).toBe(MAX_ACTIVE_BUILDS);
    expect((await getBuild(env, token, makeId(MAX_ACTIVE_BUILDS))).status).toBe(404);
    expect((await getMeData(env, token)).json.usage.buildsCount).toBe(MAX_ACTIVE_BUILDS);

    // Delete one -> quota freed; new build succeeds; updating an existing build
    // does not consume another slot.
    expect((await deleteBuild(env, token, makeId(0))).status).toBe(200);
    expect((await putBuild(env, token, makeId(MAX_ACTIVE_BUILDS), { title: 'Now fits', build: { n: 50 } })).status).toBe(201);
    const update = await putBuild(env, token, makeId(1), { title: 'Updated', build: { n: 101 }, baseVersion: 1 });
    expect(update.status).toBe(200);
    expect((await getMeData(env, token)).json.usage).toMatchObject({
      buildsCount: MAX_ACTIVE_BUILDS,
      tombstonedCount: 1,
      totalBuilds: MAX_ACTIVE_BUILDS + 1,
    });
  });

  it('enforces the 4 MiB active byte limit on create and update (413 storage_quota_exceeded) and frees it on delete', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const alice = await seedUser(db, 'alice');
    const big = () => sizedBuild(MAX_BUILD);
    // 15 × 262144 + 1 × 262112 builds + 16 × 2-byte meta = 4194304 bytes exactly.
    for (let i = 0; i < 15; i += 1) {
      const res = await putBuild(env, alice.token, makeId(i), { title: `Big ${i}`, build: big() });
      expect(res.status).toBe(201);
    }
    const exactLast = await putBuild(env, alice.token, makeId(15), {
      title: 'Big 15',
      build: sizedBuild(MAX_BUILD - 32),
    });
    expect(exactLast.status).toBe(201);
    const me = await getMeData(env, alice.token);
    expect(me.json.usage.bytesUsed).toBe(MAX_ACTIVE_BYTES);

    const over = await putBuild(env, alice.token, makeId(16), { title: 'Small overflow', build: { n: 1 } });
    expect(over.status).toBe(413);
    expect(over.json.error).toBe('storage_quota_exceeded');
    expect(over.json.limits).toEqual({ maxActiveBuilds: MAX_ACTIVE_BUILDS, maxActiveBytes: MAX_ACTIVE_BYTES });
    expect((await getBuild(env, alice.token, makeId(16))).status).toBe(404);

    // Delete one big build -> small build fits again.
    expect((await deleteBuild(env, alice.token, makeId(0))).status).toBe(200);
    expect((await putBuild(env, alice.token, makeId(16), { title: 'Now fits', build: { n: 1 } })).status).toBe(201);

    // Update quota path: 15 big + 100-byte small + 1000-byte medium.
    const bob = await seedUser(db, 'bob');
    for (let i = 0; i < 15; i += 1) {
      expect((await putBuild(env, bob.token, makeId(i), { title: `Big ${i}`, build: big() })).status).toBe(201);
    }
    expect((await putBuild(env, bob.token, 'small_0001', { title: 'Small', build: sizedBuild(100) })).status).toBe(201);
    expect((await putBuild(env, bob.token, 'medium_001', { title: 'Medium', build: sizedBuild(1000) })).status).toBe(201);

    const updateOver = await putBuild(env, bob.token, 'small_0001', {
      title: 'Small -> big',
      build: big(),
      baseVersion: 1,
    });
    expect(updateOver.status).toBe(413);
    expect(updateOver.json.error).toBe('storage_quota_exceeded');
    expect((await getBuild(env, bob.token, 'small_0001')).json.item.version).toBe(1);

    // Delete a big build -> the update now fits.
    expect((await deleteBuild(env, bob.token, makeId(0))).status).toBe(200);
    const updateOk = await putBuild(env, bob.token, 'small_0001', {
      title: 'Small -> big',
      build: big(),
      baseVersion: 1,
    });
    expect(updateOk.status).toBe(200);
    expect(updateOk.json.item.version).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

describe('POST /v1/me/builds/import', () => {
  it('bulk-creates builds, is idempotent for existing ids, reports skipped/conflict details and never overwrites', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const items = [
      { id: 'import_0001', title: 'Import One', build: makeBuild('i1') },
      { id: 'import_0002', title: 'Import Two', build: makeBuild('i2'), meta: { tags: ['a'] } },
    ];
    const first = await importBuilds(env, token, { builds: items });
    expect(first.status).toBe(200);
    expect(first.res.headers.get('Cache-Control')).toBe('no-store');
    expect(first.json.ok).toBe(true);
    expect(first.json.created).toHaveLength(2);
    expect(first.json.skipped).toEqual([]);
    expect(first.json.counts).toEqual({ received: 2, created: 2, skipped: 0 });
    expect(first.json.created[0]).toMatchObject({ id: 'import_0001', title: 'Import One', build: makeBuild('i1'), meta: {}, version: 1, deletedAt: null });
    expect(first.json.created[1]).toMatchObject({ id: 'import_0002', meta: { tags: ['a'] }, version: 1 });

    // Re-import existing ids + one new id: existing skipped with server copies.
    const second = await importBuilds(env, token, {
      builds: [
        { id: 'import_0001', title: 'Different title', build: makeBuild('changed') },
        { id: 'import_0002', title: 'Import Two', build: makeBuild('i2') },
        { id: 'import_0003', title: 'Import Three', build: makeBuild('i3') },
      ],
    });
    expect(second.status).toBe(200);
    expect(second.json.created.map((i: any) => i.id)).toEqual(['import_0003']);
    expect(second.json.counts).toEqual({ received: 3, created: 1, skipped: 2 });
    expect(second.json.skipped).toHaveLength(2);
    expect(second.json.skipped[0]).toMatchObject({
      id: 'import_0001',
      reason: 'exists',
      server: { id: 'import_0001', title: 'Import One', version: 1 },
    });
    expect(second.json.skipped[1]).toMatchObject({ id: 'import_0002', reason: 'exists' });

    // Updated server copy is reported in conflict details and not overwritten.
    expect((await putBuild(env, token, 'import_0001', { title: 'Server v2', build: makeBuild('v2'), baseVersion: 1 })).status).toBe(200);
    const third = await importBuilds(env, token, { builds: [{ id: 'import_0001', title: 'Local stale', build: makeBuild('stale') }] });
    expect(third.status).toBe(200);
    expect(third.json.created).toEqual([]);
    expect(third.json.skipped[0]).toMatchObject({
      id: 'import_0001',
      reason: 'exists',
      server: { id: 'import_0001', title: 'Server v2', version: 2 },
    });

    // Tombstoned id is skipped as deleted and is not resurrected.
    expect((await deleteBuild(env, token, 'import_0002', { baseVersion: 1 })).status).toBe(200);
    const fourth = await importBuilds(env, token, { builds: [{ id: 'import_0002', title: 'Resurrect', build: makeBuild('i2') }] });
    expect(fourth.status).toBe(200);
    expect(fourth.json.created).toEqual([]);
    expect(fourth.json.skipped[0]).toMatchObject({ id: 'import_0002', reason: 'deleted' });
    expect(fourth.json.skipped[0].server.deletedAt).not.toBeNull();
    expect(fourth.json.skipped[0].server.build).toBeNull();
    expect((await getBuild(env, token, 'import_0002')).json.item.deletedAt).not.toBeNull();

    // Duplicate ids within one request: first wins, later ones skipped.
    const dup = await importBuilds(env, token, {
      builds: [
        { id: 'import_0004', title: 'First copy', build: makeBuild('first') },
        { id: 'import_0004', title: 'Second copy', build: makeBuild('second') },
      ],
    });
    expect(dup.status).toBe(200);
    expect(dup.json.created).toHaveLength(1);
    expect(dup.json.created[0]).toMatchObject({ id: 'import_0004', title: 'First copy', version: 1 });
    expect(dup.json.skipped).toHaveLength(1);
    expect(dup.json.skipped[0]).toMatchObject({
      id: 'import_0004',
      reason: 'duplicate_id',
      server: { id: 'import_0004', title: 'First copy', version: 1 },
    });
    expect(dup.json.counts).toEqual({ received: 2, created: 1, skipped: 1 });
    expect((await getBuild(env, token, 'import_0004')).json.item.title).toBe('First copy');
  });

  it('validates every item (same rules as PUT) and rejects the whole import, including size/total caps', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');

    const malformed = await importBuilds(env, token, '{not json');
    expect(malformed.status).toBe(400);
    expect(malformed.json.error).toBe('invalid_json');

    for (const badBody of [{}, { builds: [] }, { builds: 'nope' }, { builds: Array.from({ length: 51 }, (_, i) => ({ id: `import_${String(i).padStart(4, '0')}`, title: 'x', build: {} })) }]) {
      const res = await importBuilds(env, token, badBody);
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('invalid_import');
    }

    const invalid = await importBuilds(env, token, {
      builds: [
        { id: 'valid_0001', title: 'Valid', build: makeBuild('ok') },
        { id: 'short', title: 'Bad id', build: makeBuild('badid') },
        { id: 'valid_0002', title: 42, build: 'not-an-object', meta: ['nope'] },
      ],
    });
    expect(invalid.status).toBe(400);
    expect(invalid.json.error).toBe('invalid_import');
    expect(invalid.json.itemErrors).toHaveLength(2);
    expect(invalid.json.itemErrors[0]).toMatchObject({ index: 1, id: 'short', error: 'invalid_build' });
    expect(invalid.json.itemErrors[0].fieldErrors.id).toBeTruthy();
    expect(invalid.json.itemErrors[1]).toMatchObject({ index: 2, id: 'valid_0002' });
    expect(invalid.json.itemErrors[1].fieldErrors.title).toBeTruthy();
    expect(invalid.json.itemErrors[1].fieldErrors.build).toBeTruthy();
    expect(invalid.json.itemErrors[1].fieldErrors.meta).toBeTruthy();
    // Atomic validation: the valid item was not inserted either.
    expect((await getBuild(env, token, 'valid_0001')).status).toBe(404);

    // Oversized individual build/meta -> 413 invalid_import with itemErrors.
    const tooBig = await importBuilds(env, token, {
      builds: [{ id: 'valid_0003', title: 'Too big', build: sizedBuild(MAX_BUILD + 1) }],
    });
    expect(tooBig.status).toBe(413);
    expect(tooBig.json.error).toBe('invalid_import');
    expect(tooBig.json.itemErrors[0]).toMatchObject({ index: 0, id: 'valid_0003', error: 'build_too_large' });
    const tooMuchMeta = await importBuilds(env, token, {
      builds: [{ id: 'valid_0004', title: 'Meta too big', build: makeBuild('x'), meta: sizedMeta(MAX_META + 1) }],
    });
    expect(tooMuchMeta.status).toBe(413);
    expect(tooMuchMeta.json.itemErrors[0]).toMatchObject({ index: 0, id: 'valid_0004', error: 'meta_too_large' });

    // Total active bytes > 4 MiB -> 413 storage_quota_exceeded (17 × 262144 + metas).
    const manyBig = Array.from({ length: 17 }, (_, i) => ({
      id: makeId(i),
      title: `Big ${i}`,
      build: sizedBuild(MAX_BUILD),
    }));
    const totalOver = await importBuilds(env, token, { builds: manyBig });
    expect(totalOver.status).toBe(413);
    expect(totalOver.json.error).toBe('storage_quota_exceeded');
    expect((await listBuilds(env, token)).json.items).toEqual([]);

    // Exactly 4 MiB active (15 max builds + one 32-byte-shorter build + metas) fits.
    const exactItems = manyBig.slice(0, 16).map((item, i) =>
      i === 15 ? { ...item, build: sizedBuild(MAX_BUILD - 32) } : item,
    );
    const exact = await importBuilds(env, token, { builds: exactItems });
    expect(exact.status).toBe(200);
    expect(exact.json.created).toHaveLength(16);
    expect((await getMeData(env, token)).json.usage.bytesUsed).toBe(MAX_ACTIVE_BYTES);
  });

  it('pre-checks active quotas: rejects an import that would exceed 150 active builds without inserting any item', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const makeBatch = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: makeId(start + i),
        title: `Build ${start + i}`,
        build: { n: start + i },
      }));
    // Imports cap at 50 items each; prefill 150 - 1 = 149 builds in 3 batches.
    expect((await importBuilds(env, token, { builds: makeBatch(0, 50) })).json.created).toHaveLength(50);
    expect((await importBuilds(env, token, { builds: makeBatch(50, 50) })).json.created).toHaveLength(50);
    expect((await importBuilds(env, token, { builds: makeBatch(100, 49) })).json.created).toHaveLength(49);
    expect((await getMeData(env, token)).json.usage.buildsCount).toBe(149);

    const over = await importBuilds(env, token, {
      builds: [
        { id: 'extra_0001', title: 'Extra 1', build: { n: 1 } },
        { id: 'extra_0002', title: 'Extra 2', build: { n: 2 } },
      ],
    });
    expect(over.status).toBe(409);
    expect(over.json.error).toBe('build_quota_exceeded');
    expect(over.json.usage.buildsCount).toBe(149);
    expect((await getBuild(env, token, 'extra_0001')).status).toBe(404);
    expect((await getMeData(env, token)).json.usage.buildsCount).toBe(149);

    const fits = await importBuilds(env, token, {
      builds: [{ id: 'extra_0003', title: 'Extra 3', build: { n: 3 } }],
    });
    expect(fits.status).toBe(200);
    expect(fits.json.created).toHaveLength(1);
    expect((await getMeData(env, token)).json.usage.buildsCount).toBe(MAX_ACTIVE_BUILDS);
  });
});

// ---------------------------------------------------------------------------
// Integration + routing/CORS
// ---------------------------------------------------------------------------

describe('cloud builds integration + routing', () => {
  it('works end-to-end with a bearer token from POST /v1/auth/register', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    installTurnstileMock();
    const regRes = await handleRequest(
      req('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10' },
        body: JSON.stringify({
          username: 'CloudUser',
          password: 'correct horse battery',
          displayName: 'Cloud User',
          turnstileToken: 'valid-token',
        }),
      }),
      env,
    );
    expect(regRes.status).toBe(201);
    const reg: any = await regRes.json();
    const token = reg.token as string;

    const build = makeBuild('cloud', { name: 'Cloud Build' });
    const created = await putBuild(env, token, 'build_cloud_01', { title: 'Cloud Build', build });
    expect(created.status).toBe(201);
    expect((await getMeData(env, token)).json).toMatchObject({
      ok: true,
      user: reg.user,
      usage: {
        buildsCount: 1,
        bytesUsed: buildBytes(build) + buildBytes({}),
        tombstonedCount: 0,
        totalBuilds: 1,
      },
    });

    // Second session from login sees the same cloud build.
    const install = installTurnstileMock();
    const loginRes = await handleRequest(
      req('/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.11' },
        body: JSON.stringify({ username: 'clouduser', password: 'correct horse battery', turnstileToken: 'valid-token' }),
      }),
      env,
    );
    expect(loginRes.status).toBe(200);
    expect(install).not.toHaveBeenCalled();
    const loginJson: any = await loginRes.json();
    const list = await listBuilds(env, loginJson.token);
    expect(list.status).toBe(200);
    expect(list.json.items).toHaveLength(1);
    expect(list.json.items[0]).toMatchObject({ id: 'build_cloud_01', title: 'Cloud Build', build, version: 1 });

    // Logout revokes that session for build endpoints too.
    const out = await handleRequest(req('/v1/auth/logout', { method: 'POST', headers: auth(loginJson.token) }), env);
    expect(out.status).toBe(200);
    const afterLogout = await listBuilds(env, loginJson.token);
    expect(afterLogout.status).toBe(401);
    expect(afterLogout.json.error).toBe('invalid_session');
  });

  it('returns precise 405/400 method and CORS responses for build routes', async () => {
    const db = makeD1();
    const env = makeEnv(db, { ALLOWED_ORIGIN: 'https://irulansb.github.io' });
    const { token } = await seedUser(db, 'alice');

    const postMe = await handleRequest(req('/v1/me', { method: 'POST', headers: auth(token) }), env);
    expect(postMe.status).toBe(405);
    expect(postMe.headers.get('Allow')).toBe('GET, OPTIONS');

    const postList = await handleRequest(req('/v1/me/builds', { method: 'POST', headers: auth(token) }), env);
    expect(postList.status).toBe(405);
    expect(postList.headers.get('Allow')).toBe('GET, OPTIONS');

    const getImport = await handleRequest(req('/v1/me/builds/import', { headers: auth(token) }), env);
    expect(getImport.status).toBe(405);
    expect(getImport.headers.get('Allow')).toBe('POST, OPTIONS');

    const patch = await handleRequest(
      req('/v1/me/builds/build_0001', { method: 'PATCH', headers: { ...auth(token), 'Content-Type': 'application/json' }, body: '{}' }),
      env,
    );
    expect(patch.status).toBe(405);
    expect(patch.headers.get('Allow')).toBe('GET, PUT, DELETE, OPTIONS');

    const preflight = await handleRequest(
      req('/v1/me/builds/build_0001', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://irulansb.github.io',
          'Access-Control-Request-Method': 'PUT',
          'Access-Control-Request-Headers': 'authorization,content-type',
        },
      }),
      env,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('https://irulansb.github.io');
    expect(preflight.headers.get('Vary')).toBe('Origin');
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain('PUT');
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain('DELETE');

    const put = await putBuild(env, token, 'build_0001', makePutBody(), { Origin: 'https://irulansb.github.io' });
    expect(put.status).toBe(201);
    expect(put.res.headers.get('Access-Control-Allow-Origin')).toBe('https://irulansb.github.io');
    expect(put.res.headers.get('Vary')).toBe('Origin');
    expect(put.res.headers.get('Cache-Control')).toBe('no-store');
    expect(put.res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
});

// ---------------------------------------------------------------------------
// Legacy endpoint budget optimization (dedupe / coalesce / refunds)
// ---------------------------------------------------------------------------

describe('legacy cloud build budget optimization', () => {
  it('charges 0 for identical no-op PUT, 2 for coalesced update, and refunds conflicts', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'alice');
    // Reset the seedUser pre-credit so refund clamping is not involved.
    db.raw
      .prepare('UPDATE backup_accounts SET daily_credits = 0, daily_sync_calls = 0 WHERE user_id = ?')
      .run(userId);
    const credits = () =>
      Number(
        (db.raw.prepare('SELECT daily_credits FROM backup_accounts WHERE user_id = ?').get(userId) as any)
          .daily_credits,
      );
    const globalCredits = () =>
      Number(
        (db.raw.prepare('SELECT daily_write_credits FROM backup_meta WHERE id = 1').get() as any)
          .daily_write_credits,
      );
    const baseCredits = credits();
    const baseGlobal = globalCredits();
    const body = { title: 'Optimized', build: makeBuild('opt'), meta: { a: 1, b: 2 } };
    const created = await putBuild(env, token, 'opt_build_1', body);
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ ok: true, created: true, item: { version: 1 } });
    expect(credits() - baseCredits).toBe(8);
    expect(globalCredits() - baseGlobal).toBe(8);

    // Identical canonical content (reordered keys): 0 credits, 0 writes, same version.
    const noop = await putBuild(env, token, 'opt_build_1', {
      title: 'Optimized',
      build: makeBuild('opt'),
      meta: { b: 2, a: 1 },
      baseVersion: 1,
    });
    expect(noop.status).toBe(200);
    expect(noop.json).toMatchObject({
      ok: true,
      created: false,
      unchanged: true,
      item: { id: 'opt_build_1', version: 1 },
    });
    expect(credits() - baseCredits).toBe(8);
    expect(globalCredits() - baseGlobal).toBe(8);
    const vres = await handleRequest(
      req('/v1/me/builds/opt_build_1/versions', { headers: auth(token) }),
      env,
    );
    expect((await vres.json()).items.map((i: any) => i.version)).toEqual([1]);

    // Coalesced update inside 15 minutes: +2 account, +8 global (full weight).
    const coalesced = await putBuild(env, token, 'opt_build_1', {
      title: 'Optimized',
      build: makeBuild('opt2'),
      meta: { a: 1, b: 2 },
      baseVersion: 1,
    });
    expect(coalesced.status).toBe(200);
    expect(coalesced.json).toMatchObject({
      ok: true,
      created: false,
      coalesced: true,
      item: { id: 'opt_build_1', version: 2 },
    });
    expect(credits() - baseCredits).toBe(10);
    expect(globalCredits() - baseGlobal).toBe(16);

    // Stale baseVersion conflicts and delete conflicts write nothing -> refunded.
    const conflict = await putBuild(env, token, 'opt_build_1', {
      title: 'Optimized',
      build: makeBuild('opt3'),
      baseVersion: 1,
    });
    expect(conflict.status).toBe(409);
    expect(credits() - baseCredits).toBe(10);
    expect(globalCredits() - baseGlobal).toBe(16);
    const staleDelete = await deleteBuild(env, token, 'opt_build_1', { baseVersion: 1 });
    expect(staleDelete.status).toBe(409);
    expect(credits() - baseCredits).toBe(10);
    expect(globalCredits() - baseGlobal).toBe(16);

    // Successful legacy delete still costs 4 credits / 4 global.
    const deleted = await deleteBuild(env, token, 'opt_build_1', { baseVersion: 2 });
    expect(deleted.status).toBe(200);
    expect(deleted.json).toMatchObject({ ok: true, alreadyDeleted: false, item: { version: 3 } });
    expect(credits() - baseCredits).toBe(14);
    expect(globalCredits() - baseGlobal).toBe(20);
  });
});
