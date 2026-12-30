/**
 * Pure helpers for the iru-api shared backend hub.
 *
 * Shared Siralim Atlas votes + generic GitHub repository feed helpers, cache
 * document parsing/validation, query parsing, CORS/JSON responses and the
 * submission packet preview extractor. This module has no Worker-runtime
 * dependencies: it only uses standard Web APIs (URL, Response, Headers) and
 * plain TypeScript so it can be unit-tested with Vitest and type-checked
 * without @cloudflare/workers-types.
 */

export const SERVICE_NAME = 'iru-api';
export const SERVICE_VERSION = '1.0.0';
export const SUBMISSION_FORMAT = 'siralim-atlas-submission';
export const DEFAULT_REPO_OWNER = 'IrulanSB';
export const DEFAULT_ATLAS_REPO = 'siralim-atlas';
export const DEFAULT_FE_REPO = 'FE-Field-Guide';
export const DEFAULT_ALLOWED_REPOS = 'siralim-atlas,FE-Field-Guide,IrulanSB.github.io,iru-api';
export const DEFAULT_ATLAS_SITE_URL = 'https://irulansb.github.io/siralim-atlas/';
export const DEFAULT_FE_SITE_URL = 'https://irulansb.github.io/FE-Field-Guide/';
export const DEFAULT_CACHE_TTL_SECONDS = 3600;
/** Consolidated KV cache documents are retained for 30 days so stale fallback can work. */
export const KV_RETENTION_SECONDS = 30 * 24 * 60 * 60; // 2592000
export const MAX_ISSUES_PER_REQUEST = 100;
export const MAX_REACTION_PAGES = 5;
export const MAX_PENDING_PAGES = 2;
export const MAX_PENDING_ISSUES = 40;
export const PENDING_CONCURRENCY = 8;
export const MAX_RELEASES_LIMIT = 30;
export const MAX_RELEASES_FETCH = 30;
export const RELEASE_BODY_EXCERPT_MAX = 600;
export const ISSUE_BODY_EXCERPT_MAX = 800;
export const DEFAULT_GENERIC_ISSUE_LIMIT = 20;
export const MAX_GENERIC_ISSUE_LIMIT = 30;
/** Generic issue feeds scan at most this many issues from one GitHub page. */
export const MAX_GENERIC_ISSUES_SCAN = 50;
export const GENERIC_ISSUES_CONCURRENCY = 8;
export const MAX_LABELS_PER_QUERY = 5;
export const MAX_LABEL_LENGTH = 40;
export const HIT_BODY_MAX_BYTES = 1024;
export const HIT_PATH_MAX_CHARS = 256;
export const MAX_SHARED_BUILDS_CHARS = 5 * 1024 * 1024;
export const GITHUB_API_BASE = 'https://api.github.com';
export const GITHUB_RAW_BASE = 'https://raw.githubusercontent.com';
export const GITHUB_API_VERSION = '2022-11-28';
export const GITHUB_USER_AGENT = 'iru-api-worker';

// ---------------------------------------------------------------------------
// Minimal ambient types (no @cloudflare/workers-types dependency)
// ---------------------------------------------------------------------------

export interface KVGetOptions {
  type?: 'text' | 'json';
}

/** Minimal subset of Cloudflare KVNamespace used by this Worker. */
export interface KVNamespaceLike {
  get(key: string, options?: KVGetOptions | 'text' | 'json'): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete?(key: string): Promise<void>;
}

/** Minimal structural D1 types (no workers-types dependency). */
export interface D1ResultLike<T = Record<string, unknown>> {
  success?: boolean;
  results?: T[];
  meta?: {
    changes?: number;
    last_row_id?: number;
    duration?: number;
    [key: string]: unknown;
  };
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(columnName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  run(): Promise<D1ResultLike>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<D1ResultLike<T>>>;
  exec?(query: string): Promise<unknown>;
}

export interface Env {
  /** Consolidated KV cache namespace (binding name IRU_KV). */
  IRU_KV?: KVNamespaceLike;
  /** Cloudflare D1 database binding (source of truth for Atlas submissions/votes). */
  ATLAS_DB?: D1DatabaseLike;
  /** Dedicated cloud backup D1 database binding (iru-api-backups). */
  BACKUP_DB?: D1DatabaseLike;
  GITHUB_OWNER?: string;
  ATLAS_REPO?: string;
  FE_REPO?: string;
  ALLOWED_REPOS?: string;
  CACHE_TTL_SECONDS?: string;
  ALLOWED_ORIGIN?: string;
  ATLAS_SITE_URL?: string;
  FE_SITE_URL?: string;
  /** Optional Worker secret. Never echoed in responses, cache values or logs. */
  GITHUB_TOKEN?: string;
  /** Worker secret guarding /v1/admin/* (constant-time checked). */
  ADMIN_TOKEN?: string;
  /** Worker secret for Turnstile siteverify (public write endpoints return 503 when unset). */
  TURNSTILE_SECRET?: string;
  /** Public Turnstile site key exposed via /health. */
  TURNSTILE_SITE_KEY?: string;
  /** Worker secret for HMAC-signed anonymous ballot tokens. */
  BALLOT_SECRET?: string;
}

/** Minimal structural type for the Cron Triggers event (no workers-types dependency). */
export interface ScheduledEventLike {
  scheduledTime?: number;
  cron?: string;
  noRetry?: () => void;
}

/** Minimal structural type for the Workers execution context. */
export interface ExecutionContextLike {
  waitUntil?(promise: Promise<unknown>): void;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// GitHub request headers
// ---------------------------------------------------------------------------

export function githubHeaders(token?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
    'User-Agent': GITHUB_USER_AGENT,
  };
  if (typeof token === 'string' && token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

// ---------------------------------------------------------------------------
// Reaction / vote normalization
// ---------------------------------------------------------------------------

export const REACTION_FIELDS = [
  'up',
  'down',
  'heart',
  'laugh',
  'hooray',
  'confused',
  'rocket',
  'eyes',
] as const;

export type ReactionField = (typeof REACTION_FIELDS)[number];
export type ReactionCounts = Record<ReactionField, number>;

export interface VoteCounts extends ReactionCounts {
  total: number;
  net: number;
}

export interface IssueVoteEntry extends VoteCounts {
  issueNumber: number;
  capturedAt: string;
  stale: boolean;
  error?: string;
  warning?: string;
}

/** GitHub reaction content values mapped to our normalized field names. */
export const GITHUB_REACTION_FIELD: Record<string, ReactionField> = {
  '+1': 'up',
  '-1': 'down',
  heart: 'heart',
  laugh: 'laugh',
  hooray: 'hooray',
  confused: 'confused',
  rocket: 'rocket',
  eyes: 'eyes',
};

function toCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER);
}

function fieldFromReactionContent(content: unknown): ReactionField | null {
  if (typeof content !== 'string') return null;
  const trimmed = content.trim();
  if (!trimmed) return null;
  return GITHUB_REACTION_FIELD[trimmed] ?? GITHUB_REACTION_FIELD[trimmed.toLowerCase()] ?? null;
}

export function zeroVoteCounts(): VoteCounts {
  return {
    up: 0,
    down: 0,
    heart: 0,
    laugh: 0,
    hooray: 0,
    confused: 0,
    rocket: 0,
    eyes: 0,
    total: 0,
    net: 0,
  };
}

export function finalizeVoteCounts(counts: ReactionCounts): VoteCounts {
  const up = toCount(counts.up);
  const down = toCount(counts.down);
  const heart = toCount(counts.heart);
  const laugh = toCount(counts.laugh);
  const hooray = toCount(counts.hooray);
  const confused = toCount(counts.confused);
  const rocket = toCount(counts.rocket);
  const eyes = toCount(counts.eyes);
  const total = up + down + heart + laugh + hooray + confused + rocket + eyes;
  return { up, down, heart, laugh, hooray, confused, rocket, eyes, total, net: up - down };
}

/** True when an object carries at least one recognizable reaction count field. */
export function hasReactionCountFields(input: Record<string, unknown>): boolean {
  const source = isRecord(input.reactions) ? input.reactions : input;
  return ['+1', '-1', ...REACTION_FIELDS].some((key) => key in source);
}

/**
 * Normalizes either a GitHub issue-reactions array (objects with `content`, or
 * plain content strings) or an aggregated reaction-counts object into bounded
 * non-negative counts plus `total` (all tracked reactions) and `net`
 * (`up - down`). Unknown reaction values are ignored.
 */
export function normalizeReactionCounts(input: unknown): VoteCounts {
  const counts: ReactionCounts = {
    up: 0,
    down: 0,
    heart: 0,
    laugh: 0,
    hooray: 0,
    confused: 0,
    rocket: 0,
    eyes: 0,
  };

  if (Array.isArray(input)) {
    for (const item of input) {
      let field: ReactionField | null = null;
      if (typeof item === 'string') {
        field = fieldFromReactionContent(item);
      } else if (isRecord(item)) {
        field = fieldFromReactionContent(item.content);
        if (!field) field = fieldFromReactionContent(item.reaction ?? item.type);
      }
      if (field) counts[field] += 1;
    }
    return finalizeVoteCounts(counts);
  }

  if (isRecord(input)) {
    // Accept GitHub aggregated keys ("+1", "-1", heart, ...) or normalized keys
    // (up, down, heart, ...) as stored in our own KV payloads.
    const source = isRecord(input.reactions) ? input.reactions : input;
    for (const field of REACTION_FIELDS) {
      let raw: unknown;
      if (field === 'up') raw = source['+1'] !== undefined ? source['+1'] : source.up;
      else if (field === 'down') raw = source['-1'] !== undefined ? source['-1'] : source.down;
      else raw = source[field];
      counts[field] = toCount(raw);
    }
    return finalizeVoteCounts(counts);
  }

  return zeroVoteCounts();
}

export function normalizeTimestamp(value: unknown, fallbackIso: string): string {
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  return fallbackIso;
}

export interface CreateVoteEntryOptions {
  stale?: boolean;
  error?: string;
  warning?: string;
}

/** Builds a vote entry with a stable field order. */
export function createVoteEntry(
  issueNumber: number,
  counts: VoteCounts,
  capturedAt: string,
  options: CreateVoteEntryOptions = {},
): IssueVoteEntry {
  const entry: IssueVoteEntry = {
    issueNumber,
    up: toCount(counts.up),
    down: toCount(counts.down),
    heart: toCount(counts.heart),
    laugh: toCount(counts.laugh),
    hooray: toCount(counts.hooray),
    confused: toCount(counts.confused),
    rocket: toCount(counts.rocket),
    eyes: toCount(counts.eyes),
    total: toCount(counts.total),
    net: toCount(counts.up) - toCount(counts.down),
    capturedAt,
    stale: options.stale === true,
  };
  if (options.error) entry.error = options.error;
  if (options.warning) entry.warning = options.warning;
  return entry;
}

export function zeroVoteEntry(
  issueNumber: number,
  capturedAt: string,
  options: CreateVoteEntryOptions = {},
): IssueVoteEntry {
  return createVoteEntry(issueNumber, zeroVoteCounts(), capturedAt, options);
}

// ---------------------------------------------------------------------------
// Issue numbers / repo slugs / issue URLs
// ---------------------------------------------------------------------------

export interface RepoSlug {
  owner: string;
  repo: string;
  slug: string;
}

export interface IssueRef extends RepoSlug {
  issueNumber: number;
  url: string;
}

export function parseIssueNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!/^\d{1,15}$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function parseRepoSlug(raw: unknown): RepoSlug | null {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      const host = url.hostname.toLowerCase();
      if (host !== 'github.com' && host !== 'www.github.com') return null;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length < 2) return null;
      text = `${decodeURIComponent(parts[0])}/${decodeURIComponent(parts[1])}`;
    } catch {
      return null;
    }
  }
  text = text.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(text);
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  if (!owner || !repo || owner.length > 100 || repo.length > 100) return null;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return { owner, repo, slug: `${owner}/${repo}` };
}

