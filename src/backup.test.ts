import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-ignore - Node builtin has no bundled types in this minimal tsconfig.
import fs from 'node:fs';
import { handleRequest, runScheduledWarmup } from './index';
import { SqliteD1 } from './test_d1';
import { backupContentHash, backupStoredContentHash, runBackupCleanup } from './backup';
import { BACKUP_LIMITS, BUILD_LIMITS, PBKDF2_ITERATIONS } from './accounts';
import { sha256Hex } from './atlas';
import type { D1DatabaseLike, Env } from './core';

const MIGRATION_SQL =
  (fs.readFileSync('migrations/0001_init.sql', 'utf8') as string) +
  '\n' +
  (fs.readFileSync('migrations/0002_accounts.sql', 'utf8') as string) +
  '\n' +
  (fs.readFileSync('migrations_backup/0001_cloud_backup.sql', 'utf8') as string) +
  '\n' +
  (fs.readFileSync('migrations_backup/0002_backup_dedupe.sql', 'utf8') as string);

const MAX_BUILD = BACKUP_LIMITS.maxBuildBytes;
const MAX_META = BACKUP_LIMITS.maxMetaBytes;
const MAX_ACTIVE_BYTES = BACKUP_LIMITS.maxActiveBytes;
const MAX_ACTIVE_BUILDS = BACKUP_LIMITS.maxActiveBuilds;
const MAX_HISTORY_BYTES = BACKUP_LIMITS.maxHistoryBytes;
const MAX_TRASH_BYTES = BACKUP_LIMITS.maxTrashBytes;
const MAX_TOTAL_BYTES = BACKUP_LIMITS.maxTotalBytes;

function makeD1(): SqliteD1 {
  return new SqliteD1(MIGRATION_SQL);
}

function makeEnv(db: SqliteD1 | D1DatabaseLike, extra: Partial<Env> = {}): Env {
  return {
    ATLAS_DB: db as D1DatabaseLike,
    BACKUP_DB: db as D1DatabaseLike,
    ALLOWED_ORIGIN: '*',
    ...extra,
  };
}

function req(path: string, init?: RequestInit): Request {
  return new Request(`https://iru-api.example${path}`, init);
}

function auth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

async function seedUser(db: SqliteD1, username: string): Promise<{ userId: string; token: string }> {
  const userId = `usr_${(await sha256Hex(`backup-user:${username}`)).slice(0, 24)}`;
  const token = `backuptoken_${(await sha256Hex(`backup-token:${username}`)).slice(0, 40)}`;
  const tokenHash = await sha256Hex(token);
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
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
  return { userId, token };
}

function sizedBuild(bytes: number): Record<string, unknown> {
  const overhead = JSON.stringify({ data: '' }).length;
  return { data: 'x'.repeat(bytes - overhead) };
}

function sizedMeta(bytes: number): Record<string, unknown> {
  const overhead = JSON.stringify({ note: '' }).length;
  return { note: 'y'.repeat(bytes - overhead) };
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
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

function makePayload(buildId: string, tag = 'one', extra: Record<string, unknown> = {}) {
  return {
    clientMutationId: `mut_${buildId}_${tag}`,
    op: 'put',
    buildId,
    title: `Build ${tag}`,
    build: makeBuild(tag),
    ...extra,
  };
}

async function api(
  env: Env,
  token: string | null,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; res: Response }> {
  const res = await handleRequest(
    req(path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? auth(token) : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    }),
    env,
  );
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json, res };
}

async function sync(env: Env, token: string | null, body: unknown) {
  return api(env, token, 'POST', '/v1/me/backup/sync', body);
}

function putBody(build: unknown, extra: Record<string, unknown> = {}) {
  return { title: 'Legacy Build', build, ...extra };
}

function seedActiveRow(
  db: SqliteD1,
  userId: string,
  id: string,
  opts: { buildBytes?: number; metaBytes?: number; version?: number; title?: string } = {},
) {
  const now = new Date().toISOString();
  const buildBytes = opts.buildBytes ?? 2;
  const metaBytes = opts.metaBytes ?? 2;
  db.raw
    .prepare(
      `INSERT INTO backup_builds (
         user_id, id, title, build_json, meta_json, version, build_bytes, meta_bytes,
         created_at, updated_at, deleted_at, trash_expires_at
       ) VALUES (?, ?, ?, '{}', '{}', ?, ?, ?, ?, ?, NULL, NULL)`,
    )
    .run(userId, id, opts.title ?? id, opts.version ?? 1, buildBytes, metaBytes, now, now);
}

function seedTrashRow(
  db: SqliteD1,
  userId: string,
  id: string,
  opts: { bytes?: number; deletedAt?: string; expiresAt?: string } = {},
) {
  const now = new Date().toISOString();
  const deletedAt = opts.deletedAt ?? now;
  const expiresAt = opts.expiresAt ?? new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  const bytes = opts.bytes ?? 100;
  db.raw
    .prepare(
      `INSERT INTO backup_builds (
         user_id, id, title, build_json, meta_json, version, build_bytes, meta_bytes,
         created_at, updated_at, deleted_at, trash_expires_at
       ) VALUES (?, ?, ?, '{"trashed":true}', '{}', 2, ?, 0, ?, ?, ?, ?)`,
    )
    .run(userId, id, id, bytes, now, deletedAt, deletedAt, expiresAt);
}

function seedTombstone(
  db: SqliteD1,
  userId: string,
  id: string,
  updatedAt = new Date().toISOString(),
) {
  db.raw
    .prepare(
      `INSERT INTO backup_builds (
         user_id, id, title, build_json, meta_json, version, build_bytes, meta_bytes,
         created_at, updated_at, deleted_at, trash_expires_at
       ) VALUES (?, ?, ?, 'null', 'null', 2, 0, 0, ?, ?, ?, NULL)`,
    )
    .run(userId, id, id, updatedAt, updatedAt, updatedAt);
}

function seedVersion(
  db: SqliteD1,
  userId: string,
  buildId: string,
  version: number,
  bytes: number,
  updatedAt = new Date().toISOString(),
) {
  db.raw
    .prepare(
      `INSERT INTO backup_versions (
         user_id, build_id, version, title, build_json, meta_json, build_bytes, meta_bytes,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, '{}', '{}', ?, 0, ?, ?)`,
    )
    .run(userId, buildId, version, `v${version}`, bytes, updatedAt, updatedAt);
}

