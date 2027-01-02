import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-ignore - Node builtin has no bundled types in this minimal tsconfig.
import fs from 'node:fs';
import { handleRequest } from './index';
import { SqliteD1 } from './test_d1';
import {
  VIDEO_CACHE_ENVELOPE_VERSION,
  VIDEO_CACHE_META_KEY,
  VIDEO_LIST_KV_KEY,
  VIDEO_OEMBED_TIMEOUT_MS,
  parsePlaylistId,
  youtubePlaylistOEmbedUrl,
  type VideoSeriesRow,
} from './videos';
import type { Env, KVNamespaceLike } from './core';

const MIGRATION_0001 = fs.readFileSync('migrations/0001_init.sql', 'utf8') as string;
const MIGRATION_0002 = fs.readFileSync('migrations/0002_accounts.sql', 'utf8') as string;
const MIGRATION_0003 = fs.readFileSync('migrations/0003_submission_edits.sql', 'utf8') as string;
const MIGRATION_0004 = fs.readFileSync('migrations/0004_videos.sql', 'utf8') as string;
const MIGRATION_0005 = fs.readFileSync('migrations/0005_seed_videos.sql', 'utf8') as string;
const MIGRATION_0006 = fs.readFileSync('migrations/0006_video_series.sql', 'utf8') as string;
const MIGRATION_0007 = fs.readFileSync('migrations/0007_seed_video_series.sql', 'utf8') as string;

const BASE_SQL = [MIGRATION_0001, MIGRATION_0002, MIGRATION_0003, MIGRATION_0004, MIGRATION_0005].join('\n');
const MIGRATION_SQL = [BASE_SQL, MIGRATION_0006, MIGRATION_0007].join('\n');

const ADMIN_TOKEN = 'test-admin-token-value';
const DEFAULT_IP = '203.0.113.10';
const SEEDED_ID = 'PL08liXPDp6Hmrt5gCIc0C16uXVkdVf8NJ';

/** Deterministic 32-char playlist-id-shaped fixture ids. */
function plid(suffix: string): string {
  return `PL${suffix}${'x'.repeat(30)}`.slice(0, 32);
}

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

function adminHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${ADMIN_TOKEN}`, 'CF-Connecting-IP': DEFAULT_IP, ...extra };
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
  } else {
    request = req(path, {
      method,
      headers: { 'Content-Type': 'application/json', ...merged },
      body: JSON.stringify(body),
    });
  }
  const res = await handleRequest(request, env);
  return { status: res.status, json: await res.json(), res };
}

function installOEmbedMock(
  payload: Record<string, unknown> = {
    title: 'OEmbed Playlist Title',
    author_name: 'OEmbed Author',
    author_url: 'https://www.youtube.com/@oembedauthor',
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

const FULL_SERIES_BODY = {
  playlistId: plid('validation'),
  title: 'Series Title',
  creator: 'Series Creator',
  creatorUrl: 'https://www.youtube.com/@seriescreator',
  category: 'runs',
  description: 'Series description',
  videoCount: 25,
  thumbnailVideoId: 'dQw4w9WgXcQ',
};

function seriesCount(db: SqliteD1): number {
  return (db.raw.prepare('SELECT COUNT(*) AS c FROM video_series').get() as { c: number }).c;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Migrations + seed
// ---------------------------------------------------------------------------

describe('migrations/0006_video_series.sql', () => {
  it('applies idempotently with defaults and category constraints', () => {
    const db = new SqliteD1(BASE_SQL);
    db.exec(MIGRATION_0006);
    db.exec(MIGRATION_0006);

    const tables = (
      db.raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'video_series'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(tables).toEqual(['video_series']);

    db.raw
      .prepare(
        `INSERT INTO video_series (id, title, creator, category, created_at, updated_at)
         VALUES ('PLdefaults0000000000000000000001', 'T', 'C', 'guides', 'now', 'now')`,
      )
      .run();
    const defaults = db.raw
      .prepare(
        "SELECT creator_url, description, video_count, thumbnail_video_id FROM video_series WHERE id = 'PLdefaults0000000000000000000001'",
      )
      .get() as {
      creator_url: string;
      description: string;
      video_count: number | null;
      thumbnail_video_id: string | null;
    };
    expect(defaults).toEqual({
      creator_url: '',
      description: '',
      video_count: null,
      thumbnail_video_id: null,
    });

    expect(() => {
      db.raw
        .prepare(
          `INSERT INTO video_series (id, title, creator, category, created_at, updated_at)
           VALUES ('PLbadcategory000000000000000001', 'T', 'C', 'vlogs', 'now', 'now')`,
        )
        .run();
    }).toThrow();
    expect(() => {
      db.raw
        .prepare('INSERT INTO video_series (id, creator, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('PLmissingtitle000000000000000001', 'C', 'guides', 'now', 'now');
    }).toThrow();

    // Re-apply keeps existing rows.
    db.exec(MIGRATION_0006);
    expect(seriesCount(db)).toBe(1);
  });
});

describe('migrations/0007_seed_video_series.sql', () => {
  it('seeds the Sisyphus Reborn series row idempotently without overwriting edits', () => {
    const db = new SqliteD1([BASE_SQL, MIGRATION_0006].join('\n'));
    db.exec(MIGRATION_0007);
    expect(seriesCount(db)).toBe(1);

    const row = db.raw
      .prepare(
        `SELECT id, title, creator, creator_url, category, description, video_count, thumbnail_video_id, created_at, updated_at
         FROM video_series WHERE id = ?`,
      )
      .get(SEEDED_ID) as VideoSeriesRow;
    expect(row).toEqual({
      id: SEEDED_ID,
      title: 'Siralim Ultimate (from Realm Depth 415 onwards)',
      creator: 'Sisyphus Reborn',
      creator_url: 'https://www.youtube.com/@aiqtidar',
      category: 'runs',
      description: '',
      video_count: 663,
      thumbnail_video_id: 'zp7FOENlm0g',
      created_at: '2027-01-02T00:00:00.000Z',
      updated_at: '2027-01-02T00:00:00.000Z',
    });

    // Re-applying must not fail, duplicate or overwrite owner edits.
    db.raw.prepare('UPDATE video_series SET title = ? WHERE id = ?').run('Owner edited', SEEDED_ID);
    db.exec(MIGRATION_0007);
    expect(seriesCount(db)).toBe(1);
    const edited = db.raw
      .prepare('SELECT title FROM video_series WHERE id = ?')
      .get(SEEDED_ID) as { title: string };
    expect(edited.title).toBe('Owner edited');
  });
});

// ---------------------------------------------------------------------------
// Public GET /v1/videos series payload + cache
// ---------------------------------------------------------------------------

describe('GET /v1/videos series payload', () => {
  it('returns 18 seeded videos + 1 seeded series with camelCase fields and caches both', async () => {
    const db = makeD1();
    const { kv, store, puts } = makeKv();
    const env = makeEnv(db, kv);

    const first = await api(env, '/v1/videos');
    expect(first.status).toBe(200);
    expect(first.json.cached).toBe(false);
    expect(first.json.videos).toHaveLength(18);
    expect(first.json.series).toHaveLength(1);
    expect(first.json.series[0]).toEqual({
      id: SEEDED_ID,
      title: 'Siralim Ultimate (from Realm Depth 415 onwards)',
      creator: 'Sisyphus Reborn',
      creatorUrl: 'https://www.youtube.com/@aiqtidar',
      category: 'runs',
      description: '',
      videoCount: 663,
      thumbnailVideoId: 'zp7FOENlm0g',
      createdAt: '2027-01-02T00:00:00.000Z',
      updatedAt: '2027-01-02T00:00:00.000Z',
    });
    expect(Object.keys(first.json.series[0]).sort()).toEqual(
      [
        'category',
        'createdAt',
        'creator',
        'creatorUrl',
        'description',
        'id',
        'thumbnailVideoId',
        'title',
        'updatedAt',
        'videoCount',
      ].sort(),
    );
    expect(first.json.series[0]).not.toHaveProperty('creator_url');
    expect(first.json.series[0]).not.toHaveProperty('video_count');

    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe(VIDEO_LIST_KV_KEY);
    const envelope = JSON.parse(store.get(VIDEO_LIST_KV_KEY)!) as Record<string, any>;
    expect(envelope.version).toBe(VIDEO_CACHE_ENVELOPE_VERSION);
    expect(envelope.version).toBe(2);
    expect(envelope.data.items).toHaveLength(18);
    expect(envelope.data.series).toHaveLength(1);

    const second = await api(env, '/v1/videos');
    expect(second.status).toBe(200);
    expect(second.json.cached).toBe(true);
    expect(second.json.videos).toHaveLength(18);
    expect(second.json.series).toEqual(first.json.series);
    expect(puts).toHaveLength(1);
  });

  it('sorts series by created_at DESC, id DESC deterministically', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    const insert = db.raw.prepare(
      `INSERT INTO video_series (id, title, creator, creator_url, category, description, video_count, thumbnail_video_id, created_at, updated_at)
       VALUES (?, ?, ?, '', 'guides', '', NULL, NULL, ?, ?)`,
    );
    const a = plid('sortA');
    const b = plid('sortB');
    insert.run(a, 'A', 'CA', '2027-01-03T00:00:00.000Z', '2027-01-03T00:00:00.000Z');
    insert.run(b, 'B', 'CB', '2027-01-03T00:00:00.000Z', '2027-01-03T00:00:00.000Z');

    const res = await api(env, '/v1/videos');
    const expected = [b, a, SEEDED_ID].sort((left, right) => {
      if (left === SEEDED_ID) return 1;
      if (right === SEEDED_ID) return -1;
      return right.localeCompare(left);
    });
    expect(JSON.stringify(res.json.series.map((s: any) => s.id))).toBe(JSON.stringify(expected));
    expect(res.json.series[0].id).toBe(b);
    expect(res.json.series[1].id).toBe(a);
    expect(res.json.series[2].id).toBe(SEEDED_ID);
  });

  it('rejects stale v1 cache envelopes lacking series and backfills v2', async () => {
    const db = makeD1();
    const { kv, store, puts } = makeKv();
    const env = makeEnv(db, kv);

    await api(env, '/v1/videos');
    expect(puts).toHaveLength(1);
    const fresh = JSON.parse(store.get(VIDEO_LIST_KV_KEY)!) as Record<string, any>;

    // Simulate a pre-v5.2 cached document (version 1, no series key at all).
    store.set(
      VIDEO_LIST_KV_KEY,
      JSON.stringify({
        version: 1,
        cacheVersion: fresh.cacheVersion,
        capturedAt: fresh.capturedAt,
        data: { items: fresh.data.items },
      }),
    );
    const legacy = await api(env, '/v1/videos');
    expect(legacy.status).toBe(200);
    expect(legacy.json.cached).toBe(false);
    expect(legacy.json.videos).toHaveLength(18);
    expect(legacy.json.series).toHaveLength(1);
    expect(legacy.json.series[0].id).toBe(SEEDED_ID);
    expect(puts).toHaveLength(2);

    // A malformed v2 doc missing the series array is also rejected safely.
    store.set(
      VIDEO_LIST_KV_KEY,
      JSON.stringify({
        version: 2,
        cacheVersion: fresh.cacheVersion,
        capturedAt: fresh.capturedAt,
        data: { items: fresh.data.items },
      }),
    );
    const malformed = await api(env, '/v1/videos');
    expect(malformed.status).toBe(200);
    expect(malformed.json.cached).toBe(false);
    expect(malformed.json.series).toHaveLength(1);
    expect(puts).toHaveLength(3);
    expect(JSON.parse(store.get(VIDEO_LIST_KV_KEY)!).version).toBe(2);

    // The backfilled v2 envelope is served from cache afterward.
    const cached = await api(env, '/v1/videos');
    expect(cached.json.cached).toBe(true);
    expect(cached.json.series).toHaveLength(1);
    expect(puts).toHaveLength(3);
  });

  it('public list tolerates a pre-0006 database without a video_series table', async () => {
    const db = new SqliteD1(BASE_SQL);
    const env = makeEnv(db, makeKv().kv);
    const res = await api(env, '/v1/videos');
    expect(res.status).toBe(200);
    expect(res.json.videos).toHaveLength(18);
    expect(res.json.series).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// parsePlaylistId
// ---------------------------------------------------------------------------

describe('parsePlaylistId', () => {
  it('parses bare ids and playlist/watch/embed/youtu.be URLs and rejects invalid input', () => {
    const id = SEEDED_ID;
    for (const input of [
      id,
      `https://www.youtube.com/playlist?list=${id}`,
      `https://youtube.com/playlist?list=${id}&si=abc`,
      `www.youtube.com/playlist?list=${id}`,
      `https://m.youtube.com/playlist?list=${id}`,
      `https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=${id}`,
      `https://www.youtube.com/watch?list=${id}&v=dQw4w9WgXcQ`,
      `https://www.youtube.com/embed/videoseries?list=${id}`,
      `https://youtu.be/dQw4w9WgXcQ?list=${id}`,
      `https://www.youtube-nocookie.com/playlist?list=${id}`,
    ]) {
      expect(parsePlaylistId(input), input).toBe(id);
    }
    for (const input of [
      '',
      'short',
      'PLshort',
      `PL${'x'.repeat(90)}`,
      `https://www.youtube.com/watch?v=dQw4w9WgXcQ`,
      `https://www.youtube.com/watch`,
      `https://www.youtube.com/playlist?list=short`,
      `https://www.youtube.com/embed/videoseries`,
      `https://youtu.be/dQw4w9WgXcQ`,
      `https://www.youtube.com/embed/dQw4w9WgXcQ?list=${id}`,
      `https://vimeo.com/playlist?list=${id}`,
      `https://notyoutube.com/playlist?list=${id}`,
      `javascript:alert(1)?list=${id}`,
      `ftp://www.youtube.com/playlist?list=${id}`,
      null,
      123,
      {},
    ]) {
      expect(parsePlaylistId(input), JSON.stringify(input)).toBeNull();
    }
  });

  it('builds the playlist oEmbed URL on the playlist URL form', () => {
    expect(youtubePlaylistOEmbedUrl(SEEDED_ID)).toBe(
      `https://www.youtube.com/oembed?url=https://www.youtube.com/playlist?list=${SEEDED_ID}&format=json`,
    );
  });
});