export function issueHtmlUrl(owner: string, repo: string, issueNumber: number): string {
  return `https://github.com/${owner}/${repo}/issues/${issueNumber}`;
}

/**
 * Extracts owner/repo/issue number from a GitHub issue URL. When `expectedRepo`
 * is provided, URLs for a different repository are rejected.
 */
export function parseIssueUrl(
  raw: unknown,
  expectedRepo?: string | RepoSlug | null,
): IssueRef | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;
  const match = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/.exec(url.pathname);
  if (!match) return null;
  let owner: string;
  let repo: string;
  try {
    owner = decodeURIComponent(match[1]);
    repo = decodeURIComponent(match[2]);
  } catch {
    return null;
  }
  const repoSlug = parseRepoSlug(`${owner}/${repo}`);
  if (!repoSlug) return null;
  const issueNumber = parseIssueNumber(match[3]);
  if (!issueNumber) return null;
  if (expectedRepo != null) {
    const expected =
      typeof expectedRepo === 'string' ? parseRepoSlug(expectedRepo) : expectedRepo;
    if (!expected) return null;
    if (
      expected.owner.toLowerCase() !== repoSlug.owner.toLowerCase() ||
      expected.repo.toLowerCase() !== repoSlug.repo.toLowerCase()
    ) {
      return null;
    }
  }
  return {
    ...repoSlug,
    issueNumber,
    url: issueHtmlUrl(repoSlug.owner, repoSlug.repo, issueNumber),
  };
}

export function extractIssueNumberFromUrl(
  raw: unknown,
  expectedRepo?: string | RepoSlug | null,
): number | null {
  return parseIssueUrl(raw, expectedRepo)?.issueNumber ?? null;
}

/**
 * Accepts an issue number, numeric string, "#42", GitHub issue URL, or
 * "owner/repo#42". Returns a positive integer or null.
 */
export function extractIssueNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return parseIssueNumber(raw);
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const direct = parseIssueNumber(text);
  if (direct) return direct;
  if (/^#\d{1,15}$/.test(text)) return parseIssueNumber(text.slice(1));
  const fromUrl = extractIssueNumberFromUrl(text);
  if (fromUrl) return fromUrl;
  const ref = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#(\d{1,15})$/.exec(text);
  if (ref) return parseIssueNumber(ref[1]);
  return null;
}

export interface IssuesParseResult {
  issues: number[];
  error?: string;
}

function boundedToken(token: string): string {
  const cleaned = token.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 24);
  return cleaned ? `"${cleaned}"` : '(empty)';
}

/**
 * Parses `?issues=12,34` and/or repeated `?issues=12&issues=34` into unique
 * positive integer issue numbers (order preserved, max 100 per request).
 */
export function parseIssueNumbers(
  params: URLSearchParams,
  maxIssues: number = MAX_ISSUES_PER_REQUEST,
): IssuesParseResult {
  const values = params.getAll('issues');
  if (values.length === 0) {
    return {
      issues: [],
      error: "Missing required 'issues' query parameter (comma-separated issue numbers).",
    };
  }
  const tokens: string[] = [];
  for (const value of values) {
    for (const piece of value.split(',')) tokens.push(piece.trim());
  }
  if (tokens.length === 0 || tokens.every((token) => token === '')) {
    return { issues: [], error: "Provide at least one issue number in 'issues'." };
  }
  if (tokens.length > maxIssues) {
    return { issues: [], error: `Too many issue numbers (max ${maxIssues} per request).` };
  }
  const issues: number[] = [];
  const seen = new Set<number>();
  for (const token of tokens) {
    if (!token) {
      return { issues: [], error: "Empty issue number in 'issues' parameter." };
    }
    if (!/^\d{1,15}$/.test(token)) {
      return { issues: [], error: `Invalid issue number: ${boundedToken(token)}.` };
    }
    const n = Number(token);
    if (!Number.isSafeInteger(n) || n <= 0) {
      return { issues: [], error: `Invalid issue number: ${boundedToken(token)}.` };
    }
    if (!seen.has(n)) {
      seen.add(n);
      issues.push(n);
    }
  }
  if (issues.length === 0) {
    return { issues: [], error: "Provide at least one issue number in 'issues'." };
  }
  return { issues };
}

// ---------------------------------------------------------------------------
// GitHub Link pagination
// ---------------------------------------------------------------------------

/**
 * Returns the URL for `rel="next"` from a GitHub `Link` header, or null.
 * When `allowedOrigin` is provided, next links pointing at another origin are
 * rejected (so an Authorization token is never sent to an unexpected host).
 */