function setNow(iso: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

function recordingDb(db: SqliteD1): { d1: D1DatabaseLike; runs: string[] } {
  const runs: string[] = [];
  const make = (base: any, query: string): any => ({
    bind: (...vals: unknown[]) => make(base.bind(...vals), query),
    first: (columnName?: string) => base.first(columnName),
    all: () => base.all(),
    run: async () => {
      runs.push(query.replace(/\s+/g, ' ').trim());
      return base.run();
    },
  });
  const d1 = {
    prepare(query: string) {
      return make((db as any).prepare(query), query);
    },
    batch(statements: unknown[]) {
      return (db as any).batch(statements);
    },
    exec(query: string) {
      return (db as any).exec(query);
    },
  } as unknown as D1DatabaseLike;
  return { d1, runs };
}

/** Wraps BACKUP_DB so a competing writer inserts the target row just before applyPutCore's create. */
function raceCreateDb(
  db: SqliteD1,
  userId: string,
  targetIds: Set<string>,
  nowIso: string,
): { d1: D1DatabaseLike; injected: string[] } {
  const injected: string[] = [];
  const make = (query: string, base: any, params: unknown[]): any => ({
    bind: (...vals: unknown[]) => make(query, base.bind(...vals), vals),
    first: (columnName?: string) => base.first(columnName),
    all: () => base.all(),
    run: async () => {
      if (
        /INSERT OR IGNORE INTO backup_builds/i.test(query) &&
        typeof params[1] === 'string' &&
        targetIds.has(params[1]) &&
        !injected.includes(params[1])
      ) {
        const targetId = params[1];
        injected.push(targetId);
        const raceBuild = { race: targetId };
        db.raw
          .prepare(
            `INSERT INTO backup_builds (
               user_id, id, title, build_json, meta_json, version, build_bytes, meta_bytes,
               created_at, updated_at, deleted_at, trash_expires_at
             ) VALUES (?, ?, ?, ?, '{}', 1, ?, 2, ?, ?, NULL, NULL)`,
          )
          .run(
            userId,
            targetId,
            'Race winner',
            JSON.stringify(raceBuild),
            jsonBytes(raceBuild),
            nowIso,
            nowIso,
          );
      }
      return base.run();
    },
  });
  const d1 = {
    prepare(query: string) {
      return make(query, (db as any).prepare(query), []);
    },
    batch(statements: unknown[]) {
      return (db as any).batch(statements);
    },
    exec(query: string) {
      return (db as any).exec(query);
    },
  } as unknown as D1DatabaseLike;
  return { d1, injected };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Auth, usage, legacy compatibility, IDOR
// ---------------------------------------------------------------------------

describe('cloud backup auth, usage and legacy compatibility', () => {
  it('requires bearer auth on all new backup endpoints and returns 503 without BACKUP_DB', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'alice');
    const endpoints: Array<[string, string, unknown?]> = [
      ['POST', '/v1/me/backup/sync', { mutations: [] }],
      ['GET', '/v1/me/backup/usage'],
      ['GET', '/v1/me/trash'],
      ['GET', '/v1/me/trash/build_0001'],
      ['DELETE', '/v1/me/trash/build_0001'],
      ['GET', '/v1/me/builds/build_0001/versions'],
      ['GET', '/v1/me/builds/build_0001/versions/1'],
      ['POST', '/v1/me/builds/build_0001/restore', { fromTrash: true, baseVersion: 1, clientMutationId: 'm1' }],
    ];
    for (const [method, path, body] of endpoints) {
      const unauth = await api(env, null, method, path, body);
      expect(unauth.status).toBe(401);
      expect(unauth.json.error).toBe('unauthorized');
      const bad = await api(env, 'nope-token', method, path, body);
      expect(bad.status).toBe(401);
      expect(bad.json.error).toBe('invalid_session');
    }
    db.raw.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(userId);
    const disabled = await api(env, token, 'GET', '/v1/me/backup/usage');
    expect(disabled.status).toBe(403);
    expect(disabled.json.error).toBe('account_disabled');
    db.raw.prepare('UPDATE users SET disabled = 0 WHERE id = ?').run(userId);

    const noBackup = makeEnv(db, { BACKUP_DB: undefined });
    const missing = await api(noBackup, token, 'GET', '/v1/me/backup/usage');
    expect(missing.status).toBe(503);
    expect(missing.json.error).toBe('database_unavailable');
    const legacyMissing = await api(noBackup, token, 'GET', '/v1/me/builds');
    expect(legacyMissing.status).toBe(503);
    expect(legacyMissing.json.error).toBe('database_unavailable');
  });

  it('sync put creates build + v1 version, reports usage/limits/global/daily and extends /v1/me', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const build = makeBuild('one');
    const pushed = await sync(env, token, { mutations: [makePayload('build_0001')] });
    expect(pushed.status).toBe(200);
    expect(pushed.res.headers.get('Cache-Control')).toBe('no-store');
    expect(pushed.json.ok).toBe(true);
    expect(pushed.json.results).toHaveLength(1);
    expect(pushed.json.results[0]).toMatchObject({ clientMutationId: 'mut_build_0001_one', status: 200, ok: true, created: true });
    expect(pushed.json.results[0].item).toMatchObject({ id: 'build_0001', version: 1, deletedAt: null });
    expect(pushed.json.items).toHaveLength(1);
    expect(pushed.json.items[0].id).toBe('build_0001');
    const expectedBuildBytes = jsonBytes(build);
    const metaBytes = jsonBytes({});
    expect(pushed.json.usage).toMatchObject({
      buildsCount: 1,
      bytesUsed: expectedBuildBytes + metaBytes,
      versionsCount: 1,
      versionsBytes: expectedBuildBytes + metaBytes,
      trashBytes: 0,
      trashCount: 0,
      tombstoneCount: 0,
      tombstonedCount: 0,
      totalBuilds: 1,
      totalBytes: 2 * (expectedBuildBytes + metaBytes),
      rows: 2,
    });
    expect(pushed.json.limits).toMatchObject({
      maxActiveBuilds: 150,
      maxActiveBytes: 4 * 1024 * 1024,
      maxBuildBytes: 256 * 1024,
      maxMetaBytes: 32 * 1024,
      maxVersionsPerBuild: 5,
      versionCoalesceMinutes: 15,
      trashRetentionDays: 30,
      maxTotalBytes: 16 * 1024 * 1024,
      maxHistoryBytes: 8 * 1024 * 1024,
      maxTrashBytes: 4 * 1024 * 1024,
      dailyWriteCredits: 200,
      dailySyncCalls: 2000,
    });
    expect(pushed.json.global).toMatchObject({ ok: true, paused: false });
    expect(typeof pushed.json.global.resetsAt).toBe('string');
    expect(pushed.json.daily).toMatchObject({
      creditsRemaining: 192,
      creditsUsed: 8,
      syncCallsRemaining: 1999,
      syncCallsUsed: 1,
    });

    const usage = await api(env, token, 'GET', '/v1/me/backup/usage');
    expect(usage.status).toBe(200);
    expect(usage.json).toMatchObject({
      ok: true,
      usage: pushed.json.usage,
      limits: pushed.json.limits,
      global: pushed.json.global,
      daily: pushed.json.daily,
    });

    const me = await api(env, token, 'GET', '/v1/me');
    expect(me.status).toBe(200);
    expect(me.json.usage).toEqual(pushed.json.usage);
    expect(me.json.limits).toEqual(pushed.json.limits);
    expect(me.json.global).toEqual(pushed.json.global);
    expect(me.json.daily).toEqual(pushed.json.daily);

    const versions = await api(env, token, 'GET', '/v1/me/builds/build_0001/versions');
    expect(versions.status).toBe(200);
    expect(versions.json.items).toHaveLength(1);
    expect(versions.json.items[0]).toMatchObject({ buildId: 'build_0001', version: 1, current: true });
    const versionDetail = await api(env, token, 'GET', '/v1/me/builds/build_0001/versions/1');
    expect(versionDetail.status).toBe(200);
    expect(versionDetail.json.item).toMatchObject({ buildId: 'build_0001', version: 1, build });
  });

  it('keeps legacy /v1/me/builds* compatible, raises limits, creates versions and deletes to trash', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const big200k = sizedBuild(200 * 1024);
    const created = await api(env, token, 'PUT', '/v1/me/builds/legacy_0001', putBody(big200k, { title: 'Raised limits' }));
    expect(created.status).toBe(201);
    expect(created.json.created).toBe(true);
    expect(created.json.item.version).toBe(1);

    const tooBig = await api(env, token, 'PUT', '/v1/me/builds/legacy_0002', putBody(sizedBuild(MAX_BUILD + 1)));
    expect(tooBig.status).toBe(413);
    expect(tooBig.json.error).toBe('build_too_large');

    const vlist = await api(env, token, 'GET', '/v1/me/builds/legacy_0001/versions');
    expect(vlist.status).toBe(200);
    expect(vlist.json.items.map((i: any) => i.version)).toEqual([1]);

    const updated = await api(env, token, 'PUT', '/v1/me/builds/legacy_0001', putBody(makeBuild('two'), { baseVersion: 1 }));
    expect(updated.status).toBe(200);
    expect(updated.json.item.version).toBe(2);

    const deleted = await api(env, token, 'DELETE', '/v1/me/builds/legacy_0001');
    expect(deleted.status).toBe(200);
    expect(deleted.json).toMatchObject({ ok: true, alreadyDeleted: false });
    expect(deleted.json.item).toMatchObject({ id: 'legacy_0001', build: null, meta: null, version: 3 });
    expect(deleted.json.item.deletedAt).not.toBeNull();

    // Legacy list exposes the trash row as a tombstone (build/meta hidden).
    const list = await api(env, token, 'GET', '/v1/me/builds');
    expect(list.json.items[0]).toEqual(deleted.json.item);
    // New trash preview still has the retained payload.
    const trash = await api(env, token, 'GET', '/v1/me/trash');
    expect(trash.status).toBe(200);
    expect(trash.json.items).toHaveLength(1);
    expect(trash.json.items[0]).toMatchObject({ id: 'legacy_0001', version: 3, expiresAt: expect.any(String) });
    const preview = await api(env, token, 'GET', '/v1/me/trash/legacy_0001');
    expect(preview.status).toBe(200);
    expect(preview.json.item.build).toEqual(makeBuild('two'));

    // Legacy delete is idempotent and legacy PUT cannot resurrect trashed ids.
    const again = await api(env, token, 'DELETE', '/v1/me/builds/legacy_0001');
    expect(again.status).toBe(200);
    expect(again.json.alreadyDeleted).toBe(true);
    const revive = await api(env, token, 'PUT', '/v1/me/builds/legacy_0001', putBody(makeBuild('three'), { baseVersion: 3 }));
    expect(revive.status).toBe(409);
    expect(revive.json.error).toBe('version_conflict');

    // Legacy import still accepts 50 builds and creates v1 snapshots.
    const items = Array.from({ length: 50 }, (_, i) => ({
      id: `import_${String(i).padStart(4, '0')}`,
      title: `Import ${i}`,
      build: { n: i },
    }));
    const imported = await api(env, token, 'POST', '/v1/me/builds/import', { builds: items });
    expect(imported.status).toBe(200);
    expect(imported.json.counts).toEqual({ received: 50, created: 50, skipped: 0 });
    const importedVersions = await api(env, token, 'GET', '/v1/me/builds/import_0000/versions');
    expect(importedVersions.json.items).toHaveLength(1);

    // Legacy writes count against the raised per-build meta cap.
    const badMeta = await api(env, token, 'PUT', '/v1/me/builds/meta_0001', {
      title: 'Bad meta',
      build: makeBuild('meta'),
      meta: sizedMeta(MAX_META + 1),
    });
    expect(badMeta.status).toBe(413);
    expect(badMeta.json.error).toBe('meta_too_large');
  });

  it('lazily migrates legacy ATLAS_DB.user_builds rows once', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'alice');
    const build = makeBuild('legacy');
    const now = new Date().toISOString();
    const buildJson = JSON.stringify(build);
    db.raw
      .prepare(
        `INSERT INTO user_builds (user_id, id, title, build_json, meta_json, version, size_bytes, created_at, updated_at, deleted_at)
         VALUES (?, 'old_build_01', 'Old Build', ?, '{"old":true}', 3, ?, ?, ?, NULL)`,
      )
      .run(userId, buildJson, jsonBytes(build), now, now);
    const legacy = await api(env, token, 'GET', '/v1/me/builds');
    expect(legacy.status).toBe(200);
    expect(legacy.json.items).toHaveLength(1);
    expect(legacy.json.items[0]).toMatchObject({ id: 'old_build_01', title: 'Old Build', version: 3, build, meta: { old: true } });
    const row: any = db.raw.prepare('SELECT COUNT(*) AS c FROM backup_builds WHERE user_id = ?').get(userId);
    expect(Number(row.c)).toBe(1);
    const ver: any = db.raw.prepare('SELECT version FROM backup_versions WHERE user_id = ? AND build_id = ?').get(userId, 'old_build_01');
    expect(Number(ver.version)).toBe(3);
  });

  it('scopes every version/trash/restore/sync operation by owner (IDOR -> 404)', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const alice = await seedUser(db, 'alice');
    const bob = await seedUser(db, 'bob');
    const created = await sync(env, alice.token, { mutations: [makePayload('shared_0001')] });
    expect(created.status).toBe(200);
    const versions = await api(env, alice.token, 'GET', '/v1/me/builds/shared_0001/versions');
    expect(versions.status).toBe(200);

    // Bob cannot read versions or restore/delete Alice's build.
    expect((await api(env, bob.token, 'GET', '/v1/me/builds/shared_0001/versions')).status).toBe(404);
    expect((await api(env, bob.token, 'GET', '/v1/me/builds/shared_0001/versions/1')).status).toBe(404);
    const bobRestore = await api(env, bob.token, 'POST', '/v1/me/builds/shared_0001/restore', {
      version: 1,
      baseVersion: 1,
      clientMutationId: 'bob-restore',
    });
    expect(bobRestore.status).toBe(404);
    expect(bobRestore.json.error).toBe('build_not_found');
    const bobSyncDelete = await sync(env, bob.token, {
      mutations: [{ clientMutationId: 'bob-del', op: 'delete', buildId: 'shared_0001', baseVersion: 1 }],
    });
    expect(bobSyncDelete.json.results[0]).toMatchObject({ status: 404, error: 'build_not_found' });
    const bobSyncPurge = await sync(env, bob.token, {
      mutations: [{ clientMutationId: 'bob-purge', op: 'purge', buildId: 'shared_0001' }],
    });
    expect(bobSyncPurge.json.results[0]).toMatchObject({ status: 404, error: 'build_not_found' });
    expect((await api(env, bob.token, 'GET', '/v1/me/trash')).json.items).toEqual([]);
    expect((await api(env, bob.token, 'GET', '/v1/me/trash/shared_0001')).status).toBe(404);
    expect((await api(env, bob.token, 'DELETE', '/v1/me/trash/shared_0001')).status).toBe(404);

    // Alice trashes the build; Bob still cannot preview/purge/restore it.
    const del = await sync(env, alice.token, {
      mutations: [{ clientMutationId: 'alice-del', op: 'delete', buildId: 'shared_0001', baseVersion: 1 }],
    });
    expect(del.json.results[0].status).toBe(200);
    expect((await api(env, bob.token, 'GET', '/v1/me/trash/shared_0001')).status).toBe(404);
    expect((await api(env, bob.token, 'DELETE', '/v1/me/trash/shared_0001')).status).toBe(404);
    const bobTrashRestore = await sync(env, bob.token, {
      mutations: [{ clientMutationId: 'bob-tr', op: 'restore', buildId: 'shared_0001', fromTrash: true, baseVersion: 2 }],
    });
    expect(bobTrashRestore.json.results[0]).toMatchObject({ status: 404, error: 'build_not_found' });
    // Bob's full snapshot/items only ever show his own builds.
    const bobPull = await sync(env, bob.token, { mutations: [] });
    expect(bobPull.json.items).toEqual([]);
    expect(bobPull.json.usage.buildsCount).toBe(0);
    // Alice's build is untouched by Bob.
    const aliceGet = await api(env, alice.token, 'GET', '/v1/me/builds/shared_0001');
    expect(aliceGet.json.item.deletedAt).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Sync mutations, idempotency, conflicts, partial batches
// ---------------------------------------------------------------------------

describe('backup sync mutations and idempotency', () => {
  it('supports put/update/delete/restore/purge with delta items and since cursor', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    setNow('2026-12-29T10:00:00.000Z');
    const first = await sync(env, token, {
      mutations: [
        { clientMutationId: 'm-create', op: 'put', buildId: 'build_0001', title: 'First', build: makeBuild('first') },
        { clientMutationId: 'm-create-2', op: 'put', buildId: 'build_0002', title: 'Second', build: makeBuild('second') },
      ],
    });
    expect(first.status).toBe(200);
    expect(first.json.results.map((r: any) => r.status)).toEqual([200, 200]);
    expect(first.json.items.map((i: any) => i.id)).toEqual(['build_0001', 'build_0002']);
    const cursor = first.json.latestUpdatedAt as string;
    expect(first.json.hasMore).toBe(false);
    expect(first.json.nextSince).toBeNull();

    setNow('2026-12-29T10:00:05.000Z');
    const update = await sync(env, token, {
      since: cursor,
      mutations: [
        {
          clientMutationId: 'm-update',
          op: 'put',
          buildId: 'build_0001',
          baseVersion: 1,
          title: 'First v2',
          build: makeBuild('first-v2'),
        },
      ],
    });
    expect(update.status).toBe(200);
    expect(update.json.results[0]).toMatchObject({ status: 200, ok: true, created: false });
    expect(update.json.results[0].item).toMatchObject({ id: 'build_0001', title: 'First v2', version: 2 });
    // Inclusive `since` re-delivers boundary rows sharing the cursor timestamp.
    expect(update.json.items.map((i: any) => i.id)).toContain('build_0001');
    expect(update.json.items.find((i: any) => i.id === 'build_0001')).toMatchObject({
      id: 'build_0001',
      version: 2,
      title: 'First v2',
    });

    const del = await sync(env, token, {
      mutations: [
        { clientMutationId: 'm-delete', op: 'delete', buildId: 'build_0002', baseVersion: 1 },
        { clientMutationId: 'm-restore', op: 'restore', buildId: 'build_0002', fromTrash: true, baseVersion: 2, title: 'ignored' },
      ],
    });
    expect(del.json.results[0]).toMatchObject({
      status: 200,
      ok: true,
      alreadyDeleted: false,
      item: { id: 'build_0002', build: null, meta: null, version: 2 },
    });
    expect(del.json.results[0].item.deletedAt).not.toBeNull();
    expect(del.json.results[1]).toMatchObject({
      status: 200,
      ok: true,
      restored: true,
      restoredFrom: { fromTrash: true },
      item: { id: 'build_0002', version: 3, build: makeBuild('second') },
    });

    const purge = await sync(env, token, {
      mutations: [
        { clientMutationId: 'm-del-2', op: 'delete', buildId: 'build_0002', baseVersion: 3 },
        { clientMutationId: 'm-purge', op: 'purge', buildId: 'build_0002' },
      ],
    });
    expect(purge.json.results[0].status).toBe(200);
    expect(purge.json.results[1]).toMatchObject({
      status: 200,
      ok: true,
      purged: true,
      alreadyPurged: false,
      item: { id: 'build_0002', build: null, meta: null, version: 4 },
    });
    // Purge deletes version history for that build.
    expect((await api(env, token, 'GET', '/v1/me/builds/build_0002/versions')).json.items).toEqual([]);
    // Active build cannot be purged via sync.
    const purgeActive = await sync(env, token, {
      mutations: [{ clientMutationId: 'm-purge-active', op: 'purge', buildId: 'build_0001' }],
    });
    expect(purgeActive.json.results[0]).toMatchObject({ status: 409, error: 'not_in_trash' });
  });

  it('supports partial batch failures, per-item conflicts with server copies and duplicate client ids', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    expect((await sync(env, token, { mutations: [makePayload('build_0001')] })).status).toBe(200);
    const batch = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'm-stale',
          op: 'put',
          buildId: 'build_0001',
          baseVersion: 9,
          title: 'Stale',
          build: makeBuild('stale'),
        },
        {
          clientMutationId: 'm-invalid',
          op: 'put',
          buildId: 'build_0002',
          title: 42,
          build: makeBuild('invalid'),
        },
        {
          clientMutationId: 'm-missing',
          op: 'delete',
          buildId: 'missing_0001',
          baseVersion: 1,
        },
        {
          clientMutationId: 'm-good',
          op: 'put',
          buildId: 'build_0003',
          title: 'Good',
          build: makeBuild('good'),
        },
        { ...makePayload('build_0001'), clientMutationId: 'm-good' },
      ],
    });
    expect(batch.status).toBe(200);
    expect(batch.json.results).toHaveLength(5);
    expect(batch.json.results[0]).toMatchObject({
      clientMutationId: 'm-stale',
      status: 409,
      ok: false,
      error: 'version_conflict',
      server: { id: 'build_0001', version: 1, title: 'Build one' },
    });
    expect(batch.json.results[1]).toMatchObject({
      clientMutationId: 'm-invalid',
      status: 400,
      ok: false,
      error: 'invalid_build',
    });
    expect(batch.json.results[1].fieldErrors.title).toBeTruthy();
    expect(batch.json.results[2]).toMatchObject({
      clientMutationId: 'm-missing',
      status: 404,
      error: 'build_not_found',
    });
    expect(batch.json.results[3]).toMatchObject({ clientMutationId: 'm-good', status: 200, ok: true });
    expect(batch.json.results[4]).toMatchObject({ clientMutationId: 'm-good', status: 200, ok: true, created: true });
    expect(batch.json.results[4].item.id).toBe('build_0003');
    // Only the valid mutation applied.
    const list = await sync(env, token, { mutations: [] });
    expect(list.json.items.map((i: any) => i.id).sort()).toEqual(['build_0001', 'build_0003']);
  });

  it('replays stored mutation results idempotently without double-charging credits', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const mutation = makePayload('build_0001');
    const first = await sync(env, token, { mutations: [mutation] });
    expect(first.status).toBe(200);
    expect(first.json.daily.creditsUsed).toBe(8);
    const second = await sync(env, token, { mutations: [mutation] });
    expect(second.status).toBe(200);
    expect(second.json.results[0]).toEqual(first.json.results[0]);
    expect(second.json.daily.creditsUsed).toBe(8);
    expect(second.json.daily.syncCallsUsed).toBe(2);
    expect(second.json.usage.buildsCount).toBe(1);
    expect((await api(env, token, 'GET', '/v1/me/builds/build_0001/versions')).json.items).toHaveLength(1);

    // Delete replay also returns the same stored result (no second version bump).
    const del = { clientMutationId: 'm-del', op: 'delete', buildId: 'build_0001', baseVersion: 1 };
    const delFirst = await sync(env, token, { mutations: [del] });
    expect(delFirst.json.results[0].item.version).toBe(2);
    expect(delFirst.json.daily.creditsUsed).toBe(12);
    const delReplay = await sync(env, token, { mutations: [del] });
    expect(delReplay.json.results[0]).toEqual(delFirst.json.results[0]);
    expect(delReplay.json.daily.creditsUsed).toBe(12);

    // Failed validation results are also replayed under the same mutation id.
    const bad = { clientMutationId: 'm-bad', op: 'put', buildId: 'build_0002', title: 5, build: {} };
    const badFirst = await sync(env, token, { mutations: [bad] });
    expect(badFirst.json.results[0].status).toBe(400);
    const badReplay = await sync(env, token, { mutations: [bad] });
    expect(badReplay.json.results[0]).toEqual(badFirst.json.results[0]);
  });

  it('validates sync request shape: max 10 mutations, 2 MiB body cap, bad cursors and ids', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const eleven = Array.from({ length: 11 }, (_, i) => ({
      clientMutationId: `m${i}`,
      op: 'delete',
      buildId: `build_${String(i).padStart(4, '0')}`,
    }));
    const tooMany = await sync(env, token, { mutations: eleven });
    expect(tooMany.status).toBe(400);
    expect(tooMany.json.error).toBe('invalid_sync');
    expect(tooMany.json.fieldErrors.mutations).toBeTruthy();

    const notArray = await sync(env, token, { mutations: 'nope' });
    expect(notArray.status).toBe(400);
    expect(notArray.json.error).toBe('invalid_sync');

    const badSince = await sync(env, token, { since: 'not-a-date', mutations: [] });
    expect(badSince.status).toBe(400);
    expect(badSince.json.error).toBe('invalid_since');

    const huge = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'm-huge',
          op: 'put',
          buildId: 'build_0001',
          title: 'Huge',
          build: { data: 'x'.repeat(2 * 1024 * 1024) },
        },
      ],
    });
    expect(huge.status).toBe(413);
    expect(huge.json.error).toBe('payload_too_large');

    const malformed = await api(env, token, 'POST', '/v1/me/backup/sync', '{not json');
    expect(malformed.status).toBe(400);
    expect(malformed.json.error).toBe('invalid_json');

    const badItems = await sync(env, token, {
      mutations: [
        { clientMutationId: 'bad id!', op: 'delete', buildId: 'build_0001' },
        { clientMutationId: 'ok-id', op: 'explode', buildId: 'build_0001' },
        { clientMutationId: 'ok-id2', op: 'delete', buildId: 'short' },
      ],
    });
    expect(badItems.status).toBe(200);
    expect(badItems.json.results[0]).toMatchObject({ status: 400, error: 'invalid_mutation' });
    expect(badItems.json.results[1]).toMatchObject({ status: 400, error: 'invalid_mutation' });
    expect(badItems.json.results[2]).toMatchObject({ status: 400, error: 'invalid_id' });
  });
});

