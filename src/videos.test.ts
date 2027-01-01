import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-ignore - Node builtin has no bundled types in this minimal tsconfig.
import fs from 'node:fs';
import { handleRequest } from './index';
import { SqliteD1 } from './test_d1';
import { sha256Hex } from './atlas';
import { PBKDF2_ITERATIONS } from './accounts';
import {
  VIDEO_CACHE_META_KEY,
  VIDEO_FLAG_RATE_LIMITS,
  VIDEO_LIST_KV_KEY,
  VIDEO_OEMBED_TIMEOUT_MS,
  parseYouTubeId,
  youtubeOEmbedUrl,
  type VideoRow,
} from './videos';
import type { Env, KVNamespaceLike } from './core';

const MIGRATION_0001 = fs.readFileSync('migrations/0001_init.sql', 'utf8') as string;
const MIGRATION_0002 = fs.readFileSync('migrations/0002_accounts.sql', 'utf8') as string;
const MIGRATION_0003 = fs.readFileSync('migrations/0003_submission_edits.sql', 'utf8') as string;
const MIGRATION_0004 = fs.readFileSync('migrations/0004_videos.sql', 'utf8') as string;
const MIGRATION_0005 = fs.readFileSync('migrations/0005_seed_videos.sql', 'utf8') as string;

const MIGRATION_SQL = [MIGRATION_0001, MIGRATION_0002, MIGRATION_0003, MIGRATION_0004, MIGRATION_0005].join('\n');

const ADMIN_TOKEN = 'test-admin-token-value';
const DEFAULT_IP = '203.0.113.10';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

async function api(
  env: Env,
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; res: Response }> {
  const merged: Record<string, string> = { 'CF-Connecting-IP': DEFAULT_IP, ...headers };
  let request: Request;
  if (body === undefined) {
    request = req(path, { method, headers: merged });
  } else if (typeof body === 'string') {
    request = req(path, {
      method,
      headers: { 'Content-Type': 'application/json', ...merged },
      body,
    });
  } else {
    request = jsonReq(path, method, body, headers);
  }
  const res = await handleRequest(request, env);
  return { status: res.status, json: await res.json(), res };
}