export function parseNextLink(linkHeader: string | null | undefined, allowedOrigin?: string): string | null {
  if (typeof linkHeader !== 'string' || !linkHeader.trim()) return null;
  // Split on commas that start a new <url>; avoids breaking URLs containing commas.
  const parts = linkHeader.split(/,(?=\s*<)/);
  for (const part of parts) {
    const match = /^\s*<([^>]+)>\s*(.*)$/s.exec(part);
    if (!match) continue;
    const target = match[1].trim();
    const params = match[2];
    const relMatch = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,]+))/i.exec(params);
    const rel = (relMatch?.[1] ?? relMatch?.[2] ?? '').trim().toLowerCase();
    if (!rel || !rel.split(/\s+/).includes('next')) continue;
    try {
      const parsed = new URL(target);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      if (allowedOrigin) {
        let expectedOrigin: string;
        try {
          expectedOrigin = new URL(allowedOrigin).origin;
        } catch {
          return null;
        }
        if (parsed.origin !== expectedOrigin) return null;
      }
      return parsed.href;
    } catch {
      return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Consolidated cache keys (one KV document per namespace, ~30 day retention)
// ---------------------------------------------------------------------------

export const ATLAS_VOTES_KEY = 'v1:atlas:votes';
export const ATLAS_PENDING_KEY = 'v1:atlas:pending';
export const SITE_SUMMARY_KEY = 'v1:site:summary';
export const SITE_HITS_KEY = 'v1:site:hits';

export function repoReleasesKey(repo: string): string {
  return `v1:repo:${repo}:releases`;
}

export function repoIssueKey(repo: string, issueNumber: number): string {
  return `v1:repo:${repo}:issue:${issueNumber}`;
}

export function canonicalizeRepoIssuesQuery(query: RepoIssuesQuery): string {
  return JSON.stringify({
    labels: query.labels.map((label) => label.toLowerCase()),
    state: query.state,
    sort: query.sort,
    limit: query.limit,
  });
}

/** Small deterministic FNV-1a 32-bit hash (8 lowercase hex chars) for cache keys. */
export function hashQuery(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function repoIssuesKey(repo: string, query: RepoIssuesQuery): string {
  return `v1:repo:${repo}:issues:${hashQuery(canonicalizeRepoIssuesQuery(query))}`;
}

// ---------------------------------------------------------------------------
// Config / allowlist helpers
// ---------------------------------------------------------------------------

/** Parses CACHE_TTL_SECONDS (default 3600, clamped to KV's 60 s minimum). */
export function parseCacheTtlSeconds(raw: unknown): number {
  if (typeof raw !== 'string') return DEFAULT_CACHE_TTL_SECONDS;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return DEFAULT_CACHE_TTL_SECONDS;
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n <= 0) return DEFAULT_CACHE_TTL_SECONDS;
  return Math.max(60, n);
}

export function isValidRepoName(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > 100) return false;
  if (raw === '.' || raw === '..') return false;
  return /^[A-Za-z0-9_.-]+$/.test(raw);
}

export interface AllowlistEntry {
  owner: string;
  repo: string;
  full: string;
  key: string;
}

/**
 * Parses ALLOWED_REPOS (comma-separated repo names, optionally `owner/repo`).
 * Names are resolved under `defaultOwner`; entries for another owner or with
 * invalid characters are ignored. Falls back to the default allowlist when no
 * valid entries remain.
 */
export function parseAllowedRepos(raw: unknown, defaultOwner: string = DEFAULT_REPO_OWNER): AllowlistEntry[] {
  const text =
    typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_ALLOWED_REPOS;
  const out: AllowlistEntry[] = [];
  const seen = new Set<string>();
  for (const rawToken of text.split(',')) {
    const token = rawToken.trim();
    if (!token) continue;
    let owner = defaultOwner;
    let repo = token;
    if (token.includes('/')) {
      const parts = token.split('/');
      if (parts.length !== 2) continue;
      owner = parts[0].trim();
      repo = parts[1].trim();
      if (!owner || owner.toLowerCase() !== defaultOwner.toLowerCase()) continue;
    }
    if (!isValidRepoName(repo)) continue;
    const key = repo.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ owner: defaultOwner, repo, full: `${defaultOwner}/${repo}`, key });
  }
  if (out.length > 0) return out;
  // Defensive fallback: defaults are known-valid names.
  for (const repo of DEFAULT_ALLOWED_REPOS.split(',')) {
    out.push({ owner: defaultOwner, repo, full: `${defaultOwner}/${repo}`, key: repo.toLowerCase() });
  }
  return out;
}

export function resolveAllowedRepo(
  rawRepo: string,
  entries: readonly AllowlistEntry[],
): AllowlistEntry | null {
  if (!isValidRepoName(rawRepo)) return null;
  const key = rawRepo.toLowerCase();
  return entries.find((entry) => entry.key === key) ?? null;
}

// ---------------------------------------------------------------------------
// Generic query parsing helpers
// ---------------------------------------------------------------------------

export interface ParsedValue<T> {
  value: T | null;
  error?: string;
}

export function parseLimitParam(
  raw: string | null | undefined,
  defaultValue: number,
  max: number,
): ParsedValue<number> {
  if (raw == null || raw.trim() === '') return { value: defaultValue };
  const text = raw.trim();
  if (!/^\d{1,4}$/.test(text)) {
    return { value: null, error: `limit must be an integer between 1 and ${max}.` };
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    return { value: null, error: `limit must be an integer between 1 and ${max}.` };
  }
  return { value: n };
}

const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.:/-]{0,39}$/;

export function parseLabelsParam(params: URLSearchParams): ParsedValue<string[]> {
  const values = params.getAll('labels');
  if (values.length === 0) return { value: [] };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    for (const rawPiece of value.split(',')) {
      const piece = rawPiece.trim();
      if (!piece) continue;
      if (piece.length > MAX_LABEL_LENGTH || !LABEL_PATTERN.test(piece)) {
        return { value: null, error: `Invalid label: ${boundedToken(piece)}.` };
      }
      const key = piece.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(piece);
    }
  }
  if (out.length > MAX_LABELS_PER_QUERY) {
    return { value: null, error: `Too many labels (max ${MAX_LABELS_PER_QUERY}).` };
  }
  return { value: out };
}

export type RepoIssuesState = 'open' | 'closed' | 'all';
export type RepoIssuesSort = 'reactions' | 'created' | 'updated';

export interface RepoIssuesQuery {
  labels: string[];
  state: RepoIssuesState;
  sort: RepoIssuesSort;
  limit: number;
}

export function parseRepoIssuesQuery(
  params: URLSearchParams,
): { query: RepoIssuesQuery | null; error?: string } {
  const labels = parseLabelsParam(params);
  if (labels.error || !labels.value) return { query: null, error: labels.error };

  const rawState = (params.get('state') ?? '').trim().toLowerCase();
  let state: RepoIssuesState = 'open';
  if (rawState) {
    if (rawState === 'open' || rawState === 'closed' || rawState === 'all') state = rawState;
    else return { query: null, error: "state must be 'open', 'closed' or 'all'." };
  }

  const rawSort = (params.get('sort') ?? '').trim().toLowerCase();
  let sort: RepoIssuesSort = 'reactions';
  if (rawSort) {
    if (rawSort === 'reactions' || rawSort === 'created' || rawSort === 'updated') sort = rawSort;
    else return { query: null, error: "sort must be 'reactions', 'created' or 'updated'." };
  }

  const limit = parseLimitParam(
    params.get('limit'),
    DEFAULT_GENERIC_ISSUE_LIMIT,
    MAX_GENERIC_ISSUE_LIMIT,
  );
  if (limit.error || limit.value == null) return { query: null, error: limit.error };

  return { query: { labels: labels.value, state, sort, limit: limit.value } };
}

// ---------------------------------------------------------------------------
// CORS / JSON responses / headers
// ---------------------------------------------------------------------------

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

export const CORS_ALLOW_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
export const CORS_ALLOW_HEADERS =
  'Content-Type, Accept, Authorization, X-Admin-Token, X-Ballot-Token';
export const CORS_MAX_AGE_SECONDS = '86400';

export interface RequestWithHeaders {
  headers: { get(name: string): string | null };
}

/**
 * Resolves the Access-Control-Allow-Origin value. "*" (or unset) allows any
 * origin; otherwise ALLOWED_ORIGIN may be a comma-separated allowlist and the
 * request Origin is echoed only when it matches (comparison is case-insensitive).
 */
export function resolveCorsOrigin(
  request: RequestWithHeaders,
  allowedOriginConfig?: string | null,
): string | null {
  const raw = typeof allowedOriginConfig === 'string' ? allowedOriginConfig.trim() : '';
  if (!raw || raw === '*') return '*';
  const allowed = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (allowed.length === 0 || allowed.includes('*')) return '*';
  const origin = request.headers.get('Origin');
  if (!origin) return null;
  const normalized = origin.trim().toLowerCase();
  const match = allowed.find((item) => item.toLowerCase() === normalized);
  return match ?? null;
}

export function corsHeaders(corsOrigin: string | null): Record<string, string> {
  if (!corsOrigin) return {};
  const headers: Record<string, string> = {
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Methods': CORS_ALLOW_METHODS,
    'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
    'Access-Control-Max-Age': CORS_MAX_AGE_SECONDS,
  };
  if (corsOrigin !== '*') headers.Vary = 'Origin';
  return headers;
}