// ---------------------------------------------------------------------------
// Version history, restore, trash
// ---------------------------------------------------------------------------

describe('version history, restore and trash', () => {
  it('coalesces saves within 15 minutes and keeps the last 5 versions', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const t0 = Date.parse('2026-12-29T10:00:00.000Z');
    setNow(new Date(t0).toISOString());
    const created = await sync(env, token, { mutations: [makePayload('build_0001', 'v1')] });
    expect(created.status).toBe(200);

    // +10 minutes: coalesces into the current version (still one version row, now v2).
    setNow(new Date(t0 + 10 * 60 * 1000).toISOString());
    const v2 = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'up-2',
          op: 'put',
          buildId: 'build_0001',
          baseVersion: 1,
          title: 'v2',
          build: makeBuild('v2'),
        },
      ],
    });
    expect(v2.json.results[0].item.version).toBe(2);
    let versions = await api(env, token, 'GET', '/v1/me/builds/build_0001/versions');
    expect(versions.json.items.map((i: any) => i.version)).toEqual([2]);
    expect(versions.json.items[0].title).toBe('v2');

    // +20 minutes after the coalesced save (>15 min since last save): new version 3.
    setNow(new Date(t0 + 30 * 60 * 1000).toISOString());
    let current = 2;
    for (let v = 3; v <= 7; v += 1) {
      if (v > 3) setNow(new Date(t0 + (30 + (v - 3) * 20) * 60 * 1000).toISOString());
      const res = await sync(env, token, {
        mutations: [
          {
            clientMutationId: `up-${v}`,
            op: 'put',
            buildId: 'build_0001',
            baseVersion: current,
            title: `v${v}`,
            build: makeBuild(`v${v}`),
          },
        ],
      });
      expect(res.json.results[0].status).toBe(200);
      expect(res.json.results[0].item.version).toBe(v);
      current = v;
    }
    versions = await api(env, token, 'GET', '/v1/me/builds/build_0001/versions');
    expect(versions.json.items.map((i: any) => i.version)).toEqual([7, 6, 5, 4, 3]);
    expect(versions.json.items.filter((i: any) => i.current).map((i: any) => i.version)).toEqual([7]);
    expect(versions.json.count).toBe(5);

    const v4 = await api(env, token, 'GET', '/v1/me/builds/build_0001/versions/4');
    expect(v4.status).toBe(200);
    expect(v4.json.item).toMatchObject({ version: 4, title: 'v4', build: makeBuild('v4') });

    const restored = await api(env, token, 'POST', '/v1/me/builds/build_0001/restore', {
      version: 4,
      baseVersion: 7,
      clientMutationId: 'restore-v4',
    });
    expect(restored.status).toBe(200);
    expect(restored.json).toMatchObject({
      ok: true,
      restored: true,
      restoredFrom: { version: 4 },
      item: { id: 'build_0001', version: 8, title: 'v4', build: makeBuild('v4') },
    });
    versions = await api(env, token, 'GET', '/v1/me/builds/build_0001/versions');
    expect(versions.json.items.map((i: any) => i.version)).toEqual([8, 7, 6, 5, 4]);

    // Restore idempotency: same clientMutationId replays the stored response.
    const replay = await api(env, token, 'POST', '/v1/me/builds/build_0001/restore', {
      version: 4,
      baseVersion: 7,
      clientMutationId: 'restore-v4',
    });
    expect(replay.status).toBe(200);
    expect(replay.json.item.version).toBe(8);
    expect(replay.json.item.title).toBe('v4');

    // Stale baseVersion conflict; pruned version expiry.
    const stale = await api(env, token, 'POST', '/v1/me/builds/build_0001/restore', {
      version: 5,
      baseVersion: 7,
      clientMutationId: 'restore-stale',
    });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe('version_conflict');
    expect(stale.json.server).toMatchObject({ id: 'build_0001', version: 8 });

    const expired = await api(env, token, 'POST', '/v1/me/builds/build_0001/restore', {
      version: 2,
      baseVersion: 8,
      clientMutationId: 'restore-expired',
    });
    expect(expired.status).toBe(410);
    expect(expired.json.error).toBe('version_expired');

    const missing = await api(env, token, 'GET', '/v1/me/builds/build_0001/versions/2');
    expect(missing.status).toBe(404);
    expect(missing.json.error).toBe('version_not_found');
  });

  it('moves deletes to a 30-day trash with preview/restore/purge and expiry rules', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const t0 = Date.parse('2026-12-29T10:00:00.000Z');
    setNow(new Date(t0).toISOString());
    const build = makeBuild('trashable');
    await sync(env, token, { mutations: [makePayload('build_0001', 'trashable', { build })] });

    const deleted = await sync(env, token, {
      mutations: [{ clientMutationId: 'del-1', op: 'delete', buildId: 'build_0001', baseVersion: 1 }],
    });
    expect(deleted.json.results[0].status).toBe(200);
    expect(deleted.json.results[0].item.version).toBe(2);
    expect(deleted.json.results[0].item.deletedAt).toBe(new Date(t0).toISOString());

    const trashList = await api(env, token, 'GET', '/v1/me/trash');
    expect(trashList.json.items).toHaveLength(1);
    const expiresAt = trashList.json.items[0].expiresAt as string;
    expect(expiresAt).toBe(new Date(t0 + 30 * 24 * 3600 * 1000).toISOString());
    expect(trashList.json.items[0]).toMatchObject({ id: 'build_0001', version: 2, sizeBytes: jsonBytes(build) + 2 });

    const preview = await api(env, token, 'GET', '/v1/me/trash/build_0001');
    expect(preview.json.item).toMatchObject({ id: 'build_0001', build, meta: {}, version: 2, expiresAt });

    // Stale baseVersion restore conflicts with the trash copy.
    const stale = await api(env, token, 'POST', '/v1/me/builds/build_0001/restore', {
      fromTrash: true,
      baseVersion: 1,
      clientMutationId: 'restore-stale',
    });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe('version_conflict');
    expect(stale.json.server).toMatchObject({ id: 'build_0001', version: 2 });
    const fresh = await api(env, token, 'POST', '/v1/me/builds/build_0001/restore', {
      fromTrash: true,
      baseVersion: 2,
      clientMutationId: 'restore-ok',
    });
    expect(fresh.status).toBe(200);
    expect(fresh.json).toMatchObject({
      ok: true,
      restored: true,
      restoredFrom: { fromTrash: true },
      item: { id: 'build_0001', version: 3, build, deletedAt: null },
    });
    expect((await api(env, token, 'GET', '/v1/me/trash')).json.items).toEqual([]);
    // Restoring an active build from trash conflicts.
    const activeRestore = await api(env, token, 'POST', '/v1/me/builds/build_0001/restore', {
      fromTrash: true,
      baseVersion: 3,
      clientMutationId: 'restore-active',
    });
    expect(activeRestore.status).toBe(409);
    expect(activeRestore.json.error).toBe('version_conflict');

    // Trash again, then advance 31 days -> expired (410) and lazy purge to tombstone.
    await sync(env, token, {
      mutations: [{ clientMutationId: 'del-2', op: 'delete', buildId: 'build_0001', baseVersion: 3 }],
    });
    setNow(new Date(t0 + 31 * 24 * 3600 * 1000).toISOString());
    expect((await api(env, token, 'GET', '/v1/me/trash')).json.items).toEqual([]);
    const expiredPreview = await api(env, token, 'GET', '/v1/me/trash/build_0001');
    expect(expiredPreview.status).toBe(410);
    expect(expiredPreview.json.error).toBe('version_expired');
    const expiredRestore = await api(env, token, 'POST', '/v1/me/builds/build_0001/restore', {
      fromTrash: true,
      baseVersion: 4,
      clientMutationId: 'restore-expired',
    });
    expect(expiredRestore.status).toBe(410);
    expect(expiredRestore.json.error).toBe('version_expired');
    const afterExpire = await api(env, token, 'GET', '/v1/me/trash/build_0001');
    expect(afterExpire.status).toBe(410);

    // Purge now flow.
    await sync(env, token, { mutations: [makePayload('build_0002')] });
    await sync(env, token, {
      mutations: [{ clientMutationId: 'del-b2', op: 'delete', buildId: 'build_0002', baseVersion: 1 }],
    });
    const purge = await api(env, token, 'DELETE', '/v1/me/trash/build_0002');
    expect(purge.status).toBe(200);
    expect(purge.json).toMatchObject({
      ok: true,
      purged: true,
      alreadyPurged: false,
      item: { id: 'build_0002', build: null, meta: null, deletedAt: expect.any(String) },
    });
    const purgeAgain = await api(env, token, 'DELETE', '/v1/me/trash/build_0002');
    expect(purgeAgain.status).toBe(200);
    expect(purgeAgain.json).toMatchObject({ ok: true, purged: false, alreadyPurged: true });
    expect((await api(env, token, 'GET', '/v1/me/trash/build_0002')).status).toBe(410);
    const tombstoneRestore = await api(env, token, 'POST', '/v1/me/builds/build_0002/restore', {
      fromTrash: true,
      baseVersion: 2,
      clientMutationId: 'restore-purged',
    });
    expect(tombstoneRestore.status).toBe(410);
    expect(tombstoneRestore.json.error).toBe('version_expired');
    // Active builds are not in trash.
    await sync(env, token, { mutations: [makePayload('build_0003')] });
    const activePurge = await api(env, token, 'DELETE', '/v1/me/trash/build_0003');
    expect(activePurge.status).toBe(404);
    expect(activePurge.json.error).toBe('trash_not_found');
    const activePreview = await api(env, token, 'GET', '/v1/me/trash/build_0003');
    expect(activePreview.status).toBe(404);
    expect(activePreview.json.error).toBe('trash_not_found');
  });

  it('caps tombstones at 500 per account and trims the oldest when purging', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'alice');
    const base = Date.UTC(2026, 0, 1);
    for (let i = 0; i < 500; i += 1) {
      seedTombstone(db, userId, `tomb_${String(i).padStart(4, '0')}`, new Date(base + i * 1000).toISOString());
    }
    const created = await sync(env, token, { mutations: [makePayload('build_0001')] });
    expect(created.status).toBe(200);
    await sync(env, token, {
      mutations: [{ clientMutationId: 'del-1', op: 'delete', buildId: 'build_0001', baseVersion: 1 }],
    });
    const purged = await api(env, token, 'DELETE', '/v1/me/trash/build_0001');
    expect(purged.status).toBe(200);
    const rows: any = db.raw
      .prepare(
        `SELECT COUNT(*) AS c FROM backup_builds
         WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NULL`,
      )
      .get(userId);
    expect(Number(rows.c)).toBe(500);
    const oldest: any = db.raw.prepare('SELECT id FROM backup_builds WHERE user_id = ? AND id = ?').get(userId, 'tomb_0000');
    expect(oldest).toBeUndefined();
    const newest: any = db.raw.prepare('SELECT id FROM backup_builds WHERE user_id = ? AND id = ?').get(userId, 'tomb_0499');
    expect(newest).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Quotas
