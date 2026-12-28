import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { handleRequest, runScheduledWarmup } from './index';
import {
  ATLAS_PENDING_KEY,
  ATLAS_VOTES_KEY,
  ISSUE_BODY_EXCERPT_MAX,
  KV_RETENTION_SECONDS,
  RELEASE_BODY_EXCERPT_MAX,
  SITE_HITS_KEY,
  SITE_SUMMARY_KEY,
  SUBMISSION_FORMAT,
  repoIssueKey,
  repoIssuesKey,
  repoReleasesKey,
  type Env,
  type KVNamespaceLike,
  type RepoIssuesQuery,
} from './core';

// ---------------------------------------------------------------------------
// Test fixtures and helpers
// ---------------------------------------------------------------------------

const NOW = '2026-12-22T12:00:00.000Z';
const DAY = '2026-12-22';
const OWNER = 'IrulanSB';
const ATLAS = 'siralim-atlas';
const FE = 'FE-Field-Guide';
const API = `https://api.github.com/repos/${OWNER}/${ATLAS}`;
const FE_API = `https://api.github.com/repos/${OWNER}/${FE}`;
const PENDING_LIST_URL =
  `${API}/issues?labels=submission,status:pending&state=open&per_page=100&sort=created&direction=desc`;
const RAW_SHARED_URL =
  'https://raw.githubusercontent.com/IrulanSB/siralim-atlas/main/public/data/sharedBuilds.json';
const PAGES_SHARED_URL = 'https://irulansb.github.io/siralim-atlas/data/sharedBuilds.json';
const REPO_FULL = `${OWNER}/${ATLAS}`;

interface PutRecord {
  key: string;
  value: string;
  expirationTtl?: number;
}

function makeKv(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const puts: PutRecord[] = [];
  const gets: string[] = [];
  const kv: KVNamespaceLike = {
    async get(key) {
      gets.push(key);
      return store.get(key) ?? null;
    },
    async put(key, value, options) {
      store.set(key, value);
      puts.push({ key, value, expirationTtl: options?.expirationTtl });
    },
  };
  return { kv, store, puts, gets };
}

function makeEnv(kv: KVNamespaceLike | undefined, extra: Partial<Env> = {}): Env {
  return {
    IRU_KV: kv,
    GITHUB_OWNER: OWNER,
    ATLAS_REPO: ATLAS,
    FE_REPO: FE,
    CACHE_TTL_SECONDS: '3600',
    ALLOWED_ORIGIN: '*',
    ...extra,
  };
}

function makeRequest(path: string, init?: RequestInit): Request {
  return new Request(`https://iru-api.example${path}`, init);
}

function mockResponse(
  body: unknown,
  options: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status: options.status ?? 200,
    headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
  });
}

interface FetchCall {
  url: string;
  headers: Record<string, string>;
  method?: string;
}

function installFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers as HeadersInit | undefined).forEach((value, key) => {
      headers[key] = value;
    });
    calls.push({ url, headers, method: init?.method });
    return await handler(url, init);
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls };
}

function reactionsUrl(issueNumber: number, page?: number, apiBase: string = API): string {
  return `${apiBase}/issues/${issueNumber}/reactions?per_page=100${page ? `&page=${page}` : ''}`;
}

function okReactions(contents: string[], headers: Record<string, string> = {}): Response {
  return mockResponse(
    contents.map((content) => ({ content })),
    { headers },
  );
}

function counts(overrides: Partial<Record<'up' | 'down' | 'heart' | 'laugh' | 'hooray' | 'confused' | 'rocket' | 'eyes', number>> = {}) {
  const base = {
    up: 0,
    down: 0,
    heart: 0,
    laugh: 0,
    hooray: 0,
    confused: 0,
    rocket: 0,
    eyes: 0,
    ...overrides,
  };
  const total =
    base.up + base.down + base.heart + base.laugh + base.hooray + base.confused + base.rocket + base.eyes;
  return { ...base, total, net: base.up - base.down };
}

function storedVote(
  overrides: Partial<Record<'up' | 'down' | 'heart' | 'laugh' | 'hooray' | 'confused' | 'rocket' | 'eyes', number>> = {},
  capturedAt: string = NOW,
) {
  return { ...counts(overrides), capturedAt };
}

function votesDoc(
  entries: Record<string, unknown>,
  options: { repo?: string; updatedAt?: string } = {},
): string {
  return JSON.stringify({
    version: 1,
    repo: options.repo ?? REPO_FULL,
    updatedAt: options.updatedAt ?? NOW,
    entries,
  });
}

function pendingDoc(
  pending: unknown[],
  options: { repo?: string; capturedAt?: string } = {},
): string {
  return JSON.stringify({
    version: 1,
    repo: options.repo ?? REPO_FULL,
    capturedAt: options.capturedAt ?? NOW,
    pending,
  });
}

function makeIssue(number: number, body: string, overrides: Record<string, unknown> = {}) {
  return {
    number,
    title: `[Build submission] Build ${number}`,
    html_url: `https://github.com/IrulanSB/siralim-atlas/issues/${number}`,
    user: { login: `user${number}` },
    created_at: '2026-12-20T10:00:00Z',
    updated_at: '2026-12-21T11:30:00Z',
    comments: 2,
    labels: [{ name: 'submission' }, { name: 'status:pending' }],
    body,
    ...overrides,
  };
}

function packetFor(issueNumber: number) {
  return {
    format: SUBMISSION_FORMAT,
    formatVersion: 2,
    submissionId: `sub_issue${issueNumber}x`,
    submittedAt: '2026-12-20T12:00:00.000Z',
    content: {
      title: `Build ${issueNumber}`,
      credit: `Author ${issueNumber}`,
      stage: 'post-story',
      rd: 90,
      tags: ['budget'],
      summary: `Summary for build ${issueNumber}.`,
      strategy: `Strategy for build ${issueNumber} with enough detail to summarize safely.`,
      turnOrder: 'Turn one setup.',
      build: {
        name: `Build ${issueNumber} Name`,
        specializationId: 'spec:cleric',
        notes: 'PENDING_BUILD_NOTES_SECRET',
        party: [
          { creatureId: 'creature:one', fusionId: 'creature:two', notes: 'SLOT_SECRET' },
          { creatureId: 'creature:three', fusionId: null, notes: '' },
        ],
      },
    },
    clientChecks: {
      preflight: { errors: 0, warnings: 0, info: 0, creatures: 2 },
      dataVersion: '2026-12-19',
    },
  };
}

function cachedPendingItem(issueNumber = 601) {
  return {
    issueNumber,
    title: 'Old cached issue',
    url: `https://github.com/IrulanSB/siralim-atlas/issues/${issueNumber}`,
    htmlUrl: `https://github.com/IrulanSB/siralim-atlas/issues/${issueNumber}`,
    author: 'old-user',
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    labels: ['submission', 'status:pending'],
    votes: {
      issueNumber,
      ...counts({ up: 9 }),
      capturedAt: '2026-12-20T00:00:00.000Z',
      stale: false,
    },
  };
}

function ghRelease(overrides: Record<string, unknown> = {}) {
  return {
    id: 701,
    tag_name: 'v2.1.0',
    name: 'Siralim Atlas v2.1.0',
    html_url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v2.1.0',
    published_at: '2026-12-22T15:22:12Z',
    prerelease: false,
    draft: false,
    body: 'Release notes for Siralim Atlas.',
    ...overrides,
  };
}

function repoIssue(
  number: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    number,
    title: `Issue ${number}`,
    html_url: `https://github.com/IrulanSB/siralim-atlas/issues/${number}`,
    user: { login: `user${number}` },
    created_at: '2026-12-20T10:00:00Z',
    updated_at: '2026-12-20T10:00:00Z',
    state: 'open',
    labels: [{ name: 'enhancement' }, { name: 'roadmap' }],
    comments: 1,
    body: 'RAW_ISSUE_BODY_SHOULD_NOT_BE_RETURNED_IN_FEED',
    ...overrides,
  };
}

function issuesListUrl(
  apiBase: string,
  options: { labels?: string[]; state?: string; sort?: 'reactions' | 'created' | 'updated' } = {},
): string {
  const params = new URLSearchParams();
  const labels = options.labels ?? [];
  if (labels.length > 0) params.set('labels', labels.join(','));
  params.set('state', options.state ?? 'open');
  params.set('per_page', '50');
  params.set('sort', options.sort === 'created' ? 'created' : 'updated');
  params.set('direction', 'desc');
  return `${apiBase}/issues?${params.toString()}`;
}

function repoReleasesListUrl(apiBase: string): string {
  return `${apiBase}/releases?per_page=30`;
}

function repoLatestReleaseUrl(apiBase: string): string {
  return `${apiBase}/releases/latest`;
}

function sharedBuildsPayload(builds: unknown[]) {
  return {
    meta: { schemaVersion: 1, generatedAt: '2026-12-19T00:00:00.000Z', count: builds.length },
    builds,
  };
}

function standardSharedBuilds() {
  return sharedBuildsPayload([
    { id: 'shared:alpha-build', slug: 'alpha-build', name: 'Alpha Build', specName: 'Cleric', issueNumber: 12 },
    { id: 'shared:beta-build', slug: 'beta-build', name: 'Beta Build', specName: 'Pyromancer', issueNumber: 34 },
    { id: 'shared:zero-build', slug: 'zero-build', name: 'Zero Build', issueNumber: 56 },
    { id: 'shared:no-issue', slug: 'no-issue', name: 'No Issue' },
  ]);
}

interface SummaryFetchOptions {
  atlasMeta?: unknown;
  feMeta?: unknown;
  atlasLatest?: Response | unknown;
  atlasReleases?: unknown[];
  feLatest?: Response | unknown;
  feReleases?: unknown[];
  shared?: unknown | Response;
  reactions?: Record<number, () => Response>;
}