// ---------------------------------------------------------------------------
// Admin auth
// ---------------------------------------------------------------------------

describe('admin video-series auth', () => {
  it('requires ADMIN_TOKEN, returns no-store and exposes the new endpoint index keys', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);

    for (const [method, path, body] of [
      ['GET', '/v1/admin/video-series', undefined],
      ['POST', '/v1/admin/video-series', FULL_SERIES_BODY],
      ['PATCH', `/v1/admin/video-series/${SEEDED_ID}`, { title: 'X' }],
      ['DELETE', `/v1/admin/video-series/${SEEDED_ID}`, undefined],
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

    const ok = await api(env, '/v1/admin/video-series', 'GET', undefined, adminHeaders());
    expect(ok.status).toBe(200);
    expect(ok.json.ok).toBe(true);
    expect(ok.json.series).toHaveLength(1);
    expect(ok.res.headers.get('Cache-Control')).toBe('no-store');
    expect(ok.json.series[0]).not.toHaveProperty('flags');
    expect(ok.json.series[0]).not.toHaveProperty('flagCount');

    const unset = makeEnv(db, undefined, { ADMIN_TOKEN: undefined });
    const unavailable = await api(unset, '/v1/admin/video-series', 'GET', undefined, adminHeaders());
    expect(unavailable.status).toBe(503);
    expect(unavailable.json.error).toBe('admin_unavailable');

    const root = await api(env, '/');
    expect(root.status).toBe(200);
    expect(root.json.endpoints.adminVideoSeries).toBe('GET|POST /v1/admin/video-series');
    expect(root.json.endpoints.adminVideoSeriesItem).toBe(
      'PATCH|DELETE /v1/admin/video-series/{id}',
    );
    expect(root.json.endpoints.videos).toBe('GET /v1/videos');
  });
});