export interface JsonResponseOptions {
  status?: number;
  corsOrigin?: string | null;
  cacheControl?: string;
  extraHeaders?: Record<string, string>;
}

export function jsonResponse(body: unknown, options: JsonResponseOptions = {}): Response {
  const headers = new Headers();
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', options.cacheControl ?? 'no-store');
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
  for (const [key, value] of Object.entries(corsHeaders(options.corsOrigin ?? null))) {
    headers.set(key, value);
  }
  if (options.extraHeaders) {
    for (const [key, value] of Object.entries(options.extraHeaders)) headers.set(key, value);
  }
  let payload: string;
  try {
    payload = JSON.stringify(body);
  } catch {
    payload = JSON.stringify({
      ok: false,
      error: 'serialization_error',
      message: 'Response could not be serialized.',
    });
  }
  return new Response(payload, { status: options.status ?? 200, headers });
}

export function preflightResponse(corsOrigin: string | null): Response {
  const headers = new Headers();
  headers.set('Cache-Control', 'no-store');
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
  for (const [key, value] of Object.entries(corsHeaders(corsOrigin))) headers.set(key, value);
  return new Response(null, { status: 204, headers });
}

// ---------------------------------------------------------------------------
// Submission packet extraction
// ---------------------------------------------------------------------------

export interface SubmissionPacketLike {
  format: typeof SUBMISSION_FORMAT;
  formatVersion: 1 | 2;
  submissionId?: string;
  submittedAt?: string;
  content?: Record<string, unknown>;
  clientChecks?: Record<string, unknown>;
  [key: string]: unknown;
}

export type PacketExtractionResult =
  | { ok: true; packet: SubmissionPacketLike }
  | { ok: false; error: string };

type CandidateResult =
  | { kind: 'packet'; packet: SubmissionPacketLike }
  | { kind: 'wrong_format' }
  | { kind: 'unsupported_version' }
  | { kind: 'malformed'; hasMarker: boolean }
  | { kind: 'none' };

interface ExtractFlags {
  wrongFormat: boolean;
  unsupportedVersion: boolean;
  malformedMarker: boolean;
}

const MAX_BODY_CHARS = 1_000_000;

function tryParsePacketCandidate(candidate: string): CandidateResult {
  let text = candidate.trim();
  if (!text) return { kind: 'none' };
  const fenceMatch =
    /^```[ \t]*(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/.exec(text) ??
    /^~~~[ \t]*(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)\r?\n?~~~$/.exec(text);
  if (fenceMatch) text = fenceMatch[1].trim();
  if (!text) return { kind: 'none' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'malformed', hasMarker: text.includes(SUBMISSION_FORMAT) };
  }
  if (!isRecord(parsed)) return { kind: 'none' };
  if (parsed.format !== SUBMISSION_FORMAT) {
    if ('format' in parsed || 'submissionId' in parsed) return { kind: 'wrong_format' };
    return { kind: 'none' };
  }
  if (parsed.formatVersion !== 1 && parsed.formatVersion !== 2) {
    return { kind: 'unsupported_version' };
  }
  return { kind: 'packet', packet: parsed as SubmissionPacketLike };
}

function findFencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  const fenceRe = /(```|~~~)[ \t]*(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)\1/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(text)) !== null) {
    blocks.push(match[2]);
    if (match[0].length === 0) fenceRe.lastIndex += 1;
  }
  return blocks;
}

function looksLikeJsonObjectStart(text: string, start: number): boolean {
  let j = start + 1;
  while (j < text.length) {
    const ch = text[j];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      j += 1;
      continue;
    }
    return ch === '"' || ch === '}';
  }
  return false;
}

function findJsonObjectEnd(text: string, start: number, maxSpan: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  const limit = Math.min(text.length, start + maxSpan);
  for (let i = start; i < limit; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function absorbFlag(flags: ExtractFlags, result: CandidateResult): void {
  if (result.kind === 'wrong_format') flags.wrongFormat = true;
  else if (result.kind === 'unsupported_version') flags.unsupportedVersion = true;
  else if (result.kind === 'malformed' && result.hasMarker) flags.malformedMarker = true;
}

function scanEmbeddedPacket(raw: string, flags: ExtractFlags): PacketExtractionResult | null {
  const maxAttempts = 2048;
  const maxSpan = 262_144;
  const maxScannedChars = 4_000_000;
  let attempts = 0;
  let scannedChars = 0;
  for (let i = 0; i < raw.length && attempts < maxAttempts && scannedChars < maxScannedChars; i += 1) {
    if (raw.charCodeAt(i) !== 0x7b) continue; // '{'
    if (!looksLikeJsonObjectStart(raw, i)) continue;
    attempts += 1;
    scannedChars += Math.min(raw.length - i, maxSpan);
    const end = findJsonObjectEnd(raw, i, maxSpan);
    if (end < 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.slice(i, end + 1));
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (parsed.format === SUBMISSION_FORMAT) {
      if (parsed.formatVersion === 1 || parsed.formatVersion === 2) {
        return { ok: true, packet: parsed as SubmissionPacketLike };
      }
      flags.unsupportedVersion = true;
      i = end;
      continue;
    }
    if ('format' in parsed || 'submissionId' in parsed) flags.wrongFormat = true;
    i = end;
  }
  return null;
}

/**
 * Extracts a Siralim Atlas submission packet from an issue body (or raw packet
 * text). Accepts raw JSON, fenced ```json / ~~~json blocks, <submission_packet>
 * tags, a "### Submission packet" issue-form section, or JSON embedded in
 * surrounding markdown. Format versions 1 and 2 are supported. Never throws;
 * malformed or truncated packets return an error message suitable for display.
 */
export function extractPacket(input: unknown): PacketExtractionResult {
  try {
    if (typeof input !== 'string') {
      return { ok: false, error: 'No submission packet found: issue body is empty.' };
    }
    const raw = input.trim();
    if (!raw) {
      return { ok: false, error: 'No submission packet found: issue body is empty.' };
    }
    if (raw.length > MAX_BODY_CHARS) {
      return { ok: false, error: 'Issue body is too large to contain a single submission packet.' };
    }

    const flags: ExtractFlags = {
      wrongFormat: false,
      unsupportedVersion: false,
      malformedMarker: false,
    };
    const check = (candidate: string): CandidateResult => {
      const result = tryParsePacketCandidate(candidate);
      absorbFlag(flags, result);
      return result;
    };

    // 1. Whole input (optionally fenced) is the packet.
    const whole = check(raw);
    if (whole.kind === 'packet') return { ok: true, packet: whole.packet };

    // 2. <submission_packet>...</submission_packet> XML block.
    const tagRe = /<submission_packet\b[^>]*>([\s\S]*?)<\/submission_packet>/gi;
    for (const match of raw.matchAll(tagRe)) {
      const inner = (match[1] ?? '').trim();
      if (!inner) continue;
      const direct = check(inner);
      if (direct.kind === 'packet') return { ok: true, packet: direct.packet };
      for (const block of findFencedBlocks(inner)) {
        const fenced = check(block);
        if (fenced.kind === 'packet') return { ok: true, packet: fenced.packet };
      }
    }

    // 3. Fenced code blocks (```json ... ``` or ~~~json ... ~~~).
    for (const block of findFencedBlocks(raw)) {
      const result = check(block);
      if (result.kind === 'packet') return { ok: true, packet: result.packet };
    }

    // 4. GitHub issue-form section: heading containing "submission packet".
    const headings: Array<{ start: number; end: number; text: string }> = [];
    const headingRe = /^[ \t]*#{1,6}[ \t]+.*$/gm;
    for (const match of raw.matchAll(headingRe)) {
      const start = match.index ?? 0;
      headings.push({ start, end: start + match[0].length, text: match[0] });
    }
    for (let i = 0; i < headings.length; i += 1) {
      const heading = headings[i];
      if (!heading.text.toLowerCase().includes('submission packet')) continue;
      const start = heading.end;
      const end = i + 1 < headings.length ? headings[i + 1].start : raw.length;
      const section = raw.slice(start, end).trim();
      if (!section) continue;
      const direct = check(section);
      if (direct.kind === 'packet') return { ok: true, packet: direct.packet };
      for (const block of findFencedBlocks(section)) {
        const fenced = check(block);
        if (fenced.kind === 'packet') return { ok: true, packet: fenced.packet };
      }
    }

    // 5. Fallback: scan for an embedded JSON object with the expected format marker.
    const embedded = scanEmbeddedPacket(raw, flags);
    if (embedded) return embedded;

    if (flags.unsupportedVersion) {
      return {
        ok: false,
        error: 'Unsupported submission packet formatVersion (expected 1 or 2).',
      };
    }
    if (flags.wrongFormat) {
      return {
        ok: false,
        error: "Found JSON in the issue body, but it is not a 'siralim-atlas-submission' packet.",
      };
    }
    if (flags.malformedMarker || raw.includes(SUBMISSION_FORMAT)) {
      return { ok: false, error: 'Submission packet JSON is malformed or truncated.' };
    }
    return {
      ok: false,
      error:
        'No submission packet JSON found. Expected "format": "siralim-atlas-submission" inside the \'Submission packet\' field, a fenced code block, or <submission_packet> tags.',
    };
  } catch {
    return { ok: false, error: 'Submission packet could not be extracted.' };
  }
}

// ---------------------------------------------------------------------------
// Pending preview summary (safe, bounded metadata only)
// ---------------------------------------------------------------------------

export const PREVIEW_LIMITS = {
  title: 120,
  credit: 80,
  submissionId: 80,
  id: 120,
  specName: 80,
  stage: 32,
  summary: 280,
  strategy: 700,
  commentary: 240,
  tag: 40,
  tags: 8,
  contentWarnings: 10,
  contentWarning: 200,
} as const;

export interface PartyPreviewSlot {
  creatureId: string | null;
  fusionId: string | null;
}

export interface CommentaryPreview {
  turnOrder?: string;
  macros?: string;
  statPriorities?: string;
  matchups?: string;
  weakness?: string;
  whenToUse?: string;
  gate?: string;
  mandatory?: string;
  anointNotes?: string;
  relicNotes?: string;
  changelog?: string;
  contentWarnings?: string[];
}

export interface PendingPreview {
  formatVersion: number | null;
  submissionId: string | null;
  title: string;
  name: string;
  credit: string;
  author: string;
  stage: string | null;
  specializationId: string | null;
  specName: string | null;
  rd: number | null;
  testedRd: number | null;
  tags: string[];
  experimental: boolean;
  summary: string;
  description: string;
  strategy: string;
  commentary: CommentaryPreview;
  partyCount: number;
  party: PartyPreviewSlot[];
}

const COMMENTARY_PREVIEW_KEYS = [
  'turnOrder',
  'macros',
  'statPriorities',
  'matchups',
  'weakness',
  'whenToUse',
  'gate',
  'mandatory',
  'anointNotes',
  'relicNotes',
  'changelog',
] as const;

/** Cleans control characters/newlines and bounds text to `max` UTF-16 code units. */
export function boundText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= max) return cleaned;
  if (max <= 1) return cleaned.slice(0, Math.max(0, max));
  let slice = cleaned.slice(0, max - 1);
  if (/[\uD800-\uDBFF]$/.test(slice)) slice = slice.slice(0, -1);
  return `${slice.trimEnd()}…`;
}

