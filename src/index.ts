/**
 * iru-api — shared zero-cost backend hub on Cloudflare Workers + KV + Cron.
 *
 * One Worker serves:
 *   GET  /health
 *   GET  /                                       (service + endpoint index)
 *   GET  /v1/atlas/votes?issues=12,34            (aliases: /votes, /votes/:n, /v1/atlas/votes/:n)
 *   GET  /v1/atlas/pending                       (alias: /pending)
 *   GET  /v1/site/summary
 *   POST /v1/site/hit                            (anonymous daily visit counter)
 *   GET  /v1/site/stats
 *   GET  /v1/repos/:repo/releases?limit=10
 *   GET  /v1/repos/:repo/issues?labels=...&state=open&sort=reactions&limit=20
 *   GET  /v1/repos/:repo/issues/:number
 *
 * Reads are public GitHub/Pages data only. Votes are GitHub issue reactions
 * (no comments, no accounts, no cookies, no IP storage). KV writes use one
 * consolidated cache document per namespace with a 30-day TTL and per-entry
 * timestamps; fresh data is served for CACHE_TTL_SECONDS (1 hour) and older
 * entries are refreshed on demand (or hourly by the Cron Trigger) and served
 * as `stale: true` if GitHub is unavailable.
 */

import {
  accountEndpointIndex,
  authFailureResponse,
  authenticateRequest,
  handleAuthLogin,
  handleAuthLogout,
  handleAuthPassword,
  handleAuthRecover,
  handleAuthRegister,
  handleMe,
  type AccountsContext,
} from './accounts';
import {
  handleBuildDelete,
  handleBuildGet,
  handleBuildImport,
  handleBuildList,
  handleBuildPut,
} from './builds';
import {
  handleBackupSync,
  handleBackupUsage,
  handleBuildRestore,
  handleBuildVersionGet,
  handleBuildVersionsList,
  handleTrashGet,
  handleTrashList,
  handleTrashPurge,
  runBackupCleanup,
} from './backup';
import {
  getBackupDb,
  isD1LimitError,
  resetsAtIso,
  retryAfterSeconds,
} from './backup_store';
import {
  atlasEndpointIndex,
  atlasTurnstileHealth,
  getAtlasDb,
  handleAtlasAdmin,
  handleAtlasApprovedFeed,
  handleAtlasPending,
  handleAtlasSubmissionCreate,
  handleAtlasSubmissionDetail,
  handleAtlasVote,
  handleAtlasVotesByIds,
  handleAtlasVoteSummary,
  type AtlasContext,
} from './atlas';
import {
  handleAdminRevisions,
  handleOwnSubmissionDetail,
  handleOwnSubmissionList,
  handleRevisionCreate,
} from './revisions';
import {
  handleAdminVideos,
  handleVideoFlag,
  handleVideoList,
  videosEndpointIndex,
} from './videos';
import {
  ATLAS_PENDING_KEY,
  ATLAS_VOTES_KEY,
  DEFAULT_ATLAS_REPO,
  DEFAULT_ATLAS_SITE_URL,
  DEFAULT_FE_REPO,
  DEFAULT_FE_SITE_URL,
  DEFAULT_REPO_OWNER,
  GITHUB_API_BASE,
  GITHUB_RAW_BASE,
  GENERIC_ISSUES_CONCURRENCY,
  HIT_BODY_MAX_BYTES,
  KV_RETENTION_SECONDS,
  MAX_GENERIC_ISSUES_SCAN,
  MAX_GENERIC_ISSUE_LIMIT,
  MAX_ISSUES_PER_REQUEST,
  MAX_PENDING_ISSUES,
  MAX_PENDING_PAGES,
  MAX_REACTION_PAGES,
  MAX_RELEASES_FETCH,
  MAX_RELEASES_LIMIT,
  MAX_SHARED_BUILDS_CHARS,
  PENDING_CONCURRENCY,
  SERVICE_NAME,
  SERVICE_VERSION,
  SITE_HITS_KEY,
  SITE_SUMMARY_KEY,
  boundText,
  buildRepoIssue,
  buildRepoIssueDetail,
  createVoteEntry,
  emptyVotesDocument,
  githubHeaders,
  hasReactionCountFields,
  isFreshTimestamp,
  isRecord,
  isoOrEmpty,
  isValidRepoName,
  issueHtmlUrl,
  jsonResponse,
  normalizeIsoTimestamp,
  normalizeLabelNames,
  normalizeReactionCounts,
  normalizeRelease,
  normalizeRepoIssueBase,
  normalizeSiteUrl,
  parseAllowedRepos,
  parseCacheTtlSeconds,
  parseIssueNumber,
  parseIssueNumbers,
  parseLimitParam,
  parseNextLink,
  parsePendingPacket,
  parseReleaseSummary,
  parseReleasesCacheDocument,
  parseRepoIssueCacheDocument,
  parseRepoIssuesCacheDocument,
  parseRepoIssuesQuery,
  parseSharedBuildCandidates,
  parseSiteHitsDocument,
  parseTopVotedBuild,
  parseVotesCacheDocument,
  pickLatestRelease,
  preflightResponse,
  releaseSummary,
  repoIssueKey,
  repoIssuesKey,
  repoReleasesKey,
  resolveAllowedRepo,
  resolveCorsOrigin,
  selectTopVotedBuild,
  sortRepoIssueBases,
  sortRepoIssues,
  storedVoteRecordFromCounts,
  utcDayFrom,
  validateHitRequestBody,
  zeroVoteEntry,
  type AllowlistEntry,
  type Env,
  type ExecutionContextLike,
  type IssueVoteEntry,
  type KVNamespaceLike,
  type PendingPreview,
  type ReleaseSummary,
  type RepoIssue,
  type RepoIssueBase,
  type RepoIssueDetail,
  type RepoIssuesCacheDocument,
  type RepoIssuesQuery,
  type RepoRelease,
  type ScheduledEventLike,
  type SharedBuildCandidate,
  type SiteHitsDocument,
  type StoredVoteRecord,
  type TopVotedBuild,
  type VoteCounts,
  type VotesCacheDocument,
} from './core';

export const INTERNAL_BASE_URL = 'https://iru-api.internal';