// ---------------------------------------------------------------------------
// POST /v1/admin/video-series
// ---------------------------------------------------------------------------

describe('POST /v1/admin/video-series', () => {
  it('creates with all fields provided without calling oEmbed, invalidates cache and lists it', async () => {
    const db = makeD1();
    const { kv, deletes } = makeKv();
    const env = makeEnv(db, kv);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const id = plid('create');

    // Warm cache so we can observe invalidation.
    const warm = await api(env, '/v1/videos');
    expect(warm.json.series).toHaveLength(1);

    const res = await api(
      env,
      '/v1/admin/video-series',
      'POST',
      {
        playlistId: id,
        title: 'Full Series',
        creator: 'Full Creator',
        creatorUrl: 'https://www.youtube.com/@fullcreator',
        category: 'builds',
        description: 'Full description',
        videoCount: 12,
        thumbnailVideoId: 'dQw4w9WgXcQ',
      },
      adminHeaders(),
    );
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.series).toMatchObject({
      id,
      title: 'Full Series',
      creator: 'Full Creator',
      creatorUrl: 'https://www.youtube.com/@fullcreator',
      category: 'builds',
      description: 'Full description',
      videoCount: 12,
      thumbnailVideoId: 'dQw4w9WgXcQ',
    });
    expect(typeof res.json.series.createdAt).toBe('string');
    expect(typeof res.json.series.updatedAt).toBe('string');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(deletes).toContain(VIDEO_LIST_KV_KEY);
    const meta = db.raw
      .prepare('SELECT version FROM cache_meta WHERE key = ?')
      .get(VIDEO_CACHE_META_KEY) as { version: number };
    expect(meta.version).toBeGreaterThanOrEqual(2);

    const adminList = await api(env, '/v1/admin/video-series', 'GET', undefined, adminHeaders());
    expect(adminList.status).toBe(200);
    expect(adminList.json.series.map((s: any) => s.id)).toEqual(
      expect.arrayContaining([SEEDED_ID, id]),
    );
    expect(adminList.json.series).toHaveLength(2);

    const publicList = await api(env, '/v1/videos');
    expect(publicList.json.cached).toBe(false);
    expect(publicList.json.series).toHaveLength(2);
    expect(publicList.json.series.find((s: any) => s.id === id).title).toBe('Full Series');
  });

  it('accepts playlist URLs and aliases, auto-fills missing metadata from mocked playlist oEmbed', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    const id = plid('oembed');

    for (const [body, expectedId] of [
      [
        { youtubeUrl: `https://www.youtube.com/playlist?list=${id}`, category: 'runs' },
        id,
      ],
      [
        {
          url: `https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=${plid('watch')}`,
          category: 'guides',
        },
        plid('watch'),
      ],
      [
        {
          playlistId: `https://youtu.be/dQw4w9WgXcQ?list=${plid('embed')}`,
          category: 'community',
        },
        plid('embed'),
      ],
      [{ playlistId: plid('bare'), category: 'news' }, plid('bare')],
    ] as const) {
      const mock = installOEmbedMock({
        title: `Title ${expectedId}`,
        author_name: 'Playlist Author',
        author_url: 'https://www.youtube.com/@playlistauthor',
      });
      const res = await api(env, '/v1/admin/video-series', 'POST', body, adminHeaders());
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(res.json.series).toMatchObject({
        id: expectedId,
        title: `Title ${expectedId}`,
        creator: 'Playlist Author',
        creatorUrl: 'https://www.youtube.com/@playlistauthor',
        description: '',
        videoCount: null,
        thumbnailVideoId: null,
      });
      expect(mock.calls).toEqual([youtubePlaylistOEmbedUrl(expectedId)]);
      vi.unstubAllGlobals();
    }
  });

  it('handles oEmbed failure/timeout: 422 when fields are missing, success when provided', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    const id = plid('oembedfail');

    installOEmbedMock({}, { ok: false });
    const failed = await api(
      env,
      '/v1/admin/video-series',
      'POST',
      { playlistId: id, category: 'runs' },
      adminHeaders(),
    );
    expect(failed.status).toBe(422);
    expect(failed.json.error).toBe('video_series_metadata_unavailable');
    expect(failed.json.fieldErrors).toMatchObject({
      title: expect.any(String),
      creator: expect.any(String),
    });

    installOEmbedMock({}, { reject: true });
    const rejected = await api(
      env,
      '/v1/admin/video-series',
      'POST',
      { playlistId: id, category: 'runs', title: 'Only title' },
      adminHeaders(),
    );
    expect(rejected.status).toBe(422);
    expect(rejected.json.fieldErrors).not.toHaveProperty('title');
    expect(rejected.json.fieldErrors).toHaveProperty('creator');

    // Title + creator provided, oEmbed fails -> created with empty creatorUrl.
    const provided = await api(
      env,
      '/v1/admin/video-series',
      'POST',
      {
        playlistId: id,
        category: 'runs',
        title: 'Manual Series',
        creator: 'Manual Creator',
      },
      adminHeaders(),
    );
    expect(provided.status).toBe(200);
    expect(provided.json.series).toMatchObject({
      id,
      title: 'Manual Series',
      creator: 'Manual Creator',
      creatorUrl: '',
      description: '',
      videoCount: null,
      thumbnailVideoId: null,
    });
    expect(seriesCount(db)).toBe(2);

    // Hanging oEmbed times out gracefully -> 422.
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
      '/v1/admin/video-series',
      'POST',
      { playlistId: plid('timeout'), category: 'runs' },
      adminHeaders(),
    );
    await started;
    await vi.advanceTimersByTimeAsync(VIDEO_OEMBED_TIMEOUT_MS + 10);
    const timedOut = await pending;
    expect(timedOut.status).toBe(422);
    expect(timedOut.json.error).toBe('video_series_metadata_unavailable');
    expect(seriesCount(db)).toBe(2);
  });

  it('uses precedence playlistId > url > youtubeUrl', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const idA = plid('precA');
    const idB = plid('precB');
    const idC = plid('precC');
    const base = {
      category: 'runs',
      title: 'Precedence',
      creator: 'Creator',
      creatorUrl: 'https://www.youtube.com/@creator',
    };
    const all = await api(
      env,
      '/v1/admin/video-series',
      'POST',
      {
        ...base,
        playlistId: idA,
        url: `https://www.youtube.com/playlist?list=${idB}`,
        youtubeUrl: `https://www.youtube.com/playlist?list=${idC}`,
      },
      adminHeaders(),
    );
    expect(all.status).toBe(200);
    expect(all.json.series.id).toBe(idA);

    const urlWins = await api(
      env,
      '/v1/admin/video-series',
      'POST',
      {
        ...base,
        url: `https://www.youtube.com/playlist?list=${idB}`,
        youtubeUrl: `https://www.youtube.com/playlist?list=${idC}`,
      },
      adminHeaders(),
    );
    expect(urlWins.status).toBe(200);
    expect(urlWins.json.series.id).toBe(idB);

    const alias = await api(
      env,
      '/v1/admin/video-series',
      'POST',
      { ...base, youtubeUrl: `https://www.youtube.com/playlist?list=${idC}` },
      adminHeaders(),
    );
    expect(alias.status).toBe(200);
    expect(alias.json.series.id).toBe(idC);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('validates URL/playlist id, category, lengths, URL scheme, counts and thumbnail id', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);
    installOEmbedMock();

    const cases: Array<[Record<string, unknown>, string]> = [
      [{ url: 'https://vimeo.com/123456789', category: 'runs' }, 'url'],
      [{ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', category: 'runs' }, 'url'],
      [{ youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', category: 'runs' }, 'youtubeUrl'],
      [{ playlistId: 'short', category: 'runs' }, 'playlistId'],
      [{ category: 'runs' }, 'url'],
      [{ playlistId: plid('nocat') }, 'category'],
      [{ playlistId: plid('badcat'), category: 'vlogs' }, 'category'],
      [{ ...FULL_SERIES_BODY, title: 'x'.repeat(201) }, 'title'],
      [{ ...FULL_SERIES_BODY, title: 'bad\u0001title' }, 'title'],
      [{ ...FULL_SERIES_BODY, creator: 'x'.repeat(101) }, 'creator'],
      [{ ...FULL_SERIES_BODY, description: 'x'.repeat(2001) }, 'description'],
      [{ ...FULL_SERIES_BODY, creatorUrl: 'javascript:alert(1)' }, 'creatorUrl'],
      [{ ...FULL_SERIES_BODY, creatorUrl: 'ftp://example.com/x' }, 'creatorUrl'],
      [{ ...FULL_SERIES_BODY, videoCount: -1 }, 'videoCount'],
      [{ ...FULL_SERIES_BODY, videoCount: 1.5 }, 'videoCount'],
      [{ ...FULL_SERIES_BODY, videoCount: 100001 }, 'videoCount'],
      [{ ...FULL_SERIES_BODY, videoCount: 'abc' }, 'videoCount'],
      [{ ...FULL_SERIES_BODY, thumbnailVideoId: 'short' }, 'thumbnailVideoId'],
      [
        { ...FULL_SERIES_BODY, thumbnailVideoId: 'https://youtu.be/dQw4w9WgXcQ' },
        'thumbnailVideoId',
      ],
    ];
    for (const [body, field] of cases) {
      const res = await api(env, '/v1/admin/video-series', 'POST', body, adminHeaders());
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error).toBe('invalid_video_series');
      expect(res.json.fieldErrors[field], JSON.stringify(body)).toBeTruthy();
    }
    expect(seriesCount(db)).toBe(1);

    // Duplicate playlist id -> 409.
    const created = await api(
      env,
      '/v1/admin/video-series',
      'POST',
      FULL_SERIES_BODY,
      adminHeaders(),
    );
    expect(created.status).toBe(200);
    const duplicate = await api(
      env,
      '/v1/admin/video-series',
      'POST',
      {
        ...FULL_SERIES_BODY,
        url: `https://www.youtube.com/playlist?list=${FULL_SERIES_BODY.playlistId}`,
      },
      adminHeaders(),
    );
    expect(duplicate.status).toBe(409);
    expect(duplicate.json.error).toBe('video_series_exists');
    expect(duplicate.json.playlistId).toBe(FULL_SERIES_BODY.playlistId);
    expect(seriesCount(db)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// PATCH / DELETE
// ---------------------------------------------------------------------------

describe('PATCH/DELETE /v1/admin/video-series/:id', () => {
  it('patches partial fields, clears optionals via null/empty, rejects clearing required fields, and invalidates cache', async () => {
    const db = makeD1();
    const { kv, deletes } = makeKv();
    const env = makeEnv(db, kv);
    const id = plid('patch');

    const created = await api(
      env,
      '/v1/admin/video-series',
      'POST',
      {
        playlistId: id,
        title: 'Old',
        creator: 'Old Creator',
        creatorUrl: 'https://www.youtube.com/@old',
        category: 'guides',
        description: 'Old desc',
        videoCount: 42,
        thumbnailVideoId: 'aaaaaaaaaaa',
      },
      adminHeaders(),
    );
    expect(created.status).toBe(200);
    // Warm the cache, then patch.
    await api(env, '/v1/videos');
    deletes.length = 0;

    const res = await api(
      env,
      `/v1/admin/video-series/${id}`,
      'PATCH',
      {
        title: 'New',
        creator: 'New Creator',
        creatorUrl: 'https://www.youtube.com/@new',
        category: 'news',
        description: 'New desc',
        videoCount: 77,
        thumbnailVideoId: 'bbbbbbbbbbb',
      },
      adminHeaders(),
    );
    expect(res.status).toBe(200);
    expect(res.json.series).toMatchObject({
      id,
      title: 'New',
      creator: 'New Creator',
      creatorUrl: 'https://www.youtube.com/@new',
      category: 'news',
      description: 'New desc',
      videoCount: 77,
      thumbnailVideoId: 'bbbbbbbbbbb',
    });
    expect(deletes).toContain(VIDEO_LIST_KV_KEY);

    const publicAfterPatch = await api(env, '/v1/videos');
    expect(publicAfterPatch.json.cached).toBe(false);
    expect(publicAfterPatch.json.series.find((s: any) => s.id === id).title).toBe('New');

    const cleared = await api(
      env,
      `/v1/admin/video-series/${id}`,
      'PATCH',
      { creatorUrl: null, description: null, videoCount: null, thumbnailVideoId: '' },
      adminHeaders(),
    );
    expect(cleared.status).toBe(200);
    expect(cleared.json.series).toMatchObject({
      creatorUrl: '',
      description: '',
      videoCount: null,
      thumbnailVideoId: null,
    });

    const setAgain = await api(
      env,
      `/v1/admin/video-series/${id}`,
      'PATCH',
      { videoCount: 3, thumbnailVideoId: 'ccccccccccc', description: 'Temp' },
      adminHeaders(),
    );
    expect(setAgain.status).toBe(200);
    expect(setAgain.json.series.videoCount).toBe(3);

    const clearedEmpty = await api(
      env,
      `/v1/admin/video-series/${id}`,
      'PATCH',
      { description: '', videoCount: '', thumbnailVideoId: null },
      adminHeaders(),
    );
    expect(clearedEmpty.status).toBe(200);
    expect(clearedEmpty.json.series).toMatchObject({
      description: '',
      videoCount: null,
      thumbnailVideoId: null,
    });

    const requiredCases: Array<[Record<string, unknown>, string]> = [
      [{ title: '' }, 'title'],
      [{ title: null }, 'title'],
      [{ creator: '   ' }, 'creator'],
      [{ creator: null }, 'creator'],
      [{ category: null }, 'category'],
      [{ category: 'bad' }, 'category'],
    ];
    for (const [body, field] of requiredCases) {
      const rejected = await api(
        env,
        `/v1/admin/video-series/${id}`,
        'PATCH',
        body,
        adminHeaders(),
      );
      expect(rejected.status, JSON.stringify(body)).toBe(400);
      expect(rejected.json.error).toBe('invalid_video_series');
      expect(rejected.json.fieldErrors[field]).toBeTruthy();
    }

    const invalidCases: Array<[Record<string, unknown>, string]> = [
      [{ title: 'x'.repeat(201) }, 'title'],
      [{ creator: 'x'.repeat(101) }, 'creator'],
      [{ description: 'x'.repeat(2001) }, 'description'],
      [{ creatorUrl: 'javascript:alert(1)' }, 'creatorUrl'],
      [{ videoCount: -1 }, 'videoCount'],
      [{ videoCount: 1.5 }, 'videoCount'],
      [{ videoCount: 100001 }, 'videoCount'],
      [{ videoCount: 'abc' }, 'videoCount'],
      [{ thumbnailVideoId: 'short' }, 'thumbnailVideoId'],
    ];
    for (const [body, field] of invalidCases) {
      const rejected = await api(
        env,
        `/v1/admin/video-series/${id}`,
        'PATCH',
        body,
        adminHeaders(),
      );
      expect(rejected.status, JSON.stringify(body)).toBe(400);
      expect(rejected.json.fieldErrors[field], JSON.stringify(body)).toBeTruthy();
    }

    const noFields = await api(
      env,
      `/v1/admin/video-series/${id}`,
      'PATCH',
      { id: plid('other'), unknown: true },
      adminHeaders(),
    );
    expect(noFields.status).toBe(400);
    expect(noFields.json.error).toBe('invalid_video_series');

    // Required fields and id survived the rejected patches.
    const unchanged = await api(env, '/v1/admin/video-series', 'GET', undefined, adminHeaders());
    const row = unchanged.json.series.find((s: any) => s.id === id);
    expect(row).toMatchObject({
      id,
      title: 'New',
      creator: 'New Creator',
      category: 'news',
      description: '',
      videoCount: null,
      thumbnailVideoId: null,
    });

    const missing = await api(
      env,
      `/v1/admin/video-series/${plid('missingpatch')}`,
      'PATCH',
      { title: 'Nope' },
      adminHeaders(),
    );
    expect(missing.status).toBe(404);
    expect(missing.json.error).toBe('video_series_not_found');
  });

  it('deletes a series, invalidates cache, changes the public list, and returns 404 on repeat', async () => {
    const db = makeD1();
    const { kv, deletes } = makeKv();
    const env = makeEnv(db, kv);
    await api(env, '/v1/videos');
    deletes.length = 0;

    const del = await api(
      env,
      `/v1/admin/video-series/${SEEDED_ID}`,
      'DELETE',
      undefined,
      adminHeaders(),
    );
    expect(del.status).toBe(200);
    expect(del.json).toEqual({ ok: true });
    expect(deletes).toContain(VIDEO_LIST_KV_KEY);
    expect(seriesCount(db)).toBe(0);
    expect(
      (db.raw.prepare('SELECT COUNT(*) AS c FROM videos').get() as { c: number }).c,
    ).toBe(18);

    const repeat = await api(
      env,
      `/v1/admin/video-series/${SEEDED_ID}`,
      'DELETE',
      undefined,
      adminHeaders(),
    );
    expect(repeat.status).toBe(404);
    expect(repeat.json.error).toBe('video_series_not_found');

    const publicList = await api(env, '/v1/videos');
    expect(publicList.json.cached).toBe(false);
    expect(publicList.json.videos).toHaveLength(18);
    expect(publicList.json.series).toEqual([]);

    const missingDelete = await api(
      env,
      `/v1/admin/video-series/${plid('missingdelete')}`,
      'DELETE',
      undefined,
      adminHeaders(),
    );
    expect(missingDelete.status).toBe(404);
    expect(missingDelete.json.error).toBe('video_series_not_found');
  });

  it('rejects unsupported methods and invalid path ids', async () => {
    const db = makeD1();
    const env = makeEnv(db, makeKv().kv);

    const put = await api(env, '/v1/admin/video-series', 'PUT', {}, adminHeaders());
    expect(put.status).toBe(405);
    expect(put.res.headers.get('Allow')).toContain('GET');
    expect(put.res.headers.get('Allow')).toContain('POST');

    const getOne = await api(
      env,
      `/v1/admin/video-series/${SEEDED_ID}`,
      'GET',
      undefined,
      adminHeaders(),
    );
    expect(getOne.status).toBe(405);
    expect(getOne.res.headers.get('Allow')).toContain('PATCH');
    expect(getOne.res.headers.get('Allow')).toContain('DELETE');

    const badId = await api(
      env,
      '/v1/admin/video-series/%ZZ',
      'PATCH',
      { title: 'X' },
      adminHeaders(),
    );
    expect(badId.status).toBe(400);
    expect(badId.json.error).toBe('invalid_id');
  });
});