function cleanId(value: unknown, max: number = PREVIEW_LIMITS.id): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, max);
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function firstStringArray(...values: unknown[]): unknown[] {
  for (const value of values) {
    if (Array.isArray(value)) return value;
  }
  return [];
}

function normalizePreviewRd(...values: unknown[]): number | null {
  for (const value of values) {
    if (value == null) continue;
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1_000_000) {
      return value;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (/^\d{1,7}$/.test(trimmed)) {
        const n = Number(trimmed);
        if (n <= 1_000_000) return n;
      }
    }
  }
  return null;
}

/**
 * Builds a bounded, safe preview from a parsed submission packet. Only public
 * metadata is copied; build notes, slot notes, gear, the raw packet and huge
 * commentary blobs are never exposed. Handles format v1/v2 and older/alternate
 * shapes defensively (content.build, packet.build, packet.title/credit, meta,
 * submission).
 */
export function buildPendingPreview(packet: unknown): PendingPreview | null {
  if (!isRecord(packet)) return null;

  const content = isRecord(packet.content) ? packet.content : {};
  const meta = isRecord(packet.meta) ? packet.meta : {};
  const submission = isRecord(packet.submission) ? packet.submission : {};
  const build = isRecord(content.build)
    ? content.build
    : isRecord(packet.build)
      ? packet.build
      : isRecord(meta.build)
        ? meta.build
        : isRecord(submission.build)
          ? submission.build
          : null;

  const titleRaw = firstString(
    content.title,
    meta.title,
    submission.title,
    packet.title,
    build?.name,
    build?.title,
    content.name,
  );
  const nameRaw = firstString(
    content.name,
    build?.name,
    build?.title,
    content.title,
    meta.name,
    submission.name,
    packet.name,
  );
  const title = boundText(titleRaw || nameRaw, PREVIEW_LIMITS.title);
  const name = boundText(nameRaw || title, PREVIEW_LIMITS.title);

  const creditRaw = firstString(
    content.credit,
    meta.credit,
    submission.credit,
    packet.credit,
    content.author,
    meta.author,
    submission.author,
    packet.author,
  );
  const credit = boundText(creditRaw, PREVIEW_LIMITS.credit);

  const submissionId =
    cleanId(
      firstString(
        packet.submissionId,
        content.submissionId,
        meta.submissionId,
        submission.submissionId,
        submission.id,
      ),
      PREVIEW_LIMITS.submissionId,
    ) ?? null;

  const specializationId =
    cleanId(
      firstString(
        build?.specializationId,
        content.specializationId,
        meta.specializationId,
        submission.specializationId,
        packet.specializationId,
      ),
      PREVIEW_LIMITS.id,
    ) ?? null;

  const specNameRaw = firstString(
    build?.specName,
    content.specName,
    meta.specName,
    submission.specName,
    packet.specName,
    build?.spec,
    content.spec,
  );
  const specName = boundText(specNameRaw, PREVIEW_LIMITS.specName) || null;

  const stageRaw = firstString(
    content.stage,
    meta.stage,
    submission.stage,
    packet.stage,
    build?.stage,
  );
  const stage = boundText(stageRaw, PREVIEW_LIMITS.stage) || null;

  const rd = normalizePreviewRd(
    content.rd,
    content.testedRd,
    meta.rd,
    meta.testedRd,
    submission.rd,
    packet.rd,
    build?.rd,
    build?.testedRd,
  );

  const tags: string[] = [];
  const seenTags = new Set<string>();
  for (const item of firstStringArray(content.tags, meta.tags, submission.tags, packet.tags)) {
    if (typeof item !== 'string') continue;
    const tag = boundText(item, PREVIEW_LIMITS.tag);
    if (!tag || seenTags.has(tag)) continue;
    seenTags.add(tag);
    tags.push(tag);
    if (tags.length >= PREVIEW_LIMITS.tags) break;
  }

  const experimental =
    content.experimental === true ||
    meta.experimental === true ||
    submission.experimental === true ||
    packet.experimental === true;

  const summaryRaw = firstString(
    content.summary,
    content.description,
    meta.summary,
    meta.description,
    submission.summary,
    submission.description,
    packet.summary,
    packet.description,
  );
  const summary = boundText(summaryRaw, PREVIEW_LIMITS.summary);

  const strategyRaw = firstString(
    content.strategy,
    content.setup,
    meta.strategy,
    submission.strategy,
    packet.strategy,
  );
  const strategy = boundText(strategyRaw, PREVIEW_LIMITS.strategy);

  const commentary: CommentaryPreview = {};
  for (const key of COMMENTARY_PREVIEW_KEYS) {
    const text = boundText(
      firstString(content[key], meta[key], submission[key], packet[key]),
      PREVIEW_LIMITS.commentary,
    );
    if (text) commentary[key] = text;
  }
  const warnings: string[] = [];
  for (const item of firstStringArray(
    content.contentWarnings,
    meta.contentWarnings,
    submission.contentWarnings,
    packet.contentWarnings,
  )) {
    if (typeof item !== 'string') continue;
    const warning = boundText(item, PREVIEW_LIMITS.contentWarning);
    if (!warning) continue;
    warnings.push(warning);
    if (warnings.length >= PREVIEW_LIMITS.contentWarnings) break;
  }
  if (warnings.length > 0) commentary.contentWarnings = warnings;

  const partyRaw = build && Array.isArray(build.party)
    ? build.party
    : Array.isArray(content.party)
      ? content.party
      : Array.isArray(packet.party)
        ? packet.party
        : [];
  const party: PartyPreviewSlot[] = [];
  for (let i = 0; i < 6; i += 1) {
    const slot = partyRaw[i];
    if (isRecord(slot)) {
      party.push({
        creatureId: cleanId(slot.creatureId, PREVIEW_LIMITS.id),
        fusionId: cleanId(slot.fusionId, PREVIEW_LIMITS.id),
      });
    } else if (typeof slot === 'string') {
      party.push({ creatureId: cleanId(slot, PREVIEW_LIMITS.id), fusionId: null });
    } else {
      party.push({ creatureId: null, fusionId: null });
    }
  }
  const partyCount = party.filter((slot) => slot.creatureId !== null).length;

  const formatVersion =
    packet.formatVersion === 1 ? 1 : packet.formatVersion === 2 ? 2 : null;

  return {
    formatVersion,
    submissionId,
    title,
    name,
    credit,
    author: credit,
    stage,
    specializationId,
    specName,
    rd,
    testedRd: rd,
    tags,
    experimental,
    summary,
    description: summary,
    strategy,
    commentary,
    partyCount,
    party,
  };
}