function seedVideo(
  db: SqliteD1,
  overrides: Partial<VideoRow> & { id: string },
): VideoRow {
  const row: VideoRow = {
    title: `Title ${overrides.id}`,
    creator: `Creator ${overrides.id}`,
    creator_url: `https://www.youtube.com/@${overrides.id}`,
    description: 'Seeded description',
    category: 'guides',
    duration_seconds: 600,
    recorded_on: '2026-05-01',
    tags: '["alpha"]',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
  db.raw
    .prepare(
      `INSERT INTO videos (id, title, creator, creator_url, description, category, duration_seconds, recorded_on, tags, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.title,
      row.creator,
      row.creator_url,
      row.description,
      row.category,
      row.duration_seconds,
      row.recorded_on,
      row.tags,
      row.created_at,
      row.updated_at,
    );
  return row;
}

/** Clears the 0005 seeded catalog for tests that assert on an isolated fixture catalog. */
function clearVideos(db: SqliteD1): void {
  db.raw.prepare('DELETE FROM video_flags').run();
  db.raw.prepare('DELETE FROM videos').run();
}

async function seedUser(
  db: SqliteD1,
  username: string,
  displayName: string = username,
): Promise<{ userId: string; token: string }> {
  const userId = `usr_${(await sha256Hex(`video-user:${username}`)).slice(0, 24)}`;
  const token = `seedtoken_${(await sha256Hex(`video-token:${username}`)).slice(0, 40)}`;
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
      displayName,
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

function installOEmbedMock(
  payload: Record<string, unknown> = {
    title: 'OEmbed Title',
    author_name: 'OEmbed Creator',
    author_url: 'https://www.youtube.com/@oembed',
  },
  options: { ok?: boolean; reject?: boolean } = {},
) {
  const calls: string[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (options.reject) throw new Error('network down');
    return new Response(JSON.stringify(payload), {
      status: options.ok === false ? 500 : 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls };
}

const FULL_VIDEO_BODY = {
  url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  title: 'Full Title',
  creator: 'Full Creator',
  creatorUrl: 'https://www.youtube.com/@fullcreator',
  description: 'Full description',
  category: 'guides',
  durationSeconds: 1234,
  recordedOn: '2026-06-15',
  tags: ['Beginner', 'beginner', 'Story'],
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

describe('migrations/0004_videos.sql', () => {
  it('applies cleanly, is idempotent, and enforces schema constraints', () => {
    const db = new SqliteD1([MIGRATION_0001, MIGRATION_0002, MIGRATION_0003].join('\n'));
    db.exec(MIGRATION_0004);
    // Re-applying the additive migration must not fail or drop rows.
    db.exec(MIGRATION_0004);

    const tables = (
      db.raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('videos', 'video_flags') ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(tables).toEqual(['video_flags', 'videos']);

    db.raw
      .prepare(
        `INSERT INTO videos (id, title, creator, creator_url, description, category, duration_seconds, recorded_on, tags, created_at, updated_at)
         VALUES ('dQw4w9WgXcQ', 'T', 'C', NULL, '', 'community', 60, '2026-01-01', '["tag"]', 'now', 'now')`,
      )
      .run();
    expect(() => {
      db.raw
        .prepare(
          `INSERT INTO videos (id, title, creator, description, category, tags, created_at, updated_at)
           VALUES ('badcategory', 'T', 'C', '', 'vlogs', '[]', 'now', 'now')`,
        )
        .run();
    }).toThrow();

    db.raw
      .prepare(
        `INSERT INTO video_flags (id, video_id, account_id, reason, note, created_at, updated_at)
         VALUES ('flg_1', 'dQw4w9WgXcQ', 'usr_1', 'other', NULL, 'now', 'now')`,
      )
      .run();
    expect(() => {
      db.raw
        .prepare(
          `INSERT INTO video_flags (id, video_id, account_id, reason, note, created_at, updated_at)
           VALUES ('flg_2', 'dQw4w9WgXcQ', 'usr_1', 'outdated', NULL, 'now', 'now')`,
        )
        .run();
    }).toThrow();
    expect(() => {
      db.raw
        .prepare(
          `INSERT INTO video_flags (id, video_id, account_id, reason, note, created_at, updated_at)
           VALUES ('flg_3', 'dQw4w9WgXcQ', 'usr_2', 'bad-reason', NULL, 'now', 'now')`,
        )
        .run();
    }).toThrow();

    // Existing row survives a third idempotent apply.
    db.exec(MIGRATION_0004);
    expect((db.raw.prepare('SELECT COUNT(*) AS c FROM videos').get() as { c: number }).c).toBe(1);
  });
});

describe('migrations/0005_seed_videos.sql', () => {
  it('seeds all 18 starter videos idempotently without overwriting owner edits', () => {
    const db = new SqliteD1([MIGRATION_0001, MIGRATION_0002, MIGRATION_0003, MIGRATION_0004].join('\n'));
    db.exec(MIGRATION_0005);
    const count = () => (db.raw.prepare('SELECT COUNT(*) AS c FROM videos').get() as { c: number }).c;
    expect(count()).toBe(18);

    // Re-applying must not fail, duplicate or overwrite edits.
    db.raw.prepare("UPDATE videos SET title = 'Owner edited title' WHERE id = 'UdgUEuaYx_8'").run();
    db.exec(MIGRATION_0005);
    expect(count()).toBe(18);
    const edited = db.raw
      .prepare("SELECT title FROM videos WHERE id = 'UdgUEuaYx_8'")
      .get() as { title: string };
    expect(edited.title).toBe('Owner edited title');

    const trailer = db.raw
      .prepare("SELECT creator, category, duration_seconds, recorded_on, tags, created_at, updated_at FROM videos WHERE id = '-z_JTU3t0Ws'")
      .get() as {
        creator: string; category: string; duration_seconds: number; recorded_on: string;
        tags: string; created_at: string; updated_at: string;
      };
    expect(trailer).toEqual({
      creator: 'Thylacine Studios',
      category: 'news',
      duration_seconds: 206,
      recorded_on: '2021-03-04',
      tags: '["Official","Trailer","Thylacine Studios","Release"]',
      created_at: '2027-01-01T00:00:00.000Z',
      updated_at: '2027-01-01T00:00:00.000Z',
    });

    const categories = (
      db.raw.prepare('SELECT DISTINCT category FROM videos ORDER BY category').all() as Array<{ category: string }>
    ).map((row) => row.category);
    expect(categories).toEqual(['builds', 'community', 'guides', 'news', 'runs']);
    const badTags = db.raw
      .prepare("SELECT COUNT(*) AS c FROM videos WHERE json_valid(tags) = 0 OR json_type(tags) != 'array'")
      .get() as { c: number };
    expect(badTags.c).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Public list, shapes, cache
// ---------------------------------------------------------------------------

describe('GET /v1/videos', () => {
  it('returns camelCase public items sorted recorded_on DESC (nulls last), created_at DESC, and caches in KV', async () => {
    const db = makeD1();
    clearVideos(db);
    const { kv, store, puts, deletes } = makeKv();
    const env = makeEnv(db, kv);
    const base = { creator_url: null, description: '', duration_seconds: null, tags: '[]' };

    seedVideo(db, {
      ...base,
      id: 'aaaaaaaaaaa',
      title: 'A',
      creator: 'CA',
      recorded_on: '2026-03-01',
      created_at: '2026-01-01T00:00:00.000Z',
      tags: '["one","two"]',
      duration_seconds: 90,
      creator_url: 'https://www.youtube.com/@a',
      description: 'desc A',
      category: 'builds',
    });
    seedVideo(db, {
      ...base,
      id: 'bbbbbbbbbbb',
      title: 'B',
      creator: 'CB',
      recorded_on: null,
      created_at: '2026-05-01T00:00:00.000Z',
    });
    seedVideo(db, {
      ...base,
      id: 'ccccccccccc',
      title: 'C',
      creator: 'CC',
      recorded_on: '2026-06-01',
      created_at: '2026-02-01T00:00:00.000Z',
    });
    seedVideo(db, {
      ...base,
      id: 'ddddddddddd',
      title: 'D',
      creator: 'CD',
      recorded_on: '2026-03-01',
      created_at: '2026-03-02T00:00:00.000Z',
    });

    const first = await api(env, '/v1/videos');
    expect(first.status).toBe(200);
    expect(first.json.ok).toBe(true);
    expect(first.json.cached).toBe(false);
    expect(first.json.videos.map((v: any) => v.id)).toEqual([
      'ccccccccccc',
      'ddddddddddd',
      'aaaaaaaaaaa',
      'bbbbbbbbbbb',
    ]);

    const a = first.json.videos.find((v: any) => v.id === 'aaaaaaaaaaa');
    expect(a).toEqual({
      id: 'aaaaaaaaaaa',
      title: 'A',
      creator: 'CA',
      creatorUrl: 'https://www.youtube.com/@a',
      description: 'desc A',
      category: 'builds',
      durationSeconds: 90,
      recordedOn: '2026-03-01',
      tags: ['one', 'two'],
      addedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const b = first.json.videos.find((v: any) => v.id === 'bbbbbbbbbbb');
    expect(b.recordedOn).toBeNull();
    expect(b.durationSeconds).toBeNull();
    expect(b.creatorUrl).toBeNull();
    expect(b.tags).toEqual([]);
    for (const v of first.json.videos) {
      expect(v).not.toHaveProperty('flags');
      expect(v).not.toHaveProperty('flagCount');
      expect(v).not.toHaveProperty('creator_url');
      expect(v).not.toHaveProperty('recorded_on');
    }

    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe(VIDEO_LIST_KV_KEY);
    expect(store.has(VIDEO_LIST_KV_KEY)).toBe(true);

    // Second read is served from KV (no extra puts/cache write).
    const second = await api(env, '/v1/videos');
    expect(second.status).toBe(200);
    expect(second.json.cached).toBe(true);
    expect(second.json.videos.map((v: any) => v.id)).toEqual(
      first.json.videos.map((v: any) => v.id),
    );
    expect(puts).toHaveLength(1);
    expect(deletes).toEqual([]);

    // Admin write invalidates the cached document + bumps D1 cache version.
    const patch = await api(
      env,
      '/v1/admin/videos/aaaaaaaaaaa',
      'PATCH',
      { title: 'A updated' },
      adminHeaders(),
    );
    expect(patch.status).toBe(200);
    expect(deletes).toContain(VIDEO_LIST_KV_KEY);
    expect(store.has(VIDEO_LIST_KV_KEY)).toBe(false);
    const meta = db.raw
      .prepare('SELECT version FROM cache_meta WHERE key = ?')
      .get(VIDEO_CACHE_META_KEY) as { version: number };
    expect(meta.version).toBeGreaterThanOrEqual(2);

    const third = await api(env, '/v1/videos');
    expect(third.status).toBe(200);
    expect(third.json.cached).toBe(false);
    expect(third.json.videos.find((v: any) => v.id === 'aaaaaaaaaaa').title).toBe('A updated');
  });

  it('serves the 18 seeded starter videos from a fresh migrated database, newest first', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    const res = await api(env, '/v1/videos');
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.videos).toHaveLength(18);
    expect(new Set(res.json.videos.map((v: any) => v.id)).size).toBe(18);
    expect(res.json.videos[0].id).toBe('_gx5SrYApG8');
    expect(res.json.videos.map((v: any) => v.category)).toEqual(
      expect.arrayContaining(['guides', 'builds', 'runs', 'news', 'community']),
    );
    const trailer = res.json.videos.find((v: any) => v.id === '-z_JTU3t0Ws');
    expect(trailer).toMatchObject({
      title: 'Siralim Ultimate Trailer',
      creator: 'Thylacine Studios',
      creatorUrl: 'https://www.youtube.com/@ThylacineStudios',
      category: 'news',
      durationSeconds: 206,
      recordedOn: '2021-03-04',
      addedAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    });
    expect(trailer.tags).toEqual(['Official', 'Trailer', 'Thylacine Studios', 'Release']);
    expect(res.json.videos.filter((v: any) => v.tags.some((t: string) => t.toLowerCase() === 'official'))).toHaveLength(1);
  });

  it('ignores expired or mismatched cache documents and respects refresh=1', async () => {
    const db = makeD1();
    const { kv, store, puts } = makeKv();
    const env = makeEnv(db, kv);
    seedVideo(db, { id: 'aaaaaaaaaaa', recorded_on: '2026-01-01' });

    await api(env, '/v1/videos');
    expect(puts).toHaveLength(1);
    const stored = JSON.parse(store.get(VIDEO_LIST_KV_KEY)!) as Record<string, any>;
    stored.capturedAt = '2020-01-01T00:00:00.000Z';
    store.set(VIDEO_LIST_KV_KEY, JSON.stringify(stored));

    const refreshed = await api(env, '/v1/videos');
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.cached).toBe(false);
    expect(puts).toHaveLength(2);

    const forced = await api(env, '/v1/videos?refresh=1');
    expect(forced.status).toBe(200);
    expect(forced.json.cached).toBe(false);
    expect(puts).toHaveLength(3);
  });

  it('returns 503 database_unavailable when ATLAS_DB is not bound', async () => {
    const env = makeEnv(undefined as any);
    const res = await api(env, '/v1/videos');
    expect(res.status).toBe(503);
    expect(res.json.error).toBe('database_unavailable');
  });

  it('rejects non-GET methods with 405 + Allow', async () => {
    const db = makeD1();
    const env = makeEnv(db);
    const res = await api(env, '/v1/videos', 'POST', {});
    expect(res.status).toBe(405);
    expect(res.res.headers.get('Allow')).toContain('GET');
  });
});

// ---------------------------------------------------------------------------
// Admin auth
// ---------------------------------------------------------------------------

describe('admin videos auth', () => {
  it('requires ADMIN_TOKEN on all admin video endpoints and returns no-store', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    seedVideo(db, { id: 'aaaaaaaaaaa' });

    for (const [method, path, body] of [
      ['GET', '/v1/admin/videos', undefined],
      ['POST', '/v1/admin/videos', FULL_VIDEO_BODY],
      ['PATCH', '/v1/admin/videos/aaaaaaaaaaa', { title: 'X' }],
      ['DELETE', '/v1/admin/videos/aaaaaaaaaaa', undefined],
      ['DELETE', '/v1/admin/video-flags/flg_123', undefined],
    ] as const) {
      const missing = await api(env, path, method, body);
      expect(missing.status).toBe(401);
      expect(missing.json.error).toBe('unauthorized');
      expect(missing.res.headers.get('Cache-Control')).toBe('no-store');
      expect(missing.res.headers.get('WWW-Authenticate')).toBe('Bearer');

      const wrong = await api(env, path, method, body, {
        Authorization: 'Bearer not-the-token',
      });
      expect(wrong.status).toBe(401);
    }

    // Valid token works.
    const ok = await api(env, '/v1/admin/videos', 'GET', undefined, adminHeaders());
    expect(ok.status).toBe(200);
    expect(ok.json.ok).toBe(true);
    expect(ok.res.headers.get('Cache-Control')).toBe('no-store');

    // Unset ADMIN_TOKEN -> 503 admin_unavailable.
    const unset = makeEnv(db, undefined, { ADMIN_TOKEN: undefined });
    const unavailable = await api(unset, '/v1/admin/videos', 'GET', undefined, adminHeaders());
    expect(unavailable.status).toBe(503);
    expect(unavailable.json.error).toBe('admin_unavailable');
  });
});

// ---------------------------------------------------------------------------
// Create validation + YouTube parsing + oEmbed
// ---------------------------------------------------------------------------

describe('parseYouTubeId', () => {
  it('parses watch/youtu.be/shorts/embed/live/bare IDs and rejects non-YouTube input', () => {
    const id = 'dQw4w9WgXcQ';
    for (const input of [
      id,
      `https://www.youtube.com/watch?v=${id}`,
      `https://youtube.com/watch?t=30&v=${id}`,
      `https://m.youtube.com/watch?v=${id}&feature=share`,
      `https://youtu.be/${id}`,
      `https://youtu.be/${id}?si=abc`,
      `https://www.youtube.com/shorts/${id}`,
      `https://www.youtube.com/embed/${id}`,
      `https://www.youtube.com/live/${id}`,
      `www.youtube.com/watch?v=${id}`,
    ]) {
      expect(parseYouTubeId(input)).toBe(id);
    }
    for (const input of [
      '',
      'too-short',
      'dQw4w9WgXcQextra',
      'https://vimeo.com/123456789',
      'https://notyoutube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/watch?v=short',
      'https://www.youtube.com/channel/UC1234567890',
      'javascript:alert(1)',
      null,
      123,
    ]) {
      expect(parseYouTubeId(input)).toBeNull();
    }
  });
});