// ---------------------------------------------------------------------------

describe('cloud backup quotas', () => {
  it('enforces exact per-build 256 KiB and meta 32 KiB caps', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const exact = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'm-exact',
          op: 'put',
          buildId: 'build_0001',
          title: 'Exact',
          build: sizedBuild(MAX_BUILD),
          meta: sizedMeta(MAX_META),
        },
      ],
    });
    expect(exact.status).toBe(200);
    expect(exact.json.results[0].status).toBe(200);
    expect(jsonBytes(sizedBuild(MAX_BUILD))).toBe(MAX_BUILD);
    expect(jsonBytes(sizedMeta(MAX_META))).toBe(MAX_META);

    const tooBig = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'm-big',
          op: 'put',
          buildId: 'build_0002',
          title: 'Big',
          build: sizedBuild(MAX_BUILD + 1),
        },
      ],
    });
    expect(tooBig.json.results[0]).toMatchObject({ status: 413, error: 'build_too_large' });
    const tooMeta = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'm-meta',
          op: 'put',
          buildId: 'build_0003',
          title: 'Meta',
          build: makeBuild('meta'),
          meta: sizedMeta(MAX_META + 1),
        },
      ],
    });
    expect(tooMeta.json.results[0]).toMatchObject({ status: 413, error: 'meta_too_large' });
  });

  it('enforces 150 active builds and 4 MiB active build+meta bytes', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'alice');
    for (let i = 0; i < MAX_ACTIVE_BUILDS - 1; i += 1) {
      seedActiveRow(db, userId, `seed_${String(i).padStart(4, '0')}`, { buildBytes: 7, metaBytes: 2 });
    }
    const fits = await sync(env, token, { mutations: [makePayload('build_0150')] });
    expect(fits.status).toBe(200);
    expect(fits.json.results[0].status).toBe(200);
    expect(fits.json.usage.buildsCount).toBe(150);
    const over = await sync(env, token, { mutations: [makePayload('build_0151')] });
    expect(over.status).toBe(200);
    expect(over.json.results[0]).toMatchObject({
      status: 409,
      error: 'build_quota_exceeded',
      limits: { maxActiveBuilds: 150, maxActiveBytes: MAX_ACTIVE_BYTES },
    });
    expect(over.json.results[0].usage.buildsCount).toBe(150);
    expect((await api(env, token, 'GET', '/v1/me/builds/build_0151')).status).toBe(404);

    // Active byte quota (build + meta bytes counted).
    const bob = await seedUser(db, 'bob');
    const smallPayload = makePayload('byte_0001');
    const pushTotal = jsonBytes(smallPayload.build) + jsonBytes({});
    seedActiveRow(db, bob.userId, 'seed_big_1', {
      buildBytes: MAX_ACTIVE_BYTES - pushTotal,
      metaBytes: 0,
    });
    const exactFit = await sync(env, bob.token, { mutations: [smallPayload] });
    expect(exactFit.status).toBe(200);
    expect(exactFit.json.results[0].status).toBe(200);
    expect(exactFit.json.usage.bytesUsed).toBe(MAX_ACTIVE_BYTES);
    const overBytes = await sync(env, bob.token, { mutations: [makePayload('byte_0002')] });
    expect(overBytes.json.results[0]).toMatchObject({
      status: 413,
      error: 'storage_quota_exceeded',
      scope: 'active',
    });
    expect(overBytes.json.usage.bytesUsed).toBe(MAX_ACTIVE_BYTES);
    // Update that increases bytes over the active cap is rejected without changing the row.
    const updateOver = await sync(env, bob.token, {
      mutations: [
        {
          clientMutationId: 'byte-up',
          op: 'put',
          buildId: 'byte_0001',
          baseVersion: 1,
          title: 'Bigger',
          build: sizedBuild(500),
        },
      ],
    });
    expect(updateOver.json.results[0]).toMatchObject({ status: 413, error: 'storage_quota_exceeded', scope: 'active' });
    const stillV1 = await api(env, bob.token, 'GET', '/v1/me/builds/byte_0001');
    expect(stillV1.json.item.version).toBe(1);
  });

  it('enforces 8 MiB history and 4 MiB trash caps and reports total usage', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'alice');
    // History quota: seed versions for another build near 8 MiB, then try to save.
    seedActiveRow(db, userId, 'build_0001', { buildBytes: 10, metaBytes: 2 });
    seedVersion(db, userId, 'other_build', 1, MAX_HISTORY_BYTES - 5, '2020-01-01T00:00:00.000Z');
    const overHistory = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'hist-over',
          op: 'put',
          buildId: 'build_0001',
          baseVersion: 1,
          title: 'Too much history',
          build: makeBuild('history'),
        },
      ],
    });
    expect(overHistory.json.results[0]).toMatchObject({
      status: 413,
      error: 'storage_quota_exceeded',
      scope: 'history',
    });
    expect(overHistory.json.usage.versionsBytes).toBe(MAX_HISTORY_BYTES - 5);
    const unchanged = await api(env, token, 'GET', '/v1/me/builds/build_0001');
    expect(unchanged.json.item.version).toBe(1);

    // Trash quota: seed trash near 4 MiB then delete an active build.
    const carol = await seedUser(db, 'carol');
    seedTrashRow(db, carol.userId, 'trash_seed_1', { bytes: MAX_TRASH_BYTES - 5 });
    seedActiveRow(db, carol.userId, 'build_0001', { buildBytes: 20, metaBytes: 2 });
    const overTrash = await sync(env, carol.token, {
      mutations: [{ clientMutationId: 'trash-over', op: 'delete', buildId: 'build_0001', baseVersion: 1 }],
    });
    expect(overTrash.json.results[0]).toMatchObject({
      status: 413,
      error: 'storage_quota_exceeded',
      scope: 'trash',
    });
    const usage = await api(env, carol.token, 'GET', '/v1/me/backup/usage');
    expect(usage.json.usage.trashBytes).toBe(MAX_TRASH_BYTES - 5);
    expect(usage.json.limits.maxTotalBytes).toBe(MAX_TOTAL_BYTES);
    expect(usage.json.usage.totalBytes).toBe(
      usage.json.usage.bytesUsed + usage.json.usage.versionsBytes + usage.json.usage.trashBytes,
    );
    expect(usage.json.usage.rows).toBe(
      usage.json.usage.buildsCount + usage.json.usage.trashCount + usage.json.usage.tombstoneCount + usage.json.usage.versionsCount,
    );
  });
});