export interface PendingPacketParseResult {
  preview: PendingPreview | null;
  parseError?: string;
}

/** Extracts a packet from an issue body and summarizes it for pending rows. */
export function parsePendingPacket(body: unknown): PendingPacketParseResult {
  const extracted = extractPacket(body);
  if (!extracted.ok) return { preview: null, parseError: extracted.error };
  const preview = buildPendingPreview(extracted.packet);
  if (!preview) {
    return { preview: null, parseError: 'Submission packet could not be summarized.' };
  }
  return { preview };
}

// ---------------------------------------------------------------------------
// Freshness / timestamp / URL helpers
// ---------------------------------------------------------------------------

/** True when `capturedAt` parses and is no more than `ttlSeconds` old. */
export function isFreshTimestamp(capturedAt: unknown, nowMs: number, ttlSeconds: number): boolean {
  if (typeof capturedAt !== 'string' || !capturedAt.trim()) return false;
  const ms = Date.parse(capturedAt);
  if (!Number.isFinite(ms) || !Number.isFinite(nowMs)) return false;
  return nowMs - ms <= Math.max(0, ttlSeconds) * 1000;
}

export function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value.trim());
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function isoOrEmpty(value: unknown): string {
  return normalizeIsoTimestamp(value) ?? '';
}

/** Normalizes a configured site base URL to a trailing-slash http(s) URL. */
export function normalizeSiteUrl(raw: unknown, fallback: string): string {
  const text = typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return fallback;
    url.hash = '';
    url.search = '';
    let href = url.toString();
    if (!href.endsWith('/')) href += '/';
    return href;
  } catch {
    return fallback;
  }
}

/** UTC calendar day (`YYYY-MM-DD`) for a timestamp; empty string if invalid. */
export function utcDayFrom(value: string | number | Date): string {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Consolidated votes cache document
// ---------------------------------------------------------------------------

export interface StoredVoteRecord extends VoteCounts {
  capturedAt: string;
}

export interface VotesCacheDocument {
  version: 1;
  repo: string;
  updatedAt: string;
  entries: Record<string, StoredVoteRecord>;
}

export function emptyVotesDocument(repo = ''): VotesCacheDocument {
  return { version: 1, repo, updatedAt: '', entries: {} };
}

/** Validates and canonicalizes one stored vote record (counts + capturedAt). */
export function parseStoredVoteRecord(value: unknown): StoredVoteRecord | null {
  if (!isRecord(value)) return null;
  if (!hasReactionCountFields(value)) return null;
  const capturedAt = normalizeIsoTimestamp(value.capturedAt);
  if (!capturedAt) return null;
  const counts = normalizeReactionCounts(value);
  return { ...counts, capturedAt };
}

export function storedVoteRecordFromCounts(counts: VoteCounts, capturedAt: string): StoredVoteRecord {
  const normalized = normalizeReactionCounts(counts);
  const iso = normalizeIsoTimestamp(capturedAt);
  return { ...normalized, capturedAt: iso ?? capturedAt };
}

/**
 * Parses the single consolidated `v1:atlas:votes` KV document. Returns null
 * for malformed payloads or a different repository (cache invalidated rather
 * than mixing counts across repos). Individual corrupt entries are skipped.
 */
export function parseVotesCacheDocument(
  raw: string | null | undefined,
  expectedRepo?: string,
): VotesCacheDocument | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;
  if (typeof parsed.repo !== 'string' || !parsed.repo) return null;
  if (expectedRepo !== undefined && parsed.repo !== expectedRepo) return null;
  if (!isRecord(parsed.entries)) return null;
  const entries: Record<string, StoredVoteRecord> = {};
  for (const [key, value] of Object.entries(parsed.entries)) {
    const issueNumber = parseIssueNumber(key);
    if (!issueNumber) continue;
    const stored = parseStoredVoteRecord(value);
    if (!stored) continue;
    entries[String(issueNumber)] = stored;
  }
  return {
    version: 1,
    repo: parsed.repo,
    updatedAt: normalizeIsoTimestamp(parsed.updatedAt) ?? '',
    entries,
  };
}

// ---------------------------------------------------------------------------
// Site hit counter document + request validation
// ---------------------------------------------------------------------------

export interface SiteHitsDocument {
  version: 1;
  day: string;
  today: number;
  total: number;
  updatedAt: string;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function parseSiteHitsDocument(raw: string | null | undefined): SiteHitsDocument | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;
  if (typeof parsed.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.day)) return null;
  if (!isNonNegativeSafeInt(parsed.today) || !isNonNegativeSafeInt(parsed.total)) return null;
  const updatedAt = normalizeIsoTimestamp(parsed.updatedAt);
  if (!updatedAt) return null;
  return { version: 1, day: parsed.day, today: parsed.today, total: parsed.total, updatedAt };
}

export interface HitBodyValidationError {
  ok: false;
  status: number;
  error: string;
  message: string;
}

/**
 * Validates POST /v1/site/hit bodies without storing or returning anything
 * from them. Empty body and `{}` are accepted; `path` (if present) must be a
 * simple absolute path. Bodies are limited to 1024 UTF-8 bytes.
 */
export function validateHitRequestBody(rawText: string): { ok: true } | HitBodyValidationError {
  const bytes = new TextEncoder().encode(rawText).length;
  if (bytes > HIT_BODY_MAX_BYTES) {
    return {
      ok: false,
      status: 413,
      error: 'payload_too_large',
      message: 'Request body must be 1 KB or smaller.',
    };
  }
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, status: 400, error: 'invalid_body', message: 'Request body must be valid JSON.' };
  }
  if (!isRecord(parsed)) {
    return { ok: false, status: 400, error: 'invalid_body', message: 'Request body must be a JSON object.' };
  }
  if ('path' in parsed) {
    const path = parsed.path;
    if (
      typeof path !== 'string' ||
      path.length < 1 ||
      path.length > HIT_PATH_MAX_CHARS ||
      !path.startsWith('/') ||
      /[\u0000-\u001F\u007F]/.test(path)
    ) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_path',
        message: 'path must be a simple string starting with "/" (max 256 characters).',
      };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Releases
// ---------------------------------------------------------------------------

export interface ReleaseSummary {
  tag: string;
  name: string;
  url: string;
  publishedAt: string | null;
}

export interface RepoRelease extends ReleaseSummary {
  id: number | null;
  prerelease: boolean;
  draft: boolean;
  bodyExcerpt: string;
}

export interface ReleasesCacheDocument {
  version: 1;
  repo: string;
  capturedAt: string;
  latest: ReleaseSummary | null;
  releases: RepoRelease[];
}