describe('POST /v1/admin/videos', () => {
  it('creates with all fields provided without calling YouTube oEmbed', async () => {
    const db = makeD1();
    clearVideos(db);
    const env = makeEnv(db, makeKv().kv);
    const fetchMock = vi.fn(async () => {
      throw new Error('fetch should not be called');
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await api(env, '/v1/admin/videos', 'POST', FULL_VIDEO_BODY, adminHeaders());
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.video).toMatchObject({
      id: 'dQw4w9WgXcQ',
      title: 'Full Title',
      creator: 'Full Creator',
      creatorUrl: 'https://www.youtube.com/@fullcreator',
      description: 'Full description',
      category: 'guides',
      durationSeconds: 1234,
      recordedOn: '2026-06-15',
      tags: ['Beginner', 'Story'],
      flags: [],
    });
    expect(typeof res.json.video.addedAt).toBe('string');
    expect(typeof res.json.video.updatedAt).toBe('string');
    expect(fetchMock).not.toHaveBeenCalled();

    const row = db.raw.prepare('SELECT * FROM videos WHERE id = ?').get('dQw4w9WgXcQ') as VideoRow;
    expect(JSON.parse(row.tags)).toEqual(['Beginner', 'Story']);
    expect(row.created_at).toBe(res.json.video.addedAt);

    const list = await api(env, '/v1/admin/videos', 'GET', undefined, adminHeaders());
    expect(list.status).toBe(200);
    expect(list.json.videos).toHaveLength(1);
    expect(list.json.videos[0].flags).toEqual([]);
  });

  it('accepts url forms and youtubeId and auto-fills missing metadata via mocked oEmbed', async () => {
    const db = makeD1();
    clearVideos(db);
    const env = makeEnv(db, makeKv().kv);
    const mock = installOEmbedMock();

    const res = await api(
      env,
      '/v1/admin/videos',
      'POST',
      { url: 'https://youtu.be/aaaaaaaaaaa', category: 'builds' },
      adminHeaders(),
    );
    expect(res.status).toBe(200);
    expect(res.json.video).toMatchObject({
      id: 'aaaaaaaaaaa',
      title: 'OEmbed Title',
      creator: 'OEmbed Creator',
      creatorUrl: 'https://www.youtube.com/@oembed',
      category: 'builds',
      description: '',
      durationSeconds: null,
      recordedOn: null,
      tags: [],
      flags: [],
    });
    expect(mock.calls).toEqual([youtubeOEmbedUrl('aaaaaaaaaaa')]);

    // youtubeId form + partial metadata: only missing fields are filled.
    const mock2 = installOEmbedMock({
      title: 'Should Not Replace',
      author_name: 'Filled Creator',
      author_url: 'https://www.youtube.com/@filled',
    });
    const partial = await api(
      env,
      '/v1/admin/videos',
      'POST',
      { youtubeId: 'bbbbbbbbbbb', title: 'Mine', category: 'runs' },
      adminHeaders(),
    );
    expect(partial.status).toBe(200);
    expect(partial.json.video).toMatchObject({
      id: 'bbbbbbbbbbb',
      title: 'Mine',
      creator: 'Filled Creator',
      creatorUrl: 'https://www.youtube.com/@filled',
    });
    expect(mock2.calls).toHaveLength(1);

    // Shorts/embed/live/watch URLs also work.
    for (const [index, url] of [
      'https://www.youtube.com/shorts/ccccccccccc',
      'https://www.youtube.com/embed/ddddddddddd',
      'https://www.youtube.com/live/eeeeeeeeeee',
    ].entries()) {
      installOEmbedMock();
      const created = await api(
        env,
        '/v1/admin/videos',
        'POST',
        {
          url,
          title: `Video ${index}`,
          creator: 'Creator',
          creatorUrl: 'https://www.youtube.com/@creator',
          category: 'news',
        },
        adminHeaders(),
      );
      expect(created.status).toBe(200);
    }
    const ids = (
      db.raw.prepare('SELECT id FROM videos ORDER BY id').all() as Array<{ id: string }>
    ).map((r) => r.id);
    expect(ids).toEqual([
      'aaaaaaaaaaa',
      'bbbbbbbbbbb',
      'ccccccccccc',
      'ddddddddddd',
      'eeeeeeeeeee',
    ]);
  });

  it('returns a clear 422 when oEmbed fails/times out and title or creator is missing', async () => {
    const db = makeD1();
    clearVideos(db);
    const env = makeEnv(db, makeKv().kv);

    installOEmbedMock({}, {ok: false});
    const failed = await api(
      env,
      '/v1/admin/videos',
      'POST',
      { url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', category: 'guides' },
      adminHeaders(),
    );
    expect(failed.status).toBe(422);
    expect(failed.json.ok).toBe(false);
    expect(failed.json.error).toBe('video_metadata_unavailable');
    expect(failed.json.fieldErrors).toMatchObject({ title: expect.any(String), creator: expect.any(String) });

    installOEmbedMock({}, { reject: true });
    const rejected = await api(
      env,
      '/v1/admin/videos',
      'POST',
      { url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', category: 'guides' },
      adminHeaders(),
    );
    expect(rejected.status).toBe(422);

    // Title + creator provided, oEmbed fails -> still created with null creatorUrl.
    const noCreatorUrl = await api(
      env,
      '/v1/admin/videos',
      'POST',
      {
        url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
        title: 'Manual',
        creator: 'Manual Creator',
        category: 'guides',
      },
      adminHeaders(),
    );
    expect(noCreatorUrl.status).toBe(200);
    expect(noCreatorUrl.json.video.creatorUrl).toBeNull();
    const count = (db.raw.prepare('SELECT COUNT(*) AS c FROM videos').get() as { c: number }).c;
    expect(count).toBe(1);
  });

  it('times out a hanging oEmbed request gracefully and returns 422', async () => {
    const db = makeD1();
    clearVideos(db);
    const env = makeEnv(db, makeKv().kv);
    vi.useFakeTimers();
    let fetchStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        fetchStarted();
        return new Promise<Response>(() => {});
      }),
    );

    const pending = api(
      env,
      '/v1/admin/videos',
      'POST',
      { url: 'https://youtu.be/aaaaaaaaaaa', category: 'guides' },
      adminHeaders(),
    );
    await started;
    await vi.advanceTimersByTimeAsync(VIDEO_OEMBED_TIMEOUT_MS + 10);
    const res = await pending;
    expect(res.status).toBe(422);
    expect(res.json.error).toBe('video_metadata_unavailable');
    expect((db.raw.prepare('SELECT COUNT(*) AS c FROM videos').get() as { c: number }).c).toBe(0);
  });

  it('validates URL/id, category, lengths, URL scheme, duration, date, tags and duplicates', async () => {
    const db = makeD1();
    clearVideos(db);
    const env = makeEnv(db, makeKv().kv);
    installOEmbedMock();

    const cases: Array<[Record<string, unknown>, string]> = [
      [{ url: 'https://vimeo.com/123456789', category: 'guides' }, 'url'],
      [{ youtubeId: 'short', category: 'guides' }, 'youtubeId'],
      [{ category: 'guides' }, 'url'],
      [{ url: 'https://youtu.be/aaaaaaaaaaa' }, 'category'],
      [{ url: 'https://youtu.be/aaaaaaaaaaa', category: 'vlogs' }, 'category'],
      [{ ...FULL_VIDEO_BODY, title: 'x'.repeat(201) }, 'title'],
      [{ ...FULL_VIDEO_BODY, creator: 'x'.repeat(101) }, 'creator'],
      [{ ...FULL_VIDEO_BODY, description: 'x'.repeat(2001) }, 'description'],
      [{ ...FULL_VIDEO_BODY, creatorUrl: 'javascript:alert(1)' }, 'creatorUrl'],
      [{ ...FULL_VIDEO_BODY, durationSeconds: -1 }, 'durationSeconds'],
      [{ ...FULL_VIDEO_BODY, durationSeconds: 1.5 }, 'durationSeconds'],
      [{ ...FULL_VIDEO_BODY, durationSeconds: 90000 }, 'durationSeconds'],
      [{ ...FULL_VIDEO_BODY, recordedOn: '2026-02-30' }, 'recordedOn'],
      [{ ...FULL_VIDEO_BODY, recordedOn: 'not-a-date' }, 'recordedOn'],
      [{ ...FULL_VIDEO_BODY, tags: 'not-an-array' }, 'tags'],
      [{ ...FULL_VIDEO_BODY, tags: [''] }, 'tags'],
      [{ ...FULL_VIDEO_BODY, tags: ['x'.repeat(33)] }, 'tags'],
      [{ ...FULL_VIDEO_BODY, tags: Array.from({ length: 13 }, (_, i) => `tag${i}`) }, 'tags'],
    ];
    for (const [body, field] of cases) {
      const res = await api(env, '/v1/admin/videos', 'POST', body, adminHeaders());
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error).toBe('invalid_video');
      expect(res.json.fieldErrors[field]).toBeTruthy();
    }
    const malformed = await api(env, '/v1/admin/videos', 'POST', '{not json', adminHeaders());
    expect(malformed.status).toBe(400);
    expect(malformed.json.error).toBe('invalid_json');

    const created = await api(env, '/v1/admin/videos', 'POST', FULL_VIDEO_BODY, adminHeaders());
    expect(created.status).toBe(200);
    const duplicate = await api(env, '/v1/admin/videos', 'POST', FULL_VIDEO_BODY, adminHeaders());
    expect(duplicate.status).toBe(409);
    expect(duplicate.json.error).toBe('video_exists');
    expect((db.raw.prepare('SELECT COUNT(*) AS c FROM videos').get() as { c: number }).c).toBe(1);
  });

  it('accepts valid edge values (null clears, zero duration, leap date)', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    installOEmbedMock();
    const res = await api(
      env,
      '/v1/admin/videos',
      'POST',
      {
        url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
        title: 'Edge',
        creator: 'Edge Creator',
        creatorUrl: null,
        description: null,
        category: 'community',
        durationSeconds: 0,
        recordedOn: '2024-02-29',
        tags: [],
      },
      adminHeaders(),
    );
    expect(res.status).toBe(200);
    expect(res.json.video.durationSeconds).toBe(0);
    expect(res.json.video.recordedOn).toBe('2024-02-29');
    expect(res.json.video.description).toBe('');
    // null creatorUrl counts as missing and is auto-filled from oEmbed.
    expect(res.json.video.creatorUrl).toBe('https://www.youtube.com/@oembed');
  });

  it('accepts youtubeUrl as the Owner console alias for url with youtubeId > url > youtubeUrl precedence', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    const mock = installOEmbedMock({
      title: 'Alias Title',
      author_name: 'Alias Creator',
      author_url: 'https://www.youtube.com/@alias',
    });

    const alias = await api(
      env,
      '/v1/admin/videos',
      'POST',
      { youtubeUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', category: 'guides' },
      adminHeaders(),
    );
    expect(alias.status).toBe(200);
    expect(alias.json.video).toMatchObject({
      id: 'aaaaaaaaaaa',
      title: 'Alias Title',
      creator: 'Alias Creator',
      creatorUrl: 'https://www.youtube.com/@alias',
      category: 'guides',
    });
    expect(mock.calls).toEqual([youtubeOEmbedUrl('aaaaaaaaaaa')]);

    const common = {
      title: 'P',
      creator: 'C',
      creatorUrl: 'https://www.youtube.com/@c',
      category: 'builds',
    };
    // youtubeId wins over url and youtubeUrl.
    const byId = await api(
      env,
      '/v1/admin/videos',
      'POST',
      {
        ...common,
        youtubeId: 'bbbbbbbbbbb',
        url: 'https://youtu.be/ccccccccccc',
        youtubeUrl: 'https://youtu.be/ddddddddddd',
      },
      adminHeaders(),
    );
    expect(byId.status).toBe(200);
    expect(byId.json.video.id).toBe('bbbbbbbbbbb');

    // url wins over youtubeUrl.
    const byUrl = await api(
      env,
      '/v1/admin/videos',
      'POST',
      {
        ...common,
        url: 'https://youtu.be/ccccccccccc',
        youtubeUrl: 'https://youtu.be/ddddddddddd',
      },
      adminHeaders(),
    );
    expect(byUrl.status).toBe(200);
    expect(byUrl.json.video.id).toBe('ccccccccccc');

    // Blank/whitespace higher-precedence fields fall through to youtubeUrl.
    const fallthrough = await api(
      env,
      '/v1/admin/videos',
      'POST',
      {
        ...common,
        youtubeId: '   ',
        url: '',
        youtubeUrl: 'https://youtu.be/eeeeeeeeeee',
      },
      adminHeaders(),
    );
    expect(fallthrough.status).toBe(200);
    expect(fallthrough.json.video.id).toBe('eeeeeeeeeee');

    // Invalid/non-string youtubeUrl reports fieldErrors.youtubeUrl (not url).
    const bad = await api(
      env,
      '/v1/admin/videos',
      'POST',
      { ...common, youtubeUrl: 'https://vimeo.com/123456789' },
      adminHeaders(),
    );
    expect(bad.status).toBe(400);
    expect(bad.json.fieldErrors.youtubeUrl).toBeTruthy();
    expect(bad.json.fieldErrors.url).toBeUndefined();

    const nonString = await api(
      env,
      '/v1/admin/videos',
      'POST',
      { ...common, youtubeUrl: 123 },
      adminHeaders(),
    );
    expect(nonString.status).toBe(400);
    expect(nonString.json.fieldErrors.youtubeUrl).toBeTruthy();
    expect(nonString.json.fieldErrors.url).toBeUndefined();

    // Missing all source fields still attributes the error to url.
    const none = await api(
      env,
      '/v1/admin/videos',
      'POST',
      { category: 'guides' },
      adminHeaders(),
    );
    expect(none.status).toBe(400);
    expect(none.json.fieldErrors.url).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Patch + delete
// ---------------------------------------------------------------------------

describe('PATCH/DELETE /v1/admin/videos', () => {
  it('patches partial fields, clears nullable fields, validates and returns 404 when missing', async () => {
    const db = makeD1();
    const { kv, deletes } = makeKv();
    const env = makeEnv(db, kv);
    seedVideo(db, {
      id: 'aaaaaaaaaaa',
      title: 'Old',
      creator: 'Old Creator',
      creator_url: 'https://www.youtube.com/@old',
      description: 'Old desc',
      category: 'guides',
      duration_seconds: 100,
      recorded_on: '2026-01-01',
      tags: '["old"]',
    });

    const res = await api(
      env,
      '/v1/admin/videos/aaaaaaaaaaa',
      'PATCH',
      {
        title: 'New',
        creator: 'New Creator',
        creatorUrl: 'https://www.youtube.com/@new',
        description: 'New desc',
        category: 'news',
        durationSeconds: 300,
        recordedOn: '2026-07-04',
        tags: ['new', 'NEW', ' fresh '],
      },
      adminHeaders(),
    );
    expect(res.status).toBe(200);
    expect(res.json.video).toMatchObject({
      id: 'aaaaaaaaaaa',
      title: 'New',
      creator: 'New Creator',
      creatorUrl: 'https://www.youtube.com/@new',
      description: 'New desc',
      category: 'news',
      durationSeconds: 300,
      recordedOn: '2026-07-04',
      tags: ['new', 'fresh'],
      addedAt: '2026-01-01T00:00:00.000Z',
      flags: [],
    });
    expect(deletes).toContain(VIDEO_LIST_KV_KEY);

    const cleared = await api(
      env,
      '/v1/admin/videos/aaaaaaaaaaa',
      'PATCH',
      { creatorUrl: null, durationSeconds: null, recordedOn: null, tags: [] },
      adminHeaders(),
    );
    expect(cleared.status).toBe(200);
    expect(cleared.json.video.creatorUrl).toBeNull();
    expect(cleared.json.video.durationSeconds).toBeNull();
    expect(cleared.json.video.recordedOn).toBeNull();
    expect(cleared.json.video.tags).toEqual([]);

    const invalid = await api(
      env,
      '/v1/admin/videos/aaaaaaaaaaa',
      'PATCH',
      { category: 'bad', recordedOn: '2026-13-40', tags: ['ok', 3] },
      adminHeaders(),
    );
    expect(invalid.status).toBe(400);
    expect(invalid.json.error).toBe('invalid_video');
    expect(Object.keys(invalid.json.fieldErrors).sort()).toEqual([
      'category',
      'recordedOn',
      'tags',
    ]);

    const noFields = await api(
      env,
      '/v1/admin/videos/aaaaaaaaaaa',
      'PATCH',
      { unknown: true },
      adminHeaders(),
    );
    expect(noFields.status).toBe(400);

    const missing = await api(
      env,
      '/v1/admin/videos/zzzzzzzzzzz',
      'PATCH',
      { title: 'Nope' },
      adminHeaders(),
    );
    expect(missing.status).toBe(404);
    expect(missing.json.error).toBe('video_not_found');
  });

  it('accepts the Owner console PATCH payload with nulls for cleared optionals and [] for tags', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    seedVideo(db, {
      id: 'aaaaaaaaaaa',
      title: 'Old',
      creator: 'Old Creator',
      creator_url: 'https://www.youtube.com/@old',
      description: 'Old desc',
      category: 'guides',
      duration_seconds: 600,
      recorded_on: '2026-05-01',
      tags: '["alpha","beta"]',
    });

    const res = await api(
      env,
      '/v1/admin/videos/aaaaaaaaaaa',
      'PATCH',
      {
        title: 'Edited',
        creator: 'Edited Creator',
        creatorUrl: null,
        description: 'Edited description',
        category: 'community',
        durationSeconds: null,
        recordedOn: null,
        tags: [],
      },
      adminHeaders(),
    );
    expect(res.status).toBe(200);
    expect(res.json.video).toMatchObject({
      id: 'aaaaaaaaaaa',
      title: 'Edited',
      creator: 'Edited Creator',
      creatorUrl: null,
      description: 'Edited description',
      category: 'community',
      durationSeconds: null,
      recordedOn: null,
      tags: [],
      flags: [],
    });

    // description:null is also tolerated (clears to '').
    const clearedDescription = await api(
      env,
      '/v1/admin/videos/aaaaaaaaaaa',
      'PATCH',
      { description: null },
      adminHeaders(),
    );
    expect(clearedDescription.status).toBe(200);
    expect(clearedDescription.json.video.description).toBe('');
  });

  it('deletes a video and its flags, invalidates cache, and returns 404 on repeat', async () => {
    const db = makeD1();
    clearVideos(db);
    const { kv, deletes } = makeKv();
    const env = makeEnv(db, kv);
    const user = await seedUser(db, 'deleter', 'Deleter');
    seedVideo(db, { id: 'aaaaaaaaaaa' });
    seedVideo(db, { id: 'bbbbbbbbbbb' });
    db.raw
      .prepare(
        `INSERT INTO video_flags (id, video_id, account_id, reason, note, created_at, updated_at)
         VALUES ('flg_seed', 'aaaaaaaaaaa', ?, 'outdated', NULL, 'now', 'now')`,
      )
      .run(user.userId);
    await api(env, '/v1/videos');

    const del = await api(
      env,
      '/v1/admin/videos/aaaaaaaaaaa',
      'DELETE',
      undefined,
      adminHeaders(),
    );
    expect(del.status).toBe(200);
    expect(del.json).toEqual({ ok: true });
    expect(deletes).toContain(VIDEO_LIST_KV_KEY);
    expect(
      (db.raw.prepare('SELECT COUNT(*) AS c FROM videos WHERE id = ?').get('aaaaaaaaaaa') as { c: number }).c,
    ).toBe(0);
    expect(
      (db.raw.prepare('SELECT COUNT(*) AS c FROM video_flags WHERE video_id = ?').get('aaaaaaaaaaa') as { c: number }).c,
    ).toBe(0);
    expect(
      (db.raw.prepare('SELECT COUNT(*) AS c FROM video_flags').get() as { c: number }).c,
    ).toBe(0);

    const repeat = await api(
      env,
      '/v1/admin/videos/aaaaaaaaaaa',
      'DELETE',
      undefined,
      adminHeaders(),
    );
    expect(repeat.status).toBe(404);
    expect(repeat.json.error).toBe('video_not_found');

    const publicList = await api(env, '/v1/videos');
    expect(publicList.json.videos.map((v: any) => v.id)).toEqual(['bbbbbbbbbbb']);
  });
});

// ---------------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------------

describe('POST /v1/videos/:id/flag + admin flag resolution', () => {
  it('requires signed-in bearer auth and validates video id/body/reason/note', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    seedVideo(db, { id: 'aaaaaaaaaaa' });
    const user = await seedUser(db, 'flagger', 'Flagger');

    const noAuth = await api(env, '/v1/videos/aaaaaaaaaaa/flag', 'POST', { reason: 'outdated' });
    expect(noAuth.status).toBe(401);
    expect(noAuth.json.error).toBe('unauthorized');
    expect(noAuth.res.headers.get('Cache-Control')).toBe('no-store');

    const badToken = await api(
      env,
      '/v1/videos/aaaaaaaaaaa/flag',
      'POST',
      { reason: 'outdated' },
      { Authorization: 'Bearer unknown-token' },
    );
    expect(badToken.status).toBe(401);
    expect(badToken.json.error).toBe('invalid_session');

    const badId = await api(
      env,
      '/v1/videos/short/flag',
      'POST',
      { reason: 'outdated' },
      authHeaders(user.token),
    );
    expect(badId.status).toBe(400);
    expect(badId.json.error).toBe('invalid_id');

    for (const body of [
      {},
      { reason: 'spam' },
      { reason: 123 },
      { reason: 'other', note: 'x'.repeat(501) },
      { reason: 'other', note: 42 },
    ]) {
      const res = await api(
        env,
        '/v1/videos/aaaaaaaaaaa/flag',
        'POST',
        body,
        authHeaders(user.token),
      );
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('invalid_flag');
    }

    const missing = await api(
      env,
      '/v1/videos/zzzzzzzzzzz/flag',
      'POST',
      { reason: 'outdated' },
      authHeaders(user.token),
    );
    expect(missing.status).toBe(404);
    expect(missing.json.error).toBe('video_not_found');

    const wrongMethod = await api(env, '/v1/videos/aaaaaaaaaaa/flag', 'GET', undefined, authHeaders(user.token));
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.res.headers.get('Allow')).toContain('POST');
  });

  it('upserts one flag per account/video, exposes details only to admins, and hides flags publicly', async () => {
    const db = makeD1();
    clearVideos(db);
    const env = makeEnv(db, makeKv().kv);
    seedVideo(db, { id: 'aaaaaaaaaaa' });
    const userA = await seedUser(db, 'alice', 'Alice Display');
    const userB = await seedUser(db, 'bob', 'Bob Display');

    const first = await api(
      env,
      '/v1/videos/aaaaaaaaaaa/flag',
      'POST',
      { reason: 'outdated', note: '  Old patch  ' },
      authHeaders(userA.token),
    );
    expect(first.status).toBe(200);
    expect(first.json).toEqual({ ok: true, flagged: true });
    const row1 = db.raw
      .prepare('SELECT * FROM video_flags WHERE video_id = ? AND account_id = ?')
      .get('aaaaaaaaaaa', userA.userId) as Record<string, any>;
    expect(row1.reason).toBe('outdated');
    expect(row1.note).toBe('Old patch');
    const originalId = row1.id;
    const originalCreatedAt = row1.created_at;

    // Repeat flag updates the same row (reason/note/updated_at), no duplicate row.
    const repeat = await api(
      env,
      '/v1/videos/aaaaaaaaaaa/flag',
      'POST',
      { reason: 'wrong-metadata' },
      authHeaders(userA.token),
    );
    expect(repeat.status).toBe(200);
    expect(repeat.json).toEqual({ ok: true, flagged: true });
    const rows = db.raw
      .prepare('SELECT * FROM video_flags WHERE video_id = ?')
      .all('aaaaaaaaaaa') as Array<Record<string, any>>;
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(originalId);
    expect(rows[0].created_at).toBe(originalCreatedAt);
    expect(rows[0].reason).toBe('wrong-metadata');
    expect(rows[0].note).toBeNull();

    // A second account creates a second flag.
    const second = await api(
      env,
      '/v1/videos/aaaaaaaaaaa/flag',
      'POST',
      { reason: 'broken-link', note: 'Video is private' },
      authHeaders(userB.token),
    );
    expect(second.status).toBe(200);
    expect(
      (db.raw.prepare('SELECT COUNT(*) AS c FROM video_flags').get() as { c: number }).c,
    ).toBe(2);

    // Admin list/detail exposes flags with account names.
    const admin = await api(env, '/v1/admin/videos', 'GET', undefined, adminHeaders());
    expect(admin.status).toBe(200);
    expect(admin.json.videos).toHaveLength(1);
    const flags = admin.json.videos[0].flags;
    expect(flags).toHaveLength(2);
    const flagA = flags.find((f: any) => f.accountId === userA.userId);
    expect(flagA).toMatchObject({
      id: originalId,
      videoId: 'aaaaaaaaaaa',
      accountId: userA.userId,
      accountName: 'Alice Display',
      reason: 'wrong-metadata',
      note: null,
    });
    expect(typeof flagA.createdAt).toBe('string');
    const flagB = flags.find((f: any) => f.accountId === userB.userId);
    expect(flagB.accountName).toBe('Bob Display');
    expect(flagB.reason).toBe('broken-link');
    expect(flagB.note).toBe('Video is private');

    // Public payload has no flags or counts.
    const pub = await api(env, '/v1/videos');
    const text = JSON.stringify(pub.json);
    expect(pub.json.videos).toHaveLength(1);
    expect(pub.json.videos[0]).not.toHaveProperty('flags');
    expect(pub.json.videos[0]).not.toHaveProperty('flagCount');
    expect(text).not.toContain('accountId');
    expect(text).not.toContain('Alice');
    expect(text).not.toContain('wrong-metadata');
  });

  it('rate-limits flag writes per account with hashed keys and Retry-After', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    seedVideo(db, { id: 'aaaaaaaaaaa' });
    const user = await seedUser(db, 'spammer', 'Spammer');
    const ip = '198.51.100.77';
    const limit = VIDEO_FLAG_RATE_LIMITS.user10m.limit;
    expect(limit).toBeGreaterThan(0);

    for (let i = 0; i < limit; i += 1) {
      const res = await api(
        env,
        '/v1/videos/aaaaaaaaaaa/flag',
        'POST',
        { reason: 'other', note: `n${i}` },
        { ...authHeaders(user.token), 'CF-Connecting-IP': ip },
      );
      expect(res.status).toBe(200);
    }
    const limited = await api(
      env,
      '/v1/videos/aaaaaaaaaaa/flag',
      'POST',
      { reason: 'other' },
      { ...authHeaders(user.token), 'CF-Connecting-IP': ip },
    );
    expect(limited.status).toBe(429);
    expect(limited.json.error).toBe('rate_limited');
    expect(limited.json.retryAfter).toBeGreaterThan(0);
    expect(Number(limited.res.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(
      (db.raw.prepare('SELECT COUNT(*) AS c FROM video_flags').get() as { c: number }).c,
    ).toBe(1);

    const rateRows = db.raw
      .prepare('SELECT bucket_key FROM rate_limits WHERE bucket_key LIKE ?')
      .all('video-flag-user-10m:%') as Array<{ bucket_key: string }>;
    expect(rateRows.length).toBeGreaterThan(0);
    for (const row of rateRows) {
      expect(row.bucket_key).not.toContain(user.userId);
      expect(row.bucket_key).not.toContain('spammer');
    }
  });

  it('deletes/resolves a single flag and returns 404 when missing', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    seedVideo(db, { id: 'aaaaaaaaaaa' });
    const user = await seedUser(db, 'resolver', 'Resolver');
    await api(
      env,
      '/v1/videos/aaaaaaaaaaa/flag',
      'POST',
      { reason: 'outdated' },
      authHeaders(user.token),
    );
    const flagId = (
      db.raw.prepare('SELECT id FROM video_flags').get() as { id: string }
    ).id;

    const noAuth = await api(env, `/v1/admin/video-flags/${flagId}`, 'DELETE');
    expect(noAuth.status).toBe(401);

    const del = await api(
      env,
      `/v1/admin/video-flags/${flagId}`,
      'DELETE',
      undefined,
      adminHeaders(),
    );
    expect(del.status).toBe(200);
    expect(del.json).toEqual({ ok: true });
    expect(
      (db.raw.prepare('SELECT COUNT(*) AS c FROM video_flags').get() as { c: number }).c,
    ).toBe(0);

    const again = await api(
      env,
      `/v1/admin/video-flags/${flagId}`,
      'DELETE',
      undefined,
      adminHeaders(),
    );
    expect(again.status).toBe(404);
    expect(again.json.error).toBe('flag_not_found');

    const wrongMethod = await api(
      env,
      `/v1/admin/video-flags/${flagId}`,
      'GET',
      undefined,
      adminHeaders(),
    );
    expect(wrongMethod.status).toBe(405);
  });

  it('includes all videos in admin list regardless of flags', async () => {
    const db = makeD1();
    clearVideos(db);
    const env = makeEnv(db, makeKv().kv);
    seedVideo(db, { id: 'aaaaaaaaaaa', recorded_on: '2026-01-01' });
    seedVideo(db, { id: 'bbbbbbbbbbb', recorded_on: null });
    const admin = await api(env, '/v1/admin/videos', 'GET', undefined, adminHeaders());
    expect(admin.status).toBe(200);
    expect(admin.json.videos.map((v: any) => v.id)).toEqual(['aaaaaaaaaaa', 'bbbbbbbbbbb']);
    for (const v of admin.json.videos) expect(v.flags).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Legacy endpoints unaffected
// ---------------------------------------------------------------------------

describe('legacy endpoints remain unaffected', () => {
  it('keeps health/root/atlas endpoints and admin stats working alongside videos routes', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    seedVideo(db, { id: 'aaaaaaaaaaa' });

    const health = await api(env, '/health');
    expect(health.status).toBe(200);
    expect(health.json.ok).toBe(true);
    expect(health.json.atlasDb).toBe(true);

    const root = await api(env, '/');
    expect(root.status).toBe(200);
    expect(root.json.ok).toBe(true);
    expect(root.json.endpoints.atlasSubmissionCreate).toBe('POST /v1/atlas/submissions');
    expect(root.json.endpoints.atlasAdmin).toBe('/v1/admin/*');
    expect(root.json.endpoints.videos).toBe('GET /v1/videos');
    expect(root.json.endpoints.videoFlag).toBe('POST /v1/videos/{id}/flag');
    expect(root.json.endpoints.adminVideos).toBe('GET|POST /v1/admin/videos');
    expect(root.json.endpoints.adminVideo).toBe('PATCH|DELETE /v1/admin/videos/{id}');
    expect(root.json.endpoints.adminVideoFlag).toBe('DELETE /v1/admin/video-flags/{flagId}');
    expect(root.json.endpoints.myBuilds).toBe('GET /v1/me/builds?since=');

    const approved = await api(env, '/v1/atlas/submissions?status=approved');
    expect(approved.status).toBe(200);
    expect(approved.json.ok).toBe(true);
    expect(approved.json.submissions).toEqual([]);

    const stats = await api(env, '/v1/admin/stats', 'GET', undefined, adminHeaders());
    expect(stats.status).toBe(200);
    expect(stats.json.ok).toBe(true);
    expect(stats.json.counts).toBeTruthy();

    const me = await api(env, '/v1/me');
    expect(me.status).toBe(401);
    expect(me.json.error).toBe('unauthorized');

    const unknown = await api(env, '/v1/admin/unknown');
    expect(unknown.status).toBe(401);
    const unknownAuthed = await api(env, '/v1/admin/unknown', 'GET', undefined, adminHeaders());
    expect(unknownAuthed.status).toBe(404);
  });
});