// ---------------------------------------------------------------------------
// Budgets, global guards, D1 limit errors
// ---------------------------------------------------------------------------

describe('cloud backup budgets and global guards', () => {
  it('charges 8 credits for saves/restores and 4 for deletes/purges; 429 with reset info when exhausted, resets next UTC day', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'alice');
    const t0 = Date.parse('2026-12-29T10:00:00.000Z');
    setNow(new Date(t0).toISOString());
    await sync(env, token, { mutations: [makePayload('build_0001')] }); // +8 credits
    await sync(env, token, {
      mutations: [{ clientMutationId: 'del-1', op: 'delete', buildId: 'build_0001', baseVersion: 1 }],
    }); // +4 credits
    let usage = await api(env, token, 'GET', '/v1/me/backup/usage');
    expect(usage.json.daily.creditsUsed).toBe(12);
    expect(usage.json.daily.creditsRemaining).toBe(188);

    // Restore from trash costs 8.
    await api(env, token, 'POST', '/v1/me/builds/build_0001/restore', {
      fromTrash: true,
      baseVersion: 2,
      clientMutationId: 'restore-1',
    });
    usage = await api(env, token, 'GET', '/v1/me/backup/usage');
    expect(usage.json.daily.creditsUsed).toBe(20);
    // Purge costs 4: delete again then purge now.
    await sync(env, token, {
      mutations: [{ clientMutationId: 'del-2', op: 'delete', buildId: 'build_0001', baseVersion: 3 }],
    });
    await api(env, token, 'DELETE', '/v1/me/trash/build_0001');
    usage = await api(env, token, 'GET', '/v1/me/backup/usage');
    expect(usage.json.daily.creditsUsed).toBe(28);

    // Seed near the daily credit cap then require 8 credits -> 429 shape.
    const today = new Date(t0).toISOString().slice(0, 10);
    db.raw
      .prepare('UPDATE backup_accounts SET day = ?, daily_credits = ? WHERE user_id = ?')
      .run(today, 196, userId);
    const limited = await sync(env, token, { mutations: [makePayload('build_0002')] });
    expect(limited.status).toBe(429);
    expect(limited.json).toMatchObject({
      ok: false,
      error: 'sync_budget_exceeded',
      reason: 'credits',
      daily: { creditsRemaining: 4, creditsUsed: 196 },
    });
    expect(limited.res.headers.get('Retry-After')).toBe(String(limited.json.retryAfter));
    expect(limited.json.retryAfter).toBeGreaterThan(0);
    expect(typeof limited.json.resetsAt).toBe('string');
    expect(limited.json.resetsAt).toBe(new Date(Date.UTC(2026, 11, 30)).toISOString());
    expect((await api(env, token, 'GET', '/v1/me/builds/build_0002')).status).toBe(404);

    // Next UTC day: counters reset and the save succeeds.
    setNow('2026-12-30T00:00:05.000Z');
    const reset = await sync(env, token, { mutations: [makePayload('build_0002')] });
    expect(reset.status).toBe(200);
    expect(reset.json.results[0].status).toBe(200);
    expect(reset.json.daily.creditsUsed).toBe(8);
    expect(reset.json.daily.syncCallsUsed).toBe(1);
  });

  it('enforces the 2000 sync calls/day per account budget', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'alice');
    const today = new Date().toISOString().slice(0, 10);
    await api(env, token, 'GET', '/v1/me/backup/usage');
    db.raw
      .prepare(
        `INSERT INTO backup_accounts (user_id, day, daily_credits, daily_sync_calls, updated_at)
         VALUES (?, ?, 0, 1999, ?)
         ON CONFLICT(user_id) DO UPDATE SET day = excluded.day, daily_sync_calls = 1999`,
      )
      .run(userId, today, new Date().toISOString());
    const last = await sync(env, token, { mutations: [] });
    expect(last.status).toBe(200);
    expect(last.json.daily.syncCallsUsed).toBe(2000);
    expect(last.json.daily.syncCallsRemaining).toBe(0);
    const over = await sync(env, token, { mutations: [] });
    expect(over.status).toBe(429);
    expect(over.json).toMatchObject({
      ok: false,
      error: 'sync_budget_exceeded',
      reason: 'sync_calls',
      daily: { syncCallsRemaining: 0 },
    });
    // Legacy writes still work (separate budget bucket: credits).
    const legacy = await api(env, token, 'PUT', '/v1/me/builds/legacy_0001', putBody(makeBuild('legacy')));
    expect(legacy.status).toBe(201);
  });

  it('fails closed with 503 cloud_backup_paused at global soft/hard storage and daily credit guards; reads stay available', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const soft = BACKUP_LIMITS.globalSoftPauseBytes; // 250 MiB
    const hard = BACKUP_LIMITS.globalHardPauseBytes; // 300 MiB
    db.raw.prepare('UPDATE backup_meta SET total_bytes = ? WHERE id = 1').run(soft);
    const pausedSoft = await sync(env, token, { mutations: [makePayload('build_0001')] });
    expect(pausedSoft.status).toBe(503);
    expect(pausedSoft.json).toMatchObject({
      ok: false,
      error: 'cloud_backup_paused',
      reason: 'storage_soft',
      global: { ok: false, paused: true },
    });
    expect(pausedSoft.json.retryAfter).toBeGreaterThan(0);
    expect(pausedSoft.json.resetsAt).toMatch(/T00:00:00\.000Z$/);
    expect(pausedSoft.res.headers.get('Retry-After')).toBe(String(pausedSoft.json.retryAfter));

    // Reads still work while paused.
    const usage = await api(env, token, 'GET', '/v1/me/backup/usage');
    expect(usage.status).toBe(200);
    expect(usage.json.global).toMatchObject({ ok: false, paused: true, reason: 'storage_soft' });
    const pull = await sync(env, token, { mutations: [] });
    expect(pull.status).toBe(200);
    expect(pull.json.global.paused).toBe(true);
    expect(pull.json.results).toEqual([]);

    // Legacy write is also paused, with the same error shape.
    const legacy = await api(env, token, 'PUT', '/v1/me/builds/legacy_0001', putBody(makeBuild('legacy')));
    expect(legacy.status).toBe(503);
    expect(legacy.json.error).toBe('cloud_backup_paused');

    db.raw.prepare('UPDATE backup_meta SET total_bytes = ? WHERE id = 1').run(hard);
    const pausedHard = await sync(env, token, { mutations: [makePayload('build_0001')] });
    expect(pausedHard.status).toBe(503);
    expect(pausedHard.json.reason).toBe('storage_hard');

    // Global daily 60k credit budget.
    const today = new Date().toISOString().slice(0, 10);
    db.raw
      .prepare('UPDATE backup_meta SET total_bytes = 0, day = ?, daily_write_credits = ? WHERE id = 1')
      .run(today, BACKUP_LIMITS.globalDailyWriteCredits);
    const pausedDaily = await sync(env, token, { mutations: [makePayload('build_0001')] });
    expect(pausedDaily.status).toBe(503);
    expect(pausedDaily.json.error).toBe('cloud_backup_paused');
    expect(pausedDaily.json.reason).toBe('daily_write_budget');
  });

  it('maps free-tier D1 limit errors to 503 cloud_backup_paused without crashing', async () => {
    const db = makeD1();
    const { token } = await seedUser(db, 'alice');
    const throwingDb = {
      prepare() {
        throw new Error('D1_ERROR: Exceeded maximum daily rows written budget');
      },
      batch() {
        throw new Error('D1_ERROR: Exceeded maximum daily rows written budget');
      },
    } as unknown as D1DatabaseLike;
    const env = makeEnv(db, { BACKUP_DB: throwingDb });
    const usage = await api(env, token, 'GET', '/v1/me/backup/usage');
    expect(usage.status).toBe(503);
    expect(usage.json).toMatchObject({
      ok: false,
      error: 'cloud_backup_paused',
      global: { ok: false, paused: true },
    });
    const push = await sync(env, token, { mutations: [makePayload('build_0001')] });
    expect(push.status).toBe(503);
    expect(push.json.error).toBe('cloud_backup_paused');
    expect(push.json.retryAfter).toBeGreaterThan(0);
  });

  it('charges legacy import a flat 8 credits so first-sign-in import still works', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'alice');
    const imports = Array.from({ length: 50 }, (_, i) => ({
      id: `import_${String(i).padStart(4, '0')}`,
      title: `Import ${i}`,
      build: { n: i },
    }));
    const imported = await api(env, token, 'POST', '/v1/me/builds/import', { builds: imports });
    expect(imported.status).toBe(200);
    expect(imported.json.created).toHaveLength(50);
    const row: any = db.raw
      .prepare('SELECT daily_credits, daily_sync_calls FROM backup_accounts WHERE user_id = ?')
      .get(userId);
    expect(Number(row.daily_credits)).toBe(8);
    expect(Number(row.daily_sync_calls)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Cron cleanup
// ---------------------------------------------------------------------------

describe('hourly backup cleanup (bounded)', () => {
  it('deletes expired mutations/trash/versions/tombstones with per-run bounds and reconciles counters', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId } = await seedUser(db, 'alice');
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    setNow(new Date(now).toISOString());
    const past = new Date(now - 60_000).toISOString();
    const future = new Date(now + 3600_000).toISOString();

    // 600 expired mutation rows -> 500 removed in run 1, 100 in run 2.
    const insMut = db.raw.prepare(
      `INSERT INTO backup_mutations (user_id, client_mutation_id, op, build_id, status, result_json, created_at, expires_at)
       VALUES (?, ?, 'put', 'build_0001', 200, '{}', ?, ?)`,
    );
    for (let i = 0; i < 600; i += 1) insMut.run(userId, `old_${i}`, past, past);

    // 105 expired trash rows (with a version each) -> 100 expired per run.
    for (let i = 0; i < 105; i += 1) {
      seedTrashRow(db, userId, `expired_${String(i).padStart(4, '0')}`, {
        bytes: 50,
        deletedAt: new Date(now - 40 * 24 * 3600 * 1000).toISOString(),
        expiresAt: past,
      });
      seedVersion(db, userId, `expired_${String(i).padStart(4, '0')}`, 1, 50);
    }

    // A build with 7 versions -> cleanup keeps 5 (removes 2), even though runtime keeps 5.
    seedActiveRow(db, userId, 'versioned_0001', { buildBytes: 10, metaBytes: 2 });
    for (let v = 1; v <= 7; v += 1) {
      seedVersion(db, userId, 'versioned_0001', v, 10, new Date(now - (10 - v) * 60_000).toISOString());
    }

    // 510 tombstones -> trim 10 to the 500 cap.
    for (let i = 0; i < 510; i += 1) {
      seedTombstone(db, userId, `tomb_${String(i).padStart(4, '0')}`, new Date(now - 10000 + i * 1000).toISOString());
    }

    // A non-expired mutation + fresh trash must survive.
    db.raw
      .prepare(
        `INSERT INTO backup_mutations (user_id, client_mutation_id, op, build_id, status, result_json, created_at, expires_at)
         VALUES (?, 'fresh_mut', 'put', 'build_0001', 200, '{}', ?, ?)`,
      )
      .run(userId, new Date(now).toISOString(), future);
    seedTrashRow(db, userId, 'fresh_trash_1', { bytes: 30, expiresAt: future });

    const first = await runBackupCleanup(db, now);
    expect(first.mutationsDeleted).toBe(500);
    expect(first.trashExpired).toBe(100);
    expect(first.expiredVersionsRemoved).toBe(2);
    // 10 seeded excess + 100 freshly expired trash rows converted to tombstones.
    expect(first.tombstonesRemoved).toBe(110);
    const afterFirst: any = db.raw
      .prepare('SELECT COUNT(*) AS c FROM backup_mutations WHERE user_id = ?')
      .get(userId);
    expect(Number(afterFirst.c)).toBe(101);
    const remainingTrash: any = db.raw
      .prepare(
        `SELECT COUNT(*) AS c FROM backup_builds
         WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL`,
      )
      .get(userId);
    expect(Number(remainingTrash.c)).toBe(6); // 5 expired left + 1 fresh
    const tombstones: any = db.raw
      .prepare(
        `SELECT COUNT(*) AS c FROM backup_builds
         WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NULL`,
      )
      .get(userId);
    expect(Number(tombstones.c)).toBe(500); // trimmed back to the 500 cap

    // Second run clears the remaining 100 old mutations and 5 expired trash rows;
    // the 5 newly expired tombstones push over the cap and get trimmed.
    const second = await runBackupCleanup(db, now);
    expect(second.mutationsDeleted).toBe(100);
    expect(second.trashExpired).toBe(5);
    expect(second.tombstonesRemoved).toBe(5);
    const finalMut: any = db.raw
      .prepare('SELECT COUNT(*) AS c FROM backup_mutations WHERE user_id = ?')
      .get(userId);
    expect(Number(finalMut.c)).toBe(1);
    const finalTomb: any = db.raw
      .prepare(
        `SELECT COUNT(*) AS c FROM backup_builds
         WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NULL`,
      )
      .get(userId);
    expect(Number(finalTomb.c)).toBe(500);
    const finalTrash: any = db.raw
      .prepare(
        `SELECT COUNT(*) AS c FROM backup_builds
         WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL`,
      )
      .get(userId);
    expect(Number(finalTrash.c)).toBe(1);
    // Versions for expired trash were deleted; the live build keeps 5.
    const expiredVersions: any = db.raw
      .prepare("SELECT COUNT(*) AS c FROM backup_versions WHERE user_id = ? AND build_id LIKE 'expired_%'")
      .get(userId);
    expect(Number(expiredVersions.c)).toBe(0);
    const liveVersions: any = db.raw
      .prepare("SELECT COUNT(*) AS c FROM backup_versions WHERE user_id = ? AND build_id = 'versioned_0001'")
      .get(userId);
    expect(Number(liveVersions.c)).toBe(5);

    const meta: any = db.raw.prepare('SELECT * FROM backup_meta WHERE id = 1').get();
    expect(meta.last_cleanup_at).toBe(new Date(now).toISOString());
    // Global counters reconciled to actual rows: 1 active + 1 fresh trash + 500
    // tombstones = 502 build rows, plus 5 versions on versioned_0001.
    expect(Number(meta.total_rows)).toBe(502 + 5);
    // 12 active bytes + 30 trash bytes + 50 version bytes.
    expect(Number(meta.total_bytes)).toBe(92);
  });

  it('runs bounded cleanup from the hourly scheduled handler', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId } = await seedUser(db, 'alice');
    const past = new Date(Date.now() - 60_000).toISOString();
    db.raw
      .prepare(
        `INSERT INTO backup_mutations (user_id, client_mutation_id, op, build_id, status, result_json, created_at, expires_at)
         VALUES (?, 'expired_mut', 'put', 'build_0001', 200, '{}', ?, ?)`,
      )
      .run(userId, past, past);
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('offline');
    }));
    await runScheduledWarmup(env);
    const meta: any = db.raw.prepare('SELECT last_cleanup_at FROM backup_meta WHERE id = 1').get();
    expect(meta.last_cleanup_at).toBeTruthy();
    const row: any = db.raw.prepare("SELECT COUNT(*) AS c FROM backup_mutations WHERE client_mutation_id = 'expired_mut'").get();
    expect(Number(row.c)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Dedupe + cheaper coalesced writes (migration 0002)
// ---------------------------------------------------------------------------

describe('cloud backup dedupe and cheaper coalesced writes', () => {
  it('canonical content hash includes title+build+meta and is key-order stable', async () => {
    const a = { z: [1, { b: 2, a: 1 }], a: 'x' };
    const b = { a: 'x', z: [1, { a: 1, b: 2 }] };
    const metaA = { b: 2, a: 1 };
    const metaB = { a: 1, b: 2 };
    expect(await backupContentHash('Dedupe', a, metaA)).toBe(
      await backupContentHash('Dedupe', b, metaB),
    );
    expect(await backupStoredContentHash('Dedupe', JSON.stringify(b), JSON.stringify(metaB))).toBe(
      await backupContentHash('Dedupe', a, metaA),
    );
    expect(await backupContentHash('Dedupe!', a, metaA)).not.toBe(
      await backupContentHash('Dedupe', a, metaA),
    );
    expect(await backupContentHash('Dedupe', a, { a: 1, b: 3 })).not.toBe(
      await backupContentHash('Dedupe', a, metaA),
    );
    expect(await backupContentHash('Dedupe', { a: 'y' }, metaA)).not.toBe(
      await backupContentHash('Dedupe', a, metaA),
    );
  });

  it('returns unchanged for identical active content with 0 credits and 0 mutation D1 writes', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const t0 = Date.parse('2026-12-29T10:00:00.000Z');
    setNow(new Date(t0).toISOString());
    const content = { z: [1, { b: 2, a: 1 }], a: 'x' };
    const meta = { b: 2, a: 1 };
    const created = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'create-1',
          op: 'put',
          buildId: 'dedupe_0001',
          title: 'Dedupe',
          build: content,
          meta,
        },
      ],
    });
    expect(created.status).toBe(200);
    expect(created.json.daily.creditsUsed).toBe(8);
    const storedHash = db.raw
      .prepare("SELECT content_hash FROM backup_builds WHERE id = 'dedupe_0001'")
      .get() as any;
    expect(storedHash.content_hash).toBe(await backupContentHash('Dedupe', content, meta));
    expect(String(storedHash.content_hash)).toMatch(/^[0-9a-f]{64}$/);

    const rec = recordingDb(db);
    const recEnv = makeEnv(db, { BACKUP_DB: rec.d1 });
    const reorderedContent = { a: 'x', z: [1, { a: 1, b: 2 }] };
    const reorderedMeta = { a: 1, b: 2 };
    const noop = await sync(recEnv, token, {
      mutations: [
        {
          clientMutationId: 'noop-1',
          op: 'put',
          buildId: 'dedupe_0001',
          baseVersion: 1,
          title: 'Dedupe',
          build: reorderedContent,
          meta: reorderedMeta,
        },
      ],
    });
    expect(noop.status).toBe(200);
    expect(noop.json.results[0]).toMatchObject({
      clientMutationId: 'noop-1',
      status: 200,
      ok: true,
      created: false,
      unchanged: true,
      item: { id: 'dedupe_0001', version: 1, title: 'Dedupe' },
    });
    expect(noop.json.daily.creditsUsed).toBe(8);
    expect(noop.json.daily.syncCallsUsed).toBe(2);
    const globalRow = db.raw
      .prepare('SELECT daily_write_credits FROM backup_meta WHERE id = 1')
      .get() as any;
    expect(Number(globalRow.daily_write_credits)).toBe(8);
    const mutationWrites = rec.runs.filter(
      (q) =>
        /^(INSERT|UPDATE|DELETE)/i.test(q) &&
        /backup_(builds|versions|mutations)\b/.test(q),
    );
    expect(mutationWrites).toEqual([]);
    const versions = await api(env, token, 'GET', '/v1/me/builds/dedupe_0001/versions');
    expect(versions.json.items.map((i: any) => i.version)).toEqual([1]);
    expect(versions.json.count).toBe(1);
    const noopRow = db.raw
      .prepare("SELECT COUNT(*) AS c FROM backup_mutations WHERE client_mutation_id = 'noop-1'")
      .get() as any;
    expect(Number(noopRow.c)).toBe(0);

    // Replaying the un-stored no-op client id still recomputes for free.
    const replay = await sync(recEnv, token, {
      mutations: [
        {
          clientMutationId: 'noop-1',
          op: 'put',
          buildId: 'dedupe_0001',
          baseVersion: 1,
          title: 'Dedupe',
          build: reorderedContent,
          meta: reorderedMeta,
        },
      ],
    });
    expect(replay.json.results[0]).toMatchObject({ ok: true, unchanged: true, created: false });
    expect(replay.json.daily.creditsUsed).toBe(8);

    // Identical create-shaped retry (baseVersion null) also resolves to unchanged.
    const noopCreate = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'noop-create-null',
          op: 'put',
          buildId: 'dedupe_0001',
          title: 'Dedupe',
          build: content,
          meta,
        },
      ],
    });
    expect(noopCreate.json.results[0]).toMatchObject({
      status: 200,
      ok: true,
      created: false,
      unchanged: true,
      item: { version: 1 },
    });
    expect(noopCreate.json.daily.creditsUsed).toBe(8);
  });

  it('charges 8 for create, 2 for a coalesced update inside 15 minutes, then 8 for a new window (global full weight)', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const t0 = Date.parse('2026-12-29T10:00:00.000Z');
    setNow(new Date(t0).toISOString());
    const created = await sync(env, token, { mutations: [makePayload('build_0001', 'v1')] });
    expect(created.json.daily.creditsUsed).toBe(8);
    const globalCredits = () =>
      Number(
        (db.raw.prepare('SELECT daily_write_credits FROM backup_meta WHERE id = 1').get() as any)
          .daily_write_credits,
      );
    expect(globalCredits()).toBe(8);

    setNow(new Date(t0 + 5 * 60 * 1000).toISOString());
    const coalesced = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'up-coalesce',
          op: 'put',
          buildId: 'build_0001',
          baseVersion: 1,
          title: 'Coalesce v2',
          build: makeBuild('coalesce-v2'),
        },
      ],
    });
    expect(coalesced.status).toBe(200);
    expect(coalesced.json.results[0]).toMatchObject({
      status: 200,
      ok: true,
      created: false,
      coalesced: true,
      item: { id: 'build_0001', version: 2, title: 'Coalesce v2' },
    });
    expect(coalesced.json.daily.creditsUsed).toBe(10);
    expect(coalesced.json.daily.creditsRemaining).toBe(190);
    expect(globalCredits()).toBe(16);
    let versions = await api(env, token, 'GET', '/v1/me/builds/build_0001/versions');
    expect(versions.json.items.map((i: any) => i.version)).toEqual([2]);
    expect(versions.json.count).toBe(1);

    setNow(new Date(t0 + 25 * 60 * 1000).toISOString());
    const fresh = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'up-new-window',
          op: 'put',
          buildId: 'build_0001',
          baseVersion: 2,
          title: 'Fresh v3',
          build: makeBuild('fresh-v3'),
        },
      ],
    });
    expect(fresh.status).toBe(200);
    expect(fresh.json.results[0]).toMatchObject({
      status: 200,
      ok: true,
      created: false,
      item: { id: 'build_0001', version: 3 },
    });
    expect(fresh.json.results[0].coalesced).toBeUndefined();
    expect(fresh.json.daily.creditsUsed).toBe(18);
    expect(globalCredits()).toBe(24);
    versions = await api(env, token, 'GET', '/v1/me/builds/build_0001/versions');
    expect(versions.json.items.map((i: any) => i.version)).toEqual([3, 2]);
    expect(versions.json.count).toBe(2);

    // No-op after coalesced updates stays free and keeps version 3.
    const noop = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'noop-after-v3',
          op: 'put',
          buildId: 'build_0001',
          baseVersion: 3,
          title: 'Fresh v3',
          build: makeBuild('fresh-v3'),
        },
      ],
    });
    expect(noop.json.results[0]).toMatchObject({ ok: true, unchanged: true, item: { version: 3 } });
    expect(noop.json.daily.creditsUsed).toBe(18);
    expect(globalCredits()).toBe(24);
  });

  it('charges 0 credits for failures, conflicts and already-deleted/purged states', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const t0 = Date.parse('2026-12-29T10:00:00.000Z');
    setNow(new Date(t0).toISOString());
    const created = await sync(env, token, { mutations: [makePayload('build_fail')] });
    expect(created.json.daily.creditsUsed).toBe(8);
    const globalCredits = () =>
      Number(
        (db.raw.prepare('SELECT daily_write_credits FROM backup_meta WHERE id = 1').get() as any)
          .daily_write_credits,
      );
    expect(globalCredits()).toBe(8);

    const failed = await sync(env, token, {
      mutations: [
        { clientMutationId: 'f-stale-put', op: 'put', buildId: 'build_fail', baseVersion: 9, title: 'Stale', build: makeBuild('stale') },
        { clientMutationId: 'f-create-existing', op: 'put', buildId: 'build_fail', title: 'Dup', build: makeBuild('dup') },
        { clientMutationId: 'f-stale-del', op: 'delete', buildId: 'build_fail', baseVersion: 9 },
        { clientMutationId: 'f-stale-restore', op: 'restore', buildId: 'build_fail', version: 1, baseVersion: 9 },
        { clientMutationId: 'f-purge-active', op: 'purge', buildId: 'build_fail' },
        { clientMutationId: 'f-put-missing', op: 'put', buildId: 'missing_0001', baseVersion: 1, title: 'Missing', build: makeBuild('missing') },
        { clientMutationId: 'f-del-missing', op: 'delete', buildId: 'missing_0001' },
        { clientMutationId: 'f-restore-missing', op: 'restore', buildId: 'missing_0001', fromTrash: true, baseVersion: 1 },
        { clientMutationId: 'f-purge-missing', op: 'purge', buildId: 'missing_0001' },
        { clientMutationId: 'f-expired-version', op: 'restore', buildId: 'build_fail', version: 99, baseVersion: 1 },
      ],
    });
    expect(failed.status).toBe(200);
    expect(failed.json.results.map((r: any) => r.status)).toEqual([
      409, 409, 409, 409, 409, 404, 404, 404, 404, 410,
    ]);
    expect(failed.json.daily.creditsUsed).toBe(8);
    expect(globalCredits()).toBe(8);
    expect(failed.json.items.find((i: any) => i.id === 'missing_0001')).toBeUndefined();

    // Delete -> alreadyDeleted -> purge -> alreadyPurged -> alreadyDeleted tombstone all cost once.
    const del = await sync(env, token, {
      mutations: [{ clientMutationId: 'd1', op: 'delete', buildId: 'build_fail', baseVersion: 1 }],
    });
    expect(del.json.results[0]).toMatchObject({ status: 200, ok: true, alreadyDeleted: false });
    expect(del.json.daily.creditsUsed).toBe(12);
    const delAgain = await sync(env, token, {
      mutations: [{ clientMutationId: 'd2', op: 'delete', buildId: 'build_fail', baseVersion: 2 }],
    });
    expect(delAgain.json.results[0]).toMatchObject({ status: 200, ok: true, alreadyDeleted: true });
    expect(delAgain.json.daily.creditsUsed).toBe(12);
    const purged = await sync(env, token, {
      mutations: [{ clientMutationId: 'p1', op: 'purge', buildId: 'build_fail' }],
    });
    expect(purged.json.results[0]).toMatchObject({ status: 200, ok: true, purged: true, alreadyPurged: false });
    expect(purged.json.daily.creditsUsed).toBe(16);
    const purgedAgain = await sync(env, token, {
      mutations: [{ clientMutationId: 'p2', op: 'purge', buildId: 'build_fail' }],
    });
    expect(purgedAgain.json.results[0]).toMatchObject({ status: 200, ok: true, purged: false, alreadyPurged: true });
    expect(purgedAgain.json.daily.creditsUsed).toBe(16);
    const delTomb = await sync(env, token, {
      mutations: [{ clientMutationId: 'd3', op: 'delete', buildId: 'build_fail', baseVersion: 3 }],
    });
    expect(delTomb.json.results[0]).toMatchObject({ status: 200, ok: true, alreadyDeleted: true });
    expect(delTomb.json.daily.creditsUsed).toBe(16);
    expect(globalCredits()).toBe(16);
  });

  it('lazily hashes migrated rows with NULL content_hash without rewriting them on read/no-op', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'alice');
    const t0 = Date.parse('2026-12-29T10:00:00.000Z');
    setNow(new Date(t0).toISOString());
    const build = makeBuild('lazy');
    const meta = { k: 'v' };
    const created = await sync(env, token, {
      mutations: [
        { clientMutationId: 'lazy-create', op: 'put', buildId: 'lazy_00001', title: 'Lazy', build, meta },
      ],
    });
    expect(created.json.daily.creditsUsed).toBe(8);
    db.raw
      .prepare("UPDATE backup_builds SET content_hash = NULL WHERE user_id = ? AND id = 'lazy_00001'")
      .run(userId);
    const rec = recordingDb(db);
    const recEnv = makeEnv(db, { BACKUP_DB: rec.d1 });
    const reordered = {
      party: [{ creatureId: 'creature_lazy' }],
      specializationId: 'spec:cleric',
      name: 'Build lazy',
      id: 'local_lazy',
    };
    const noop = await sync(recEnv, token, {
      mutations: [
        {
          clientMutationId: 'lazy-noop',
          op: 'put',
          buildId: 'lazy_00001',
          baseVersion: 1,
          title: 'Lazy',
          build: reordered,
          meta,
        },
      ],
    });
    expect(noop.json.results[0]).toMatchObject({
      status: 200,
      ok: true,
      created: false,
      unchanged: true,
      item: { id: 'lazy_00001', version: 1 },
    });
    expect(noop.json.daily.creditsUsed).toBe(8);
    let row: any = db.raw
      .prepare("SELECT content_hash, version FROM backup_builds WHERE id = 'lazy_00001'")
      .get();
    // Lazy hash computed from stored JSON in memory; no backfill write on no-op.
    expect(row.content_hash).toBeNull();
    expect(Number(row.version)).toBe(1);
    expect(
      rec.runs.filter((q) => /^(INSERT|UPDATE|DELETE)/i.test(q) && /backup_builds/.test(q)),
    ).toEqual([]);

    // Next real write persists the canonical hash.
    setNow(new Date(t0 + 20 * 60 * 1000).toISOString());
    const changedBuild = makeBuild('lazy-v2');
    const updated = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'lazy-update',
          op: 'put',
          buildId: 'lazy_00001',
          baseVersion: 1,
          title: 'Lazy',
          build: changedBuild,
          meta,
        },
      ],
    });
    expect(updated.json.results[0]).toMatchObject({ status: 200, ok: true, item: { version: 2 } });
    expect(updated.json.daily.creditsUsed).toBe(16);
    row = db.raw
      .prepare("SELECT content_hash, version FROM backup_builds WHERE id = 'lazy_00001'")
      .get() as any;
    expect(Number(row.version)).toBe(2);
    expect(row.content_hash).toBe(await backupContentHash('Lazy', changedBuild, meta));
  });

  it('refunds account and global credits when a predicted write loses a race and writes nothing', async () => {
    const db = makeD1();
    const { userId, token } = await seedUser(db, 'alice');
    const t0 = Date.parse('2026-12-29T10:00:00.000Z');
    setNow(new Date(t0).toISOString());
    const nowIso = new Date(t0).toISOString();
    const race = raceCreateDb(db, userId, new Set(['race_build_1', 'race_build_2']), nowIso);
    const env = makeEnv(db, { BACKUP_DB: race.d1 });
    const batch = await sync(env, token, {
      mutations: [
        { clientMutationId: 'race-1', op: 'put', buildId: 'race_build_1', title: 'Race', build: makeBuild('race') },
        { clientMutationId: 'ok-1', op: 'put', buildId: 'ok_build_01', title: 'Ok', build: makeBuild('ok') },
      ],
    });
    expect(batch.status).toBe(200);
    expect(batch.json.results[0]).toMatchObject({
      status: 409,
      ok: false,
      error: 'version_conflict',
      server: { id: 'race_build_1', version: 1, title: 'Race winner' },
    });
    expect(batch.json.results[1]).toMatchObject({ status: 200, ok: true, created: true });
    expect(race.injected).toEqual(['race_build_1']);
    expect(batch.json.daily.creditsUsed).toBe(8);
    expect(batch.json.daily.syncCallsUsed).toBe(1);
    const accountRow = db.raw
      .prepare('SELECT daily_credits FROM backup_accounts WHERE user_id = ?')
      .get(userId) as any;
    expect(Number(accountRow.daily_credits)).toBe(8);
    const globalRow = db.raw
      .prepare('SELECT daily_write_credits FROM backup_meta WHERE id = 1')
      .get() as any;
    expect(Number(globalRow.daily_write_credits)).toBe(8);
    const raceBuildRow = db.raw
      .prepare("SELECT build_json FROM backup_builds WHERE id = 'race_build_1'")
      .get() as any;
    expect(JSON.parse(raceBuildRow.build_json)).toEqual({ race: 'race_build_1' });

    // Sole raced create reserves 8 account/global then refunds both back to 0 delta.
    const sole = await sync(env, token, {
      mutations: [
        { clientMutationId: 'race-2', op: 'put', buildId: 'race_build_2', title: 'Race 2', build: makeBuild('race2') },
      ],
    });
    expect(sole.json.results[0]).toMatchObject({ status: 409, ok: false, error: 'version_conflict' });
    expect(sole.json.daily.creditsUsed).toBe(8);
    const accountAfter = db.raw
      .prepare('SELECT daily_credits FROM backup_accounts WHERE user_id = ?')
      .get(userId) as any;
    expect(Number(accountAfter.daily_credits)).toBe(8);
    const globalAfter = db.raw
      .prepare('SELECT daily_write_credits FROM backup_meta WHERE id = 1')
      .get() as any;
    expect(Number(globalAfter.daily_write_credits)).toBe(8);
  });

  it('applies migration 0002 to existing rows (lazy NULL hash) and rejects duplicate DDL without data loss', async () => {
    const baseSql =
      (fs.readFileSync('migrations/0001_init.sql', 'utf8') as string) +
      '\n' +
      (fs.readFileSync('migrations/0002_accounts.sql', 'utf8') as string) +
      '\n' +
      (fs.readFileSync('migrations_backup/0001_cloud_backup.sql', 'utf8') as string);
    const dedupeSql = fs.readFileSync('migrations_backup/0002_backup_dedupe.sql', 'utf8') as string;
    expect(dedupeSql).toMatch(/ALTER TABLE backup_builds ADD COLUMN content_hash TEXT/i);
    expect(dedupeSql).not.toMatch(/\b(DROP|DELETE|UPDATE)\b/i);
    const db = new SqliteD1(baseSql);
    const env = makeEnv(db);
    const { userId, token } = await seedUser(db, 'alice');
    const t0 = Date.parse('2026-12-29T10:00:00.000Z');
    setNow(new Date(t0).toISOString());
    const build = makeBuild('migrated');
    const buildJson = JSON.stringify(build);
    const metaJson = '{}';
    db.raw
      .prepare(
        `INSERT INTO backup_builds (
           user_id, id, title, build_json, meta_json, version, build_bytes, meta_bytes,
           created_at, updated_at, deleted_at, trash_expires_at
         ) VALUES (?, 'migrate_0001', 'Migrated', ?, ?, 1, ?, 2, ?, ?, NULL, NULL)`,
      )
      .run(userId, buildJson, metaJson, jsonBytes(build), new Date(t0).toISOString(), new Date(t0).toISOString());

    db.raw.exec(dedupeSql);
    const columns = db.raw.prepare('PRAGMA table_info(backup_builds)').all() as any[];
    expect(columns.some((c) => c.name === 'content_hash')).toBe(true);
    let row: any = db.raw
      .prepare("SELECT content_hash, version FROM backup_builds WHERE id = 'migrate_0001'")
      .get();
    expect(row.content_hash).toBeNull();
    expect(Number(row.version)).toBe(1);

    const noop = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'mig-noop',
          op: 'put',
          buildId: 'migrate_0001',
          baseVersion: 1,
          title: 'Migrated',
          build,
          meta: {},
        },
      ],
    });
    expect(noop.json.results[0]).toMatchObject({
      status: 200,
      ok: true,
      created: false,
      unchanged: true,
      item: { id: 'migrate_0001', version: 1 },
    });
    expect(noop.json.daily.creditsUsed).toBe(0);
    row = db.raw
      .prepare("SELECT content_hash, version FROM backup_builds WHERE id = 'migrate_0001'")
      .get();
    expect(row.content_hash).toBeNull();
    expect(Number(row.version)).toBe(1);

    // D1 tracks applied migrations; re-running 0002 fails safely with no data change.
    expect(() => db.raw.exec(dedupeSql)).toThrow(/duplicate column/i);
    row = db.raw
      .prepare("SELECT content_hash, version FROM backup_builds WHERE id = 'migrate_0001'")
      .get();
    expect(row.content_hash).toBeNull();
    expect(Number(row.version)).toBe(1);

    setNow(new Date(t0 + 20 * 60 * 1000).toISOString());
    const changedBuild = makeBuild('migrated-v2');
    const changed = await sync(env, token, {
      mutations: [
        {
          clientMutationId: 'mig-change',
          op: 'put',
          buildId: 'migrate_0001',
          baseVersion: 1,
          title: 'Migrated',
          build: changedBuild,
          meta: {},
        },
      ],
    });
    expect(changed.json.results[0]).toMatchObject({
      status: 200,
      ok: true,
      created: false,
      item: { version: 2 },
    });
    expect(changed.json.daily.creditsUsed).toBe(8);
    row = db.raw
      .prepare("SELECT content_hash, version FROM backup_builds WHERE id = 'migrate_0001'")
      .get() as any;
    expect(Number(row.version)).toBe(2);
    expect(row.content_hash).toBe(await backupContentHash('Migrated', changedBuild, {}));
  });

  it('stays compatible with v4.13 payload/response shapes and keeps free-tier limits intact', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const { token } = await seedUser(db, 'alice');
    const t0 = Date.parse('2026-12-29T10:00:00.000Z');
    setNow(new Date(t0).toISOString());
    const first = await sync(env, token, { mutations: [makePayload('compat_0001')] });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({
      ok: true,
      latestUpdatedAt: expect.any(String),
      hasMore: false,
      nextSince: null,
      global: { ok: true, paused: false },
    });
    expect(first.json.results[0]).toMatchObject({
      clientMutationId: 'mut_compat_0001_one',
      status: 200,
      ok: true,
      created: true,
      item: { id: 'compat_0001', version: 1, title: 'Build one' },
    });
    expect(first.json.limits).toMatchObject({
      maxActiveBuilds: 150,
      maxActiveBytes: 4 * 1024 * 1024,
      maxBuildBytes: 256 * 1024,
      maxMetaBytes: 32 * 1024,
      maxVersionsPerBuild: 5,
      versionCoalesceMinutes: 15,
      trashRetentionDays: 30,
      maxTotalBytes: 16 * 1024 * 1024,
      maxHistoryBytes: 8 * 1024 * 1024,
      maxTrashBytes: 4 * 1024 * 1024,
      maxTombstones: 500,
      maxMutationsPerSync: 10,
      dailyWriteCredits: 200,
      dailySyncCalls: 2000,
    });
    const noop = await sync(env, token, {
      mutations: [{ ...makePayload('compat_0001'), clientMutationId: 'compat-noop', baseVersion: 1 }],
    });
    expect(noop.json.results[0]).toMatchObject({
      clientMutationId: 'compat-noop',
      status: 200,
      ok: true,
      created: false,
      unchanged: true,
      item: { id: 'compat_0001', version: 1 },
    });
    expect(noop.json.daily.creditsUsed).toBe(8);
    const legacy = await api(
      env,
      token,
      'PUT',
      '/v1/me/builds/legacy_0001',
      putBody(makeBuild('legacy')),
    );
    expect(legacy.status).toBe(201);
    expect(legacy.json).toMatchObject({
      ok: true,
      created: true,
      item: { id: 'legacy_0001', version: 1 },
    });
  });
});