function releaseWebUrl(rawUrl: unknown, owner: string, repo: string, tag: string): string {
  if (typeof rawUrl === 'string' && rawUrl.trim()) {
    try {
      const url = new URL(rawUrl.trim());
      if (url.protocol === 'https:' && (url.hostname === 'github.com' || url.hostname === 'www.github.com')) {
        return url.toString();
      }
    } catch {
      // Fall through to a constructed public GitHub URL.
    }
  }
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tag/${encodeURIComponent(tag)}`;
}

/** Normalizes a GitHub release object into a bounded public release record. */
export function normalizeRelease(raw: unknown, owner: string, repo: string): RepoRelease | null {
  if (!isRecord(raw)) return null;
  const rawTag = typeof raw.tag_name === 'string' ? raw.tag_name.trim() : '';
  const tag = boundText(rawTag, 120);
  if (!tag) return null;
  const rawName = typeof raw.name === 'string' && raw.name.trim() ? raw.name : tag;
  const name = boundText(rawName, 200) || tag;
  const url = releaseWebUrl(raw.html_url, owner, repo, tag);
  const publishedAt = normalizeIsoTimestamp(raw.published_at) ?? normalizeIsoTimestamp(raw.created_at);
  const id = typeof raw.id === 'number' && Number.isSafeInteger(raw.id) ? raw.id : null;
  const prerelease = raw.prerelease === true;
  const draft = raw.draft === true;
  const bodyExcerpt = boundText(raw.body, RELEASE_BODY_EXCERPT_MAX);
  return { id, tag, name, url, publishedAt, prerelease, draft, bodyExcerpt };
}

export function releaseSummary(release: ReleaseSummary): ReleaseSummary {
  return {
    tag: release.tag,
    name: release.name,
    url: release.url,
    publishedAt: release.publishedAt,
  };
}

/** First non-draft, non-prerelease release (GitHub list order), or null. */
export function pickLatestRelease(releases: readonly RepoRelease[]): ReleaseSummary | null {
  const match = releases.find((release) => !release.draft && !release.prerelease);
  return match ? releaseSummary(match) : null;
}

function isHttpsGithubUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && (url.hostname === 'github.com' || url.hostname === 'www.github.com');
  } catch {
    return false;
  }
}

export function parseReleaseSummary(value: unknown): ReleaseSummary | null {
  if (!isRecord(value)) return null;
  if (typeof value.tag !== 'string' || typeof value.name !== 'string' || typeof value.url !== 'string') {
    return null;
  }
  if (!isHttpsGithubUrl(value.url)) return null;
  const tag = boundText(value.tag, 120);
  const name = boundText(value.name, 200) || tag;
  if (!tag) return null;
  let publishedAt: string | null = null;
  if (value.publishedAt !== null && value.publishedAt !== undefined) {
    publishedAt = normalizeIsoTimestamp(value.publishedAt);
    if (!publishedAt) return null;
  }
  return { tag, name, url: value.url, publishedAt };
}

export function parseRepoRelease(value: unknown): RepoRelease | null {
  const summary = parseReleaseSummary(value);
  if (!summary || !isRecord(value)) return null;
  let id: number | null;
  if (value.id === null) id = null;
  else if (typeof value.id === 'number' && Number.isSafeInteger(value.id)) id = value.id;
  else return null;
  if (typeof value.prerelease !== 'boolean' || typeof value.draft !== 'boolean') return null;
  if (typeof value.bodyExcerpt !== 'string' || value.bodyExcerpt.length > RELEASE_BODY_EXCERPT_MAX) return null;
  return {
    id,
    tag: summary.tag,
    name: summary.name,
    url: summary.url,
    publishedAt: summary.publishedAt,
    prerelease: value.prerelease,
    draft: value.draft,
    bodyExcerpt: boundText(value.bodyExcerpt, RELEASE_BODY_EXCERPT_MAX),
  };
}

export function parseReleasesCacheDocument(
  raw: string | null | undefined,
  expectedRepo: string,
): ReleasesCacheDocument | null {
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
  if (!Array.isArray(parsed.releases) || parsed.releases.length > MAX_RELEASES_FETCH) return null;
  const releases: RepoRelease[] = [];
  for (const item of parsed.releases) {
    const release = parseRepoRelease(item);
    if (!release) return null;
    releases.push(release);
  }
  let latest: ReleaseSummary | null = null;
  if (parsed.latest !== null) {
    latest = parseReleaseSummary(parsed.latest);
    if (!latest) return null;
  }
  return { version: 1, repo: expectedRepo, capturedAt, latest, releases };
}

// ---------------------------------------------------------------------------
// Generic repository issues
// ---------------------------------------------------------------------------

export type RepoIssueState = 'open' | 'closed';

export interface RepoIssueBase {
  number: number;
  title: string;
  url: string;
  htmlUrl: string;
  author: string;
  createdAt: string;
  updatedAt: string;
  state: RepoIssueState;
  labels: string[];
  comments: number;
}

export interface RepoIssue extends RepoIssueBase {
  reactions: VoteCounts;
  net: number;
}

export interface RepoIssueDetail extends RepoIssue {
  bodyExcerpt: string;
}

export interface RepoIssuesCacheDocument {
  version: 1;
  repo: string;
  capturedAt: string;
  query: RepoIssuesQuery;
  issues: RepoIssue[];
}

export interface RepoIssueCacheDocument {
  version: 1;
  repo: string;
  capturedAt: string;
  issue: RepoIssueDetail;
}

export function normalizeLabelNames(value: unknown, maxLabels = 20): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const raw =
      typeof item === 'string'
        ? item
        : isRecord(item) && typeof item.name === 'string'
          ? item.name
          : '';
    const name = boundText(raw, 60);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= maxLabels) break;
  }
  return out;
}

/** Normalizes public GitHub issue metadata (not reactions); excludes pull requests. */
export function normalizeRepoIssueBase(
  raw: unknown,
  owner: string,
  repo: string,
): RepoIssueBase | null {
  if (!isRecord(raw)) return null;
  if (raw.pull_request != null) return null;
  if (typeof raw.html_url === 'string' && /\/pull\/\d+(?:[/?#]|$)/i.test(raw.html_url)) return null;
  const number = parseIssueNumber(raw.number);
  if (!number) return null;
  const title = boundText(raw.title, 256);
  const user = isRecord(raw.user) ? raw.user : null;
  const author = boundText(user?.login, 80) || 'unknown';
  const createdAt = isoOrEmpty(raw.created_at);
  const updatedAt = isoOrEmpty(raw.updated_at) || createdAt;
  const state: RepoIssueState = raw.state === 'closed' ? 'closed' : 'open';
  const labels = normalizeLabelNames(raw.labels);
  const comments =
    typeof raw.comments === 'number' && Number.isFinite(raw.comments) && raw.comments >= 0
      ? Math.min(Math.floor(raw.comments), Number.MAX_SAFE_INTEGER)
      : 0;
  const url = issueHtmlUrl(owner, repo, number);
  return { number, title, url, htmlUrl: url, author, createdAt, updatedAt, state, labels, comments };
}

export function buildRepoIssue(base: RepoIssueBase, counts: VoteCounts): RepoIssue {
  const reactions = normalizeReactionCounts(counts);
  return {
    number: base.number,
    title: base.title,
    url: base.url,
    htmlUrl: base.htmlUrl,
    author: base.author,
    createdAt: base.createdAt,
    updatedAt: base.updatedAt,
    state: base.state,
    labels: [...base.labels],
    comments: base.comments,
    reactions,
    net: reactions.net,
  };
}

export function buildRepoIssueDetail(
  base: RepoIssueBase,
  counts: VoteCounts,
  body: unknown,
): RepoIssueDetail {
  return {
    ...buildRepoIssue(base, counts),
    bodyExcerpt: boundText(body, ISSUE_BODY_EXCERPT_MAX),
  };
}

function compareIsoDesc(a: string, b: string): number {
  const am = Date.parse(a);
  const bm = Date.parse(b);
  const av = Number.isNaN(am) ? 0 : am;
  const bv = Number.isNaN(bm) ? 0 : bm;
  return bv - av;
}

/** Sorts metadata before reaction fetches (reactions mode uses updated desc as fetch order). */
export function sortRepoIssueBases<T extends { createdAt: string; updatedAt: string; number: number }>(
  items: readonly T[],
  sort: RepoIssuesSort,
): T[] {
  const copy = [...items];
  copy.sort((a, b) => {
    if (sort === 'created') {
      return compareIsoDesc(a.createdAt, b.createdAt) || b.number - a.number;
    }
    return compareIsoDesc(a.updatedAt, b.updatedAt) || b.number - a.number;
  });
  return copy;
}

/**
 * Deterministic issue sorting:
 * - reactions: net desc, up desc, total desc, updatedAt desc, number desc
 * - created: createdAt desc, number desc
 * - updated: updatedAt desc, number desc
 */
export function sortRepoIssues(issues: readonly RepoIssue[], sort: RepoIssuesSort): RepoIssue[] {
  const copy = [...issues];
  copy.sort((a, b) => {
    if (sort === 'reactions') {
      return (
        b.reactions.net - a.reactions.net ||
        b.reactions.up - a.reactions.up ||
        b.reactions.total - a.reactions.total ||
        compareIsoDesc(a.updatedAt, b.updatedAt) ||
        b.number - a.number
      );
    }
    if (sort === 'created') {
      return compareIsoDesc(a.createdAt, b.createdAt) || b.number - a.number;
    }
    return compareIsoDesc(a.updatedAt, b.updatedAt) || b.number - a.number;
  });
  return copy;
}

const CACHED_ISSUE_URL_PATTERN = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+$/;

/** Validates a cached normalized issue object (rejects corrupt cache payloads). */
export function parseRepoIssue(value: unknown): RepoIssue | null {
  if (!isRecord(value)) return null;
  const number = parseIssueNumber(value.number);
  if (!number) return null;
  if (
    typeof value.title !== 'string' ||
    typeof value.url !== 'string' ||
    typeof value.htmlUrl !== 'string' ||
    typeof value.author !== 'string' ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string'
  ) {
    return null;
  }
  if (!CACHED_ISSUE_URL_PATTERN.test(value.url) || !CACHED_ISSUE_URL_PATTERN.test(value.htmlUrl)) {
    return null;
  }
  if (!isRecord(value.reactions) || !hasReactionCountFields(value.reactions)) return null;
  const reactions = normalizeReactionCounts(value.reactions);
  if (value.net !== reactions.net) return null;
  const comments = isNonNegativeSafeInt(value.comments) ? value.comments : 0;
  return {
    number,
    title: boundText(value.title, 256),
    url: value.url,
    htmlUrl: value.htmlUrl,
    author: boundText(value.author, 80) || 'unknown',
    createdAt: isoOrEmpty(value.createdAt),
    updatedAt: isoOrEmpty(value.updatedAt) || isoOrEmpty(value.createdAt),
    state: value.state === 'closed' ? 'closed' : 'open',
    labels: normalizeLabelNames(value.labels),
    comments,
    reactions,
    net: reactions.net,
  };
}

export function parseRepoIssueDetail(value: unknown): RepoIssueDetail | null {
  const issue = parseRepoIssue(value);
  if (!issue || !isRecord(value)) return null;
  if (typeof value.bodyExcerpt !== 'string' || value.bodyExcerpt.length > ISSUE_BODY_EXCERPT_MAX) {
    return null;
  }
  return { ...issue, bodyExcerpt: boundText(value.bodyExcerpt, ISSUE_BODY_EXCERPT_MAX) };
}

function parseStoredQuery(value: unknown): RepoIssuesQuery | null {
  if (!isRecord(value)) return null;
  if (!Array.isArray(value.labels) || !value.labels.every((label) => typeof label === 'string')) {
    return null;
  }
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const rawLabel of value.labels) {
    const label = rawLabel.trim();
    if (!label || label.length > MAX_LABEL_LENGTH || !LABEL_PATTERN.test(label)) return null;
    const key = label.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      labels.push(label);
    }
  }
  if (labels.length > MAX_LABELS_PER_QUERY) return null;
  if (value.state !== 'open' && value.state !== 'closed' && value.state !== 'all') return null;
  if (value.sort !== 'reactions' && value.sort !== 'created' && value.sort !== 'updated') return null;
  if (
    typeof value.limit !== 'number' ||
    !Number.isSafeInteger(value.limit) ||
    value.limit < 1 ||
    value.limit > MAX_GENERIC_ISSUE_LIMIT
  ) {
    return null;
  }
  return { labels, state: value.state, sort: value.sort, limit: value.limit };
}

export function parseRepoIssuesCacheDocument(
  raw: string | null | undefined,
  expectedRepo: string,
  expectedQuery: RepoIssuesQuery,
): RepoIssuesCacheDocument | null {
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
  const query = parseStoredQuery(parsed.query);
  if (!query) return null;
  if (canonicalizeRepoIssuesQuery(query) !== canonicalizeRepoIssuesQuery(expectedQuery)) {
    return null;
  }
  if (!Array.isArray(parsed.issues) || parsed.issues.length > expectedQuery.limit) return null;
  const issues: RepoIssue[] = [];
  for (const item of parsed.issues) {
    const issue = parseRepoIssue(item);
    if (!issue) return null;
    issues.push(issue);
  }
  return { version: 1, repo: expectedRepo, capturedAt, query, issues };
}

export function parseRepoIssueCacheDocument(
  raw: string | null | undefined,
  expectedRepo: string,
  expectedIssueNumber: number,
): RepoIssueCacheDocument | null {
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
  const issue = parseRepoIssueDetail(parsed.issue);
  if (!issue || issue.number !== expectedIssueNumber) return null;
  return { version: 1, repo: expectedRepo, capturedAt, issue };
}

// ---------------------------------------------------------------------------
// Site summary / shared builds / top-voted build helpers
// ---------------------------------------------------------------------------

export interface SharedBuildCandidate {
  slug: string;
  name: string;
  specName: string | null;
  issueNumber: number;
}

export interface TopVotedBuild {
  slug: string;
  name: string;
  specName: string | null;
  net: number;
  up: number;
  down: number;
  total: number;
  url: string;
}

/**
 * Extracts build vote candidates (valid slug + issueNumber) from the Atlas
 * sharedBuilds shard. Returns null when the payload shape itself is invalid
 * (so callers can try the Pages fallback); an empty builds array returns [].
 */
export function parseSharedBuildCandidates(payload: unknown): SharedBuildCandidate[] | null {
  let rawBuilds: unknown[];
  if (Array.isArray(payload)) rawBuilds = payload;
  else if (isRecord(payload) && Array.isArray(payload.builds)) rawBuilds = payload.builds;
  else return null;

  const out: SharedBuildCandidate[] = [];
  for (const item of rawBuilds) {
    if (!isRecord(item)) continue;
    const issueNumber = parseIssueNumber(item.issueNumber);
    if (!issueNumber) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    let rawSlug = typeof item.slug === 'string' ? item.slug.trim() : '';
    if (!rawSlug && id) rawSlug = id.startsWith('shared:') ? id.slice('shared:'.length) : id;
    const slug = boundText(rawSlug, 120);
    if (!slug) continue;
    const rawName =
      typeof item.name === 'string' && item.name.trim()
        ? item.name
        : typeof item.buildName === 'string'
          ? item.buildName
          : slug;
    const name = boundText(rawName, 160) || slug;
    const rawSpec =
      typeof item.specName === 'string' && item.specName.trim()
        ? item.specName
        : isRecord(item.build) && typeof item.build.specName === 'string'
          ? item.build.specName
          : '';
    const specName = boundText(rawSpec, 80) || null;
    out.push({ slug, name, specName, issueNumber });
  }
  return out;
}

export function buildSharedUrl(atlasSiteUrl: string, slug: string): string {
  const base = atlasSiteUrl.endsWith('/') ? atlasSiteUrl : `${atlasSiteUrl}/`;
  return `${base}#/?shared=${encodeURIComponent(slug)}`;
}