function installSummaryFetch(options: SummaryFetchOptions = {}) {
  const atlasMeta = options.atlasMeta ?? {
    pushed_at: '2026-12-22T15:22:11Z',
    updated_at: '2026-12-21T18:02:25Z',
  };
  const feMeta = options.feMeta ?? {
    pushed_at: '2026-12-21T18:04:56Z',
    updated_at: '2026-12-21T18:02:30Z',
  };
  const atlasReleases = options.atlasReleases ?? [
    ghRelease({ tag_name: 'v2.2.0-rc', name: 'RC', html_url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v2.2.0-rc', prerelease: true }),
    ghRelease(),
    ghRelease({ id: 700, tag_name: 'v2.0.0', name: 'Siralim Atlas v2.0.0', html_url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v2.0.0', published_at: '2026-12-01T00:00:00Z' }),
  ];
  const feReleases = options.feReleases ?? [];
  const shared = options.shared ?? standardSharedBuilds();
  const reactions =
    options.reactions ??
    {
      12: () => okReactions(['+1', '+1', '-1']),
      34: () => okReactions(['+1', '+1', '+1', 'heart', 'heart']),
      56: () => okReactions([]),
    };
  return installFetch(async (url) => {
    if (url === API) return mockResponse(atlasMeta);
    if (url === FE_API) return mockResponse(feMeta);
    if (url === repoLatestReleaseUrl(API)) {
      return options.atlasLatest instanceof Response ? options.atlasLatest : mockResponse(options.atlasLatest ?? { message: 'Not Found' }, { status: options.atlasLatest ? 200 : 404 });
    }
    if (url === repoLatestReleaseUrl(FE_API)) {
      return options.feLatest instanceof Response ? options.feLatest : mockResponse(options.feLatest ?? { message: 'Not Found' }, { status: options.feLatest ? 200 : 404 });
    }
    if (url === repoReleasesListUrl(API)) return mockResponse(atlasReleases);
    if (url === repoReleasesListUrl(FE_API)) return mockResponse(feReleases);
    if (url === RAW_SHARED_URL || url === PAGES_SHARED_URL) {
      if (shared instanceof Response) return shared;
      return mockResponse(shared);
    }
    const reactionMatch = /\/issues\/(\d+)\/reactions\?per_page=100$/.exec(url);
    if (reactionMatch) {
      const fn = reactions[Number(reactionMatch[1])];
      if (fn) return fn();
      throw new Error(`unexpected reaction fetch ${url}`);
    }
    throw new Error(`unexpected URL ${url}`);
  });
}

function summaryProjectAtlas(overrides: Record<string, unknown> = {}) {
  return {
    id: 'atlas',
    name: 'Siralim Atlas',
    homepageUrl: 'https://irulansb.github.io/siralim-atlas/',
    repo: ATLAS,
    latestRelease: {
      tag: 'v2.1.0',
      name: 'Siralim Atlas v2.1.0',
      url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v2.1.0',
      publishedAt: '2026-12-22T15:22:12.000Z',
    },
    updatedAt: '2026-12-22T15:22:11.000Z',
    topVotedBuild: {
      slug: 'beta-build',
      name: 'Beta Build',
      specName: 'Pyromancer',
      net: 3,
      up: 3,
      down: 0,
      total: 5,
      url: 'https://irulansb.github.io/siralim-atlas/#/?shared=beta-build',
    },
    ...overrides,
  };
}

function summaryProjectFe(overrides: Record<string, unknown> = {}) {
  return {
    id: 'fe-field-guide',
    name: 'Fire Emblem Field Guide',
    homepageUrl: 'https://irulansb.github.io/FE-Field-Guide/',
    repo: FE,
    latestRelease: null,
    updatedAt: '2026-12-21T18:04:56.000Z',
    ...overrides,
  };
}

function summaryDocPayload(options: { capturedAt?: string; atlas?: unknown; fe?: unknown } = {}): string {
  return JSON.stringify({
    version: 1,
    capturedAt: options.capturedAt ?? NOW,
    data: {
      projects: {
        atlas: options.atlas ?? summaryProjectAtlas(),
        'fe-field-guide': options.fe ?? summaryProjectFe(),
      },
    },
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Health / root
// ---------------------------------------------------------------------------

describe('GET /health and GET /', () => {
  it('returns health info with CORS and security headers', async () => {
    const { kv } = makeKv();
    const res = await handleRequest(makeRequest('/health'), makeEnv(kv));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await res.json()).toEqual({
      ok: true,
      service: 'iru-api',
      version: '1.0.0',
      repo: 'IrulanSB/siralim-atlas',
      cacheTtlSeconds: 3600,
      kvRetentionSeconds: KV_RETENTION_SECONDS,
      time: NOW,
    });
  });

  it('serves the endpoint index at / and honors env configuration', async () => {
    const { kv } = makeKv();
    const res = await handleRequest(makeRequest('/'), makeEnv(kv));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      service: 'iru-api',
      version: '1.0.0',
      repo: 'IrulanSB/siralim-atlas',
      cacheTtlSeconds: 3600,
      kvRetentionSeconds: KV_RETENTION_SECONDS,
      allowedRepos: ['siralim-atlas', 'FE-Field-Guide', 'IrulanSB.github.io', 'iru-api'],
      endpoints: {
        health: '/health',
        atlasVotes: '/v1/atlas/votes?issues=12,34',
        atlasVote: '/v1/atlas/votes/{issueNumber}',
        atlasPending: '/v1/atlas/pending',
        atlasAliases: ['/votes', '/votes/{issueNumber}', '/pending'],
        siteSummary: '/v1/site/summary',
        siteHit: 'POST /v1/site/hit',
        siteStats: '/v1/site/stats',
        repoReleases: '/v1/repos/{repo}/releases?limit=10',
        repoIssues: '/v1/repos/{repo}/issues?labels=enhancement,roadmap&state=open&sort=reactions&limit=20',
        repoIssue: '/v1/repos/{repo}/issues/{number}',
      },
      time: NOW,
    });

    const custom = await handleRequest(
      makeRequest('/'),
      makeEnv(kv, {
        GITHUB_OWNER: 'OtherOwner',
        ATLAS_REPO: 'custom-atlas',
        FE_REPO: 'custom-fe',
        CACHE_TTL_SECONDS: '120',
        ALLOWED_REPOS: 'OtherOwner/custom-atlas, custom-fe, someone/else, bad name, custom-atlas',
      }),
    );
    expect(await custom.json()).toMatchObject({
      repo: 'OtherOwner/custom-atlas',
      cacheTtlSeconds: 120,
      allowedRepos: ['custom-atlas', 'custom-fe'],
    });
    const invalidTtl = await handleRequest(
      makeRequest('/health'),
      makeEnv(kv, { CACHE_TTL_SECONDS: 'not-a-number', GITHUB_OWNER: 'bad owner!' }),
    );
    expect(await invalidTtl.json()).toMatchObject({
      repo: 'IrulanSB/siralim-atlas',
      cacheTtlSeconds: 3600,
    });
  });
});

// ---------------------------------------------------------------------------
// Atlas votes
// ---------------------------------------------------------------------------

describe('GET /v1/atlas/votes (and aliases)', () => {
  it('fetches GitHub on cache miss, writes one consolidated KV doc, then serves fresh cache and refreshes after the TTL', async () => {
    const { kv, puts, gets } = makeKv();
    let call = 0;
    const { calls } = installFetch(async (url) => {
      expect(url).toBe(reactionsUrl(12));
      call += 1;
      if (call === 1) return okReactions(['+1', '+1', '-1', 'heart', 'rocket']);
      return okReactions(['+1', '+1', '+1']);
    });
    const env = makeEnv(kv);

    const first = await handleRequest(makeRequest('/v1/atlas/votes?issues=12'), env);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      ok: true,
      generatedAt: NOW,
      cached: false,
      stale: false,
      ttlSeconds: 3600,
      repo: 'IrulanSB/siralim-atlas',
      votes: {
        '12': {
          issueNumber: 12,
          up: 2,
          down: 1,
          heart: 1,
          laugh: 0,
          hooray: 0,
          confused: 0,
          rocket: 1,
          eyes: 0,
          total: 5,
          net: 1,
          capturedAt: NOW,
          stale: false,
        },
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.accept).toBe('application/vnd.github+json');
    expect(calls[0].headers['x-github-api-version']).toBe('2022-11-28');
    expect(calls[0].headers['user-agent']).toBe('iru-api-worker');
    expect(calls[0].headers.authorization).toBeUndefined();

    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe(ATLAS_VOTES_KEY);
    expect(puts[0].expirationTtl).toBe(KV_RETENTION_SECONDS);
    const storedDoc = JSON.parse(puts[0].value);
    expect(storedDoc).toMatchObject({
      version: 1,
      repo: 'IrulanSB/siralim-atlas',
      updatedAt: NOW,
      entries: {
        '12': {
          up: 2,
          down: 1,
          heart: 1,
          rocket: 1,
          total: 5,
          net: 1,
          capturedAt: NOW,
        },
      },
    });
    expect(storedDoc.entries['12']).not.toHaveProperty('stale');
    expect(storedDoc.entries['12']).not.toHaveProperty('issueNumber');

    // 10 minutes later: fresh cache hit, no GitHub call, no KV write.
    vi.setSystemTime(new Date('2026-12-22T12:10:00.000Z'));
    const second = await handleRequest(makeRequest('/v1/atlas/votes?issues=12'), env);
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody).toMatchObject({
      ok: true,
      generatedAt: '2026-12-22T12:10:00.000Z',
      cached: true,
      stale: false,
      ttlSeconds: 3600,
    });
    expect(secondBody.votes['12']).toEqual({
      issueNumber: 12,
      ...counts({ up: 2, down: 1, heart: 1, rocket: 1 }),
      capturedAt: NOW,
      stale: false,
    });
    expect(calls).toHaveLength(1);
    expect(puts).toHaveLength(1);
    expect(gets).toContain(ATLAS_VOTES_KEY);

    // Just past one hour: stale entry triggers a live refresh and a single doc rewrite.
    vi.setSystemTime(new Date('2026-12-22T13:00:01.000Z'));
    const third = await handleRequest(makeRequest('/v1/atlas/votes?issues=12'), env);
    const thirdBody = await third.json();
    expect(thirdBody).toMatchObject({ ok: true, cached: false, stale: false });
    expect(thirdBody.votes['12']).toMatchObject({
      up: 3,
      down: 0,
      total: 3,
      net: 3,
      capturedAt: '2026-12-22T13:00:01.000Z',
      stale: false,
    });
    expect(calls).toHaveLength(2);
    expect(puts).toHaveLength(2);
    expect(puts[1].key).toBe(ATLAS_VOTES_KEY);
    expect(puts[1].expirationTtl).toBe(KV_RETENTION_SECONDS);
  });

  it('sends optional GITHUB_TOKEN as Authorization and never echoes it', async () => {
    const { kv } = makeKv();
    const { calls } = installFetch(async () => okReactions(['+1']));
    const res = await handleRequest(
      makeRequest('/v1/atlas/votes?issues=12'),
      makeEnv(kv, { GITHUB_TOKEN: 'super-secret-token' }),
    );
    const text = await res.text();
    expect(calls[0].headers.authorization).toBe('Bearer super-secret-token');
    expect(text).not.toContain('super-secret-token');
    expect(res.status).toBe(200);
  });

  it('supports batches, repeated params, dedupe, single-issue routes and aliases with one doc write', async () => {
    const { kv, puts } = makeKv();
    const { calls } = installFetch(async (url) => {
      if (url === reactionsUrl(12)) return okReactions(['+1', '+1', '-1']);
      if (url === reactionsUrl(34)) return okReactions(['+1', 'rocket']);
      throw new Error(`unexpected ${url}`);
    });
    const env = makeEnv(kv);

    const batch = await handleRequest(makeRequest('/v1/atlas/votes?issues=12&issues=34,12'), env);
    expect(batch.status).toBe(200);
    const body = await batch.json();
    expect(Object.keys(body.votes)).toEqual(['12', '34']);
    expect(body.votes['12']).toMatchObject({ up: 2, down: 1, total: 3, net: 1 });
    expect(body.votes['34']).toMatchObject({ up: 1, rocket: 1, total: 2, net: 1 });
    expect(calls.map((call) => call.url)).toEqual([reactionsUrl(12), reactionsUrl(34)]);
    expect(puts).toHaveLength(1);
    expect(Object.keys(JSON.parse(puts[0].value).entries)).toEqual(['12', '34']);

    for (const path of ['/v1/atlas/votes/12', '/votes/12', '/v1/atlas/votes?issues=12', '/votes?issues=12']) {
      const res = await handleRequest(makeRequest(path), env);
      expect(res.status).toBe(200);
      const single = await res.json();
      expect(single).toMatchObject({ ok: true, cached: true, stale: false, ttlSeconds: 3600 });
      expect(single.votes['12']).toMatchObject({ up: 2, down: 1, net: 1, capturedAt: NOW });
    }
    const alias34 = await handleRequest(makeRequest('/votes/34'), env);
    expect(await alias34.json()).toMatchObject({ ok: true, cached: true });
    expect(calls).toHaveLength(2);
    expect(puts).toHaveLength(1);
  });

  it('follows Link rel=next reaction pages and aggregates across pages', async () => {
    const { kv } = makeKv();
    const page2 = reactionsUrl(12, 2);
    const page3 = reactionsUrl(12, 3);
    const { calls } = installFetch(async (url) => {
      if (url === reactionsUrl(12)) {
        return okReactions(['+1', '+1'], { Link: `<${page2}>; rel="next", <${page3}>; rel="last"` });
      }
      if (url === page2) return okReactions(['-1', 'heart'], { Link: `<${page3}>; rel="next"` });
      if (url === page3) return okReactions(['rocket']);
      throw new Error(`unexpected ${url}`);
    });
    const res = await handleRequest(makeRequest('/v1/atlas/votes?issues=12'), makeEnv(kv));
    const body = await res.json();
    expect(body.votes['12']).toMatchObject({ up: 2, down: 1, heart: 1, rocket: 1, total: 5, net: 1 });
    expect(calls.map((call) => call.url)).toEqual([reactionsUrl(12), page2, page3]);
  });

  it('stops following reaction pages after 5 pages', async () => {
    const { kv } = makeKv();
    const { calls } = installFetch(async (url) => {
      const page = url === reactionsUrl(12) ? 1 : Number(new URL(url).searchParams.get('page'));
      const next = reactionsUrl(12, page + 1);
      return okReactions(['+1'], page < 7 ? { Link: `<${next}>; rel="next"` } : {});
    });
    const res = await handleRequest(makeRequest('/v1/atlas/votes?issues=12'), makeEnv(kv));
    const body = await res.json();
    expect(calls).toHaveLength(5);
    expect(body.votes['12']).toMatchObject({ up: 5, total: 5, net: 5 });
    expect(calls.map((call) => call.url)).toEqual([
      reactionsUrl(12),
      reactionsUrl(12, 2),
      reactionsUrl(12, 3),
      reactionsUrl(12, 4),
      reactionsUrl(12, 5),
    ]);
  });

  it('ignores off-origin next links so GITHUB_TOKEN is never sent elsewhere', async () => {
    const { kv } = makeKv();
    const { calls } = installFetch(async (url) => {
      if (url === reactionsUrl(12)) {
        return okReactions(['+1'], { Link: '<https://evil.example/steal?page=2>; rel="next"' });
      }
      throw new Error('should not follow off-origin next link');
    });
    const res = await handleRequest(
      makeRequest('/v1/atlas/votes?issues=12'),
      makeEnv(kv, { GITHUB_TOKEN: 'secret-token' }),
    );
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect((await res.json()).votes['12']).toMatchObject({ up: 1, total: 1, net: 1 });
  });
});

describe('votes failure handling, stale fallback and refresh', () => {
  it('serves expired entries as stale KV fallback on GitHub 403/500 with a warning and no write', async () => {
    for (const [status, expectedCode] of [
      [403, 'rate_limited'],
      [500, 'github_error'],
    ] as const) {
      const oldStored = storedVote({ up: 7, down: 2, heart: 1 }, '2026-12-20T00:00:00.000Z');
      const { kv, puts, store } = makeKv({ [ATLAS_VOTES_KEY]: votesDoc({ '12': oldStored }) });
      const before = store.get(ATLAS_VOTES_KEY);
      installFetch(async () => mockResponse({ message: 'nope' }, { status }));
      const res = await handleRequest(makeRequest('/v1/atlas/votes?issues=12'), makeEnv(kv));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, generatedAt: NOW, cached: true, stale: true });
      expect(body.votes['12']).toEqual({
        issueNumber: 12,
        ...counts({ up: 7, down: 2, heart: 1 }),
        capturedAt: '2026-12-20T00:00:00.000Z',
        stale: true,
        warning: `GitHub request failed (${expectedCode}); serving stale cached counts.`,
      });
      expect(body.votes['12'].error).toBeUndefined();
      expect(puts).toHaveLength(0);
      expect(store.get(ATLAS_VOTES_KEY)).toBe(before);
    }
  });

  it('refresh=1 bypasses fresh cache, rewrites the doc once, and falls back to cached counts if GitHub fails', async () => {
    // Subcase 1: forced refresh succeeds even though the cached entry is fresh.
    {
      const freshStored = storedVote({ up: 1 }, '2026-12-22T11:30:00.000Z');
      const { kv, puts } = makeKv({ [ATLAS_VOTES_KEY]: votesDoc({ '12': freshStored }) });
      installFetch(async () => okReactions(['+1', '+1', '-1', 'heart']));
      const res = await handleRequest(
        makeRequest('/v1/atlas/votes?issues=12&refresh=1'),
        makeEnv(kv),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, cached: false, stale: false });
      expect(body.votes['12']).toMatchObject({
        up: 2,
        down: 1,
        heart: 1,
        total: 4,
        net: 1,
        capturedAt: NOW,
        stale: false,
      });
      expect(puts).toHaveLength(1);
      expect(puts[0].key).toBe(ATLAS_VOTES_KEY);
      expect(puts[0].expirationTtl).toBe(KV_RETENTION_SECONDS);
      expect(JSON.parse(puts[0].value).entries['12']).toMatchObject({ up: 2, capturedAt: NOW });
    }
    // Subcase 2: forced refresh fails -> cached counts are served flagged stale.
    {
      const freshStored = storedVote({ up: 4 }, '2026-12-22T11:30:00.000Z');
      const { kv, puts } = makeKv({ [ATLAS_VOTES_KEY]: votesDoc({ '12': freshStored }) });
      installFetch(async () => mockResponse({ message: 'rate limited' }, { status: 403 }));
      const res = await handleRequest(
        makeRequest('/v1/atlas/votes/12?refresh=true'),
        makeEnv(kv),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, cached: true, stale: true });
      expect(body.votes['12']).toMatchObject({
        up: 4,
        total: 4,
        capturedAt: '2026-12-22T11:30:00.000Z',
        stale: true,
      });
      expect(body.votes['12'].warning).toContain('rate_limited');
      expect(puts).toHaveLength(0);
    }
  });

  it('returns 503 with zero-count error entries when all issues fail and no cached entry exists', async () => {
    // 403 rate limit
    {
      const { kv, puts } = makeKv();
      installFetch(async () => mockResponse({ message: 'forbidden' }, { status: 403 }));
      const res = await handleRequest(makeRequest('/v1/atlas/votes?issues=12'), makeEnv(kv));
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body).toMatchObject({
        ok: false,
        error: 'upstream_unavailable',
        cached: false,
        stale: false,
        ttlSeconds: 3600,
        repo: 'IrulanSB/siralim-atlas',
      });
      expect(body.votes['12']).toEqual({
        issueNumber: 12,
        ...counts(),
        capturedAt: NOW,
        stale: false,
        error: 'rate_limited',
      });
      expect(puts).toHaveLength(0);
    }
    // network rejection
    {
      const { kv } = makeKv();
      installFetch(async () => {
        throw new Error('offline');
      });
      const res = await handleRequest(makeRequest('/v1/atlas/votes/12'), makeEnv(kv));
      expect(res.status).toBe(503);
      expect((await res.json()).votes['12']).toMatchObject({
        error: 'network_error',
        up: 0,
        down: 0,
        total: 0,
        net: 0,
        stale: false,
      });
    }
  });

  it('returns 200 with per-issue errors on partial failures and caches only successful issues', async () => {
    const { kv, puts } = makeKv();
    installFetch(async (url) => {
      if (url === reactionsUrl(12)) return okReactions(['+1', '+1', '-1']);
      if (url === reactionsUrl(34)) return mockResponse({ message: 'boom' }, { status: 500 });
      if (url === reactionsUrl(56)) return okReactions(['heart']);
      throw new Error(`unexpected ${url}`);
    });
    const res = await handleRequest(makeRequest('/v1/atlas/votes?issues=12,34,56'), makeEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, cached: false, stale: false });
    expect(body.votes['12']).toMatchObject({ up: 2, down: 1, total: 3, net: 1, stale: false });
    expect(body.votes['34']).toMatchObject({
      issueNumber: 34,
      error: 'github_error',
      up: 0,
      down: 0,
      total: 0,
      net: 0,
      stale: false,
    });
    expect(body.votes['34'].warning).toBeUndefined();
    expect(body.votes['56']).toMatchObject({ heart: 1, total: 1, net: 0, stale: false });
    expect(puts).toHaveLength(1);
    const entries = JSON.parse(puts[0].value).entries;
    expect(Object.keys(entries)).toEqual(['12', '56']);
  });

  it('returns zero counts with not_found/gone errors for GitHub 404/410 and does not cache them', async () => {
    for (const [status, code] of [
      [404, 'not_found'],
      [410, 'gone'],
    ] as const) {
      const { kv, puts } = makeKv();
      installFetch(async () => mockResponse({ message: 'missing' }, { status }));
      const res = await handleRequest(makeRequest('/v1/atlas/votes/12'), makeEnv(kv));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, cached: false, stale: false });
      expect(body.votes['12']).toEqual({
        issueNumber: 12,
        ...counts(),
        capturedAt: NOW,
        stale: false,
        error: code,
      });
      expect(puts).toHaveLength(0);
    }
  });

  it('removes cached entries when GitHub definitively reports 404/410 (single doc rewrite)', async () => {
    const { kv, puts } = makeKv({
      [ATLAS_VOTES_KEY]: votesDoc({
        '12': storedVote({ up: 3 }, '2026-12-20T00:00:00.000Z'),
        '34': storedVote({ up: 4 }, '2026-12-20T00:00:00.000Z'),
        '56': storedVote({ up: 5 }, '2026-12-20T00:00:00.000Z'),
      }),
    });
    installFetch(async (url) => {
      if (url === reactionsUrl(12)) return mockResponse({ message: 'missing' }, { status: 404 });
      if (url === reactionsUrl(34)) return mockResponse({ message: 'gone' }, { status: 410 });
      if (url === reactionsUrl(56)) return okReactions(['+1']);
      throw new Error(`unexpected ${url}`);
    });
    const res = await handleRequest(makeRequest('/v1/atlas/votes?issues=12,34,56'), makeEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.votes['12']).toMatchObject({ error: 'not_found', total: 0 });
    expect(body.votes['34']).toMatchObject({ error: 'gone', total: 0 });
    expect(body.votes['56']).toMatchObject({ up: 1, total: 1 });
    expect(puts).toHaveLength(1);
    expect(Object.keys(JSON.parse(puts[0].value).entries)).toEqual(['56']);
  });

  it('ignores corrupt KV docs and survives KV read/write failures when GitHub succeeds', async () => {
    {
      const { kv, puts } = makeKv({ [ATLAS_VOTES_KEY]: '{broken' });
      installFetch(async () => okReactions(['+1']));
      const res = await handleRequest(makeRequest('/v1/atlas/votes?issues=12'), makeEnv(kv));
      expect(res.status).toBe(200);
      expect((await res.json()).votes['12']).toMatchObject({ up: 1, total: 1, net: 1 });
      expect(puts).toHaveLength(1);
      expect(JSON.parse(puts[0].value).entries['12']).toMatchObject({ up: 1 });
    }
    {
      const failingKv: KVNamespaceLike = {
        async get() {
          throw new Error('kv down');
        },
        async put() {
          throw new Error('kv down');
        },
      };
      installFetch(async () => okReactions(['+1', '-1']));
      const res = await handleRequest(makeRequest('/v1/atlas/votes?issues=12'), makeEnv(failingKv));
      expect(res.status).toBe(200);
      expect((await res.json()).votes['12']).toMatchObject({
        up: 1,
        down: 1,
        total: 2,
        net: 0,
        stale: false,
      });
    }
  });
});