export interface EnvLike extends Env {}
export type { Env, ExecutionContextLike, ScheduledEventLike };

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface WorkerConfig {
  owner: string;
  atlasRepo: string;
  feRepo: string;
  repoFull: string;
  allowedRepos: AllowlistEntry[];
  ttlSeconds: number;
  allowedOrigin: string;
  atlasSiteUrl: string;
  feSiteUrl: string;
  githubToken?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function getConfig(env: Env): WorkerConfig {
  const rawOwner = nonEmptyString(env?.GITHUB_OWNER) ?? DEFAULT_REPO_OWNER;
  const owner = /^[A-Za-z0-9-]{1,39}$/.test(rawOwner) ? rawOwner : DEFAULT_REPO_OWNER;
  const rawAtlasRepo = nonEmptyString(env?.ATLAS_REPO);
  const atlasRepo = isValidRepoName(rawAtlasRepo) ? rawAtlasRepo : DEFAULT_ATLAS_REPO;
  const rawFeRepo = nonEmptyString(env?.FE_REPO);
  const feRepo = isValidRepoName(rawFeRepo) ? rawFeRepo : DEFAULT_FE_REPO;
  return {
    owner,
    atlasRepo,
    feRepo,
    repoFull: `${owner}/${atlasRepo}`,
    allowedRepos: parseAllowedRepos(env?.ALLOWED_REPOS, owner),
    ttlSeconds: parseCacheTtlSeconds(env?.CACHE_TTL_SECONDS),
    allowedOrigin: nonEmptyString(env?.ALLOWED_ORIGIN) ?? '*',
    atlasSiteUrl: normalizeSiteUrl(env?.ATLAS_SITE_URL, DEFAULT_ATLAS_SITE_URL),
    feSiteUrl: normalizeSiteUrl(env?.FE_SITE_URL, DEFAULT_FE_SITE_URL),
    githubToken: nonEmptyString(env?.GITHUB_TOKEN),
  };
}

function getKv(env: Env): KVNamespaceLike | undefined {
  const kv = env?.IRU_KV as unknown;
  return kv && typeof kv === 'object' ? (kv as KVNamespaceLike) : undefined;
}

function isRefreshRequested(value: string | null): boolean {
  if (value == null) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function normalizePath(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed || '/';
}

// ---------------------------------------------------------------------------
// KV helpers (all writes best-effort)
// ---------------------------------------------------------------------------

async function kvGetText(kv: KVNamespaceLike | undefined, key: string): Promise<string | null> {
  if (!kv) return null;
  try {
    const value = await kv.get(key);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

async function kvPutRaw(
  kv: KVNamespaceLike | undefined,
  key: string,
  value: string,
  expirationTtl: number = KV_RETENTION_SECONDS,
): Promise<boolean> {
  if (!kv) return false;
  try {
    await kv.put(key, value, { expirationTtl });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// GitHub reads
// ---------------------------------------------------------------------------

type UpstreamErrorCode = 'not_found' | 'gone' | 'rate_limited' | 'github_error' | 'network_error';

function errorCodeForStatus(status: number): UpstreamErrorCode {
  if (status === 404) return 'not_found';
  if (status === 410) return 'gone';
  if (status === 403 || status === 429) return 'rate_limited';
  return 'github_error';
}

type GitHubJsonResult =
  | { ok: true; data: unknown; link: string | null; status: number }
  | { ok: false; code: UpstreamErrorCode; status?: number };

function repoApiBase(owner: string, repo: string): string {
  return `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

async function githubGetJson(
  url: string,
  config: Pick<WorkerConfig, 'githubToken'>,
): Promise<GitHubJsonResult> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: githubHeaders(config.githubToken),
    });
  } catch {
    return { ok: false, code: 'network_error' };
  }
  if (!response.ok) {
    return { ok: false, code: errorCodeForStatus(response.status), status: response.status };
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { ok: false, code: 'github_error', status: response.status };
  }
  return { ok: true, data, link: response.headers.get('link'), status: response.status };
}

type ReactionsFetchResult =
  | { ok: true; reactions: unknown[]; pages: number }
  | { ok: false; code: UpstreamErrorCode; status?: number };

/** Fetches issue reactions with Link pagination, capped at 5 pages of 100. */
async function fetchIssueReactions(
  owner: string,
  repo: string,
  issueNumber: number,
  config: Pick<WorkerConfig, 'githubToken'>,
): Promise<ReactionsFetchResult> {
  let url: string | null =
    `${repoApiBase(owner, repo)}/issues/${issueNumber}/reactions?per_page=100`;
  const reactions: unknown[] = [];
  let pages = 0;

  while (url && pages < MAX_REACTION_PAGES) {
    pages += 1;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: githubHeaders(config.githubToken),
      });
    } catch {
      return { ok: false, code: 'network_error' };
    }

    if (!response.ok) {
      if (response.status === 404 && pages === 1) {
        return { ok: false, code: 'not_found', status: 404 };
      }
      if (response.status === 410 && pages === 1) {
        return { ok: false, code: 'gone', status: 410 };
      }
      const code =
        response.status === 403 || response.status === 429 ? 'rate_limited' : 'github_error';
      return { ok: false, code, status: response.status };
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return { ok: false, code: 'github_error', status: response.status };
    }
    if (!Array.isArray(data)) {
      return { ok: false, code: 'github_error', status: response.status };
    }
    reactions.push(...data);

    const next = parseNextLink(response.headers.get('link'), GITHUB_API_BASE);
    url = next;
  }

  return { ok: true, reactions, pages };
}

type PendingFetchResult =
  | { ok: true; issues: unknown[] }
  | { ok: false; code: UpstreamErrorCode };

async function fetchPendingIssues(config: WorkerConfig): Promise<PendingFetchResult> {
  let url: string | null =
    `${repoApiBase(config.owner, config.atlasRepo)}` +
    `/issues?labels=submission,status:pending&state=open&per_page=100&sort=created&direction=desc`;
  const issues: unknown[] = [];
  let pages = 0;

  while (url && pages < MAX_PENDING_PAGES) {
    pages += 1;
    const result = await githubGetJson(url, config);
    if (!result.ok) return { ok: false, code: result.code };
    if (!Array.isArray(result.data)) return { ok: false, code: 'github_error' };
    issues.push(...result.data);
    url = parseNextLink(result.link, GITHUB_API_BASE);
  }

  return { ok: true, issues };
}

// ---------------------------------------------------------------------------
// Concurrency helper
// ---------------------------------------------------------------------------

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  const size = Math.max(1, Math.floor(limit));
  for (let start = 0; start < items.length; start += size) {
    const chunk = items.slice(start, start + size);
    const settled = await Promise.allSettled(
      chunk.map((item, offset) => worker(item, start + offset)),
    );
    for (let i = 0; i < settled.length; i += 1) {
      const result = settled[i];
      if (result.status === 'fulfilled') {
        results[start + i] = result.value;
      } else {
        throw result.reason instanceof Error ? result.reason : new Error('Worker task failed.');
      }
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Consolidated Atlas votes cache
// ---------------------------------------------------------------------------

type VoteSource = 'cache' | 'fresh' | 'stale' | 'error' | 'not_found';

interface VoteOutcome {
  entry: IssueVoteEntry;
  source: VoteSource;
  hardFailure: boolean;
}

interface VoteLoadContext {
  config: WorkerConfig;
  kv: KVNamespaceLike | undefined;
  refresh: boolean;
  nowIso: string;
  nowMs: number;
  votesDoc: VotesCacheDocument;
  dirty: boolean;
  memo: Map<number, Promise<VoteOutcome>>;
}

async function loadVotesDocument(
  kv: KVNamespaceLike | undefined,
  expectedRepo: string,
): Promise<VotesCacheDocument> {
  const raw = await kvGetText(kv, ATLAS_VOTES_KEY);
  return parseVotesCacheDocument(raw, expectedRepo) ?? emptyVotesDocument(expectedRepo);
}

function createVoteLoadContext(
  config: WorkerConfig,
  kv: KVNamespaceLike | undefined,
  refresh: boolean,
  votesDoc: VotesCacheDocument,
  nowIso: string,
): VoteLoadContext {
  return {
    config,
    kv,
    refresh,
    nowIso,
    nowMs: Date.parse(nowIso),
    votesDoc,
    dirty: false,
    memo: new Map(),
  };
}

function getStoredVote(ctx: VoteLoadContext, issueNumber: number): StoredVoteRecord | undefined {
  return ctx.votesDoc.entries[String(issueNumber)];
}

function setStoredVote(ctx: VoteLoadContext, issueNumber: number, counts: VoteCounts): void {
  ctx.votesDoc.entries[String(issueNumber)] = storedVoteRecordFromCounts(counts, ctx.nowIso);
  ctx.dirty = true;
}

function removeStoredVote(ctx: VoteLoadContext, issueNumber: number): void {
  const key = String(issueNumber);
  if (key in ctx.votesDoc.entries) {
    delete ctx.votesDoc.entries[key];
    ctx.dirty = true;
  }
}

async function flushVotesDocument(ctx: VoteLoadContext): Promise<void> {
  if (!ctx.dirty) return;
  ctx.votesDoc.version = 1;
  ctx.votesDoc.repo = ctx.config.repoFull;
  ctx.votesDoc.updatedAt = ctx.nowIso;
  const ok = await kvPutRaw(ctx.kv, ATLAS_VOTES_KEY, JSON.stringify(ctx.votesDoc), KV_RETENTION_SECONDS);
  if (ok) ctx.dirty = false;
}

async function loadIssueVoteOutcome(
  issueNumber: number,
  ctx: VoteLoadContext,
): Promise<VoteOutcome> {
  const { config, refresh, nowIso, nowMs } = ctx;
  try {
    const stored = getStoredVote(ctx, issueNumber);
    if (!refresh && stored && isFreshTimestamp(stored.capturedAt, nowMs, config.ttlSeconds)) {
      return {
        entry: createVoteEntry(issueNumber, normalizeReactionCounts(stored), stored.capturedAt, {
          stale: false,
        }),
        source: 'cache',
        hardFailure: false,
      };
    }

    const fetched = await fetchIssueReactions(config.owner, config.atlasRepo, issueNumber, config);
    if (fetched.ok) {
      const counts = normalizeReactionCounts(fetched.reactions);
      const entry = createVoteEntry(issueNumber, counts, nowIso, { stale: false });
      setStoredVote(ctx, issueNumber, counts);
      return { entry, source: 'fresh', hardFailure: false };
    }
    if (fetched.code === 'not_found' || fetched.code === 'gone') {
      // Definitively missing: do not keep a stale entry around for 30 days.
      removeStoredVote(ctx, issueNumber);
      const entry = zeroVoteEntry(issueNumber, nowIso, { error: fetched.code, stale: false });
      return { entry, source: 'not_found', hardFailure: false };
    }

    if (stored) {
      const entry = createVoteEntry(issueNumber, normalizeReactionCounts(stored), stored.capturedAt, {
        stale: true,
        warning: `GitHub request failed (${fetched.code}); serving stale cached counts.`,
      });
      return { entry, source: 'stale', hardFailure: false };
    }
    const entry = zeroVoteEntry(issueNumber, nowIso, { error: fetched.code, stale: false });
    return { entry, source: 'error', hardFailure: true };
  } catch {
    const stored = getStoredVote(ctx, issueNumber);
    if (stored) {
      const entry = createVoteEntry(issueNumber, normalizeReactionCounts(stored), stored.capturedAt, {
        stale: true,
        warning: 'GitHub request failed (github_error); serving stale cached counts.',
      });
      return { entry, source: 'stale', hardFailure: false };
    }
    const entry = zeroVoteEntry(issueNumber, nowIso, { error: 'github_error', stale: false });
    return { entry, source: 'error', hardFailure: true };
  }
}

function getVoteOutcome(issueNumber: number, ctx: VoteLoadContext): Promise<VoteOutcome> {
  const existing = ctx.memo.get(issueNumber);
  if (existing) return existing;
  const task = loadIssueVoteOutcome(issueNumber, ctx);
  ctx.memo.set(issueNumber, task);
  return task;
}

export interface VotesResponseBody {
  ok: boolean;
  error?: string;
  message?: string;
  generatedAt: string;
  cached: boolean;
  stale: boolean;
  ttlSeconds: number;
  repo: string;
  votes: Record<string, IssueVoteEntry>;
}

async function handleVotesRequest(
  issues: number[],
  config: WorkerConfig,
  kv: KVNamespaceLike | undefined,
  refresh: boolean,
  corsOrigin: string | null,
): Promise<Response> {
  const nowIso = new Date().toISOString();
  const votesDoc = await loadVotesDocument(kv, config.repoFull);
  const ctx = createVoteLoadContext(config, kv, refresh, votesDoc, nowIso);
  const outcomes = await mapWithConcurrency(issues, PENDING_CONCURRENCY, (issueNumber) =>
    getVoteOutcome(issueNumber, ctx),
  );
  await flushVotesDocument(ctx);

  const votes: Record<string, IssueVoteEntry> = {};
  for (let i = 0; i < issues.length; i += 1) {
    votes[String(issues[i])] = outcomes[i].entry;
  }

  const cached = outcomes.length > 0 && outcomes.every((o) => o.source === 'cache' || o.source === 'stale');
  const stale = outcomes.some((o) => o.source === 'stale');
  const allFailed = outcomes.length > 0 && outcomes.every((o) => o.hardFailure);

  const body: VotesResponseBody = allFailed
    ? {
        ok: false,
        error: 'upstream_unavailable',
        message: 'GitHub API is unavailable and no cached votes were found.',
        generatedAt: nowIso,
        cached: false,
        stale: false,
        ttlSeconds: config.ttlSeconds,
        repo: config.repoFull,
        votes,
      }
    : {
        ok: true,
        generatedAt: nowIso,
        cached,
        stale,
        ttlSeconds: config.ttlSeconds,
        repo: config.repoFull,
        votes,
      };
  return jsonResponse(body, { status: allFailed ? 503 : 200, corsOrigin });
}

// ---------------------------------------------------------------------------
// Pending submissions cache
// ---------------------------------------------------------------------------

export interface PendingVoteItem {
  issueNumber: number;
  title: string;
  url: string;
  htmlUrl: string;
  author: string;
  createdAt: string;
  updatedAt: string;
  comments?: number;
  labels: string[];
  votes: IssueVoteEntry;
  preview?: PendingPreview;
  parseError?: string;
}

export interface PendingCacheDocument {
  version: 1;
  repo: string;
  capturedAt: string;
  pending: PendingVoteItem[];
}

export interface PendingResponseBody {
  ok: boolean;
  error?: string;
  message?: string;
  warning?: string;
  generatedAt: string;
  cached: boolean;
  stale: boolean;
  ttlSeconds: number;
  repo: string;
  pending: PendingVoteItem[];
}

export function parsePendingCacheDocument(
  raw: string | null | undefined,
  expectedRepo: string,
): PendingCacheDocument | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;
  if (parsed.repo !== expectedRepo) return null;
  const capturedAt = normalizeIsoTimestamp(parsed.capturedAt);
  if (!capturedAt) return null;
  if (!Array.isArray(parsed.pending) || parsed.pending.length > MAX_PENDING_ISSUES) return null;
  const items: PendingVoteItem[] = [];
  for (const item of parsed.pending) {
    if (!isRecord(item)) return null;
    const issueNumber = parseIssueNumber(item.issueNumber);
    if (!issueNumber) return null;
    if (typeof item.title !== 'string' || typeof item.url !== 'string' || typeof item.htmlUrl !== 'string') {
      return null;
    }
    const votes = item.votes;
    if (!isRecord(votes) || !hasReactionCountFields(votes)) return null;
    const captured = normalizeIsoTimestamp(votes.capturedAt);
    if (!captured) return null;
    items.push(item as unknown as PendingVoteItem);
  }
  return { version: 1, repo: expectedRepo, capturedAt, pending: items };
}

interface NormalizedPendingIssue {
  number: number;
  raw: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  createdMs: number;
}

function normalizePendingIssues(items: unknown[]): NormalizedPendingIssue[] {
  const seen = new Set<number>();
  const out: NormalizedPendingIssue[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const number = parseIssueNumber(item.number);
    if (!number || seen.has(number)) continue;
    // GitHub's issues endpoint also returns pull requests; exclude them.
    if (item.pull_request != null) continue;
    if (typeof item.html_url === 'string' && /\/pull\/\d+(?:[/?#]|$)/i.test(item.html_url)) {
      continue;
    }
    const createdAt = isoOrEmpty(item.created_at);
    const updatedAt = isoOrEmpty(item.updated_at) || createdAt;
    const createdMs = createdAt ? Date.parse(createdAt) : 0;
    seen.add(number);
    out.push({ number, raw: item, createdAt, updatedAt, createdMs });
  }
  out.sort((a, b) => b.createdMs - a.createdMs || b.number - a.number);
  return out;
}

function buildPendingItem(
  issue: NormalizedPendingIssue,
  outcome: VoteOutcome,
  config: WorkerConfig,
): PendingVoteItem {
  const raw = issue.raw;
  const title = boundText(raw.title, 256);
  const user = isRecord(raw.user) ? raw.user : null;
  const author = boundText(user?.login, 80) || 'unknown';
  const comments =
    typeof raw.comments === 'number' && Number.isFinite(raw.comments) && raw.comments >= 0
      ? Math.min(Math.floor(raw.comments), Number.MAX_SAFE_INTEGER)
      : undefined;
  const labels = normalizeLabelNames(raw.labels);
  const url = issueHtmlUrl(config.owner, config.atlasRepo, issue.number);
  const parsed = parsePendingPacket(typeof raw.body === 'string' ? raw.body : '');

  const item: PendingVoteItem = {
    issueNumber: issue.number,
    title,
    url,
    htmlUrl: url,
    author,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    ...(comments !== undefined ? { comments } : {}),
    labels,
    votes: outcome.entry,
  };
  if (parsed.preview) item.preview = parsed.preview;
  else if (parsed.parseError) item.parseError = parsed.parseError;
  return item;
}

async function handlePendingRequest(
  config: WorkerConfig,
  kv: KVNamespaceLike | undefined,
  refresh: boolean,
  corsOrigin: string | null,
): Promise<Response> {
  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const cachedDoc = parsePendingCacheDocument(
    await kvGetText(kv, ATLAS_PENDING_KEY),
    config.repoFull,
  );

  if (!refresh && cachedDoc && isFreshTimestamp(cachedDoc.capturedAt, nowMs, config.ttlSeconds)) {
    const body: PendingResponseBody = {
      ok: true,
      generatedAt: nowIso,
      cached: true,
      stale: cachedDoc.pending.some((item) => item.votes?.stale === true),
      ttlSeconds: config.ttlSeconds,
      repo: config.repoFull,
      pending: cachedDoc.pending,
    };
    return jsonResponse(body, { corsOrigin });
  }

  const fetched = await fetchPendingIssues(config);
  if (!fetched.ok) {
    if (cachedDoc) {
      const body: PendingResponseBody = {
        ok: true,
        warning: `GitHub request failed (${fetched.code}); serving stale cached pending list.`,
        generatedAt: nowIso,
        cached: true,
        stale: true,
        ttlSeconds: config.ttlSeconds,
        repo: config.repoFull,
        pending: cachedDoc.pending,
      };
      return jsonResponse(body, { corsOrigin });
    }
    const body: PendingResponseBody = {
      ok: false,
      error: 'upstream_unavailable',
      message: 'GitHub API is unavailable and no cached pending list was found.',
      generatedAt: nowIso,
      cached: false,
      stale: false,
      ttlSeconds: config.ttlSeconds,
      repo: config.repoFull,
      pending: [],
    };
    return jsonResponse(body, { status: 503, corsOrigin });
  }

  const normalized = normalizePendingIssues(fetched.issues).slice(0, MAX_PENDING_ISSUES);
  const votesDoc = await loadVotesDocument(kv, config.repoFull);
  const ctx = createVoteLoadContext(config, kv, refresh, votesDoc, nowIso);
  const built = await mapWithConcurrency(normalized, PENDING_CONCURRENCY, async (issue) => {
    try {
      const outcome = await getVoteOutcome(issue.number, ctx);
      return buildPendingItem(issue, outcome, config);
    } catch {
      const fallback: VoteOutcome = {
        entry: zeroVoteEntry(issue.number, nowIso, { error: 'github_error', stale: false }),
        source: 'error',
        hardFailure: true,
      };
      return buildPendingItem(issue, fallback, config);
    }
  });
  await flushVotesDocument(ctx);

  const pendingDoc: PendingCacheDocument = {
    version: 1,
    repo: config.repoFull,
    capturedAt: nowIso,
    pending: built,
  };
  await kvPutRaw(kv, ATLAS_PENDING_KEY, JSON.stringify(pendingDoc), KV_RETENTION_SECONDS);

  const body: PendingResponseBody = {
    ok: true,
    generatedAt: nowIso,
    cached: false,
    stale: built.some((item) => item.votes?.stale === true),
    ttlSeconds: config.ttlSeconds,
    repo: config.repoFull,
    pending: built,
  };
  return jsonResponse(body, { corsOrigin });
}

// ---------------------------------------------------------------------------
// Site summary
// ---------------------------------------------------------------------------

interface ProjectSummary {
  id: 'atlas' | 'fe-field-guide';
  name: string;
  homepageUrl: string;
  repo: string;
  latestRelease: ReleaseSummary | null;
  updatedAt: string | null;
  topVotedBuild?: TopVotedBuild | null;
}

interface SiteSummaryProjects {
  atlas: ProjectSummary & { topVotedBuild: TopVotedBuild | null };
  'fe-field-guide': ProjectSummary;
}

interface SiteSummaryCacheDocument {
  version: 1;
  capturedAt: string;
  data: { projects: SiteSummaryProjects };
}

export interface SiteSummaryResponseBody {
  ok: boolean;
  error?: string;
  message?: string;
  warning?: string;
  generatedAt: string;
  cached: boolean;
  stale: boolean;
  ttlSeconds: number;
  projects: Partial<SiteSummaryProjects>;
}

function parseCachedProject(value: unknown, expectedId: ProjectSummary['id']): ProjectSummary | null {
  if (!isRecord(value)) return null;
  if (value.id !== expectedId) return null;
  if (
    typeof value.name !== 'string' ||
    typeof value.homepageUrl !== 'string' ||
    typeof value.repo !== 'string'
  ) {
    return null;
  }
  let latestRelease: ReleaseSummary | null = null;
  if (value.latestRelease !== null) {
    latestRelease = parseReleaseSummary(value.latestRelease);
    if (!latestRelease) return null;
  }
  let updatedAt: string | null;
  if (value.updatedAt === null) updatedAt = null;
  else {
    updatedAt = normalizeIsoTimestamp(value.updatedAt);
    if (!updatedAt) return null;
  }
  const project: ProjectSummary = {
    id: expectedId,
    name: boundText(value.name, 120),
    homepageUrl: value.homepageUrl,
    repo: boundText(value.repo, 100),
    latestRelease,
    updatedAt,
  };
  if (!project.name || !project.repo) return null;
  if (expectedId === 'atlas') {
    if (value.topVotedBuild === null) project.topVotedBuild = null;
    else {
      const top = parseTopVotedBuild(value.topVotedBuild);
      if (!top) return null;
      project.topVotedBuild = top;
    }
  }
  return project;
}

function parseSummaryCacheDocument(raw: string | null | undefined): SiteSummaryCacheDocument | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;
  const capturedAt = normalizeIsoTimestamp(parsed.capturedAt);
  if (!capturedAt || !isRecord(parsed.data) || !isRecord(parsed.data.projects)) return null;
  const atlas = parseCachedProject(parsed.data.projects.atlas, 'atlas');
  const fe = parseCachedProject(parsed.data.projects['fe-field-guide'], 'fe-field-guide');
  if (!atlas || !fe || !('topVotedBuild' in atlas)) return null;
  return {
    version: 1,
    capturedAt,
    data: {
      projects: {
        atlas: atlas as ProjectSummary & { topVotedBuild: TopVotedBuild | null },
        'fe-field-guide': fe,
      },
    },
  };
}

interface RepoReleaseData {
  latest: ReleaseSummary | null;
  releases: RepoRelease[];
}

type RepoReleaseResult =
  | { ok: true; data: RepoReleaseData }
  | { ok: false; code: UpstreamErrorCode };

/** Reads both `/releases/latest` and the first releases page; falls back to the list. */
async function fetchRepoReleaseData(
  owner: string,
  repo: string,
  config: Pick<WorkerConfig, 'githubToken'>,
): Promise<RepoReleaseResult> {
  const base = repoApiBase(owner, repo);
  const [listRes, latestRes] = await Promise.all([
    githubGetJson(`${base}/releases?per_page=${MAX_RELEASES_FETCH}`, config),
    githubGetJson(`${base}/releases/latest`, config),
  ]);
  if (!listRes.ok) return { ok: false, code: listRes.code };
  if (!Array.isArray(listRes.data)) return { ok: false, code: 'github_error' };

  const releases: RepoRelease[] = [];
  for (const item of listRes.data) {
    const release = normalizeRelease(item, owner, repo);
    if (!release) continue;
    releases.push(release);
    if (releases.length >= MAX_RELEASES_FETCH) break;
  }

  let latest: ReleaseSummary | null = null;
  if (latestRes.ok) {
    const normalized = normalizeRelease(latestRes.data, owner, repo);
    if (normalized && !normalized.draft) latest = releaseSummary(normalized);
  }
  if (!latest) latest = pickLatestRelease(releases);
  return { ok: true, data: { latest, releases } };
}

type RepoUpdatedResult =
  | { ok: true; updatedAt: string | null }
  | { ok: false; code: UpstreamErrorCode };

async function fetchRepoUpdatedAt(
  owner: string,
  repo: string,
  config: Pick<WorkerConfig, 'githubToken'>,
): Promise<RepoUpdatedResult> {
  const result = await githubGetJson(repoApiBase(owner, repo), config);
  if (!result.ok) return { ok: false, code: result.code };
  if (!isRecord(result.data)) return { ok: false, code: 'github_error' };
  const updatedAt =
    normalizeIsoTimestamp(result.data.pushed_at) ?? normalizeIsoTimestamp(result.data.updated_at);
  return { ok: true, updatedAt };
}

type SharedBuildsResult =
  | { ok: true; candidates: SharedBuildCandidate[]; source: 'raw' | 'pages' }
  | { ok: false; code: UpstreamErrorCode };

function sharedBuildsUrls(config: Pick<WorkerConfig, 'owner' | 'atlasRepo' | 'atlasSiteUrl'>): {
  primary: string;
  fallback: string;
} {
  return {
    primary: `${GITHUB_RAW_BASE}/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.atlasRepo)}/main/public/data/sharedBuilds.json`,
    fallback: `${config.atlasSiteUrl}data/sharedBuilds.json`,
  };
}

/**
 * Fetches the current Atlas sharedBuilds shard from raw.githubusercontent.com
 * and falls back to the GitHub Pages URL. Never sends GITHUB_TOKEN to either.
 */
async function fetchSharedBuildCandidates(config: WorkerConfig): Promise<SharedBuildsResult> {
  const urls = sharedBuildsUrls(config);
  const attempts: Array<{ url: string; source: 'raw' | 'pages' }> = [
    { url: urls.primary, source: 'raw' },
    { url: urls.fallback, source: 'pages' },
  ];
  let lastCode: UpstreamErrorCode = 'github_error';
  for (const attempt of attempts) {
    let response: Response;
    try {
      response = await fetch(attempt.url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
    } catch {
      lastCode = 'network_error';
      continue;
    }
    if (!response.ok) {
      lastCode = errorCodeForStatus(response.status);
      continue;
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      lastCode = 'github_error';
      continue;
    }
    if (text.length === 0 || text.length > MAX_SHARED_BUILDS_CHARS) {
      lastCode = 'github_error';
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      lastCode = 'github_error';
      continue;
    }
    const candidates = parseSharedBuildCandidates(parsed);
    if (!candidates) {
      lastCode = 'github_error';
      continue;
    }
    return { ok: true, candidates, source: attempt.source };
  }
  return { ok: false, code: lastCode };
}

async function handleSiteSummaryRequest(
  config: WorkerConfig,
  kv: KVNamespaceLike | undefined,
  refresh: boolean,
  corsOrigin: string | null,
): Promise<Response> {
  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const cachedDoc = parseSummaryCacheDocument(await kvGetText(kv, SITE_SUMMARY_KEY));

  if (!refresh && cachedDoc && isFreshTimestamp(cachedDoc.capturedAt, nowMs, config.ttlSeconds)) {
    const body: SiteSummaryResponseBody = {
      ok: true,
      generatedAt: nowIso,
      cached: true,
      stale: false,
      ttlSeconds: config.ttlSeconds,
      projects: cachedDoc.data.projects,
    };
    return jsonResponse(body, { corsOrigin });
  }

  const [atlasMeta, atlasReleases, feMeta, feReleases, shared] = await Promise.all([
    fetchRepoUpdatedAt(config.owner, config.atlasRepo, config),
    fetchRepoReleaseData(config.owner, config.atlasRepo, config),
    fetchRepoUpdatedAt(config.owner, config.feRepo, config),
    fetchRepoReleaseData(config.owner, config.feRepo, config),
    fetchSharedBuildCandidates(config),
  ]);

  if (!(atlasMeta.ok && atlasReleases.ok && feMeta.ok && feReleases.ok && shared.ok)) {
    const failed = [atlasMeta, atlasReleases, feMeta, feReleases, shared].find((r) => !r.ok);
    const code = failed && !failed.ok ? failed.code : 'github_error';
    if (cachedDoc) {
      const body: SiteSummaryResponseBody = {
        ok: true,
        warning: `GitHub request failed (${code}); serving stale cached site summary.`,
        generatedAt: nowIso,
        cached: true,
        stale: true,
        ttlSeconds: config.ttlSeconds,
        projects: cachedDoc.data.projects,
      };
      return jsonResponse(body, { corsOrigin });
    }
    const body: SiteSummaryResponseBody = {
      ok: false,
      error: 'upstream_unavailable',
      message: 'GitHub/Pages data is unavailable and no cached site summary was found.',
      generatedAt: nowIso,
      cached: false,
      stale: false,
      ttlSeconds: config.ttlSeconds,
      projects: {},
    };
    return jsonResponse(body, { status: 503, corsOrigin });
  }

  const votesDoc = await loadVotesDocument(kv, config.repoFull);
  // Summary `refresh=1` forces repo data, but joined votes reuse fresh entries
  // and only refresh entries older than CACHE_TTL_SECONDS.
  const ctx = createVoteLoadContext(config, kv, false, votesDoc, nowIso);
  const issueNumbers: number[] = [];
  const seenIssues = new Set<number>();
  for (const candidate of shared.candidates) {
    if (!seenIssues.has(candidate.issueNumber)) {
      seenIssues.add(candidate.issueNumber);
      issueNumbers.push(candidate.issueNumber);
    }
  }
  const outcomes = await mapWithConcurrency(issueNumbers, PENDING_CONCURRENCY, (issueNumber) =>
    getVoteOutcome(issueNumber, ctx),
  );
  await flushVotesDocument(ctx);

  const votesByIssue = new Map<number, IssueVoteEntry>();
  for (let i = 0; i < issueNumbers.length; i += 1) {
    votesByIssue.set(issueNumbers[i], outcomes[i].entry);
  }
  const staleVotes = outcomes.some((outcome) => outcome.source === 'stale');
  const topVotedBuild = selectTopVotedBuild(
    shared.candidates,
    (issueNumber) => votesByIssue.get(issueNumber) ?? null,
    config.atlasSiteUrl,
  );

  const projects: SiteSummaryProjects = {
    atlas: {
      id: 'atlas',
      name: 'Siralim Atlas',
      homepageUrl: config.atlasSiteUrl,
      repo: config.atlasRepo,
      latestRelease: atlasReleases.data.latest,
      updatedAt: atlasMeta.updatedAt,
      topVotedBuild,
    },
    'fe-field-guide': {
      id: 'fe-field-guide',
      name: 'Fire Emblem Field Guide',
      homepageUrl: config.feSiteUrl,
      repo: config.feRepo,
      latestRelease: feReleases.data.latest,
      updatedAt: feMeta.updatedAt,
    },
  };

  const doc: SiteSummaryCacheDocument = {
    version: 1,
    capturedAt: nowIso,
    data: { projects },
  };
  await kvPutRaw(kv, SITE_SUMMARY_KEY, JSON.stringify(doc), KV_RETENTION_SECONDS);

  const body: SiteSummaryResponseBody = {
    ok: true,
    ...(staleVotes
      ? { warning: 'Some build vote counts came from stale cached data after GitHub errors.' }
      : {}),
    generatedAt: nowIso,
    cached: false,
    stale: staleVotes,
    ttlSeconds: config.ttlSeconds,
    projects,
  };
  return jsonResponse(body, { corsOrigin });
}

// ---------------------------------------------------------------------------
// Site hit counter
// ---------------------------------------------------------------------------

function bumpCounter(value: number): number {
  const n = Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return Math.min(n + 1, Number.MAX_SAFE_INTEGER);
}

function statsForDay(doc: SiteHitsDocument | null, day: string): { today: number; total: number } {
  if (!doc) return { today: 0, total: 0 };
  return { today: doc.day === day ? doc.today : 0, total: doc.total };
}

async function handleSiteHitRequest(
  request: Request,
  kv: KVNamespaceLike | undefined,
  corsOrigin: string | null,
): Promise<Response> {
  const contentLength = request.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength.trim()) && Number(contentLength) > HIT_BODY_MAX_BYTES) {
    return jsonResponse(
      {
        ok: false,
        error: 'payload_too_large',
        message: 'Request body must be 1 KB or smaller.',
      },
      { status: 413, corsOrigin },
    );
  }
  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    rawText = '';
  }
  const validation = validateHitRequestBody(rawText);
  if (!validation.ok) {
    return jsonResponse(
      { ok: false, error: validation.error, message: validation.message },
      { status: validation.status, corsOrigin },
    );
  }

  const nowIso = new Date().toISOString();
  const day = utcDayFrom(nowIso);
  const existing = parseSiteHitsDocument(await kvGetText(kv, SITE_HITS_KEY));
  const previous = statsForDay(existing, day);
  const doc: SiteHitsDocument = {
    version: 1,
    day,
    today: bumpCounter(previous.today),
    total: bumpCounter(previous.total),
    updatedAt: nowIso,
  };
  // Counters are best-effort: KV is not atomic and a failed write must not
  // break the caller. No IP, cookie, user-agent or path is stored.
  await kvPutRaw(kv, SITE_HITS_KEY, JSON.stringify(doc), KV_RETENTION_SECONDS);
  return jsonResponse({ ok: true, today: doc.today, total: doc.total, day }, { corsOrigin });
}

async function handleSiteStatsRequest(
  kv: KVNamespaceLike | undefined,
  corsOrigin: string | null,
): Promise<Response> {
  const day = utcDayFrom(new Date().toISOString());
  const doc = parseSiteHitsDocument(await kvGetText(kv, SITE_HITS_KEY));
  const stats = statsForDay(doc, day);
  return jsonResponse({ ok: true, today: stats.today, total: stats.total, day }, { corsOrigin });
}

// ---------------------------------------------------------------------------
// Generic repository endpoints (allowlisted repos only)
// ---------------------------------------------------------------------------

type RepoRouteResolution =
  | { ok: true; repo: string }
  | { ok: false; status: number; error: string; message: string };

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function resolveRepoRoute(rawSegment: string, config: WorkerConfig): RepoRouteResolution {
  const decoded = decodeSegment(rawSegment);
  if (decoded === null || !isValidRepoName(decoded)) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_repo',
      message: 'Repository name is invalid.',
    };
  }
  const allowed = resolveAllowedRepo(decoded, config.allowedRepos);
  if (!allowed) {
    return {
      ok: false,
      status: 403,
      error: 'repo_not_allowed',
      message: 'Repository is not in ALLOWED_REPOS.',
    };
  }
  return { ok: true, repo: allowed.repo };
}

async function handleRepoReleasesRequest(
  rawRepo: string,
  params: URLSearchParams,
  config: WorkerConfig,
  kv: KVNamespaceLike | undefined,
  refresh: boolean,
  corsOrigin: string | null,
): Promise<Response> {
  const resolved = resolveRepoRoute(rawRepo, config);
  if (!resolved.ok) {
    return jsonResponse(
      { ok: false, error: resolved.error, message: resolved.message },
      { status: resolved.status, corsOrigin },
    );
  }
  const repo = resolved.repo;
  const limitParsed = parseLimitParam(params.get('limit'), 10, MAX_RELEASES_LIMIT);
  if (limitParsed.error || limitParsed.value == null) {
    return jsonResponse(
      { ok: false, error: 'invalid_limit', message: limitParsed.error ?? 'Invalid limit.' },
      { status: 400, corsOrigin },
    );
  }
  const limit = limitParsed.value;

  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const key = repoReleasesKey(repo);
  const cachedDoc = parseReleasesCacheDocument(await kvGetText(kv, key), repo);

  if (!refresh && cachedDoc && isFreshTimestamp(cachedDoc.capturedAt, nowMs, config.ttlSeconds)) {
    return jsonResponse(
      {
        ok: true,
        repo,
        generatedAt: nowIso,
        cached: true,
        stale: false,
        ttlSeconds: config.ttlSeconds,
        latest: cachedDoc.latest,
        releases: cachedDoc.releases.slice(0, limit),
      },
      { corsOrigin },
    );
  }

  const fetched = await fetchRepoReleaseData(config.owner, repo, config);
  if (!fetched.ok) {
    if (cachedDoc) {
      return jsonResponse(
        {
          ok: true,
          repo,
          warning: `GitHub request failed (${fetched.code}); serving stale cached releases.`,
          generatedAt: nowIso,
          cached: true,
          stale: true,
          ttlSeconds: config.ttlSeconds,
          latest: cachedDoc.latest,
          releases: cachedDoc.releases.slice(0, limit),
        },
        { corsOrigin },
      );
    }
    return jsonResponse(
      {
        ok: false,
        error: 'upstream_unavailable',
        message: 'GitHub API is unavailable and no cached releases were found.',
        repo,
        generatedAt: nowIso,
        cached: false,
        stale: false,
        ttlSeconds: config.ttlSeconds,
        latest: null,
        releases: [],
      },
      { status: 503, corsOrigin },
    );
  }

  const doc = {
    version: 1 as const,
    repo,
    capturedAt: nowIso,
    latest: fetched.data.latest,
    releases: fetched.data.releases,
  };
  await kvPutRaw(kv, key, JSON.stringify(doc), KV_RETENTION_SECONDS);
  return jsonResponse(
    {
      ok: true,
      repo,
      generatedAt: nowIso,
      cached: false,
      stale: false,
      ttlSeconds: config.ttlSeconds,
      latest: doc.latest,
      releases: doc.releases.slice(0, limit),
    },
    { corsOrigin },
  );
}

type RepoIssuesBuildResult =
  | { ok: true; issues: RepoIssue[] }
  | { ok: false; code: UpstreamErrorCode };

async function buildRepoIssues(
  config: WorkerConfig,
  repo: string,
  query: RepoIssuesQuery,
): Promise<RepoIssuesBuildResult> {
  if (query.limit > MAX_GENERIC_ISSUE_LIMIT) return { ok: false, code: 'github_error' };
  const params = new URLSearchParams();
  if (query.labels.length > 0) params.set('labels', query.labels.join(','));
  params.set('state', query.state);
  params.set('per_page', String(MAX_GENERIC_ISSUES_SCAN));
  params.set('sort', query.sort === 'created' ? 'created' : 'updated');
  params.set('direction', 'desc');
  const listUrl = `${repoApiBase(config.owner, repo)}/issues?${params.toString()}`;

  const listRes = await githubGetJson(listUrl, config);
  if (!listRes.ok) return { ok: false, code: listRes.code };
  if (!Array.isArray(listRes.data)) return { ok: false, code: 'github_error' };

  const seen = new Set<number>();
  const candidates: RepoIssueBase[] = [];
  for (const item of listRes.data) {
    const base = normalizeRepoIssueBase(item, config.owner, repo);
    if (!base || seen.has(base.number)) continue;
    seen.add(base.number);
    candidates.push(base);
    if (candidates.length >= MAX_GENERIC_ISSUES_SCAN) break;
  }

  // For created/updated sorts only the returned slice needs reaction counts;
  // for reaction sort every candidate must be scored first.
  const toScore =
    query.sort === 'reactions'
      ? candidates
      : sortRepoIssueBases(candidates, query.sort).slice(0, query.limit);

  const reactionResults = await mapWithConcurrency(
    toScore,
    GENERIC_ISSUES_CONCURRENCY,
    (base) => fetchIssueReactions(config.owner, repo, base.number, config),
  );
  const issues: RepoIssue[] = [];
  for (let i = 0; i < toScore.length; i += 1) {
    const result = reactionResults[i];
    if (!result.ok) return { ok: false, code: result.code };
    const counts = normalizeReactionCounts(result.reactions);
    issues.push(buildRepoIssue(toScore[i], counts));
  }
  return { ok: true, issues: sortRepoIssues(issues, query.sort).slice(0, query.limit) };
}

async function handleRepoIssuesRequest(
  rawRepo: string,
  params: URLSearchParams,
  config: WorkerConfig,
  kv: KVNamespaceLike | undefined,
  refresh: boolean,
  corsOrigin: string | null,
): Promise<Response> {
  const resolved = resolveRepoRoute(rawRepo, config);
  if (!resolved.ok) {
    return jsonResponse(
      { ok: false, error: resolved.error, message: resolved.message },
      { status: resolved.status, corsOrigin },
    );
  }
  const repo = resolved.repo;
  const parsedQuery = parseRepoIssuesQuery(params);
  if (!parsedQuery.query) {
    return jsonResponse(
      { ok: false, error: 'invalid_query', message: parsedQuery.error ?? 'Invalid query.' },
      { status: 400, corsOrigin },
    );
  }
  const query = parsedQuery.query;

  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const key = repoIssuesKey(repo, query);
  const cachedDoc = parseRepoIssuesCacheDocument(await kvGetText(kv, key), repo, query);

  if (!refresh && cachedDoc && isFreshTimestamp(cachedDoc.capturedAt, nowMs, config.ttlSeconds)) {
    return jsonResponse(
      {
        ok: true,
        repo,
        query,
        generatedAt: nowIso,
        cached: true,
        stale: false,
        ttlSeconds: config.ttlSeconds,
        issues: cachedDoc.issues,
      },
      { corsOrigin },
    );
  }

  const built = await buildRepoIssues(config, repo, query);
  if (!built.ok) {
    if (cachedDoc) {
      return jsonResponse(
        {
          ok: true,
          repo,
          query,
          warning: `GitHub request failed (${built.code}); serving stale cached issues.`,
          generatedAt: nowIso,
          cached: true,
          stale: true,
          ttlSeconds: config.ttlSeconds,
          issues: cachedDoc.issues,
        },
        { corsOrigin },
      );
    }
    return jsonResponse(
      {
        ok: false,
        error: 'upstream_unavailable',
        message: 'GitHub API is unavailable and no cached issue feed was found.',
        repo,
        query,
        generatedAt: nowIso,
        cached: false,
        stale: false,
        ttlSeconds: config.ttlSeconds,
        issues: [],
      },
      { status: 503, corsOrigin },
    );
  }

  const doc: RepoIssuesCacheDocument = {
    version: 1,
    repo,
    capturedAt: nowIso,
    query,
    issues: built.issues,
  };
  await kvPutRaw(kv, key, JSON.stringify(doc), KV_RETENTION_SECONDS);
  return jsonResponse(
    {
      ok: true,
      repo,
      query,
      generatedAt: nowIso,
      cached: false,
      stale: false,
      ttlSeconds: config.ttlSeconds,
      issues: built.issues,
    },
    { corsOrigin },
  );
}

async function handleRepoIssueDetailRequest(
  rawRepo: string,
  rawNumber: string,
  config: WorkerConfig,
  kv: KVNamespaceLike | undefined,
  refresh: boolean,
  corsOrigin: string | null,
): Promise<Response> {
  const resolved = resolveRepoRoute(rawRepo, config);
  if (!resolved.ok) {
    return jsonResponse(
      { ok: false, error: resolved.error, message: resolved.message },
      { status: resolved.status, corsOrigin },
    );
  }
  const repo = resolved.repo;
  const decodedNumber = decodeSegment(rawNumber);
  const issueNumber = parseIssueNumber(decodedNumber);
  if (!issueNumber) {
    return jsonResponse(
      { ok: false, error: 'invalid_issue', message: 'Issue number must be a positive integer.' },
      { status: 400, corsOrigin },
    );
  }

  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const key = repoIssueKey(repo, issueNumber);
  const cachedDoc = parseRepoIssueCacheDocument(await kvGetText(kv, key), repo, issueNumber);

  if (!refresh && cachedDoc && isFreshTimestamp(cachedDoc.capturedAt, nowMs, config.ttlSeconds)) {
    return jsonResponse(
      {
        ok: true,
        repo,
        generatedAt: nowIso,
        cached: true,
        stale: false,
        ttlSeconds: config.ttlSeconds,
        issue: cachedDoc.issue,
      },
      { corsOrigin },
    );
  }

  const issueRes = await githubGetJson(
    `${repoApiBase(config.owner, repo)}/issues/${issueNumber}`,
    config,
  );
  if (!issueRes.ok) {
    if (issueRes.code === 'not_found' || issueRes.code === 'gone') {
      return jsonResponse(
        { ok: false, error: 'issue_not_found', message: 'Issue not found.', repo, issueNumber },
        { status: 404, corsOrigin },
      );
    }
    if (cachedDoc) {
      return jsonResponse(
        {
          ok: true,
          repo,
          warning: `GitHub request failed (${issueRes.code}); serving stale cached issue.`,
          generatedAt: nowIso,
          cached: true,
          stale: true,
          ttlSeconds: config.ttlSeconds,
          issue: cachedDoc.issue,
        },
        { corsOrigin },
      );
    }
    return jsonResponse(
      {
        ok: false,
        error: 'upstream_unavailable',
        message: 'GitHub API is unavailable and no cached issue was found.',
        repo,
        generatedAt: nowIso,
        cached: false,
        stale: false,
        ttlSeconds: config.ttlSeconds,
        issue: null,
      },
      { status: 503, corsOrigin },
    );
  }

  if (isRecord(issueRes.data) && issueRes.data.pull_request != null) {
    return jsonResponse(
      { ok: false, error: 'issue_not_found', message: 'Issue not found.', repo, issueNumber },
      { status: 404, corsOrigin },
    );
  }
  const base = normalizeRepoIssueBase(issueRes.data, config.owner, repo);
  if (!base) {
    return jsonResponse(
      {
        ok: false,
        error: 'upstream_unavailable',
        message: 'GitHub returned an invalid issue payload.',
        repo,
        generatedAt: nowIso,
        cached: false,
        stale: false,
        ttlSeconds: config.ttlSeconds,
        issue: null,
      },
      { status: 502, corsOrigin },
    );
  }

  const reactions = await fetchIssueReactions(config.owner, repo, issueNumber, config);
  if (!reactions.ok) {
    if (cachedDoc) {
      return jsonResponse(
        {
          ok: true,
          repo,
          warning: `GitHub request failed (${reactions.code}); serving stale cached issue.`,
          generatedAt: nowIso,
          cached: true,
          stale: true,
          ttlSeconds: config.ttlSeconds,
          issue: cachedDoc.issue,
        },
        { corsOrigin },
      );
    }
    return jsonResponse(
      {
        ok: false,
        error: 'upstream_unavailable',
        message: 'GitHub API is unavailable and no cached issue was found.',
        repo,
        generatedAt: nowIso,
        cached: false,
        stale: false,
        ttlSeconds: config.ttlSeconds,
        issue: null,
      },
      { status: 503, corsOrigin },
    );
  }

  const counts = normalizeReactionCounts(reactions.reactions);
  const detail: RepoIssueDetail = buildRepoIssueDetail(
    base,
    counts,
    isRecord(issueRes.data) ? issueRes.data.body : '',
  );
  const doc = { version: 1 as const, repo, capturedAt: nowIso, issue: detail };
  await kvPutRaw(kv, key, JSON.stringify(doc), KV_RETENTION_SECONDS);
  return jsonResponse(
    {
      ok: true,
      repo,
      generatedAt: nowIso,
      cached: false,
      stale: false,
      ttlSeconds: config.ttlSeconds,
      issue: detail,
    },
    { corsOrigin },
  );
}

// ---------------------------------------------------------------------------
// Routing helpers
// ---------------------------------------------------------------------------

function methodNotAllowed(
  allow: string,
  message: string,
  corsOrigin: string | null,
): Response {
  return jsonResponse(
    { ok: false, error: 'method_not_allowed', message },
    { status: 405, corsOrigin, extraHeaders: { Allow: allow } },
  );
}

function endpointsDocument(): Record<string, unknown> {
  return {
    health: '/health',
    atlasVotes: '/v1/atlas/votes?issues=12,34',
    atlasVote: '/v1/atlas/votes/{issueNumber}',
    atlasPending: '/v1/atlas/pending',
    atlasAliases: ['/votes', '/votes/{issueNumber}', '/pending'],
    siteSummary: '/v1/site/summary',
    siteHit: 'POST /v1/site/hit',
    siteStats: '/v1/site/stats',
    repoReleases: '/v1/repos/{repo}/releases?limit=10',
    repoIssues:
      '/v1/repos/{repo}/issues?labels=enhancement,roadmap&state=open&sort=reactions&limit=20',
    repoIssue: '/v1/repos/{repo}/issues/{number}',
  };
}

// ---------------------------------------------------------------------------
// Request handler
// ---------------------------------------------------------------------------

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  let corsOrigin: string | null = null;
  try {
    const config = getConfig(env);
    corsOrigin = resolveCorsOrigin(request, config.allowedOrigin);
    const kv = getKv(env);
    const atlasDb = getAtlasDb(env);
    const atlasContext: AtlasContext | null = atlasDb
      ? {
          env,
          db: atlasDb,
          kv,
          corsOrigin,
          ttlSeconds: config.ttlSeconds,
          repoFull: config.repoFull,
        }
      : null;
    const accountsContext: AccountsContext | null = atlasDb
      ? { env, db: atlasDb, backupDb: getBackupDb(env), corsOrigin }
      : null;

    if (request.method === 'OPTIONS') return preflightResponse(corsOrigin);

    const url = new URL(request.url);
    const path = normalizePath(url.pathname);
    const refresh = isRefreshRequested(url.searchParams.get('refresh'));

    if (path === '/v1/site/hit') {
      if (request.method !== 'POST') {
        return methodNotAllowed(
          'POST, OPTIONS',
          'Only POST and OPTIONS are supported for this endpoint.',
          corsOrigin,
        );
      }
      return handleSiteHitRequest(request, kv, corsOrigin);
    }

    // ------------------------------------------------------------------
    // Backend-native Atlas submissions / votes / admin (D1-backed)
    // ------------------------------------------------------------------
    if (path === '/v1/atlas/submissions') {
      if (request.method === 'POST') {
        if (!atlasContext) {
          return jsonResponse(
            {
              ok: false,
              error: 'database_unavailable',
              message: 'Submission storage is temporarily unavailable.',
            },
            { status: 503, corsOrigin },
          );
        }
        // Optional bearer session: valid session => owned submission; no
        // Authorization header => anonymous guest submission; invalid/expired
        // bearer => 401 invalid_session (never silently stored as anonymous).
        let ownerUserId: string | null = null;
        if (request.headers.has('authorization')) {
          const auth = await authenticateRequest(request, atlasContext.db);
          if (!auth.ok) {
            if (auth.status === 403) return authFailureResponse(auth, corsOrigin);
            return jsonResponse(
              { ok: false, error: 'invalid_session', message: 'Session is invalid or expired.' },
              { status: 401, corsOrigin, cacheControl: 'no-store' },
            );
          }
          ownerUserId = auth.session.user.id;
        }
        return handleAtlasSubmissionCreate(request, atlasContext, ownerUserId);
      }
      if (request.method === 'GET') {
        if (!atlasContext) {
          return jsonResponse(
            {
              ok: false,
              error: 'database_unavailable',
              message: 'Submission storage is temporarily unavailable.',
            },
            { status: 503, corsOrigin },
          );
        }
        return handleAtlasApprovedFeed(request, atlasContext, url.searchParams.get('status'));
      }
      return methodNotAllowed(
        'GET, POST, OPTIONS',
        'Only GET, POST and OPTIONS are supported for this endpoint.',
        corsOrigin,
      );
    }

    if (path === '/v1/atlas/approved') {
      if (request.method !== 'GET') {
        return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
      }
      if (!atlasContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Submission storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleAtlasApprovedFeed(request, atlasContext, 'approved');
    }

    const submissionActionMatch =
      /^\/v1\/atlas\/submissions\/([^/]+)\/(vote|votes|reaction|reactions)$/.exec(path);
    if (submissionActionMatch) {
      const decodedId = decodeSegment(submissionActionMatch[1]);
      const action = submissionActionMatch[2];
      if (!decodedId || decodedId.length > 120) {
        return jsonResponse(
          { ok: false, error: 'invalid_id', message: 'Submission id is invalid.' },
          { status: 400, corsOrigin },
        );
      }
      if (!atlasContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Submission storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      if (request.method === 'POST') {
        if (action === 'reaction' || action === 'reactions') {
          return handleAtlasVote(request, atlasContext, decodedId, 'reaction');
        }
        return handleAtlasVote(request, atlasContext, decodedId, 'vote');
      }
      if (request.method === 'GET' && (action === 'vote' || action === 'votes')) {
        return handleAtlasVoteSummary(request, atlasContext, decodedId);
      }
      return methodNotAllowed(
        action === 'vote' || action === 'votes' ? 'GET, POST, OPTIONS' : 'POST, OPTIONS',
        'Method is not supported for this endpoint.',
        corsOrigin,
      );
    }

    if (path === '/v1/atlas/votes/summary') {
      if (request.method !== 'GET') {
        return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
      }
      if (!atlasContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Submission storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleAtlasVoteSummary(request, atlasContext);
    }

    if (path === '/v1/atlas/votes' && url.searchParams.has('ids')) {
      if (request.method !== 'GET') {
        return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
      }
      if (!atlasContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Submission storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleAtlasVotesByIds(request, atlasContext);
    }

    // Workstream D Phase 2: admin revision review endpoints (same admin token
    // middleware/auth limits as /v1/admin/*; handled before the legacy block).
    if (path === '/v1/admin/revision-queue' || /^\/v1\/admin\/revisions\/[^/]+$/.test(path)) {
      if (!atlasContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Admin storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleAdminRevisions(request, atlasContext, path);
    }

    // v5 community videos: owner-curated public catalog + signed-in flags.
    if (path === '/v1/videos') {
      if (request.method !== 'GET') {
        return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
      }
      if (!atlasContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Video storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleVideoList(request, atlasContext);
    }

    const videoFlagMatch = /^\/v1\/videos\/([^/]+)\/flag$/.exec(path);
    if (videoFlagMatch) {
      if (request.method !== 'POST') {
        return methodNotAllowed(
          'POST, OPTIONS',
          'Only POST and OPTIONS are supported for this endpoint.',
          corsOrigin,
        );
      }
      const decodedVideoId = decodeSegment(videoFlagMatch[1]);
      if (decodedVideoId === null) {
        return jsonResponse(
          { ok: false, error: 'invalid_id', message: 'Video id is invalid.' },
          { status: 400, corsOrigin },
        );
      }
      if (!atlasContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Video storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleVideoFlag(request, atlasContext, decodedVideoId);
    }

    // v5 community videos admin CRUD (same admin auth/no-store conventions).
    if (
      path === '/v1/admin/videos' ||
      /^\/v1\/admin\/videos\/[^/]+$/.test(path) ||
      /^\/v1\/admin\/video-flags\/[^/]+$/.test(path) ||
      path === '/v1/admin/video-series' ||
      /^\/v1\/admin\/video-series\/[^/]+$/.test(path)
    ) {
      if (!atlasContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Admin storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleAdminVideos(request, atlasContext, path);
    }

    if (path === '/v1/admin' || path.startsWith('/v1/admin/')) {
      if (!atlasContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Admin storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleAtlasAdmin(request, atlasContext, path);
    }

    // ------------------------------------------------------------------
    // Workstream D Phase 1: accounts, bearer sessions, cloud builds (D1)
    // ------------------------------------------------------------------
    if (
      path === '/v1/auth/register' ||
      path === '/v1/auth/login' ||
      path === '/v1/auth/logout' ||
      path === '/v1/auth/recover' ||
      path === '/v1/auth/password'
    ) {
      if (request.method !== 'POST') {
        return methodNotAllowed(
          'POST, OPTIONS',
          'Only POST and OPTIONS are supported for this endpoint.',
          corsOrigin,
        );
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Account storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      if (path === '/v1/auth/register') return handleAuthRegister(request, accountsContext);
      if (path === '/v1/auth/login') return handleAuthLogin(request, accountsContext);
      if (path === '/v1/auth/logout') return handleAuthLogout(request, accountsContext);
      if (path === '/v1/auth/recover') return handleAuthRecover(request, accountsContext);
      return handleAuthPassword(request, accountsContext);
    }

    if (path === '/v1/me') {
      if (request.method !== 'GET') {
        return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Account storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleMe(request, accountsContext);
    }

    // ------------------------------------------------------------------
    // v4.8 Phase B: cloud backup sync/usage/versions/trash (BACKUP_DB)
    // ------------------------------------------------------------------
    if (path === '/v1/me/backup/sync') {
      if (request.method !== 'POST') {
        return methodNotAllowed(
          'POST, OPTIONS',
          'Only POST and OPTIONS are supported for this endpoint.',
          corsOrigin,
        );
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Cloud backup storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleBackupSync(request, accountsContext);
    }

    if (path === '/v1/me/backup/usage') {
      if (request.method !== 'GET') {
        return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Cloud backup storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleBackupUsage(request, accountsContext);
    }

    if (path === '/v1/me/trash') {
      if (request.method !== 'GET') {
        return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Cloud backup storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleTrashList(request, accountsContext);
    }

    const trashItemMatch = /^\/v1\/me\/trash\/([^/]+)$/.exec(path);
    if (trashItemMatch) {
      const decodedTrashId = decodeSegment(trashItemMatch[1]);
      if (decodedTrashId === null) {
        return jsonResponse(
          { ok: false, error: 'invalid_id', message: 'Build id is invalid.' },
          { status: 400, corsOrigin },
        );
      }
      if (request.method !== 'GET' && request.method !== 'DELETE') {
        return methodNotAllowed(
          'GET, DELETE, OPTIONS',
          'Only GET, DELETE and OPTIONS are supported for this endpoint.',
          corsOrigin,
        );
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Cloud backup storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      if (request.method === 'GET') return handleTrashGet(request, accountsContext, decodedTrashId);
      return handleTrashPurge(request, accountsContext, decodedTrashId);
    }

    const buildVersionsMatch = /^\/v1\/me\/builds\/([^/]+)\/versions$/.exec(path);
    if (buildVersionsMatch) {
      const decodedVersionBuildId = decodeSegment(buildVersionsMatch[1]);
      if (decodedVersionBuildId === null) {
        return jsonResponse(
          { ok: false, error: 'invalid_id', message: 'Build id is invalid.' },
          { status: 400, corsOrigin },
        );
      }
      if (request.method !== 'GET') {
        return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Cloud backup storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleBuildVersionsList(request, accountsContext, decodedVersionBuildId);
    }

    const buildVersionMatch = /^\/v1\/me\/builds\/([^/]+)\/versions\/([^/]+)$/.exec(path);
    if (buildVersionMatch) {
      const decodedVersionBuildId = decodeSegment(buildVersionMatch[1]);
      const decodedVersionNumber = decodeSegment(buildVersionMatch[2]);
      if (decodedVersionBuildId === null || decodedVersionNumber === null) {
        return jsonResponse(
          { ok: false, error: 'invalid_id', message: 'Build id is invalid.' },
          { status: 400, corsOrigin },
        );
      }
      if (request.method !== 'GET') {
        return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Cloud backup storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleBuildVersionGet(
        request,
        accountsContext,
        decodedVersionBuildId,
        decodedVersionNumber,
      );
    }

    const buildRestoreMatch = /^\/v1\/me\/builds\/([^/]+)\/restore$/.exec(path);
    if (buildRestoreMatch) {
      const decodedRestoreBuildId = decodeSegment(buildRestoreMatch[1]);
      if (decodedRestoreBuildId === null) {
        return jsonResponse(
          { ok: false, error: 'invalid_id', message: 'Build id is invalid.' },
          { status: 400, corsOrigin },
        );
      }
      if (request.method !== 'POST') {
        return methodNotAllowed(
          'POST, OPTIONS',
          'Only POST and OPTIONS are supported for this endpoint.',
          corsOrigin,
        );
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Cloud backup storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleBuildRestore(request, accountsContext, decodedRestoreBuildId);
    }

    if (path === '/v1/me/builds') {
      if (request.method !== 'GET') {
        return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Cloud build storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleBuildList(request, accountsContext, url);
    }

    if (path === '/v1/me/builds/import') {
      if (request.method !== 'POST') {
        return methodNotAllowed(
          'POST, OPTIONS',
          'Only POST and OPTIONS are supported for this endpoint.',
          corsOrigin,
        );
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Cloud build storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleBuildImport(request, accountsContext);
    }

    // Workstream D Phase 2: owner submission list/detail + edit revisions
    if (path === '/v1/me/submissions') {
      if (request.method !== 'GET') {
        return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Submission storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleOwnSubmissionList(request, accountsContext, url);
    }

    const mySubmissionRevisionMatch = /^\/v1\/me\/submissions\/([^/]+)\/revisions$/.exec(path);
    if (mySubmissionRevisionMatch) {
      const decodedSubmissionId = decodeSegment(mySubmissionRevisionMatch[1]);
      if (!decodedSubmissionId || decodedSubmissionId.length > 120) {
        return jsonResponse(
          { ok: false, error: 'invalid_id', message: 'Submission id is invalid.' },
          { status: 400, corsOrigin },
        );
      }
      if (request.method !== 'POST') {
        return methodNotAllowed(
          'POST, OPTIONS',
          'Only POST and OPTIONS are supported for this endpoint.',
          corsOrigin,
        );
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Submission storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleRevisionCreate(request, accountsContext, decodedSubmissionId);
    }

    const mySubmissionMatch = /^\/v1\/me\/submissions\/([^/]+)$/.exec(path);
    if (mySubmissionMatch) {
      const decodedSubmissionId = decodeSegment(mySubmissionMatch[1]);
      if (!decodedSubmissionId || decodedSubmissionId.length > 120) {
        return jsonResponse(
          { ok: false, error: 'invalid_id', message: 'Submission id is invalid.' },
          { status: 400, corsOrigin },
        );
      }
      if (request.method !== 'GET') {
        return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Submission storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleOwnSubmissionDetail(request, accountsContext, decodedSubmissionId);
    }

    const userBuildMatch = /^\/v1\/me\/builds\/([^/]+)$/.exec(path);
    if (userBuildMatch) {
      const decodedBuildId = decodeSegment(userBuildMatch[1]);
      if (decodedBuildId === null) {
        return jsonResponse(
          { ok: false, error: 'invalid_id', message: 'Build id is invalid.' },
          { status: 400, corsOrigin },
        );
      }
      if (!accountsContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Cloud build storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      if (request.method === 'GET') return handleBuildGet(request, accountsContext, decodedBuildId);
      if (request.method === 'PUT') return handleBuildPut(request, accountsContext, decodedBuildId);
      if (request.method === 'DELETE') {
        return handleBuildDelete(request, accountsContext, decodedBuildId, url);
      }
      return methodNotAllowed(
        'GET, PUT, DELETE, OPTIONS',
        'Only GET, PUT, DELETE and OPTIONS are supported for this endpoint.',
        corsOrigin,
      );
    }

    if (request.method !== 'GET') {
      return methodNotAllowed('GET, OPTIONS', 'Only GET and OPTIONS are supported.', corsOrigin);
    }

    const submissionDetailMatch = /^\/v1\/atlas\/submissions\/([^/]+)$/.exec(path);
    if (submissionDetailMatch) {
      const decodedId = decodeSegment(submissionDetailMatch[1]);
      if (!decodedId || decodedId.length > 120) {
        return jsonResponse(
          { ok: false, error: 'invalid_id', message: 'Submission id is invalid.' },
          { status: 400, corsOrigin },
        );
      }
      if (!atlasContext) {
        return jsonResponse(
          {
            ok: false,
            error: 'database_unavailable',
            message: 'Submission storage is temporarily unavailable.',
          },
          { status: 503, corsOrigin },
        );
      }
      return handleAtlasSubmissionDetail(request, atlasContext, decodedId);
    }

    if (path === '/health') {
      const turnstileHealth = atlasTurnstileHealth(env);
      return jsonResponse(
        {
          ok: true,
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
          repo: config.repoFull,
          cacheTtlSeconds: config.ttlSeconds,
          kvRetentionSeconds: KV_RETENTION_SECONDS,
          ...(atlasDb ? { atlasDb: true } : {}),
          ...turnstileHealth,
          time: new Date().toISOString(),
        },
        { corsOrigin },
      );
    }

    if (path === '/') {
      const extras =
        atlasDb || env?.TURNSTILE_SECRET || env?.TURNSTILE_SITE_KEY
          ? { ...atlasEndpointIndex(), ...videosEndpointIndex() }
          : {};
      return jsonResponse(
        {
          ok: true,
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
          repo: config.repoFull,
          cacheTtlSeconds: config.ttlSeconds,
          kvRetentionSeconds: KV_RETENTION_SECONDS,
          allowedRepos: config.allowedRepos.map((entry) => entry.repo),
          endpoints: {
            ...endpointsDocument(),
            ...extras,
            ...(accountsContext ? accountEndpointIndex() : {}),
          },
          time: new Date().toISOString(),
        },
        { corsOrigin },
      );
    }

    if (path === '/v1/atlas/votes' || path === '/votes') {
      const parsed = parseIssueNumbers(url.searchParams);
      if (parsed.error) {
        return jsonResponse(
          { ok: false, error: 'invalid_issues', message: parsed.error },
          { status: 400, corsOrigin },
        );
      }
      return handleVotesRequest(parsed.issues, config, kv, refresh, corsOrigin);
    }

    if (path === '/v1/atlas/pending' || path === '/pending') {
      if (atlasContext) return handleAtlasPending(request, atlasContext);
      return handlePendingRequest(config, kv, refresh, corsOrigin);
    }

    const voteMatch = /^\/(?:v1\/atlas\/)?votes\/([^/]+)$/.exec(path);
    if (voteMatch) {
      const decoded = decodeSegment(voteMatch[1]);
      const issueNumber = parseIssueNumber(decoded);
      if (!issueNumber) {
        return jsonResponse(
          { ok: false, error: 'invalid_issue', message: 'Issue number must be a positive integer.' },
          { status: 400, corsOrigin },
        );
      }
      return handleVotesRequest([issueNumber], config, kv, refresh, corsOrigin);
    }

    if (path === '/v1/site/summary') {
      return handleSiteSummaryRequest(config, kv, refresh, corsOrigin);
    }

    if (path === '/v1/site/stats') {
      return handleSiteStatsRequest(kv, corsOrigin);
    }

    const releasesMatch = /^\/v1\/repos\/([^/]+)\/releases$/.exec(path);
    if (releasesMatch) {
      return handleRepoReleasesRequest(
        releasesMatch[1],
        url.searchParams,
        config,
        kv,
        refresh,
        corsOrigin,
      );
    }

    const issuesMatch = /^\/v1\/repos\/([^/]+)\/issues$/.exec(path);
    if (issuesMatch) {
      return handleRepoIssuesRequest(
        issuesMatch[1],
        url.searchParams,
        config,
        kv,
        refresh,
        corsOrigin,
      );
    }

    const issueDetailMatch = /^\/v1\/repos\/([^/]+)\/issues\/([^/]+)$/.exec(path);
    if (issueDetailMatch) {
      return handleRepoIssueDetailRequest(
        issueDetailMatch[1],
        issueDetailMatch[2],
        config,
        kv,
        refresh,
        corsOrigin,
      );
    }

    return jsonResponse(
      { ok: false, error: 'not_found', message: 'Unknown endpoint.' },
      { status: 404, corsOrigin },
    );
  } catch (error) {
    // Map Cloudflare D1 free-tier limit SQL errors to a graceful paused state
    // instead of a generic 500 (backup writes fail closed, reads stay safe).
    if (isD1LimitError(error)) {
      const nowMs = Date.now();
      const retryAfter = retryAfterSeconds(nowMs);
      const resetsAt = resetsAtIso(nowMs);
      return jsonResponse(
        {
          ok: false,
          error: 'cloud_backup_paused',
          message: 'Cloud backup is temporarily paused while storage limits recover. Please try again later.',
          reason: 'd1_limit',
          retryAfter,
          resetsAt,
          global: { ok: false, paused: true, resetsAt, reason: 'd1_limit' },
        },
        { status: 503, corsOrigin, extraHeaders: { 'Retry-After': String(retryAfter) } },
      );
    }
    // Never expose stack traces, tokens or upstream internals.
    return jsonResponse(
      { ok: false, error: 'internal_error', message: 'Unexpected worker error.' },
      { status: 500, corsOrigin },
    );
  }
}

// ---------------------------------------------------------------------------
// Cron warm-up (hourly)
// ---------------------------------------------------------------------------

export interface WarmupStepResult {
  target: string;
  status: number;
  ok: boolean;
}

async function warmupStep(path: string, env: Env): Promise<WarmupStepResult> {
  try {
    const response = await handleRequest(new Request(`${INTERNAL_BASE_URL}${path}`), env);
    return { target: path, status: response.status, ok: response.ok };
  } catch {
    return { target: path, status: 0, ok: false };
  }
}

/**
 * Warms: pending list + votes, approved build votes from sharedBuilds.json,
 * site summary, and default generic releases/issues feeds for Atlas and FE.
 * Every step goes through the same cache-first handlers (with `refresh=1`),
 * bounded to ~8-9 KV puts per run. Steps run sequentially so consolidated
 * votes document writes do not race each other.
 */
export async function runScheduledWarmup(env: Env): Promise<WarmupStepResult[]> {
  const config = getConfig(env);
  const results: WarmupStepResult[] = [];
  const run = async (path: string): Promise<void> => {
    results.push(await warmupStep(path, env));
  };

  await run('/v1/atlas/pending?refresh=1');
  // D1-backed approved feed warm-up (only when the native Atlas database is bound).
  if (getAtlasDb(env)) {
    await run('/v1/atlas/submissions?status=approved&refresh=1');
  }

  const shared = await fetchSharedBuildCandidates(config);
  if (shared.ok) {
    const issueNumbers: number[] = [];
    const seen = new Set<number>();
    for (const candidate of shared.candidates) {
      if (seen.has(candidate.issueNumber)) continue;
      seen.add(candidate.issueNumber);
      issueNumbers.push(candidate.issueNumber);
    }
    for (let i = 0; i < issueNumbers.length; i += MAX_ISSUES_PER_REQUEST) {
      const batch = issueNumbers.slice(i, i + MAX_ISSUES_PER_REQUEST);
      await run(`/v1/atlas/votes?issues=${batch.join(',')}&refresh=1`);
    }
  }

  await run('/v1/site/summary?refresh=1');
  await run(`/v1/repos/${encodeURIComponent(config.atlasRepo)}/releases?refresh=1`);
  await run(`/v1/repos/${encodeURIComponent(config.feRepo)}/releases?refresh=1`);
  await run(`/v1/repos/${encodeURIComponent(config.atlasRepo)}/issues?refresh=1`);
  await run(`/v1/repos/${encodeURIComponent(config.feRepo)}/issues?refresh=1`);

  // v4.8 Phase B: bounded cloud-backup cleanup on the dedicated BACKUP_DB.
  const backupDb = getBackupDb(env);
  if (backupDb) {
    try {
      await runBackupCleanup(backupDb);
    } catch {
      // Cleanup must never break the hourly warm-up or other cron work.
    }
  }
  return results;
}

const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
  async scheduled(
    _event: ScheduledEventLike,
    env: Env,
    _ctx?: ExecutionContextLike,
  ): Promise<void> {
    await runScheduledWarmup(env);
  },
};

export default worker;