function compareTopVotedBuilds(a: TopVotedBuild, b: TopVotedBuild): number {
  if (a.net !== b.net) return b.net - a.net;
  if (a.up !== b.up) return b.up - a.up;
  if (a.total !== b.total) return b.total - a.total;
  const an = a.name.toLowerCase();
  const bn = b.name.toLowerCase();
  if (an !== bn) return an < bn ? -1 : 1;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}

/**
 * Picks the highest-voted approved build: net desc, up desc, total desc, name
 * asc (case-insensitive, then case-sensitive), slug asc. Builds with zero
 * total votes (or missing counts) are omitted; returns null when none remain.
 */
export function selectTopVotedBuild(
  candidates: readonly SharedBuildCandidate[],
  countsForIssue: (issueNumber: number) => VoteCounts | null | undefined,
  atlasSiteUrl: string,
): TopVotedBuild | null {
  let best: TopVotedBuild | null = null;
  for (const candidate of candidates) {
    const rawCounts = countsForIssue(candidate.issueNumber);
    if (!rawCounts) continue;
    const counts = normalizeReactionCounts(rawCounts);
    if (counts.total <= 0) continue;
    const top: TopVotedBuild = {
      slug: candidate.slug,
      name: candidate.name,
      specName: candidate.specName,
      net: counts.net,
      up: counts.up,
      down: counts.down,
      total: counts.total,
      url: buildSharedUrl(atlasSiteUrl, candidate.slug),
    };
    if (!best || compareTopVotedBuilds(top, best) < 0) best = top;
  }
  return best;
}

export function parseTopVotedBuild(value: unknown): TopVotedBuild | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.slug !== 'string' ||
    typeof value.name !== 'string' ||
    typeof value.url !== 'string'
  ) {
    return null;
  }
  let specName: string | null;
  if (value.specName === null) specName = null;
  else if (typeof value.specName === 'string') specName = boundText(value.specName, 80) || null;
  else return null;
  if (
    !isNonNegativeSafeInt(value.up) ||
    !isNonNegativeSafeInt(value.down) ||
    !isNonNegativeSafeInt(value.total)
  ) {
    return null;
  }
  if (typeof value.net !== 'number' || !Number.isSafeInteger(value.net)) return null;
  if (value.net !== value.up - value.down) return null;
  if (value.total < value.up + value.down) return null;
  try {
    const url = new URL(value.url);
    if (url.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  const slug = boundText(value.slug, 120);
  const name = boundText(value.name, 160) || slug;
  if (!slug) return null;
  return {
    slug,
    name,
    specName,
    net: value.net,
    up: value.up,
    down: value.down,
    total: value.total,
    url: value.url,
  };
}