// ---------------------------------------------------------------------------
// Validation, methods, CORS, routing and error handling
// ---------------------------------------------------------------------------

describe('input validation, methods, routing, CORS and errors', () => {
  it('returns 400 for invalid issues queries without calling GitHub', async () => {
    const { kv, puts } = makeKv();
    installFetch(async () => {
      throw new Error('GitHub should not be called for invalid input');
    });
    const env = makeEnv(kv);
    const invalidPaths = [
      '/v1/atlas/votes',
      '/votes',
      '/v1/atlas/votes?issues=',
      '/v1/atlas/votes?issues=0',
      '/v1/atlas/votes?issues=-1',
      '/v1/atlas/votes?issues=abc',
      '/v1/atlas/votes?issues=1.5',
      '/votes?issues=12,,34',
      `/v1/atlas/votes?issues=${Array.from({ length: 101 }, (_, i) => i + 1).join(',')}`,
    ];
    for (const path of invalidPaths) {
      const res = await handleRequest(makeRequest(path), env);
      expect(res.status).toBe(400);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      const body = await res.json();
      expect(body).toMatchObject({ ok: false, error: 'invalid_issues' });
      expect(typeof body.message).toBe('string');
      expect(body.message.length).toBeGreaterThan(0);
    }
    expect(puts).toHaveLength(0);
  });

  it('returns 400 for invalid single-issue paths and 404 for extra path segments', async () => {
    const { kv } = makeKv();
    installFetch(async () => {
      throw new Error('GitHub should not be called for invalid input');
    });
    const env = makeEnv(kv);
    for (const path of [
      '/v1/atlas/votes/abc',
      '/v1/atlas/votes/0',
      '/votes/0',
      '/votes/12.5',
      '/v1/atlas/votes/%E0%A4%A',
    ]) {
      const res = await handleRequest(makeRequest(path), env);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, error: 'invalid_issue' });
    }
    const extra = await handleRequest(makeRequest('/v1/atlas/votes/12/extra'), env);
    expect(extra.status).toBe(404);
  });

  it('handles OPTIONS preflight and rejects unsupported methods with 405', async () => {
    const { kv } = makeKv();
    const { fn } = installFetch(async () => {
      throw new Error('GitHub should not be called');
    });
    const env = makeEnv(kv);

    for (const path of ['/v1/atlas/votes?issues=12', '/v1/site/hit']) {
      const preflight = await handleRequest(
        makeRequest(path, {
          method: 'OPTIONS',
          headers: { Origin: 'https://irulansb.github.io' },
        }),
        env,
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
      expect(preflight.headers.get('access-control-allow-methods')).toBe(
        'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      );
      expect(preflight.headers.get('access-control-allow-headers')).toBe(
        'Content-Type, Accept, Authorization, X-Admin-Token, X-Ballot-Token',
      );
      expect(preflight.headers.get('access-control-max-age')).toBe('86400');
    }

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await handleRequest(makeRequest('/v1/atlas/votes?issues=12', { method }), env);
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET, OPTIONS');
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(await res.json()).toEqual({
        ok: false,
        error: 'method_not_allowed',
        message: 'Only GET and OPTIONS are supported.',
      });
    }
    const postHealth = await handleRequest(makeRequest('/health', { method: 'POST' }), env);
    expect(postHealth.status).toBe(405);

    const getHit = await handleRequest(makeRequest('/v1/site/hit'), env);
    expect(getHit.status).toBe(405);
    expect(getHit.headers.get('allow')).toBe('POST, OPTIONS');
    expect(await getHit.json()).toMatchObject({ ok: false, error: 'method_not_allowed' });

    const postStats = await handleRequest(makeRequest('/v1/site/stats', { method: 'POST' }), env);
    expect(postStats.status).toBe(405);
    expect(postStats.headers.get('allow')).toBe('GET, OPTIONS');
    expect(fn).not.toHaveBeenCalled();
  });

  it('returns 404 JSON with security headers and enforces restricted CORS allowlists', async () => {
    const { kv } = makeKv();
    const env = makeEnv(kv);
    const missing = await handleRequest(makeRequest('/nope'), env);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('x-content-type-options')).toBe('nosniff');
    expect(missing.headers.get('referrer-policy')).toBe('no-referrer');
    expect(missing.headers.get('cache-control')).toBe('no-store');
    expect(await missing.json()).toEqual({
      ok: false,
      error: 'not_found',
      message: 'Unknown endpoint.',
    });

    const restricted = makeEnv(kv, { ALLOWED_ORIGIN: 'https://app.example, https://other.example' });
    const allowed = await handleRequest(
      makeRequest('/health', { headers: { Origin: 'https://app.example' } }),
      restricted,
    );
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(allowed.headers.get('vary')).toBe('Origin');

    const denied = await handleRequest(
      makeRequest('/health', { headers: { Origin: 'https://evil.example' } }),
      restricted,
    );
    expect(denied.status).toBe(200);
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();

    const deniedPreflight = await handleRequest(
      makeRequest('/v1/atlas/votes', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }),
      restricted,
    );
    expect(deniedPreflight.status).toBe(204);
    expect(deniedPreflight.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('catches unexpected errors and returns a generic 500 without stacks or secrets', async () => {
    installFetch(async () => okReactions(['+1']));
    const env = {
      GITHUB_OWNER: OWNER,
      ATLAS_REPO: ATLAS,
      ALLOWED_ORIGIN: '*',
    } as Env;
    Object.defineProperty(env, 'IRU_KV', {
      get() {
        throw new Error('secret internal detail should not leak');
      },
    });
    const res = await handleRequest(makeRequest('/v1/atlas/votes?issues=12'), env);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      ok: false,
      error: 'internal_error',
      message: 'Unexpected worker error.',
    });
    expect(text).not.toContain('secret internal detail');
    expect(text).not.toContain('at ');
  });
});

// ---------------------------------------------------------------------------
// Pending submissions
// ---------------------------------------------------------------------------

describe('GET /v1/atlas/pending (and /pending alias)', () => {
  it('builds pending previews, writes votes+pending docs once, serves fresh cache, and feeds /votes', async () => {
    const { kv, puts } = makeKv();
    const issue101 = makeIssue(
      101,
      `Intro SECRET_BODY_MARKER_101\n\n\`\`\`json\n${JSON.stringify(packetFor(101), null, 2)}\n\`\`\`\n`,
      { created_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-21T10:00:00Z' },
    );
    const issue102 = makeIssue(102, JSON.stringify(packetFor(102)), {
      title: 'Raw JSON issue',
      user: { login: 'alice' },
      created_at: '2026-12-21T10:00:00Z',
      updated_at: '2026-12-21T12:00:00Z',
      comments: 0,
    });
    const issue103 = makeIssue(
      103,
      `\`\`\`json\n${JSON.stringify(packetFor(103)).slice(0, 100)}`,
      {
        title: 'Malformed packet issue',
        created_at: '2026-12-22T10:00:00Z',
        updated_at: '2026-12-22T11:00:00Z',
        labels: [{ name: 'submission' }, { name: 'status:pending' }, 'triage'],
      },
    );
    const pr104 = makeIssue(104, JSON.stringify(packetFor(104)), {
      title: 'A pull request should be excluded',
      created_at: '2026-12-22T11:00:00Z',
      pull_request: { url: 'https://api.github.com/repos/IrulanSB/siralim-atlas/pulls/104' },
    });

    const { calls } = installFetch(async (url) => {
      if (url === PENDING_LIST_URL) return mockResponse([issue101, pr104, issue102, issue103]);
      if (url === reactionsUrl(101)) return okReactions(['+1', '+1', '-1', 'heart']);
      if (url === reactionsUrl(102)) return okReactions(['+1', 'rocket']);
      if (url === reactionsUrl(103)) return okReactions(['-1']);
      throw new Error(`unexpected ${url}`);
    });
    const env = makeEnv(kv);

    const res = await handleRequest(makeRequest('/v1/atlas/pending'), env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      generatedAt: NOW,
      cached: false,
      stale: false,
      ttlSeconds: 3600,
      repo: 'IrulanSB/siralim-atlas',
    });
    expect(body.pending.map((item: { issueNumber: number }) => item.issueNumber)).toEqual([103, 102, 101]);

    const [item103, item102, item101] = body.pending;
    expect(item103).toMatchObject({
      issueNumber: 103,
      title: 'Malformed packet issue',
      url: 'https://github.com/IrulanSB/siralim-atlas/issues/103',
      htmlUrl: 'https://github.com/IrulanSB/siralim-atlas/issues/103',
      author: 'user103',
      createdAt: '2026-12-22T10:00:00.000Z',
      updatedAt: '2026-12-22T11:00:00.000Z',
      comments: 2,
      labels: ['submission', 'status:pending', 'triage'],
      votes: { issueNumber: 103, ...counts({ down: 1 }), capturedAt: NOW, stale: false },
      parseError: 'Submission packet JSON is malformed or truncated.',
    });
    expect(item103).not.toHaveProperty('preview');

    expect(item102).toMatchObject({
      issueNumber: 102,
      title: 'Raw JSON issue',
      author: 'alice',
      comments: 0,
      createdAt: '2026-12-21T10:00:00.000Z',
      updatedAt: '2026-12-21T12:00:00.000Z',
      labels: ['submission', 'status:pending'],
      votes: { issueNumber: 102, ...counts({ up: 1, rocket: 1 }), capturedAt: NOW, stale: false },
      preview: {
        formatVersion: 2,
        submissionId: 'sub_issue102x',
        title: 'Build 102',
        name: 'Build 102 Name',
        credit: 'Author 102',
        author: 'Author 102',
        stage: 'post-story',
        specializationId: 'spec:cleric',
        specName: null,
        rd: 90,
        testedRd: 90,
        tags: ['budget'],
        experimental: false,
        summary: 'Summary for build 102.',
        description: 'Summary for build 102.',
        strategy: 'Strategy for build 102 with enough detail to summarize safely.',
        commentary: { turnOrder: 'Turn one setup.' },
        partyCount: 2,
        party: [
          { creatureId: 'creature:one', fusionId: 'creature:two' },
          { creatureId: 'creature:three', fusionId: null },
          { creatureId: null, fusionId: null },
          { creatureId: null, fusionId: null },
          { creatureId: null, fusionId: null },
          { creatureId: null, fusionId: null },
        ],
      },
    });
    expect(item102).not.toHaveProperty('parseError');

    expect(item101).toMatchObject({
      issueNumber: 101,
      title: '[Build submission] Build 101',
      author: 'user101',
      votes: { issueNumber: 101, ...counts({ up: 2, down: 1, heart: 1 }), stale: false },
      preview: { submissionId: 'sub_issue101x', title: 'Build 101', partyCount: 2 },
    });

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('SECRET_BODY_MARKER_101');
    expect(serialized).not.toContain('PENDING_BUILD_NOTES_SECRET');
    expect(serialized).not.toContain('SLOT_SECRET');
    expect(serialized).not.toContain('clientChecks');
    for (const item of body.pending) expect(item).not.toHaveProperty('body');

    const reactionCalls = calls.filter((call) => call.url.includes('/reactions'));
    expect(reactionCalls).toHaveLength(3);
    expect(reactionCalls.map((call) => call.url).sort()).toEqual(
      [reactionsUrl(101), reactionsUrl(102), reactionsUrl(103)].sort(),
    );

    // One consolidated votes doc write + one pending doc write (both 30-day retention).
    expect(puts.map((put) => put.key)).toEqual([ATLAS_VOTES_KEY, ATLAS_PENDING_KEY]);
    expect(puts.every((put) => put.expirationTtl === KV_RETENTION_SECONDS)).toBe(true);
    const votesEntries = JSON.parse(puts[0].value).entries;
    expect(Object.keys(votesEntries)).toEqual(['101', '102', '103']);
    const pendingStored = JSON.parse(puts[1].value);
    expect(pendingStored).toMatchObject({ version: 1, repo: REPO_FULL, capturedAt: NOW });
    expect(pendingStored.pending).toHaveLength(3);

    // 15 minutes later the pending doc is a fresh cache hit (no GitHub, no writes).
    vi.setSystemTime(new Date('2026-12-22T12:15:00.000Z'));
    const second = await handleRequest(makeRequest('/pending'), env);
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody).toMatchObject({
      ok: true,
      generatedAt: '2026-12-22T12:15:00.000Z',
      cached: true,
      stale: false,
      ttlSeconds: 3600,
    });
    expect(secondBody.pending.map((item: { issueNumber: number }) => item.issueNumber)).toEqual([103, 102, 101]);
    expect(secondBody.pending[1].votes.capturedAt).toBe(NOW);
    expect(calls).toHaveLength(4);
    expect(puts).toHaveLength(2);

    // /votes/102 is now served from the consolidated votes doc populated by /pending.
    const votesRes = await handleRequest(makeRequest('/v1/atlas/votes/102'), env);
    expect(await votesRes.json()).toMatchObject({ ok: true, cached: true, stale: false });
    expect(calls).toHaveLength(4);
    expect(puts).toHaveLength(2);
  });

  it('reuses fresh per-issue vote entries from the votes doc for pending rows', async () => {
    const { kv, puts } = makeKv({
      [ATLAS_VOTES_KEY]: votesDoc({
        '501': storedVote({ up: 4 }, '2026-12-22T11:30:00.000Z'),
      }),
    });
    const issue501 = makeIssue(501, JSON.stringify(packetFor(501)), {
      created_at: '2026-12-21T10:00:00Z',
    });
    const issue502 = makeIssue(502, JSON.stringify(packetFor(502)), {
      created_at: '2026-12-20T10:00:00Z',
    });
    const { calls } = installFetch(async (url) => {
      if (url === PENDING_LIST_URL) return mockResponse([issue501, issue502]);
      if (url === reactionsUrl(502)) return okReactions(['+1', '+1']);
      if (url === reactionsUrl(501)) throw new Error('501 should come from the fresh vote cache');
      throw new Error(`unexpected ${url}`);
    });
    const res = await handleRequest(makeRequest('/v1/atlas/pending'), makeEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    const [first, second] = body.pending;
    expect(first.issueNumber).toBe(501);
    expect(first.votes).toMatchObject({
      up: 4,
      total: 4,
      net: 4,
      capturedAt: '2026-12-22T11:30:00.000Z',
      stale: false,
    });
    expect(second.issueNumber).toBe(502);
    expect(second.votes).toMatchObject({ up: 2, total: 2, net: 2, capturedAt: NOW, stale: false });
    expect(calls.filter((call) => call.url.includes('/reactions')).map((call) => call.url)).toEqual([
      reactionsUrl(502),
    ]);
    expect(puts.map((put) => put.key)).toEqual([ATLAS_VOTES_KEY, ATLAS_PENDING_KEY]);
    const entries = JSON.parse(puts[0].value).entries;
    expect(entries['501'].capturedAt).toBe('2026-12-22T11:30:00.000Z');
    expect(entries['502']).toMatchObject({ up: 2, capturedAt: NOW });
  });

  it('follows one Link next page (max 2 pages), dedupes issues and excludes PRs', async () => {
    const { kv, puts } = makeKv();
    const page2 = `${PENDING_LIST_URL}&page=2`;
    const page3 = `${PENDING_LIST_URL}&page=3`;
    const issue201 = makeIssue(201, '', {
      created_at: '2026-12-19T10:00:00Z',
      updated_at: '2026-12-19T10:00:00Z',
    });
    const issue202 = makeIssue(202, '', {
      created_at: '2026-12-20T10:00:00Z',
      updated_at: '2026-12-20T10:00:00Z',
    });
    const issue203 = makeIssue(203, '', {
      created_at: '2026-12-21T10:00:00Z',
      updated_at: '2026-12-21T10:00:00Z',
    });
    const { calls } = installFetch(async (url) => {
      if (url === PENDING_LIST_URL) {
        return mockResponse([issue201, issue202], { headers: { Link: `<${page2}>; rel="next"` } });
      }
      if (url === page2) {
        return mockResponse([issue202, issue203], { headers: { Link: `<${page3}>; rel="next"` } });
      }
      if (url.includes('/reactions')) return okReactions(['+1']);
      throw new Error(`unexpected ${url}`);
    });

    const res = await handleRequest(makeRequest('/v1/atlas/pending'), makeEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pending.map((item: { issueNumber: number }) => item.issueNumber)).toEqual([203, 202, 201]);
    expect(calls.filter((call) => call.url === PENDING_LIST_URL)).toHaveLength(1);
    expect(calls.filter((call) => call.url === page2)).toHaveLength(1);
    expect(calls.filter((call) => call.url === page3)).toHaveLength(0);
    expect(calls.filter((call) => call.url.includes('/reactions'))).toHaveLength(3);
    expect(puts).toHaveLength(2);
  });

  it('caps the pending list at 40 issues and fetches only those reactions', async () => {
    const { kv, puts } = makeKv();
    const issues = Array.from({ length: 45 }, (_, i) =>
      makeIssue(101 + i, '', {
        created_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
        updated_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      }),
    );
    const { calls } = installFetch(async (url) => {
      if (url === PENDING_LIST_URL) return mockResponse(issues);
      if (url.includes('/reactions')) return okReactions([]);
      throw new Error(`unexpected ${url}`);
    });
    const res = await handleRequest(makeRequest('/v1/atlas/pending'), makeEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pending).toHaveLength(40);
    expect(body.pending[0].issueNumber).toBe(145);
    expect(body.pending[39].issueNumber).toBe(106);
    expect(calls.filter((call) => call.url.includes('/reactions'))).toHaveLength(40);
    expect(puts).toHaveLength(2);
  });

  it('fetches pending reactions with batched concurrency 8', async () => {
    const { kv } = makeKv();
    const issues = Array.from({ length: 10 }, (_, i) =>
      makeIssue(300 + i, '', {
        created_at: new Date(Date.UTC(2026, 11, 20, 0, i)).toISOString(),
        updated_at: new Date(Date.UTC(2026, 11, 20, 0, i)).toISOString(),
      }),
    );
    let active = 0;
    let maxActive = 0;
    const { calls } = installFetch(async (url) => {
      if (url === PENDING_LIST_URL) return mockResponse(issues);
      if (url.includes('/reactions')) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return okReactions(['+1']);
      }
      throw new Error(`unexpected ${url}`);
    });
    const res = await handleRequest(makeRequest('/v1/atlas/pending'), makeEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pending).toHaveLength(10);
    expect(body.pending.every((item: { votes: { up: number } }) => item.votes.up === 1)).toBe(true);
    expect(maxActive).toBe(8);
    expect(calls.filter((call) => call.url.includes('/reactions'))).toHaveLength(10);
  });

  it('refresh=1 bypasses fresh pending and vote caches and overwrites both docs', async () => {
    const { kv, puts } = makeKv({
      [ATLAS_PENDING_KEY]: pendingDoc([cachedPendingItem(601)]),
      [ATLAS_VOTES_KEY]: votesDoc({
        '601': storedVote({ up: 9 }, '2026-12-22T11:30:00.000Z'),
      }),
    });
    const issue601 = makeIssue(601, JSON.stringify(packetFor(601)), {
      created_at: '2026-12-22T09:00:00Z',
      updated_at: '2026-12-22T09:30:00Z',
    });
    const { calls } = installFetch(async (url) => {
      if (url === PENDING_LIST_URL) return mockResponse([issue601]);
      if (url === reactionsUrl(601)) return okReactions(['+1', '+1', '+1', '+1', '+1']);
      throw new Error(`unexpected ${url}`);
    });

    const res = await handleRequest(makeRequest('/v1/atlas/pending?refresh=1'), makeEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, generatedAt: NOW, cached: false, stale: false });
    expect(body.pending).toHaveLength(1);
    expect(body.pending[0]).toMatchObject({
      issueNumber: 601,
      title: '[Build submission] Build 601',
      votes: { issueNumber: 601, ...counts({ up: 5 }), capturedAt: NOW, stale: false },
    });
    expect(calls.filter((call) => call.url === PENDING_LIST_URL)).toHaveLength(1);
    expect(calls.filter((call) => call.url === reactionsUrl(601))).toHaveLength(1);

    expect(puts.map((put) => put.key)).toEqual([ATLAS_VOTES_KEY, ATLAS_PENDING_KEY]);
    expect(puts.every((put) => put.expirationTtl === KV_RETENTION_SECONDS)).toBe(true);
    expect(JSON.parse(puts[0].value).entries['601']).toMatchObject({ up: 5, capturedAt: NOW });
    expect(JSON.parse(puts[1].value)).toMatchObject({ capturedAt: NOW });
    expect(JSON.parse(puts[1].value).pending[0].votes.up).toBe(5);

    // Immediately afterwards (no refresh) the fresh pending doc is served from KV.
    const second = await handleRequest(makeRequest('/v1/atlas/pending'), makeEnv(kv));
    expect(await second.json()).toMatchObject({ ok: true, cached: true, stale: false });
    expect(puts).toHaveLength(2);
  });

  it('serves stale pending cache on GitHub 403/500 and returns 503 when no cached copy exists', async () => {
    for (const [status, expectedCode] of [
      [403, 'rate_limited'],
      [500, 'github_error'],
    ] as const) {
      const { kv, puts } = makeKv({
        [ATLAS_PENDING_KEY]: pendingDoc([cachedPendingItem(601)], {
          capturedAt: '2026-12-20T00:00:00.000Z',
        }),
      });
      installFetch(async () => mockResponse({ message: 'nope' }, { status }));
      const res = await handleRequest(makeRequest('/v1/atlas/pending'), makeEnv(kv));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        ok: true,
        generatedAt: NOW,
        cached: true,
        stale: true,
        ttlSeconds: 3600,
        repo: 'IrulanSB/siralim-atlas',
      });
      expect(body.warning).toContain(expectedCode);
      expect(body.pending).toHaveLength(1);
      expect(body.pending[0]).toMatchObject({ issueNumber: 601, votes: { up: 9 } });
      expect(puts).toHaveLength(0);
    }

    const { kv } = makeKv();
    installFetch(async () => mockResponse({ message: 'forbidden' }, { status: 403 }));
    const res = await handleRequest(makeRequest('/v1/atlas/pending'), makeEnv(kv));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      error: 'upstream_unavailable',
      message: 'GitHub API is unavailable and no cached pending list was found.',
      generatedAt: NOW,
      cached: false,
      stale: false,
      ttlSeconds: 3600,
      repo: 'IrulanSB/siralim-atlas',
      pending: [],
    });
  });

  it('maps pending network failures and corrupt pending caches to 503 safely', async () => {
    const { kv, puts } = makeKv({
      [ATLAS_PENDING_KEY]: '{broken',
      [ATLAS_VOTES_KEY]: '{also-broken',
    });
    installFetch(async () => {
      throw new Error('offline');
    });
    const res = await handleRequest(makeRequest('/v1/atlas/pending'), makeEnv(kv));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: 'upstream_unavailable',
      pending: [],
    });
    expect(puts).toHaveLength(0);

    // A structurally invalid cache doc is also ignored.
    const invalidKv = makeKv({
      [ATLAS_PENDING_KEY]: JSON.stringify({ version: 1, repo: REPO_FULL, capturedAt: NOW, pending: 'nope' }),
    });
    installFetch(async () => mockResponse({ message: 'nope' }, { status: 500 }));
    const invalid = await handleRequest(makeRequest('/v1/atlas/pending'), makeEnv(invalidKv.kv));
    expect(invalid.status).toBe(503);
  });

  it('handles pending issues with missing users, labels, comments and invalid dates gracefully', async () => {
    const { kv, puts } = makeKv();
    const oddIssue = {
      number: 777,
      title: '  Odd   issue  ',
      created_at: 'not-a-date',
      updated_at: null,
      labels: [{ name: 'submission' }, { name: '' }, 'status:pending', { name: 'submission' }, null],
      body: null,
    };
    installFetch(async (url) => {
      if (url === PENDING_LIST_URL) return mockResponse([oddIssue]);
      if (url === reactionsUrl(777)) return okReactions([]);
      throw new Error(`unexpected ${url}`);
    });
    const res = await handleRequest(makeRequest('/v1/atlas/pending'), makeEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pending).toHaveLength(1);
    const item = body.pending[0];
    expect(item).toMatchObject({
      issueNumber: 777,
      title: 'Odd   issue',
      author: 'unknown',
      createdAt: '',
      updatedAt: '',
      labels: ['submission', 'status:pending'],
      votes: { issueNumber: 777, ...counts(), capturedAt: NOW, stale: false },
    });
    expect(item).not.toHaveProperty('comments');
    expect(item).not.toHaveProperty('preview');
    expect(item.parseError).toContain('empty');
    expect(puts).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Anonymous site hit counter
// ---------------------------------------------------------------------------

describe('POST /v1/site/hit and GET /v1/site/stats', () => {
  it('increments the single hits KV doc, stores no path/request metadata, and uses a 30-day TTL', async () => {
    const { kv, puts } = makeKv();
    const { fn } = installFetch(async () => {
      throw new Error('GitHub should not be called by site hits');
    });
    const env = makeEnv(kv);
    const res = await handleRequest(
      makeRequest('/v1/site/hit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'session=secret-cookie',
          'User-Agent': 'EvilAgent/1.0',
          'CF-Connecting-IP': '203.0.113.5',
        },
        body: JSON.stringify({ path: '/siralim-atlas/private-page' }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(await res.json()).toEqual({ ok: true, today: 1, total: 1, day: DAY });
    expect(fn).not.toHaveBeenCalled();

    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe(SITE_HITS_KEY);
    expect(puts[0].expirationTtl).toBe(KV_RETENTION_SECONDS);
    expect(JSON.parse(puts[0].value)).toEqual({
      version: 1,
      day: DAY,
      today: 1,
      total: 1,
      updatedAt: NOW,
    });
    const stored = puts[0].value;
    expect(stored).not.toContain('/siralim-atlas/private-page');
    expect(stored).not.toContain('secret-cookie');
    expect(stored).not.toContain('EvilAgent');
    expect(stored).not.toContain('203.0.113.5');
  });

  it('increments across empty/{} bodies and serves read-only stats without writing', async () => {
    const { kv, puts } = makeKv();
    const { fn } = installFetch(async () => {
      throw new Error('GitHub should not be called');
    });
    const env = makeEnv(kv);
    const first = await handleRequest(makeRequest('/v1/site/hit', { method: 'POST' }), env);
    expect(await first.json()).toEqual({ ok: true, today: 1, total: 1, day: DAY });
    const second = await handleRequest(
      makeRequest('/v1/site/hit', { method: 'POST', body: '{}' }),
      env,
    );
    expect(await second.json()).toEqual({ ok: true, today: 2, total: 2, day: DAY });
    const third = await handleRequest(
      makeRequest('/v1/site/hit', { method: 'POST', body: '{"path":"/"}' }),
      env,
    );
    expect(await third.json()).toEqual({ ok: true, today: 3, total: 3, day: DAY });
    expect(puts).toHaveLength(3);

    const stats = await handleRequest(makeRequest('/v1/site/stats'), env);
    expect(stats.status).toBe(200);
    expect(stats.headers.get('cache-control')).toBe('no-store');
    expect(await stats.json()).toEqual({ ok: true, today: 3, total: 3, day: DAY });
    expect(puts).toHaveLength(3);
    expect(fn).not.toHaveBeenCalled();
  });

  it('resets today on UTC day rollover while keeping the cumulative total', async () => {
    const { kv, puts } = makeKv({
      [SITE_HITS_KEY]: JSON.stringify({
        version: 1,
        day: '2026-12-21',
        today: 5,
        total: 10,
        updatedAt: '2026-12-21T23:00:00.000Z',
      }),
    });
    installFetch(async () => {
      throw new Error('GitHub should not be called');
    });
    const env = makeEnv(kv);

    const statsBefore = await handleRequest(makeRequest('/v1/site/stats'), env);
    expect(await statsBefore.json()).toEqual({ ok: true, today: 0, total: 10, day: DAY });
    expect(puts).toHaveLength(0);

    const hit = await handleRequest(makeRequest('/v1/site/hit', { method: 'POST', body: '{}' }), env);
    expect(await hit.json()).toEqual({ ok: true, today: 1, total: 11, day: DAY });
    expect(puts).toHaveLength(1);
    expect(JSON.parse(puts[0].value)).toEqual({
      version: 1,
      day: DAY,
      today: 1,
      total: 11,
      updatedAt: NOW,
    });

    const statsAfter = await handleRequest(makeRequest('/v1/site/stats'), env);
    expect(await statsAfter.json()).toEqual({ ok: true, today: 1, total: 11, day: DAY });
    expect(puts).toHaveLength(1);
  });

  it('handles missing/corrupt counter docs and best-effort KV write failures', async () => {
    const { kv } = makeKv();
    const empty = await handleRequest(makeRequest('/v1/site/stats'), makeEnv(kv));
    expect(await empty.json()).toEqual({ ok: true, today: 0, total: 0, day: DAY });

    const corruptKv = makeKv({ [SITE_HITS_KEY]: '{broken' });
    installFetch(async () => {
      throw new Error('GitHub should not be called');
    });
    const corruptStats = await handleRequest(makeRequest('/v1/site/stats'), makeEnv(corruptKv.kv));
    expect(await corruptStats.json()).toEqual({ ok: true, today: 0, total: 0, day: DAY });
    expect(corruptKv.puts).toHaveLength(0);

    const failingKv: KVNamespaceLike = {
      async get() {
        throw new Error('kv down');
      },
      async put() {
        throw new Error('kv down');
      },
    };
    const res = await handleRequest(
      makeRequest('/v1/site/hit', { method: 'POST', body: '{}' }),
      makeEnv(failingKv),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, today: 1, total: 1, day: DAY });
  });

  it('rejects invalid hit bodies and payloads over 1 KB without writing KV', async () => {
    const { kv, puts } = makeKv();
    const { fn } = installFetch(async () => {
      throw new Error('GitHub should not be called');
    });
    const env = makeEnv(kv);
    const badBodies: Array<[string, number, string]> = [
      ['{broken', 400, 'invalid_body'],
      ['[]', 400, 'invalid_body'],
      ['"text"', 400, 'invalid_body'],
      ['null', 400, 'invalid_body'],
      ['{"path":5}', 400, 'invalid_path'],
      ['{"path":"relative"}', 400, 'invalid_path'],
      [JSON.stringify({ path: `/${'a'.repeat(300)}` }), 400, 'invalid_path'],
      ['x'.repeat(1025), 413, 'payload_too_large'],
      [JSON.stringify({ pad: 'é'.repeat(600) }), 413, 'payload_too_large'],
    ];
    for (const [body, status, error] of badBodies) {
      const res = await handleRequest(makeRequest('/v1/site/hit', { method: 'POST', body }), env);
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ ok: false, error });
    }
    expect(puts).toHaveLength(0);
    expect(fn).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Site summary
// ---------------------------------------------------------------------------

describe('GET /v1/site/summary', () => {
  it('builds projects live: release fallbacks, repo updatedAt, sharedBuilds top-voted join and bounded writes', async () => {
    const { kv, puts } = makeKv();
    const { calls } = installSummaryFetch();
    const env = makeEnv(kv, { GITHUB_TOKEN: 'summary-secret-token' });

    const res = await handleRequest(makeRequest('/v1/site/summary'), env);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('summary-secret-token');
    const body = JSON.parse(text);
    expect(body).toEqual({
      ok: true,
      generatedAt: NOW,
      cached: false,
      stale: false,
      ttlSeconds: 3600,
      projects: {
        atlas: summaryProjectAtlas(),
        'fe-field-guide': summaryProjectFe(),
      },
    });
    expect(body.projects['fe-field-guide']).not.toHaveProperty('topVotedBuild');

    // Only API requests carry the token; raw/pages sharedBuilds fetches never do.
    expect(calls.some((call) => call.url === RAW_SHARED_URL)).toBe(true);
    for (const call of calls) {
      if (call.url.startsWith('https://api.github.com/')) {
        expect(call.headers.authorization).toBe('Bearer summary-secret-token');
      } else {
        expect(call.headers.authorization).toBeUndefined();
      }
    }
    // Atlas latest 404 falls back to first stable release; FE has no releases.
    expect(calls.some((call) => call.url === repoLatestReleaseUrl(API))).toBe(true);
    expect(calls.some((call) => call.url === repoReleasesListUrl(FE_API))).toBe(true);
    const reactionUrls = calls
      .filter((call) => call.url.includes('/reactions'))
      .map((call) => call.url)
      .sort();
    expect(reactionUrls).toEqual(
      [reactionsUrl(12), reactionsUrl(34), reactionsUrl(56)].sort(),
    );

    // One votes document + one summary document, both 30-day retention.
    expect(puts.map((put) => put.key)).toEqual([ATLAS_VOTES_KEY, SITE_SUMMARY_KEY]);
    expect(puts.every((put) => put.expirationTtl === KV_RETENTION_SECONDS)).toBe(true);
    const votesEntries = JSON.parse(puts[0].value).entries;
    expect(Object.keys(votesEntries)).toEqual(['12', '34', '56']);
    expect(votesEntries['34']).toMatchObject({ up: 3, heart: 2, total: 5, net: 3 });
    const summaryStored = JSON.parse(puts[1].value);
    expect(summaryStored).toMatchObject({ version: 1, capturedAt: NOW });
    expect(summaryStored.data.projects).toEqual(body.projects);
  });

  it('serves a fresh summary cache without GitHub calls and refresh=1 bypasses it', async () => {
    const { kv, puts } = makeKv({ [SITE_SUMMARY_KEY]: summaryDocPayload() });
    const { calls } = installSummaryFetch();
    const env = makeEnv(kv);

    vi.setSystemTime(new Date('2026-12-22T12:10:00.000Z'));
    const cached = await handleRequest(makeRequest('/v1/site/summary'), env);
    expect(cached.status).toBe(200);
    expect(await cached.json()).toEqual({
      ok: true,
      generatedAt: '2026-12-22T12:10:00.000Z',
      cached: true,
      stale: false,
      ttlSeconds: 3600,
      projects: {
        atlas: summaryProjectAtlas(),
        'fe-field-guide': summaryProjectFe(),
      },
    });
    expect(calls).toHaveLength(0);
    expect(puts).toHaveLength(0);

    const refreshed = await handleRequest(makeRequest('/v1/site/summary?refresh=1'), env);
    expect(refreshed.status).toBe(200);
    const refreshedBody = await refreshed.json();
    expect(refreshedBody).toMatchObject({ ok: true, cached: false, stale: false });
    expect(refreshedBody.projects).toEqual({
      atlas: summaryProjectAtlas(),
      'fe-field-guide': summaryProjectFe(),
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(puts.map((put) => put.key)).toEqual([ATLAS_VOTES_KEY, SITE_SUMMARY_KEY]);
    expect(JSON.parse(puts[1].value).capturedAt).toBe('2026-12-22T12:10:00.000Z');
  });

  it('reuses fresh vote entries, refreshes stale ones, and flags stale joined votes on failure', async () => {
    const { kv, puts } = makeKv({
      [ATLAS_VOTES_KEY]: votesDoc({
        '12': storedVote({ up: 2 }, '2026-12-22T11:30:00.000Z'),
        '34': storedVote({ up: 9 }, '2026-12-22T10:00:00.000Z'),
      }),
    });
    const shared = sharedBuildsPayload([
      { id: 'shared:alpha-build', slug: 'alpha-build', name: 'Alpha Build', issueNumber: 12 },
      { id: 'shared:beta-build', slug: 'beta-build', name: 'Beta Build', issueNumber: 34 },
    ]);
    const { calls } = installSummaryFetch({
      shared,
      reactions: {
        34: () => mockResponse({ message: 'boom' }, { status: 500 }),
      },
    });
    const res = await handleRequest(makeRequest('/v1/site/summary'), makeEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      cached: false,
      stale: true,
      warning: 'Some build vote counts came from stale cached data after GitHub errors.',
    });
    // Issue 12 was a fresh cache hit; issue 34 fell back to its cached votes.
    expect(calls.filter((call) => call.url.includes('/reactions')).map((call) => call.url)).toEqual([
      reactionsUrl(34),
    ]);
    expect(body.projects.atlas.topVotedBuild).toMatchObject({
      slug: 'beta-build',
      name: 'Beta Build',
      net: 9,
      up: 9,
      total: 9,
    });
    // No votes document changes: only the summary document is rewritten.
    expect(puts.map((put) => put.key)).toEqual([SITE_SUMMARY_KEY]);
    expect(JSON.parse(puts[0].value).capturedAt).toBe(NOW);
  });

  it('omits builds with zero votes and returns topVotedBuild null when none qualify', async () => {
    const { kv, puts } = makeKv();
    const shared = sharedBuildsPayload([
      { id: 'shared:zero-build', slug: 'zero-build', name: 'Zero Build', issueNumber: 56 },
    ]);
    const { calls } = installSummaryFetch({
      shared,
      reactions: { 56: () => okReactions([]) },
    });
    const res = await handleRequest(makeRequest('/v1/site/summary'), makeEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, cached: false, stale: false });
    expect(body.projects.atlas.topVotedBuild).toBeNull();
    expect(calls.filter((call) => call.url.includes('/reactions'))).toHaveLength(1);
    // Votes doc records the zero counts; summary doc caches the null result.
    expect(puts.map((put) => put.key)).toEqual([ATLAS_VOTES_KEY, SITE_SUMMARY_KEY]);
    expect(JSON.parse(puts[0].value).entries['56']).toMatchObject({ total: 0, net: 0 });
  });

  it('falls back to the GitHub Pages sharedBuilds URL when raw.githubusercontent.com fails', async () => {
    const { kv, puts } = makeKv();
    const fallbackBuilds = sharedBuildsPayload([
      { id: 'shared:fallback-build', slug: 'fallback-build', name: 'Fallback Build', specName: 'Cleric', issueNumber: 12 },
    ]);
    const { calls } = installFetch(async (url) => {
      if (url === API) return mockResponse({ pushed_at: '2026-12-22T15:22:11Z' });
      if (url === FE_API) return mockResponse({ pushed_at: '2026-12-21T18:04:56Z' });
      if (url === repoLatestReleaseUrl(API) || url === repoLatestReleaseUrl(FE_API)) {
        return mockResponse({ message: 'Not Found' }, { status: 404 });
      }
      if (url === repoReleasesListUrl(API)) return mockResponse([ghRelease()]);
      if (url === repoReleasesListUrl(FE_API)) return mockResponse([]);
      if (url === RAW_SHARED_URL) return mockResponse({ message: 'raw down' }, { status: 500 });
      if (url === PAGES_SHARED_URL) return mockResponse(fallbackBuilds);
      if (url === reactionsUrl(12)) return okReactions(['+1', 'heart']);
      throw new Error(`unexpected ${url}`);
    });
    const res = await handleRequest(
      makeRequest('/v1/site/summary'),
      makeEnv(kv, { GITHUB_TOKEN: 'secret-token' }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, cached: false, stale: false });
    expect(body.projects.atlas.topVotedBuild).toEqual({
      slug: 'fallback-build',
      name: 'Fallback Build',
      specName: 'Cleric',
      net: 1,
      up: 1,
      down: 0,
      total: 2,
      url: 'https://irulansb.github.io/siralim-atlas/#/?shared=fallback-build',
    });
    const rawCall = calls.find((call) => call.url === RAW_SHARED_URL);
    const pagesCall = calls.find((call) => call.url === PAGES_SHARED_URL);
    expect(rawCall?.headers.authorization).toBeUndefined();
    expect(pagesCall?.headers.authorization).toBeUndefined();
    expect(puts.map((put) => put.key)).toEqual([ATLAS_VOTES_KEY, SITE_SUMMARY_KEY]);
  });

  it('serves stale cached summary on upstream failure and returns 503 when no cache exists', async () => {
    const oldProjects = {
      atlas: summaryProjectAtlas({ topVotedBuild: null, updatedAt: '2026-12-01T00:00:00.000Z' }),
      'fe-field-guide': summaryProjectFe({ updatedAt: null }),
    };
    const { kv, puts } = makeKv({
      [SITE_SUMMARY_KEY]: summaryDocPayload({
        capturedAt: '2026-12-20T00:00:00.000Z',
        atlas: oldProjects.atlas,
        fe: oldProjects['fe-field-guide'],
      }),
    });
    const { calls } = installFetch(async (url) => {
      if (url === API) return mockResponse({ message: 'forbidden' }, { status: 403 });
      return mockResponse({ message: 'down' }, { status: 500 });
    });
    const res = await handleRequest(makeRequest('/v1/site/summary'), makeEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      ok: true,
      warning: 'GitHub request failed (rate_limited); serving stale cached site summary.',
      generatedAt: NOW,
      cached: true,
      stale: true,
      ttlSeconds: 3600,
      projects: oldProjects,
    });
    expect(puts).toHaveLength(0);
    expect(calls.some((call) => call.url === API)).toBe(true);

    const empty = makeKv();
    installFetch(async () => mockResponse({ message: 'forbidden' }, { status: 403 }));
    const failed = await handleRequest(makeRequest('/v1/site/summary'), makeEnv(empty.kv));
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({
      ok: false,
      error: 'upstream_unavailable',
      message: 'GitHub/Pages data is unavailable and no cached site summary was found.',
      generatedAt: NOW,
      cached: false,
      stale: false,
      ttlSeconds: 3600,
      projects: {},
    });
    expect(empty.puts).toHaveLength(0);
  });

  it('ignores corrupt summary cache documents and refetches', async () => {
    const corruptValues = [
      '{broken',
      JSON.stringify({
        version: 1,
        capturedAt: NOW,
        data: { projects: { atlas: { id: 'atlas' }, 'fe-field-guide': null } },
      }),
      JSON.stringify({
        version: 1,
        capturedAt: NOW,
        data: {
          projects: {
            atlas: summaryProjectAtlas({ topVotedBuild: { slug: 'x' } }),
            'fe-field-guide': summaryProjectFe(),
          },
        },
      }),
    ];
    for (const raw of corruptValues) {
      const { kv, puts } = makeKv({ [SITE_SUMMARY_KEY]: raw });
      installSummaryFetch();
      const res = await handleRequest(makeRequest('/v1/site/summary'), makeEnv(kv));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, cached: false, stale: false });
      expect(body.projects).toEqual({
        atlas: summaryProjectAtlas(),
        'fe-field-guide': summaryProjectFe(),
      });
      expect(puts.map((put) => put.key)).toEqual([ATLAS_VOTES_KEY, SITE_SUMMARY_KEY]);
    }
  });
});

// ---------------------------------------------------------------------------
// Generic repository releases
// ---------------------------------------------------------------------------

describe('GET /v1/repos/:repo/releases', () => {
  it('allows only allowlisted repos, validates limits and resolves repo names case-insensitively', async () => {
    const { kv, puts } = makeKv();
    const throwing = installFetch(async () => {
      throw new Error('GitHub should not be called for rejected requests');
    });
    const env = makeEnv(kv);
    for (const path of ['/v1/repos/other-repo/releases', '/v1/repos/evil/releases?limit=1']) {
      const res = await handleRequest(makeRequest(path), env);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, error: 'repo_not_allowed' });
    }
    for (const path of ['/v1/repos/bad%2Fname/releases', '/v1/repos/bad%20name/releases']) {
      const res = await handleRequest(makeRequest(path), env);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, error: 'invalid_repo' });
    }
    for (const limit of ['0', '31', 'abc', '1.5', '-1']) {
      const res = await handleRequest(makeRequest(`/v1/repos/siralim-atlas/releases?limit=${limit}`), env);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, error: 'invalid_limit' });
    }
    expect(throwing.fn).not.toHaveBeenCalled();
    expect(puts).toHaveLength(0);

    const feFetch = installFetch(async (url) => {
      if (url === repoLatestReleaseUrl(FE_API)) return mockResponse({ message: 'Not Found' }, { status: 404 });
      if (url === repoReleasesListUrl(FE_API)) return mockResponse([]);
      throw new Error(`unexpected ${url}`);
    });
    const res = await handleRequest(makeRequest('/v1/repos/fe-field-guide/releases'), env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      repo: 'FE-Field-Guide',
      generatedAt: NOW,
      cached: false,
      stale: false,
      ttlSeconds: 3600,
      latest: null,
      releases: [],
    });
    expect(feFetch.calls.map((call) => call.url).sort()).toEqual(
      [repoLatestReleaseUrl(FE_API), repoReleasesListUrl(FE_API)].sort(),
    );
    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe(repoReleasesKey(FE));
    expect(puts[0].expirationTtl).toBe(KV_RETENTION_SECONDS);
  });

  it('normalizes releases with bounded excerpts, applies limit slicing, writes one doc, then serves cached limits without writes', async () => {
    const { kv, puts } = makeKv();
    const longRelease = ghRelease({ body: 'A'.repeat(900) });
    const olderRelease = ghRelease({
      id: 702,
      tag_name: 'v2.0.0',
      name: 'v2.0.0',
      html_url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v2.0.0',
      published_at: '2026-12-01T00:00:00Z',
      body: 'Second release',
    });
    const beta = ghRelease({
      id: 703,
      tag_name: 'v2.2.0-beta',
      name: 'v2.2.0 beta',
      html_url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v2.2.0-beta',
      prerelease: true,
      body: 'Beta',
    });
    const { calls } = installFetch(async (url) => {
      if (url === repoLatestReleaseUrl(API)) return mockResponse(ghRelease());
      if (url === repoReleasesListUrl(API)) return mockResponse([longRelease, olderRelease, beta]);
      throw new Error(`unexpected ${url}`);
    });
    const env = makeEnv(kv);

    const res = await handleRequest(makeRequest('/v1/repos/siralim-atlas/releases?limit=2'), env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      repo: 'siralim-atlas',
      generatedAt: NOW,
      cached: false,
      stale: false,
      ttlSeconds: 3600,
      latest: {
        tag: 'v2.1.0',
        name: 'Siralim Atlas v2.1.0',
        url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v2.1.0',
        publishedAt: '2026-12-22T15:22:12.000Z',
      },
    });
    expect(body.releases).toHaveLength(2);
    expect(body.releases.map((release: { tag: string }) => release.tag)).toEqual(['v2.1.0', 'v2.0.0']);
    expect(Object.keys(body.releases[0])).toEqual([
      'id',
      'tag',
      'name',
      'url',
      'publishedAt',
      'prerelease',
      'draft',
      'bodyExcerpt',
    ]);
    expect(body.releases[0].bodyExcerpt.length).toBeLessThanOrEqual(RELEASE_BODY_EXCERPT_MAX);
    expect(body.releases[0].bodyExcerpt.endsWith('…')).toBe(true);
    expect(body.releases[0]).toMatchObject({ id: 701, prerelease: false, draft: false });
    expect(calls.map((call) => call.url).sort()).toEqual(
      [repoLatestReleaseUrl(API), repoReleasesListUrl(API)].sort(),
    );

    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe(repoReleasesKey('siralim-atlas'));
    expect(puts[0].expirationTtl).toBe(KV_RETENTION_SECONDS);
    const storedDoc = JSON.parse(puts[0].value);
    expect(storedDoc).toMatchObject({ version: 1, repo: 'siralim-atlas', capturedAt: NOW });
    expect(storedDoc.releases).toHaveLength(3);

    // Cached responses slice to any requested limit without GitHub calls or writes.
    vi.setSystemTime(new Date('2026-12-22T12:10:00.000Z'));
    const one = await handleRequest(makeRequest('/v1/repos/siralim-atlas/releases?limit=1'), env);
    const oneBody = await one.json();
    expect(oneBody).toMatchObject({ ok: true, cached: true, stale: false });
    expect(oneBody.releases).toHaveLength(1);
    expect(oneBody.latest.tag).toBe('v2.1.0');

    const all = await handleRequest(makeRequest('/v1/repos/siralim-atlas/releases?limit=10'), env);
    const allBody = await all.json();
    expect(allBody).toMatchObject({ ok: true, cached: true, stale: false });
    expect(allBody.releases.map((release: { tag: string }) => release.tag)).toEqual([
      'v2.1.0',
      'v2.0.0',
      'v2.2.0-beta',
    ]);
    expect(calls).toHaveLength(2);
    expect(puts).toHaveLength(1);
  });

  it('uses the list-first stable release when /releases/latest fails, and returns empty lists cleanly', async () => {
    const { kv, puts } = makeKv();
    const stable = ghRelease({
      id: 702,
      tag_name: 'v2.5.0',
      name: 'v2.5.0',
      html_url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v2.5.0',
    });
    const draft = ghRelease({ id: 703, tag_name: 'v2.6.0-draft', draft: true, html_url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v2.6.0-draft' });
    const prerelease = ghRelease({ id: 704, tag_name: 'v3.0.0-beta', prerelease: true, html_url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v3.0.0-beta' });
    installFetch(async (url) => {
      if (url === repoLatestReleaseUrl(API)) return mockResponse({ message: 'forbidden' }, { status: 403 });
      if (url === repoReleasesListUrl(API)) return mockResponse([prerelease, draft, stable]);
      if (url === repoLatestReleaseUrl(FE_API)) return mockResponse({ message: 'Not Found' }, { status: 404 });
      if (url === repoReleasesListUrl(FE_API)) return mockResponse([]);
      throw new Error(`unexpected ${url}`);
    });
    const env = makeEnv(kv);

    const atlasRes = await handleRequest(makeRequest('/v1/repos/siralim-atlas/releases?limit=10'), env);
    expect(atlasRes.status).toBe(200);
    const atlasBody = await atlasRes.json();
    expect(atlasBody).toMatchObject({ ok: true, cached: false, stale: false });
    expect(atlasBody.latest).toMatchObject({ tag: 'v2.5.0', name: 'v2.5.0' });
    expect(atlasBody.releases).toHaveLength(3);

    const feRes = await handleRequest(makeRequest('/v1/repos/FE-Field-Guide/releases'), env);
    expect(feRes.status).toBe(200);
    expect(await feRes.json()).toMatchObject({
      ok: true,
      repo: 'FE-Field-Guide',
      cached: false,
      stale: false,
      latest: null,
      releases: [],
    });
    expect(puts.map((put) => put.key)).toEqual([
      repoReleasesKey('siralim-atlas'),
      repoReleasesKey('FE-Field-Guide'),
    ]);
  });

  it('serves stale cached releases on upstream failure and returns 503 when no cache exists', async () => {
    const oldRelease = ghRelease({ tag_name: 'v1.0.0', name: 'v1.0.0', html_url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v1.0.0' });
    const cachedDoc = {
      version: 1,
      repo: 'siralim-atlas',
      capturedAt: '2026-12-20T00:00:00.000Z',
      latest: { tag: 'v1.0.0', name: 'v1.0.0', url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v1.0.0', publishedAt: null },
      releases: [
        { id: 1, tag: 'v1.0.0', name: 'v1.0.0', url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v1.0.0', publishedAt: null, prerelease: false, draft: false, bodyExcerpt: 'Old' },
      ],
    };
    const { kv, puts } = makeKv({ [repoReleasesKey('siralim-atlas')]: JSON.stringify(cachedDoc) });
    installFetch(async () => mockResponse({ message: 'forbidden' }, { status: 403 }));
    const res = await handleRequest(makeRequest('/v1/repos/siralim-atlas/releases?limit=1'), makeEnv(kv));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      repo: 'siralim-atlas',
      warning: 'GitHub request failed (rate_limited); serving stale cached releases.',
      generatedAt: NOW,
      cached: true,
      stale: true,
      ttlSeconds: 3600,
      latest: cachedDoc.latest,
      releases: cachedDoc.releases,
    });
    expect(puts).toHaveLength(0);
    expect(oldRelease.tag_name).toBe('v1.0.0');

    const empty = makeKv();
    installFetch(async () => mockResponse({ message: 'down' }, { status: 500 }));
    const failed = await handleRequest(makeRequest('/v1/repos/siralim-atlas/releases'), makeEnv(empty.kv));
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({
      ok: false,
      error: 'upstream_unavailable',
      message: 'GitHub API is unavailable and no cached releases were found.',
      repo: 'siralim-atlas',
      generatedAt: NOW,
      cached: false,
      stale: false,
      ttlSeconds: 3600,
      latest: null,
      releases: [],
    });
    expect(empty.puts).toHaveLength(0);
  });

  it('refresh=1 bypasses fresh releases cache and corrupt KV docs are ignored and refetched', async () => {
    const oldCached = JSON.stringify({
      version: 1,
      repo: 'siralim-atlas',
      capturedAt: NOW,
      latest: { tag: 'v1.0.0', name: 'v1.0.0', url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v1.0.0', publishedAt: null },
      releases: [
        { id: 1, tag: 'v1.0.0', name: 'v1.0.0', url: 'https://github.com/IrulanSB/siralim-atlas/releases/tag/v1.0.0', publishedAt: null, prerelease: false, draft: false, bodyExcerpt: 'Old' },
      ],
    });
    {
      const { kv, puts } = makeKv({ [repoReleasesKey('siralim-atlas')]: oldCached });
      const { calls } = installFetch(async (url) => {
        if (url === repoLatestReleaseUrl(API)) return mockResponse(ghRelease());
        if (url === repoReleasesListUrl(API)) return mockResponse([ghRelease()]);
        throw new Error(`unexpected ${url}`);
      });
      const env = makeEnv(kv);
      const refreshed = await handleRequest(
        makeRequest('/v1/repos/siralim-atlas/releases?refresh=1'),
        env,
      );
      expect(refreshed.status).toBe(200);
      const body = await refreshed.json();
      expect(body).toMatchObject({ ok: true, cached: false, stale: false });
      expect(body.latest.tag).toBe('v2.1.0');
      expect(body.releases.map((release: { tag: string }) => release.tag)).toEqual(['v2.1.0']);
      expect(calls).toHaveLength(2);
      expect(puts).toHaveLength(1);
      expect(JSON.parse(puts[0].value).latest.tag).toBe('v2.1.0');
      const cachedAgain = await handleRequest(makeRequest('/v1/repos/siralim-atlas/releases'), env);
      expect(await cachedAgain.json()).toMatchObject({ ok: true, cached: true, latest: { tag: 'v2.1.0' } });
      expect(calls).toHaveLength(2);
    }
    {
      const { kv, puts } = makeKv({ [repoReleasesKey('siralim-atlas')]: '{broken' });
      installFetch(async (url) => {
        if (url === repoLatestReleaseUrl(API)) return mockResponse(ghRelease());
        if (url === repoReleasesListUrl(API)) return mockResponse([ghRelease()]);
        throw new Error(`unexpected ${url}`);
      });
      const res = await handleRequest(makeRequest('/v1/repos/siralim-atlas/releases'), makeEnv(kv));
      expect(await res.json()).toMatchObject({ ok: true, cached: false, stale: false, latest: { tag: 'v2.1.0' } });
      expect(puts).toHaveLength(1);
    }
  });
});

// ---------------------------------------------------------------------------
// Generic repository issues feeds
// ---------------------------------------------------------------------------

describe('GET /v1/repos/:repo/issues', () => {
  it('aggregates reactions for non-PR issues with concurrency, sorts by reactions, and caches one doc per query', async () => {
    const { kv, puts } = makeKv();
    const query = {
      labels: ['enhancement', 'roadmap'],
      state: 'open' as const,
      sort: 'reactions' as const,
      limit: 20,
    };
    const key = repoIssuesKey('siralim-atlas', query);
    const listUrl = issuesListUrl(API, { labels: ['enhancement', 'roadmap'], state: 'open', sort: 'reactions' });
    const alpha = repoIssue(101, {
      title: 'Alpha',
      created_at: '2026-12-18T10:00:00Z',
      updated_at: '2026-12-20T10:00:00Z',
      comments: 3,
    });
    const beta = repoIssue(102, {
      title: 'Beta',
      created_at: '2026-12-19T10:00:00Z',
      updated_at: '2026-12-21T10:00:00Z',
      user: { login: 'bob' },
      comments: 0,
    });
    const gamma = repoIssue(103, { title: 'Gamma', labels: [{ name: 'enhancement' }] });
    const pull = repoIssue(104, { title: 'PR should be excluded', pull_request: { url: 'https://api.github.com/repos/IrulanSB/siralim-atlas/pulls/104' } });
    const { calls } = installFetch(async (url) => {
      if (url === listUrl) return mockResponse([alpha, pull, beta, alpha, gamma]);
      if (url === reactionsUrl(101)) return okReactions(['+1', '+1', '-1', 'heart']);
      if (url === reactionsUrl(102)) return okReactions(['+1', '+1', '+1', 'heart', 'heart']);
      if (url === reactionsUrl(103)) return okReactions(['-1']);
      throw new Error(`unexpected ${url}`);
    });

    const res = await handleRequest(
      makeRequest('/v1/repos/siralim-atlas/issues?labels=enhancement,roadmap&state=open&sort=reactions&limit=20'),
      makeEnv(kv),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      repo: 'siralim-atlas',
      query,
      generatedAt: NOW,
      cached: false,
      stale: false,
      ttlSeconds: 3600,
    });
    expect(body.issues.map((issue: { number: number }) => issue.number)).toEqual([102, 101, 103]);
    expect(Object.keys(body.issues[0])).toEqual([
      'number',
      'title',
      'url',
      'htmlUrl',
      'author',
      'createdAt',
      'updatedAt',
      'state',
      'labels',
      'comments',
      'reactions',
      'net',
    ]);
    expect(body.issues[0]).toMatchObject({
      number: 102,
      title: 'Beta',
      url: 'https://github.com/IrulanSB/siralim-atlas/issues/102',
      htmlUrl: 'https://github.com/IrulanSB/siralim-atlas/issues/102',
      author: 'bob',
      createdAt: '2026-12-19T10:00:00.000Z',
      updatedAt: '2026-12-21T10:00:00.000Z',
      state: 'open',
      labels: ['enhancement', 'roadmap'],
      comments: 0,
      reactions: counts({ up: 3, heart: 2 }),
      net: 3,
    });
    expect(body.issues[1]).toMatchObject({
      number: 101,
      labels: ['enhancement', 'roadmap'],
      comments: 3,
      reactions: counts({ up: 2, down: 1, heart: 1 }),
      net: 1,
    });
    expect(body.issues[2]).toMatchObject({
      number: 103,
      labels: ['enhancement'],
      reactions: counts({ down: 1 }),
      net: -1,
    });
    expect(JSON.stringify(body)).not.toContain('RAW_ISSUE_BODY_SHOULD_NOT_BE_RETURNED_IN_FEED');
    expect(calls.find((call) => call.url === listUrl)?.headers.accept).toBe('application/vnd.github+json');
    const reactionCalls = calls.filter((call) => call.url.includes('/reactions'));
    expect(reactionCalls.map((call) => call.url).sort()).toEqual(
      [reactionsUrl(101), reactionsUrl(102), reactionsUrl(103)].sort(),
    );

    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe(key);
    expect(puts[0].expirationTtl).toBe(KV_RETENTION_SECONDS);
    const storedDoc = JSON.parse(puts[0].value);
    expect(storedDoc).toMatchObject({ version: 1, repo: 'siralim-atlas', capturedAt: NOW, query });
    expect(storedDoc.issues).toEqual(body.issues);
  });

  it('serves cached issue feeds, bypasses them with refresh=1, and refetches corrupt cache docs', async () => {
    const query: RepoIssuesQuery = { labels: [], state: 'open', sort: 'reactions', limit: 20 };
    const key = repoIssuesKey('siralim-atlas', query);
    const listUrl = issuesListUrl(API);
    const setupFetch = () =>
      installFetch(async (url) => {
        if (url === listUrl) return mockResponse([repoIssue(201, { title: 'Cached issue' })]);
        if (url === reactionsUrl(201)) return okReactions(['+1']);
        throw new Error(`unexpected ${url}`);
      });
    const { kv, puts } = makeKv();
    const { calls } = setupFetch();
    const env = makeEnv(kv);

    const first = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues'), env);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody).toMatchObject({ ok: true, cached: false, stale: false });
    expect(puts).toHaveLength(1);
    expect(calls).toHaveLength(2);

    vi.setSystemTime(new Date('2026-12-22T12:10:00.000Z'));
    const second = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues'), env);
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody).toMatchObject({ ok: true, cached: true, stale: false });
    expect(secondBody.issues[0].number).toBe(201);
    expect(calls).toHaveLength(2);
    expect(puts).toHaveLength(1);

    const refreshed = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues?refresh=1'), env);
    expect(await refreshed.json()).toMatchObject({ ok: true, cached: false, stale: false });
    expect(calls).toHaveLength(4);
    expect(puts).toHaveLength(2);

    const corrupt = makeKv({ [key]: '{broken' });
    setupFetch();
    const refetched = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues'), makeEnv(corrupt.kv));
    expect(await refetched.json()).toMatchObject({ ok: true, cached: false, stale: false });
    expect(corrupt.puts).toHaveLength(1);
    expect(corrupt.puts[0].key).toBe(key);
  });

  it('rejects invalid issue query parameters and non-allowlisted repos without calling GitHub', async () => {
    const { kv, puts } = makeKv();
    const { fn } = installFetch(async () => {
      throw new Error('GitHub should not be called for rejected requests');
    });
    const env = makeEnv(kv);
    const invalidPaths = [
      '/v1/repos/siralim-atlas/issues?labels=bad!label',
      '/v1/repos/siralim-atlas/issues?labels=a,b,c,d,e,f',
      '/v1/repos/siralim-atlas/issues?state=pending',
      '/v1/repos/siralim-atlas/issues?sort=popular',
      '/v1/repos/siralim-atlas/issues?limit=0',
      '/v1/repos/siralim-atlas/issues?limit=31',
      '/v1/repos/siralim-atlas/issues?limit=abc',
    ];
    for (const path of invalidPaths) {
      const res = await handleRequest(makeRequest(path), env);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body).toMatchObject({ ok: false, error: 'invalid_query' });
      expect(body.message.length).toBeGreaterThan(0);
    }
    const denied = await handleRequest(makeRequest('/v1/repos/other-repo/issues'), env);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ ok: false, error: 'repo_not_allowed' });
    const invalidRepo = await handleRequest(makeRequest('/v1/repos/bad%20name/issues'), env);
    expect(invalidRepo.status).toBe(400);
    expect(await invalidRepo.json()).toMatchObject({ ok: false, error: 'invalid_repo' });
    expect(fn).not.toHaveBeenCalled();
    expect(puts).toHaveLength(0);
  });

  it('fetches reactions only for the returned slice when sorting by created', async () => {
    const { kv, puts } = makeKv();
    const query: RepoIssuesQuery = { labels: [], state: 'open', sort: 'created', limit: 2 };
    const key = repoIssuesKey('siralim-atlas', query);
    const listUrl = issuesListUrl(API, { sort: 'created' });
    const issues = [
      repoIssue(1, { created_at: '2026-12-17T10:00:00Z', updated_at: '2026-12-17T10:00:00Z' }),
      repoIssue(2, { created_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-20T10:00:00Z' }),
      repoIssue(3, { created_at: '2026-12-19T10:00:00Z', updated_at: '2026-12-19T10:00:00Z' }),
      repoIssue(4, { created_at: '2026-12-18T10:00:00Z', updated_at: '2026-12-18T10:00:00Z' }),
    ];
    const { calls } = installFetch(async (url) => {
      if (url === listUrl) return mockResponse(issues);
      if (url === reactionsUrl(2)) return okReactions(['+1']);
      if (url === reactionsUrl(3)) return okReactions(['+1', 'heart']);
      if (url.includes('/reactions')) throw new Error(`reaction fetch should be limited to the returned slice: ${url}`);
      throw new Error(`unexpected ${url}`);
    });
    const res = await handleRequest(
      makeRequest('/v1/repos/siralim-atlas/issues?sort=created&limit=2'),
      makeEnv(kv),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.query).toEqual(query);
    expect(body.issues.map((issue: { number: number }) => issue.number)).toEqual([2, 3]);
    expect(body.issues[0]).toMatchObject({ number: 2, reactions: counts({ up: 1 }), net: 1 });
    expect(body.issues[1]).toMatchObject({ number: 3, reactions: counts({ up: 1, heart: 1 }), net: 1 });
    expect(calls.filter((call) => call.url.includes('/reactions')).map((call) => call.url).sort()).toEqual(
      [reactionsUrl(2), reactionsUrl(3)].sort(),
    );
    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe(key);
  });

  it('serves stale issue feeds on list/reaction failures and returns 503 when uncached', async () => {
    const query: RepoIssuesQuery = { labels: [], state: 'open', sort: 'reactions', limit: 20 };
    const key = repoIssuesKey('siralim-atlas', query);
    const listUrl = issuesListUrl(API);
    const { kv, puts } = makeKv();
    const env = makeEnv(kv);

    // Populate a valid cache doc, then expire it and fail reactions mid-refresh.
    let phase: 'ok' | 'reaction-fail' | 'list-fail' = 'ok';
    installFetch(async (url) => {
      if (url === listUrl) {
        if (phase === 'list-fail') return mockResponse({ message: 'forbidden' }, { status: 403 });
        return mockResponse([repoIssue(101, { title: 'Cached issue' })]);
      }
      if (url === reactionsUrl(101)) {
        if (phase === 'reaction-fail') return mockResponse({ message: 'boom' }, { status: 500 });
        return okReactions(['+1']);
      }
      throw new Error(`unexpected ${url}`);
    });
    const first = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues'), env);
    expect(await first.json()).toMatchObject({ ok: true, cached: false });
    expect(puts).toHaveLength(1);

    vi.setSystemTime(new Date('2026-12-22T14:00:00.000Z'));
    phase = 'reaction-fail';
    const reactionFailed = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues'), env);
    expect(reactionFailed.status).toBe(200);
    const reactionBody = await reactionFailed.json();
    expect(reactionBody).toMatchObject({
      ok: true,
      repo: 'siralim-atlas',
      query,
      cached: true,
      stale: true,
      warning: 'GitHub request failed (github_error); serving stale cached issues.',
    });
    expect(reactionBody.issues[0]).toMatchObject({ number: 101, reactions: counts({ up: 1 }) });
    expect(puts).toHaveLength(1);

    phase = 'list-fail';
    const listFailed = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues'), env);
    expect(listFailed.status).toBe(200);
    const listBody = await listFailed.json();
    expect(listBody).toMatchObject({
      ok: true,
      cached: true,
      stale: true,
      warning: 'GitHub request failed (rate_limited); serving stale cached issues.',
    });
    expect(puts).toHaveLength(1);

    const empty = makeKv();
    phase = 'list-fail';
    const failed = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues'), makeEnv(empty.kv));
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({
      ok: false,
      error: 'upstream_unavailable',
      message: 'GitHub API is unavailable and no cached issue feed was found.',
      repo: 'siralim-atlas',
      query,
      generatedAt: '2026-12-22T14:00:00.000Z',
      cached: false,
      stale: false,
      ttlSeconds: 3600,
      issues: [],
    });
    expect(empty.puts).toHaveLength(0);
    expect(key).toContain('v1:repo:siralim-atlas:issues:');
  });
});

// ---------------------------------------------------------------------------
// Generic single issue detail
// ---------------------------------------------------------------------------

describe('GET /v1/repos/:repo/issues/:number', () => {
  it('returns normalized issue detail with bounded body excerpt and caches it in one KV doc', async () => {
    const { kv, puts } = makeKv();
    const rawIssue = repoIssue(77, {
      title: '  Detailed issue  ',
      user: { login: 'bob' },
      created_at: '2026-12-20T10:00:00Z',
      updated_at: '2026-12-21T11:00:00Z',
      labels: [{ name: 'enhancement' }, 'good first issue'],
      comments: 5,
      body: 'B'.repeat(1200),
    });
    const { calls } = installFetch(async (url) => {
      if (url === `${API}/issues/77`) return mockResponse(rawIssue);
      if (url === reactionsUrl(77)) return okReactions(['+1', '+1', 'heart']);
      throw new Error(`unexpected ${url}`);
    });
    const env = makeEnv(kv);

    const res = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues/77'), env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      repo: 'siralim-atlas',
      generatedAt: NOW,
      cached: false,
      stale: false,
      ttlSeconds: 3600,
    });
    expect(body.issue).toMatchObject({
      number: 77,
      title: 'Detailed issue',
      url: 'https://github.com/IrulanSB/siralim-atlas/issues/77',
      htmlUrl: 'https://github.com/IrulanSB/siralim-atlas/issues/77',
      author: 'bob',
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-21T11:00:00.000Z',
      state: 'open',
      labels: ['enhancement', 'good first issue'],
      comments: 5,
      reactions: counts({ up: 2, heart: 1 }),
      net: 2,
    });
    expect(body.issue.bodyExcerpt.length).toBe(ISSUE_BODY_EXCERPT_MAX);
    expect(body.issue.bodyExcerpt.endsWith('…')).toBe(true);
    expect(calls.map((call) => call.url).sort()).toEqual(
      [`${API}/issues/77`, reactionsUrl(77)].sort(),
    );
    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe(repoIssueKey('siralim-atlas', 77));
    expect(puts[0].expirationTtl).toBe(KV_RETENTION_SECONDS);
    const storedDoc = JSON.parse(puts[0].value);
    expect(storedDoc).toMatchObject({ version: 1, repo: 'siralim-atlas', capturedAt: NOW });
    expect(storedDoc.issue).toEqual(body.issue);

    vi.setSystemTime(new Date('2026-12-22T12:10:00.000Z'));
    const second = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues/77'), env);
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody).toMatchObject({ ok: true, cached: true, stale: false });
    expect(secondBody.issue).toEqual(body.issue);
    expect(calls).toHaveLength(2);
    expect(puts).toHaveLength(1);
  });

  it('validates issue paths and returns 404 for missing issues or pull requests', async () => {
    const { kv, puts } = makeKv();
    const throwing = installFetch(async () => {
      throw new Error('GitHub should not be called for invalid routes');
    });
    const env = makeEnv(kv);
    for (const path of ['/v1/repos/siralim-atlas/issues/0', '/v1/repos/siralim-atlas/issues/abc', '/v1/repos/siralim-atlas/issues/-5']) {
      const res = await handleRequest(makeRequest(path), env);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, error: 'invalid_issue' });
    }
    const denied = await handleRequest(makeRequest('/v1/repos/other-repo/issues/1'), env);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ ok: false, error: 'repo_not_allowed' });
    expect(throwing.fn).not.toHaveBeenCalled();

    let mode: 'missing' | 'pr' = 'missing';
    const fetchCalls = installFetch(async (url) => {
      if (url === `${API}/issues/77` && mode === 'missing') return mockResponse({ message: 'Not Found' }, { status: 404 });
      if (url === `${API}/issues/78` && mode === 'pr') return mockResponse(repoIssue(78, { pull_request: { url: 'https://api.github.com/repos/IrulanSB/siralim-atlas/pulls/78' } }));
      throw new Error(`unexpected ${url}`);
    });
    const missing = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues/77'), env);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      ok: false,
      error: 'issue_not_found',
      message: 'Issue not found.',
      repo: 'siralim-atlas',
      issueNumber: 77,
    });

    mode = 'pr';
    const pr = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues/78'), env);
    expect(pr.status).toBe(404);
    expect(await pr.json()).toMatchObject({ ok: false, error: 'issue_not_found', issueNumber: 78 });
    expect(fetchCalls.calls.filter((call) => call.url.includes('/reactions'))).toHaveLength(0);
    expect(puts).toHaveLength(0);
  });

  it('serves stale cached issue detail on upstream failure and 503 when uncached', async () => {
    const rawIssue = repoIssue(77, { title: 'Cached detail', body: 'Original body' });
    const { kv, puts } = makeKv();
    const env = makeEnv(kv);
    installFetch(async (url) => {
      if (url === `${API}/issues/77`) return mockResponse(rawIssue);
      if (url === reactionsUrl(77)) return okReactions(['+1']);
      throw new Error(`unexpected ${url}`);
    });
    const first = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues/77'), env);
    expect(await first.json()).toMatchObject({ ok: true, cached: false });
    expect(puts).toHaveLength(1);

    vi.setSystemTime(new Date('2026-12-22T14:00:00.000Z'));
    const failingCalls = installFetch(async () => mockResponse({ message: 'boom' }, { status: 500 }));
    const stale = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues/77'), env);
    expect(stale.status).toBe(200);
    const staleBody = await stale.json();
    expect(staleBody).toMatchObject({
      ok: true,
      repo: 'siralim-atlas',
      cached: true,
      stale: true,
      warning: 'GitHub request failed (github_error); serving stale cached issue.',
    });
    expect(staleBody.issue).toMatchObject({
      number: 77,
      title: 'Cached detail',
      bodyExcerpt: 'Original body',
      reactions: counts({ up: 1 }),
    });
    expect(failingCalls.calls.some((call) => call.url === `${API}/issues/77`)).toBe(true);
    expect(failingCalls.calls.filter((call) => call.url.includes('/reactions'))).toHaveLength(0);
    expect(puts).toHaveLength(1);

    const empty = makeKv();
    installFetch(async () => mockResponse({ message: 'boom' }, { status: 500 }));
    const failed = await handleRequest(makeRequest('/v1/repos/siralim-atlas/issues/77'), makeEnv(empty.kv));
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({
      ok: false,
      error: 'upstream_unavailable',
      message: 'GitHub API is unavailable and no cached issue was found.',
      repo: 'siralim-atlas',
      generatedAt: '2026-12-22T14:00:00.000Z',
      cached: false,
      stale: false,
      ttlSeconds: 3600,
      issue: null,
    });
    expect(empty.puts).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Cron warm-up
// ---------------------------------------------------------------------------

describe('scheduled() cron warm-up', () => {
  it('warms pending, approved build votes, summary, and Atlas/FE releases+issues feeds in at most ~8 KV puts', async () => {
    const { kv, puts } = makeKv();
    const defaultQuery: RepoIssuesQuery = { labels: [], state: 'open', sort: 'reactions', limit: 20 };
    const pendingIssue = makeIssue(101, JSON.stringify(packetFor(101)), {
      created_at: '2026-12-22T09:00:00Z',
      updated_at: '2026-12-22T09:30:00Z',
    });
    const cronShared = sharedBuildsPayload([
      { id: 'shared:alpha-build', slug: 'alpha-build', name: 'Alpha Build', specName: 'Cleric', issueNumber: 12 },
      { id: 'shared:beta-build', slug: 'beta-build', name: 'Beta Build', specName: 'Pyromancer', issueNumber: 34 },
    ]);
    const { calls } = installFetch(async (url) => {
      if (url === PENDING_LIST_URL) return mockResponse([pendingIssue]);
      const reactionMatch = /\/issues\/(\d+)\/reactions\?per_page=100$/.exec(url);
      if (reactionMatch) {
        const issueNumber = Number(reactionMatch[1]);
        if (issueNumber === 101) return okReactions(['+1', '+1']);
        if (issueNumber === 12) return okReactions(['+1']);
        if (issueNumber === 34) return okReactions(['+1', '+1', '+1', 'heart', 'heart']);
        throw new Error(`unexpected reaction fetch ${url}`);
      }
      if (url === RAW_SHARED_URL) return mockResponse(cronShared);
      if (url === API) return mockResponse({ pushed_at: '2026-12-22T15:22:11Z', updated_at: '2026-12-21T18:02:25Z' });
      if (url === FE_API) return mockResponse({ pushed_at: '2026-12-21T18:04:56Z', updated_at: '2026-12-21T18:02:30Z' });
      if (url === repoLatestReleaseUrl(API)) return mockResponse(ghRelease());
      if (url === repoLatestReleaseUrl(FE_API)) return mockResponse({ message: 'Not Found' }, { status: 404 });
      if (url === repoReleasesListUrl(API)) return mockResponse([ghRelease()]);
      if (url === repoReleasesListUrl(FE_API)) return mockResponse([]);
      if (url === issuesListUrl(API) || url === issuesListUrl(FE_API)) return mockResponse([]);
      throw new Error(`unexpected ${url}`);
    });
    const env = makeEnv(kv);

    const results = await runScheduledWarmup(env);
    expect(results.map((result) => result.target)).toEqual([
      '/v1/atlas/pending?refresh=1',
      '/v1/atlas/votes?issues=12,34&refresh=1',
      '/v1/site/summary?refresh=1',
      '/v1/repos/siralim-atlas/releases?refresh=1',
      '/v1/repos/FE-Field-Guide/releases?refresh=1',
      '/v1/repos/siralim-atlas/issues?refresh=1',
      '/v1/repos/FE-Field-Guide/issues?refresh=1',
    ]);
    expect(results.every((result) => result.ok && result.status === 200)).toBe(true);

    // Exact write budget for this run: votes ×2, pending ×1, summary ×1, releases ×2, issues ×2 = 8.
    expect(puts).toHaveLength(8);
    expect(puts.map((put) => put.key)).toEqual([
      ATLAS_VOTES_KEY,
      ATLAS_PENDING_KEY,
      ATLAS_VOTES_KEY,
      SITE_SUMMARY_KEY,
      repoReleasesKey('siralim-atlas'),
      repoReleasesKey('FE-Field-Guide'),
      repoIssuesKey('siralim-atlas', defaultQuery),
      repoIssuesKey('FE-Field-Guide', defaultQuery),
    ]);
    expect(puts.every((put) => put.expirationTtl === KV_RETENTION_SECONDS)).toBe(true);

    const finalVotes = JSON.parse(puts[2].value);
    expect(Object.keys(finalVotes.entries).sort()).toEqual(['101', '12', '34']);
    expect(finalVotes.entries['12']).toMatchObject({ up: 1, capturedAt: NOW });
    expect(finalVotes.entries['34']).toMatchObject({ up: 3, heart: 2, total: 5, net: 3, capturedAt: NOW });
    const pendingStored = JSON.parse(puts[1].value);
    expect(pendingStored.pending[0]).toMatchObject({
      issueNumber: 101,
      votes: { issueNumber: 101, ...counts({ up: 2 }), capturedAt: NOW },
    });
    const summaryStored = JSON.parse(puts[3].value);
    expect(summaryStored.data.projects.atlas.topVotedBuild).toMatchObject({
      slug: 'beta-build',
      name: 'Beta Build',
      net: 3,
      up: 3,
      total: 5,
    });
    // Summary reused the freshly warmed approved vote entries (no extra reaction calls).
    const reactionURLs = calls.filter((call) => call.url.includes('/reactions')).map((call) => call.url);
    expect(reactionURLs.sort()).toEqual(
      [reactionsUrl(101), reactionsUrl(12), reactionsUrl(34)].sort(),
    );
    expect(calls.filter((call) => call.url === RAW_SHARED_URL)).toHaveLength(2);
  });

  it('never throws when GitHub is unavailable, makes no KV writes, and scheduled() resolves cleanly', async () => {
    const { kv, puts } = makeKv();
    installFetch(async () => {
      throw new Error('offline');
    });
    const env = makeEnv(kv);
    const results = await runScheduledWarmup(env);
    expect(results.map((result) => result.target)).toEqual([
      '/v1/atlas/pending?refresh=1',
      '/v1/site/summary?refresh=1',
      '/v1/repos/siralim-atlas/releases?refresh=1',
      '/v1/repos/FE-Field-Guide/releases?refresh=1',
      '/v1/repos/siralim-atlas/issues?refresh=1',
      '/v1/repos/FE-Field-Guide/issues?refresh=1',
    ]);
    expect(results.every((result) => !result.ok && result.status === 503)).toBe(true);
    expect(puts).toHaveLength(0);

    await expect(
      worker.scheduled({ cron: '17 * * * *', scheduledTime: Date.parse(NOW) }, env),
    ).resolves.toBeUndefined();
    expect(puts).toHaveLength(0);
  });
});
