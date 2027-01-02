/**
 * v5 owner-curated community videos backend.
 *
 * - Public catalog (`GET /v1/videos`) is owner-curated only: every row in the
 *   `videos` table is public, with no submission/status workflow. The list is
 *   KV-cached with a short TTL and invalidated (D1 cache version bump +
 *   best-effort KV delete) on every admin write.
 * - Signed-in accounts can flag a video (`POST /v1/videos/:id/flag`) with one
 *   flag per (video_id, account_id) via upsert. Flags are never exposed on
 *   public endpoints and there are no public flag counts.
 * - Admin CRUD (`/v1/admin/videos*`, `/v1/admin/video-flags/:flagId`) uses the
 *   existing ADMIN_TOKEN auth, D1-backed failed-auth rate limit and no-store
 *   response conventions. Creating a video parses YouTube URLs/IDs and
 *   auto-fills missing title/creator/creatorUrl via YouTube oEmbed (bounded
 *   timeout; failure is graceful).
 * - v5.2 owner-curated YouTube series/playlists (`video_series`) share the
 *   same public `/v1/videos` payload (additive `series` array + KV envelope
 *   v2) and admin auth/cache-invalidation conventions under
 *   `/v1/admin/video-series*`.
 */
import {
  consumeRateLimits,
  getClientIp,
  rateLimitedResponse,
  readJsonBody,
  verifyAdminRequest,
} from './atlas';
import {
  authFailureResponse,
  authenticateRequest,
} from './accounts';
import {
  KV_RETENTION_SECONDS,
  isFreshTimestamp,
  isRecord,
  jsonResponse,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type Env,
  type KVNamespaceLike,
} from './core';

// ---------------------------------------------------------------------------
// Constants + types
// ---------------------------------------------------------------------------

export const VIDEO_CATEGORIES = ['guides', 'builds', 'runs', 'news', 'community'] as const;
export type VideoCategory = (typeof VIDEO_CATEGORIES)[number];

export const VIDEO_FLAG_REASONS = ['outdated', 'wrong-metadata', 'broken-link', 'other'] as const;
export type VideoFlagReason = (typeof VIDEO_FLAG_REASONS)[number];

export const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const YOUTUBE_PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{12,80}$/;

export const VIDEO_LIST_KV_KEY = 'v1:videos:list';
export const VIDEO_CACHE_META_KEY = 'videos_list';
/** Cache envelope version; v2 adds the playlist/series array to the payload. */
export const VIDEO_CACHE_ENVELOPE_VERSION = 2;
/** Short public-list cache TTL (5 minutes); admin writes invalidate immediately. */
export const VIDEOS_CACHE_TTL_SECONDS = 300;

export const VIDEO_BODY_MAX_BYTES = 16 * 1024;
export const VIDEO_FLAG_BODY_MAX_BYTES = 4 * 1024;
export const VIDEO_TITLE_MAX_LENGTH = 200;
export const VIDEO_CREATOR_MAX_LENGTH = 100;
export const VIDEO_CREATOR_URL_MAX_LENGTH = 500;
export const VIDEO_DESCRIPTION_MAX_LENGTH = 2000;
export const VIDEO_MAX_TAGS = 12;
export const VIDEO_TAG_MAX_LENGTH = 32;
export const VIDEO_MAX_DURATION_SECONDS = 86400;
export const VIDEO_FLAG_NOTE_MAX_LENGTH = 500;
export const VIDEO_OEMBED_TIMEOUT_MS = 3000;
export const VIDEO_SERIES_MAX_VIDEO_COUNT = 100000;

/** Per-account (plus hashed-IP) flag write limits (D1 rate_limits). */
export const VIDEO_FLAG_RATE_LIMITS = {
  user10m: { limit: 10, windowSeconds: 600 },
  userDay: { limit: 40, windowSeconds: 86400 },
  ip10m: { limit: 60, windowSeconds: 600 },
  ipDay: { limit: 200, windowSeconds: 86400 },
} as const;

export interface VideosContext {
  env: Env;
  db: D1DatabaseLike;
  kv?: KVNamespaceLike;
  corsOrigin: string | null;
}

export interface VideoRow {
  id: string;
  title: string;
  creator: string;
  creator_url: string | null;
  description: string;
  category: VideoCategory;
  duration_seconds: number | null;
  recorded_on: string | null;
  tags: string;
  created_at: string;
  updated_at: string;
}

export interface PublicVideo {
  id: string;
  title: string;
  creator: string;
  creatorUrl: string | null;
  description: string;
  category: VideoCategory;
  durationSeconds: number | null;
  recordedOn: string | null;
  tags: string[];
  addedAt: string;
  updatedAt: string;
}

export interface AdminVideoFlag {
  id: string;
  videoId: string;
  accountId: string;
  accountName: string | null;
  reason: VideoFlagReason;
  note: string | null;
  createdAt: string;
}

export interface AdminVideo extends PublicVideo {
  flags: AdminVideoFlag[];
}

export interface VideoSeriesRow {
  id: string;
  title: string;
  creator: string;
  creator_url: string;
  category: VideoCategory;
  description: string;
  video_count: number | null;
  thumbnail_video_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface PublicVideoSeries {
  id: string;
  title: string;
  creator: string;
  /** Always a string (`''` when unset); the DB column is NOT NULL DEFAULT ''. */
  creatorUrl: string;
  category: VideoCategory;
  description: string;
  videoCount: number | null;
  thumbnailVideoId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface VideoFlagJoinRow {
  id: string;
  video_id: string;
  account_id: string;
  reason: VideoFlagReason;
  note: string | null;
  created_at: string;
  display_name: string | null;
  username: string | null;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function charLen(value: string): number {
  return [...value].length;
}

function clampChars(value: string, max: number): string {
  const chars = [...value];
  return chars.length > max ? chars.slice(0, max).join('').trim() : value;
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique|constraint/i.test(message);
}

function rateSecret(env: Env): string {
  return nonEmptyString(env.ADMIN_TOKEN) ?? 'iru-api-rate-limit';
}

export function generateVideoFlagId(): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return `flg_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function decodeIdSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return decoded && decoded.length <= 120 ? decoded : null;
  } catch {
    return null;
  }
}

function isVideoCategory(value: unknown): value is VideoCategory {
  return typeof value === 'string' && (VIDEO_CATEGORIES as readonly string[]).includes(value);
}

function isVideoFlagReason(value: unknown): value is VideoFlagReason {
  return typeof value === 'string' && (VIDEO_FLAG_REASONS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function videosJson(
  ctx: VideosContext,
  body: unknown,
  status: number = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(body, {
    status,
    corsOrigin: ctx.corsOrigin,
    cacheControl: 'no-store',
    ...(extraHeaders ? { extraHeaders } : {}),
  });
}

function videosError(
  ctx: VideosContext,
  status: number,
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
  extraHeaders?: Record<string, string>,
): Response {
  return videosJson(ctx, { ok: false, error, message, ...extra }, status, extraHeaders);
}

function adminError(
  ctx: VideosContext,
  status: number,
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
  extraHeaders?: Record<string, string>,
): Response {
  return videosError(ctx, status, error, message, extra, {
    ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
    ...(extraHeaders ?? {}),
  });
}

// ---------------------------------------------------------------------------
// D1 helpers
// ---------------------------------------------------------------------------

async function dbFirst<T>(db: D1DatabaseLike, sql: string, ...params: unknown[]): Promise<T | null> {
  const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql);
  return await stmt.first<T>();
}

async function dbAll<T>(db: D1DatabaseLike, sql: string, ...params: unknown[]): Promise<T[]> {
  const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql);
  const result = await stmt.all<T>();
  return Array.isArray(result?.results) ? result.results : [];
}

async function dbRun(db: D1DatabaseLike, sql: string, ...params: unknown[]): Promise<void> {
  const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql);
  await stmt.run();
}

async function dbBatch(db: D1DatabaseLike, statements: D1PreparedStatementLike[]): Promise<void> {
  await db.batch(statements);
}

const VIDEO_ORDER_SQL =
  "ORDER BY CASE WHEN recorded_on IS NULL OR recorded_on = '' THEN 1 ELSE 0 END ASC, recorded_on DESC, created_at DESC, id ASC";
const SERIES_ORDER_SQL = 'ORDER BY created_at DESC, id DESC';

async function loadVideoRows(db: D1DatabaseLike): Promise<VideoRow[]> {
  return await dbAll<VideoRow>(db, `SELECT * FROM videos ${VIDEO_ORDER_SQL}`);
}

async function loadVideoById(db: D1DatabaseLike, id: string): Promise<VideoRow | null> {
  return await dbFirst<VideoRow>(db, 'SELECT * FROM videos WHERE id = ?', id);
}

async function loadSeriesRows(db: D1DatabaseLike): Promise<VideoSeriesRow[]> {
  return await dbAll<VideoSeriesRow>(db, `SELECT * FROM video_series ${SERIES_ORDER_SQL}`);
}

/**
 * Public list reads tolerate a pre-0006 database (or an older test fixture)
 * where `video_series` does not exist yet: series is simply empty.
 */
async function loadSeriesRowsSafe(db: D1DatabaseLike): Promise<VideoSeriesRow[]> {
  try {
    return await loadSeriesRows(db);
  } catch {
    return [];
  }
}

async function loadSeriesById(db: D1DatabaseLike, id: string): Promise<VideoSeriesRow | null> {
  return await dbFirst<VideoSeriesRow>(db, 'SELECT * FROM video_series WHERE id = ?', id);
}

function accountNameFromRow(row: { display_name?: string | null; username?: string | null }): string | null {
  const display = typeof row.display_name === 'string' ? row.display_name.trim() : '';
  if (display) return display;
  const username = typeof row.username === 'string' ? row.username.trim() : '';
  return username || null;
}

function adminFlagFromRow(row: VideoFlagJoinRow): AdminVideoFlag {
  return {
    id: row.id,
    videoId: row.video_id,
    accountId: row.account_id,
    accountName: accountNameFromRow(row),
    reason: row.reason,
    note: row.note ?? null,
    createdAt: row.created_at,
  };
}

const FLAG_SELECT_SQL = `SELECT f.id, f.video_id, f.account_id, f.reason, f.note, f.created_at,
        u.display_name, u.username
 FROM video_flags f
 LEFT JOIN users u ON u.id = f.account_id`;

async function loadFlagsForVideo(db: D1DatabaseLike, videoId: string): Promise<AdminVideoFlag[]> {
  const rows = await dbAll<VideoFlagJoinRow>(
    db,
    `${FLAG_SELECT_SQL} WHERE f.video_id = ? ORDER BY f.created_at DESC, f.id DESC`,
    videoId,
  );
  return rows.map(adminFlagFromRow);
}

async function loadAllFlags(db: D1DatabaseLike): Promise<VideoFlagJoinRow[]> {
  return await dbAll<VideoFlagJoinRow>(
    db,
    `${FLAG_SELECT_SQL} ORDER BY f.created_at DESC, f.id DESC`,
  );
}

function parseStoredTags(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((tag): tag is string => typeof tag === 'string');
  } catch {
    return [];
  }
}

export function publicVideoFromRow(row: VideoRow): PublicVideo {
  return {
    id: row.id,
    title: row.title,
    creator: row.creator,
    creatorUrl: row.creator_url ?? null,
    description: row.description ?? '',
    category: row.category,
    durationSeconds: typeof row.duration_seconds === 'number' ? row.duration_seconds : null,
    recordedOn: row.recorded_on ?? null,
    tags: parseStoredTags(row.tags),
    addedAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function publicVideoSeriesFromRow(row: VideoSeriesRow): PublicVideoSeries {
  return {
    id: row.id,
    title: row.title,
    creator: row.creator,
    creatorUrl: row.creator_url ?? '',
    category: row.category,
    description: row.description ?? '',
    videoCount: typeof row.video_count === 'number' ? row.video_count : null,
    thumbnailVideoId: row.thumbnail_video_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// YouTube ID parsing
// ---------------------------------------------------------------------------

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

/**
 * Accepts a bare 11-char YouTube ID or a YouTube URL
 * (watch?v=, youtu.be/, shorts/, embed/, live/). Non-YouTube/invalid -> null.
 */
export function parseYouTubeId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (YOUTUBE_VIDEO_ID_RE.test(trimmed)) return trimmed;

  let candidate = trimmed;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    if (
      /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtube-nocookie\.com)\//i.test(candidate) ||
      /^(?:www\.)?youtu\.be\//i.test(candidate)
    ) {
      candidate = `https://${candidate}`;
    } else {
      return null;
    }
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase();
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const segment = url.pathname.split('/').filter(Boolean)[0];
    if (!segment) return null;
    return YOUTUBE_VIDEO_ID_RE.test(segment) ? segment : null;
  }
  if (!YOUTUBE_HOSTS.has(host)) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  const first = segments[0].toLowerCase();
  if (first === 'watch') {
    const v = (url.searchParams.get('v') ?? '').trim();
    return YOUTUBE_VIDEO_ID_RE.test(v) ? v : null;
  }
  if (first === 'shorts' || first === 'embed' || first === 'live' || first === 'v') {
    const segment = segments[1];
    if (!segment) return null;
    return YOUTUBE_VIDEO_ID_RE.test(segment) ? segment : null;
  }
  return null;
}

/**
 * Accepts a bare playlist ID (`[A-Za-z0-9_-]{12,80}`) or a YouTube playlist URL
 * (playlist?list=, watch?v=...&list=, embed/videoseries?list=,
 * youtu.be/...?list=). Watch URLs without a `list` parameter are rejected.
 */
export function parsePlaylistId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (YOUTUBE_PLAYLIST_ID_RE.test(trimmed)) return trimmed;

  let candidate = trimmed;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    if (
      /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtube-nocookie\.com)\//i.test(candidate) ||
      /^(?:www\.)?youtu\.be\//i.test(candidate)
    ) {
      candidate = `https://${candidate}`;
    } else {
      return null;
    }
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase();
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const list = (url.searchParams.get('list') ?? '').trim();
    return YOUTUBE_PLAYLIST_ID_RE.test(list) ? list : null;
  }
  if (!YOUTUBE_HOSTS.has(host)) return null;
  const segments = url.pathname.split('/').filter(Boolean).map((segment) => segment.toLowerCase());
  if (segments.length === 0) return null;
  const first = segments[0];
  let list = '';
  if (first === 'playlist') {
    list = (url.searchParams.get('list') ?? '').trim();
  } else if (first === 'watch') {
    // Watch URLs are only accepted when they carry a playlist `list` param.
    list = (url.searchParams.get('list') ?? '').trim();
  } else if (first === 'embed' && segments[1] === 'videoseries') {
    list = (url.searchParams.get('list') ?? '').trim();
  } else {
    return null;
  }
  return YOUTUBE_PLAYLIST_ID_RE.test(list) ? list : null;
}

export function youtubeOEmbedUrl(videoId: string): string {
  return `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
}

export function youtubePlaylistOEmbedUrl(playlistId: string): string {
  return `https://www.youtube.com/oembed?url=https://www.youtube.com/playlist?list=${playlistId}&format=json`;
}

interface OEmbedMetadata {
  title?: string;
  creator?: string;
  creatorUrl?: string;
}

async function fetchOEmbed(oembedUrl: string): Promise<OEmbedMetadata | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('oembed_timeout'));
    }, VIDEO_OEMBED_TIMEOUT_MS);
  });
  try {
    const response = await Promise.race([
      fetch(oembedUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      }),
      timeout,
    ]);
    if (!response || response.ok === false) return null;
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return null;
    }
    if (!isRecord(data)) return null;
    return {
      title: typeof data.title === 'string' ? data.title : undefined,
      creator: typeof data.author_name === 'string' ? data.author_name : undefined,
      creatorUrl: typeof data.author_url === 'string' ? data.author_url : undefined,
    };
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function fetchYouTubeOEmbed(videoId: string): Promise<OEmbedMetadata | null> {
  return await fetchOEmbed(youtubeOEmbedUrl(videoId));
}

async function fetchYouTubePlaylistOEmbed(playlistId: string): Promise<OEmbedMetadata | null> {
  return await fetchOEmbed(youtubePlaylistOEmbedUrl(playlistId));
}

// ---------------------------------------------------------------------------
// Field validation helpers
// ---------------------------------------------------------------------------

type ParseResult<T> = { ok: true; value: T } | { ok: false; message: string };

function parseCategoryValue(raw: unknown): VideoCategory | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return isVideoCategory(normalized) ? normalized : null;
}

function parseTitleValue(raw: string): ParseResult<string | null> {
  if (DISALLOWED_CONTROL_RE.test(raw)) {
    return { ok: false, message: 'Title contains unsupported characters.' };
  }
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return { ok: true, value: null };
  if (charLen(collapsed) > VIDEO_TITLE_MAX_LENGTH) {
    return { ok: false, message: `Title must be at most ${VIDEO_TITLE_MAX_LENGTH} characters.` };
  }
  return { ok: true, value: collapsed };
}

function parseCreatorValue(raw: string): ParseResult<string | null> {
  if (DISALLOWED_CONTROL_RE.test(raw)) {
    return { ok: false, message: 'Creator contains unsupported characters.' };
  }
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return { ok: true, value: null };
  if (charLen(collapsed) > VIDEO_CREATOR_MAX_LENGTH) {
    return { ok: false, message: `Creator must be at most ${VIDEO_CREATOR_MAX_LENGTH} characters.` };
  }
  return { ok: true, value: collapsed };
}

function parseCreatorUrlValue(raw: unknown): ParseResult<string | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'string') {
    return { ok: false, message: 'Creator URL must be a string.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > VIDEO_CREATOR_URL_MAX_LENGTH) {
    return { ok: false, message: `Creator URL must be at most ${VIDEO_CREATOR_URL_MAX_LENGTH} characters.` };
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return { ok: false, message: 'Creator URL must be a valid http(s) URL.' };
    }
  } catch {
    return { ok: false, message: 'Creator URL must be a valid http(s) URL.' };
  }
  return { ok: true, value: trimmed };
}

function parseDescriptionValue(raw: string): ParseResult<string> {
  if (DISALLOWED_CONTROL_RE.test(raw)) {
    return { ok: false, message: 'Description contains unsupported characters.' };
  }
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (charLen(normalized) > VIDEO_DESCRIPTION_MAX_LENGTH) {
    return { ok: false, message: `Description must be at most ${VIDEO_DESCRIPTION_MAX_LENGTH} characters.` };
  }
  return { ok: true, value: normalized };
}

function parseDurationValue(raw: unknown): ParseResult<number | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    return { ok: false, message: 'Duration must be a whole number of seconds.' };
  }
  if (raw < 0 || raw > VIDEO_MAX_DURATION_SECONDS) {
    return {
      ok: false,
      message: `Duration must be between 0 and ${VIDEO_MAX_DURATION_SECONDS} seconds.`,
    };
  }
  return { ok: true, value: raw };
}

function parseRecordedOnValue(raw: unknown): ParseResult<string | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'string') {
    return { ok: false, message: 'Recorded date must be YYYY-MM-DD.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return { ok: false, message: 'Recorded date must be YYYY-MM-DD.' };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2999) {
    return { ok: false, message: 'Recorded date is out of range.' };
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return { ok: false, message: 'Recorded date is not a real calendar date.' };
  }
  return { ok: true, value: trimmed };
}

function parseTagsValue(raw: unknown): ParseResult<string[]> {
  if (raw === null || raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, message: 'Tags must be an array of strings.' };
  }
  if (raw.length > 50) {
    return { ok: false, message: 'Too many tags.' };
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, message: 'Tags must be an array of strings.' };
    }
    if (DISALLOWED_CONTROL_RE.test(item)) {
      return { ok: false, message: 'Tags contain unsupported characters.' };
    }
    const tag = item.replace(/\s+/g, ' ').trim();
    if (!tag) {
      return { ok: false, message: 'Tags must not be empty.' };
    }
    if (charLen(tag) > VIDEO_TAG_MAX_LENGTH) {
      return {
        ok: false,
        message: `Each tag must be at most ${VIDEO_TAG_MAX_LENGTH} characters.`,
      };
    }
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  if (out.length > VIDEO_MAX_TAGS) {
    return { ok: false, message: `At most ${VIDEO_MAX_TAGS} tags are allowed.` };
  }
  return { ok: true, value: out };
}

function parseVideoCountValue(raw: unknown): ParseResult<number | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw === 'string' && !raw.trim()) return { ok: true, value: null };
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    return { ok: false, message: 'Video count must be a whole number.' };
  }
  if (raw < 0 || raw > VIDEO_SERIES_MAX_VIDEO_COUNT) {
    return {
      ok: false,
      message: `Video count must be between 0 and ${VIDEO_SERIES_MAX_VIDEO_COUNT}.`,
    };
  }
  return { ok: true, value: raw };
}

function parseThumbnailVideoIdValue(raw: unknown): ParseResult<string | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'string') {
    return { ok: false, message: 'Thumbnail video id must be an 11-character YouTube video id.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!YOUTUBE_VIDEO_ID_RE.test(trimmed)) {
    return { ok: false, message: 'Thumbnail video id must be an 11-character YouTube video id.' };
  }
  return { ok: true, value: trimmed };
}

function normalizeOEmbedTitle(raw: string | undefined): string | null {
  if (typeof raw !== 'string' || DISALLOWED_CONTROL_RE.test(raw)) return null;
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  return clampChars(collapsed, VIDEO_TITLE_MAX_LENGTH);
}

function normalizeOEmbedCreator(raw: string | undefined): string | null {
  if (typeof raw !== 'string' || DISALLOWED_CONTROL_RE.test(raw)) return null;
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  return clampChars(collapsed, VIDEO_CREATOR_MAX_LENGTH);
}

function normalizeOEmbedCreatorUrl(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const result = parseCreatorUrlValue(raw);
  return result.ok ? result.value : null;
}

// ---------------------------------------------------------------------------
// Public list cache (KV + D1 cache_meta version)
// ---------------------------------------------------------------------------

async function readCacheMetaVersion(db: D1DatabaseLike): Promise<number> {
  try {
    const row = await dbFirst<{ version: number }>(
      db,
      'SELECT version FROM cache_meta WHERE key = ?',
      VIDEO_CACHE_META_KEY,
    );
    return typeof row?.version === 'number' ? row.version : 1;
  } catch {
    return 1;
  }
}

async function kvGet(kv: KVNamespaceLike | undefined, key: string): Promise<string | null> {
  if (!kv) return null;
  try {
    const value = await kv.get(key);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

async function kvPut(kv: KVNamespaceLike | undefined, key: string, value: string): Promise<boolean> {
  if (!kv) return false;
  try {
    await kv.put(key, value, { expirationTtl: KV_RETENTION_SECONDS });
    return true;
  } catch {
    return false;
  }
}

async function invalidateVideosCache(ctx: VideosContext, nowIso: string): Promise<void> {
  try {
    await dbRun(
      ctx.db,
      `INSERT INTO cache_meta (key, version, updated_at, last_kv_write_at)
       VALUES (?, 2, ?, 0)
       ON CONFLICT(key) DO UPDATE SET
         version = cache_meta.version + 1,
         updated_at = excluded.updated_at,
         last_kv_write_at = 0`,
      VIDEO_CACHE_META_KEY,
      nowIso,
    );
  } catch {
    // Cache version metadata is an optimization; never fail a committed write on it.
  }
  if (ctx.kv && typeof ctx.kv.delete === 'function') {
    try {
      await ctx.kv.delete(VIDEO_LIST_KV_KEY);
    } catch {
      // Best-effort: the cache version bump already makes the old doc unreadable.
    }
  }
}

function parseCachedVideo(value: unknown): PublicVideo | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || !YOUTUBE_VIDEO_ID_RE.test(value.id)) return null;
  if (typeof value.title !== 'string' || !value.title) return null;
  if (typeof value.creator !== 'string' || !value.creator) return null;
  if (!(value.creatorUrl === null || typeof value.creatorUrl === 'string')) return null;
  if (typeof value.description !== 'string') return null;
  if (!isVideoCategory(value.category)) return null;
  if (
    !(
      value.durationSeconds === null ||
      (typeof value.durationSeconds === 'number' && Number.isInteger(value.durationSeconds))
    )
  ) {
    return null;
  }
  if (!(value.recordedOn === null || typeof value.recordedOn === 'string')) return null;
  if (!Array.isArray(value.tags) || value.tags.some((tag) => typeof tag !== 'string')) return null;
  if (typeof value.addedAt !== 'string' || typeof value.updatedAt !== 'string') return null;
  return {
    id: value.id,
    title: value.title,
    creator: value.creator,
    creatorUrl: value.creatorUrl,
    description: value.description,
    category: value.category,
    durationSeconds: value.durationSeconds,
    recordedOn: value.recordedOn,
    tags: value.tags as string[],
    addedAt: value.addedAt,
    updatedAt: value.updatedAt,
  };
}

function parseCachedVideoSeries(value: unknown): PublicVideoSeries | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || !YOUTUBE_PLAYLIST_ID_RE.test(value.id)) return null;
  if (typeof value.title !== 'string' || !value.title) return null;
  if (typeof value.creator !== 'string' || !value.creator) return null;
  if (typeof value.creatorUrl !== 'string') return null;
  if (!isVideoCategory(value.category)) return null;
  if (typeof value.description !== 'string') return null;
  if (
    !(
      value.videoCount === null ||
      (typeof value.videoCount === 'number' &&
        Number.isInteger(value.videoCount) &&
        value.videoCount >= 0 &&
        value.videoCount <= VIDEO_SERIES_MAX_VIDEO_COUNT)
    )
  ) {
    return null;
  }
  if (
    !(
      value.thumbnailVideoId === null ||
      (typeof value.thumbnailVideoId === 'string' &&
        YOUTUBE_VIDEO_ID_RE.test(value.thumbnailVideoId))
    )
  ) {
    return null;
  }
  if (typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') return null;
  return {
    id: value.id,
    title: value.title,
    creator: value.creator,
    creatorUrl: value.creatorUrl,
    category: value.category,
    description: value.description,
    videoCount: value.videoCount,
    thumbnailVideoId: value.thumbnailVideoId,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function parseVideoCacheEnvelope(
  raw: string | null,
  expectedVersion: number,
  nowMs: number,
): { videos: PublicVideo[]; series: PublicVideoSeries[]; capturedAt: string } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  // Envelope v1 lacked `series`; reject it (and any malformed v2 doc) so the
  // next request backfills both collections from D1 instead of omitting series.
  if (!isRecord(parsed) || parsed.version !== VIDEO_CACHE_ENVELOPE_VERSION) return null;
  if (parsed.cacheVersion !== expectedVersion) return null;
  if (
    typeof parsed.capturedAt !== 'string' ||
    !isFreshTimestamp(parsed.capturedAt, nowMs, VIDEOS_CACHE_TTL_SECONDS)
  ) {
    return null;
  }
  if (
    !isRecord(parsed.data) ||
    !Array.isArray(parsed.data.items) ||
    !Array.isArray(parsed.data.series)
  ) {
    return null;
  }
  const videos: PublicVideo[] = [];
  for (const rawVideo of parsed.data.items) {
    const video = parseCachedVideo(rawVideo);
    if (!video) return null;
    videos.push(video);
  }
  const series: PublicVideoSeries[] = [];
  for (const rawSeries of parsed.data.series) {
    const entry = parseCachedVideoSeries(rawSeries);
    if (!entry) return null;
    series.push(entry);
  }
  return { videos, series, capturedAt: parsed.capturedAt };
}

// ---------------------------------------------------------------------------
// Public endpoints
// ---------------------------------------------------------------------------

/** GET /v1/videos — public owner-curated catalog, sorted recorded_on DESC (nulls last), created_at DESC. */
export async function handleVideoList(request: Request, ctx: VideosContext): Promise<Response> {
  const url = new URL(request.url);
  const refresh = ['1', 'true'].includes(
    (url.searchParams.get('refresh') ?? '').trim().toLowerCase(),
  );
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const cacheVersion = await readCacheMetaVersion(ctx.db);

  if (!refresh && ctx.kv) {
    const raw = await kvGet(ctx.kv, VIDEO_LIST_KV_KEY);
    const cached = parseVideoCacheEnvelope(raw, cacheVersion, nowMs);
    if (cached) {
      return videosJson(ctx, {
        ok: true,
        generatedAt: nowIso,
        cached: true,
        stale: false,
        ttlSeconds: VIDEOS_CACHE_TTL_SECONDS,
        videos: cached.videos,
        series: cached.series,
      });
    }
  }

  const rows = await loadVideoRows(ctx.db);
  const videos = rows.map(publicVideoFromRow);
  const seriesRows = await loadSeriesRowsSafe(ctx.db);
  const series = seriesRows.map(publicVideoSeriesFromRow);
  if (ctx.kv) {
    const envelope = {
      version: VIDEO_CACHE_ENVELOPE_VERSION,
      cacheVersion,
      capturedAt: nowIso,
      data: { items: videos, series },
    };
    await kvPut(ctx.kv, VIDEO_LIST_KV_KEY, JSON.stringify(envelope));
  }
  return videosJson(ctx, {
    ok: true,
    generatedAt: nowIso,
    cached: false,
    stale: false,
    ttlSeconds: VIDEOS_CACHE_TTL_SECONDS,
    videos,
    series,
  });
}

/** POST /v1/videos/:id/flag — signed-in account flag (upsert one per account/video). */
export async function handleVideoFlag(
  request: Request,
  ctx: VideosContext,
  rawVideoId: string,
): Promise<Response> {
  const videoId = decodeIdSegment(rawVideoId);
  if (!videoId || !YOUTUBE_VIDEO_ID_RE.test(videoId)) {
    return videosError(ctx, 400, 'invalid_id', 'Video id must be an 11-character YouTube id.');
  }
  const auth = await authenticateRequest(request, ctx.db);
  if (!auth.ok) return authFailureResponse(auth, ctx.corsOrigin);

  const nowMs = Date.now();
  const limited = await consumeRateLimits(
    ctx.db,
    rateSecret(ctx.env),
    [
      {
        bucket: 'video-flag-user-10m',
        limit: VIDEO_FLAG_RATE_LIMITS.user10m.limit,
        windowSeconds: VIDEO_FLAG_RATE_LIMITS.user10m.windowSeconds,
        subject: auth.session.user.id,
      },
      {
        bucket: 'video-flag-user-1d',
        limit: VIDEO_FLAG_RATE_LIMITS.userDay.limit,
        windowSeconds: VIDEO_FLAG_RATE_LIMITS.userDay.windowSeconds,
        subject: auth.session.user.id,
      },
      {
        bucket: 'video-flag-ip-10m',
        limit: VIDEO_FLAG_RATE_LIMITS.ip10m.limit,
        windowSeconds: VIDEO_FLAG_RATE_LIMITS.ip10m.windowSeconds,
        subject: getClientIp(request),
      },
      {
        bucket: 'video-flag-ip-1d',
        limit: VIDEO_FLAG_RATE_LIMITS.ipDay.limit,
        windowSeconds: VIDEO_FLAG_RATE_LIMITS.ipDay.windowSeconds,
        subject: getClientIp(request),
      },
    ],
    nowMs,
  );
  if (!limited.ok) return rateLimitedResponse(limited.retryAfter, ctx.corsOrigin);

  const bodyResult = await readJsonBody(request, VIDEO_FLAG_BODY_MAX_BYTES);
  if (!bodyResult.ok) {
    return videosError(ctx, bodyResult.status, bodyResult.error, bodyResult.message);
  }
  const parsed = parseFlagBody(bodyResult.body);
  if (!parsed.ok) {
    return videosError(ctx, 400, 'invalid_flag', 'Flag payload is invalid.', {
      fieldErrors: parsed.fieldErrors,
    });
  }

  const video = await dbFirst<{ id: string }>(
    ctx.db,
    'SELECT id FROM videos WHERE id = ?',
    videoId,
  );
  if (!video) {
    return videosError(ctx, 404, 'video_not_found', 'Video not found.');
  }

  const nowIso = new Date(nowMs).toISOString();
  await dbRun(
    ctx.db,
    `INSERT INTO video_flags (id, video_id, account_id, reason, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(video_id, account_id) DO UPDATE SET
       reason = excluded.reason,
       note = excluded.note,
       updated_at = excluded.updated_at`,
    generateVideoFlagId(),
    videoId,
    auth.session.user.id,
    parsed.reason,
    parsed.note,
    nowIso,
    nowIso,
  );
  return videosJson(ctx, { ok: true, flagged: true });
}

function parseFlagBody(
  body: Record<string, unknown>,
): { ok: true; reason: VideoFlagReason; note: string | null } | { ok: false; fieldErrors: Record<string, string> } {
  const fieldErrors: Record<string, string> = {};
  let reason: VideoFlagReason | null = null;
  if (typeof body.reason !== 'string') {
    fieldErrors.reason = `Reason must be one of: ${VIDEO_FLAG_REASONS.join(', ')}.`;
  } else {
    const normalized = body.reason.trim().toLowerCase();
    if (!isVideoFlagReason(normalized)) {
      fieldErrors.reason = `Reason must be one of: ${VIDEO_FLAG_REASONS.join(', ')}.`;
    } else {
      reason = normalized;
    }
  }
  let note: string | null = null;
  if ('note' in body && body.note !== undefined && body.note !== null) {
    if (typeof body.note !== 'string') {
      fieldErrors.note = 'Note must be a string.';
    } else if (DISALLOWED_CONTROL_RE.test(body.note)) {
      fieldErrors.note = 'Note contains unsupported characters.';
    } else {
      const trimmed = body.note.trim();
      if (charLen(trimmed) > VIDEO_FLAG_NOTE_MAX_LENGTH) {
        fieldErrors.note = `Note must be at most ${VIDEO_FLAG_NOTE_MAX_LENGTH} characters.`;
      } else {
        note = trimmed || null;
      }
    }
  }
  if (Object.keys(fieldErrors).length > 0 || !reason) {
    return { ok: false, fieldErrors };
  }
  return { ok: true, reason, note };
}

// ---------------------------------------------------------------------------
// Admin handlers
// ---------------------------------------------------------------------------

async function handleAdminVideoList(ctx: VideosContext): Promise<Response> {
  const rows = await loadVideoRows(ctx.db);
  const flags = await loadAllFlags(ctx.db);
  const flagsByVideo = new Map<string, AdminVideoFlag[]>();
  for (const flag of flags) {
    const mapped = adminFlagFromRow(flag);
    const list = flagsByVideo.get(flag.video_id) ?? [];
    list.push(mapped);
    flagsByVideo.set(flag.video_id, list);
  }
  const videos: AdminVideo[] = rows.map((row) => {
    const publicShape = publicVideoFromRow(row);
    return { ...publicShape, flags: flagsByVideo.get(row.id) ?? [] };
  });
  return videosJson(ctx, { ok: true, videos });
}

async function handleAdminVideoCreate(request: Request, ctx: VideosContext): Promise<Response> {
  const bodyResult = await readJsonBody(request, VIDEO_BODY_MAX_BYTES);
  if (!bodyResult.ok) {
    return videosError(ctx, bodyResult.status, bodyResult.error, bodyResult.message);
  }
  const body = bodyResult.body;
  const fieldErrors: Record<string, string> = {};

  let id: string | null = null;
  // Precedence: youtubeId > url > youtubeUrl (youtubeUrl is the Owner
  // console's create-body field alias for url). Empty/whitespace values count
  // as not supplied; non-empty non-string values fail validation on that field.
  const isSourceSupplied = (value: unknown): boolean =>
    value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');
  let sourceField: 'youtubeId' | 'url' | 'youtubeUrl' = 'url';
  if (isSourceSupplied(body.youtubeId)) sourceField = 'youtubeId';
  else if (isSourceSupplied(body.url)) sourceField = 'url';
  else if (isSourceSupplied(body.youtubeUrl)) sourceField = 'youtubeUrl';

  const rawSource =
    sourceField === 'youtubeId'
      ? body.youtubeId
      : sourceField === 'url'
        ? body.url
        : body.youtubeUrl;
  if (
    rawSource === undefined ||
    rawSource === null ||
    (typeof rawSource === 'string' && !rawSource.trim())
  ) {
    fieldErrors.url = 'Provide a YouTube URL or 11-character video id.';
  } else if (typeof rawSource !== 'string') {
    fieldErrors[sourceField] =
      sourceField === 'youtubeId' ? 'YouTube id must be a string.' : 'URL must be a string.';
  } else {
    id = parseYouTubeId(rawSource);
    if (!id) {
      fieldErrors[sourceField] = 'Enter a valid YouTube URL or 11-character video id.';
    }
  }

  let category: VideoCategory | null = null;
  if (body.category === undefined || body.category === null) {
    fieldErrors.category = `Category must be one of: ${VIDEO_CATEGORIES.join(', ')}.`;
  } else {
    category = parseCategoryValue(body.category);
    if (!category) fieldErrors.category = `Category must be one of: ${VIDEO_CATEGORIES.join(', ')}.`;
  }

  let title: string | null = null;
  if (body.title !== undefined && body.title !== null) {
    if (typeof body.title !== 'string') {
      fieldErrors.title = 'Title must be a string.';
    } else {
      const parsedTitle = parseTitleValue(body.title);
      if (!parsedTitle.ok) fieldErrors.title = parsedTitle.message;
      else title = parsedTitle.value;
    }
  }

  let creator: string | null = null;
  if (body.creator !== undefined && body.creator !== null) {
    if (typeof body.creator !== 'string') {
      fieldErrors.creator = 'Creator must be a string.';
    } else {
      const parsedCreator = parseCreatorValue(body.creator);
      if (!parsedCreator.ok) fieldErrors.creator = parsedCreator.message;
      else creator = parsedCreator.value;
    }
  }

  let creatorUrl: string | null = null;
  if (body.creatorUrl !== undefined && body.creatorUrl !== null) {
    const parsedUrl = parseCreatorUrlValue(body.creatorUrl);
    if (!parsedUrl.ok) fieldErrors.creatorUrl = parsedUrl.message;
    else creatorUrl = parsedUrl.value;
  }

  let description = '';
  if (body.description !== undefined && body.description !== null) {
    if (typeof body.description !== 'string') {
      fieldErrors.description = 'Description must be a string.';
    } else {
      const parsedDescription = parseDescriptionValue(body.description);
      if (!parsedDescription.ok) fieldErrors.description = parsedDescription.message;
      else description = parsedDescription.value;
    }
  }

  let durationSeconds: number | null = null;
  if (body.durationSeconds !== undefined && body.durationSeconds !== null) {
    const parsedDuration = parseDurationValue(body.durationSeconds);
    if (!parsedDuration.ok) fieldErrors.durationSeconds = parsedDuration.message;
    else durationSeconds = parsedDuration.value;
  }

  let recordedOn: string | null = null;
  if (body.recordedOn !== undefined && body.recordedOn !== null) {
    const parsedDate = parseRecordedOnValue(body.recordedOn);
    if (!parsedDate.ok) fieldErrors.recordedOn = parsedDate.message;
    else recordedOn = parsedDate.value;
  }

  let tags: string[] = [];
  if (body.tags !== undefined && body.tags !== null) {
    const parsedTags = parseTagsValue(body.tags);
    if (!parsedTags.ok) fieldErrors.tags = parsedTags.message;
    else tags = parsedTags.value;
  }

  if (Object.keys(fieldErrors).length > 0 || !id || !category) {
    return videosError(ctx, 400, 'invalid_video', 'Video payload is invalid.', {
      fieldErrors,
    });
  }

  const duplicate = await dbFirst<{ id: string }>(
    ctx.db,
    'SELECT id FROM videos WHERE id = ?',
    id,
  );
  if (duplicate) {
    return videosError(ctx, 409, 'video_exists', 'A video with that YouTube id already exists.', {
      videoId: id,
    });
  }

  if (!title || !creator || !creatorUrl) {
    const oembed = await fetchYouTubeOEmbed(id);
    if (oembed) {
      if (!title) title = normalizeOEmbedTitle(oembed.title);
      if (!creator) creator = normalizeOEmbedCreator(oembed.creator);
      if (!creatorUrl) creatorUrl = normalizeOEmbedCreatorUrl(oembed.creatorUrl);
    }
  }
  if (!title || !creator) {
    return videosError(
      ctx,
      422,
      'video_metadata_unavailable',
      'Could not load title and creator from YouTube. Provide title and creator explicitly.',
      {
        fieldErrors: {
          ...(title ? {} : { title: 'Title is required.' }),
          ...(creator ? {} : { creator: 'Creator is required.' }),
        },
      },
    );
  }

  const nowIso = new Date().toISOString();
  try {
    await dbRun(
      ctx.db,
      `INSERT INTO videos (id, title, creator, creator_url, description, category, duration_seconds, recorded_on, tags, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      title,
      creator,
      creatorUrl,
      description,
      category,
      durationSeconds,
      recordedOn,
      JSON.stringify(tags),
      nowIso,
      nowIso,
    );
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return videosError(ctx, 409, 'video_exists', 'A video with that YouTube id already exists.', {
        videoId: id,
      });
    }
    throw error;
  }
  await invalidateVideosCache(ctx, nowIso);
  const row = await loadVideoById(ctx.db, id);
  if (!row) {
    return videosError(ctx, 500, 'internal_error', 'Video could not be reloaded.');
  }
  const video: AdminVideo = { ...publicVideoFromRow(row), flags: [] };
  return videosJson(ctx, { ok: true, video });
}

async function handleAdminVideoPatch(
  request: Request,
  ctx: VideosContext,
  videoId: string,
): Promise<Response> {
  const bodyResult = await readJsonBody(request, VIDEO_BODY_MAX_BYTES);
  if (!bodyResult.ok) {
    return videosError(ctx, bodyResult.status, bodyResult.error, bodyResult.message);
  }
  const body = bodyResult.body;
  const existing = await loadVideoById(ctx.db, videoId);
  if (!existing) {
    return videosError(ctx, 404, 'video_not_found', 'Video not found.');
  }

  const updates: Record<string, unknown> = {};
  const fieldErrors: Record<string, string> = {};

  if ('title' in body) {
    if (typeof body.title !== 'string') {
      fieldErrors.title = 'Title must be a string.';
    } else {
      const parsedTitle = parseTitleValue(body.title);
      if (!parsedTitle.ok) fieldErrors.title = parsedTitle.message;
      else if (!parsedTitle.value) fieldErrors.title = 'Title is required.';
      else updates.title = parsedTitle.value;
    }
  }
  if ('creator' in body) {
    if (typeof body.creator !== 'string') {
      fieldErrors.creator = 'Creator must be a string.';
    } else {
      const parsedCreator = parseCreatorValue(body.creator);
      if (!parsedCreator.ok) fieldErrors.creator = parsedCreator.message;
      else if (!parsedCreator.value) fieldErrors.creator = 'Creator is required.';
      else updates.creator = parsedCreator.value;
    }
  }
  if ('creatorUrl' in body) {
    const parsedUrl = parseCreatorUrlValue(body.creatorUrl);
    if (!parsedUrl.ok) fieldErrors.creatorUrl = parsedUrl.message;
    else updates.creator_url = parsedUrl.value;
  }
  if ('description' in body) {
    if (body.description === null) {
      updates.description = '';
    } else if (typeof body.description !== 'string') {
      fieldErrors.description = 'Description must be a string.';
    } else {
      const parsedDescription = parseDescriptionValue(body.description);
      if (!parsedDescription.ok) fieldErrors.description = parsedDescription.message;
      else updates.description = parsedDescription.value;
    }
  }
  if ('category' in body) {
    const category = parseCategoryValue(body.category);
    if (!category) {
      fieldErrors.category = `Category must be one of: ${VIDEO_CATEGORIES.join(', ')}.`;
    } else {
      updates.category = category;
    }
  }
  if ('durationSeconds' in body) {
    const parsedDuration = parseDurationValue(body.durationSeconds);
    if (!parsedDuration.ok) fieldErrors.durationSeconds = parsedDuration.message;
    else updates.duration_seconds = parsedDuration.value;
  }
  if ('recordedOn' in body) {
    const parsedDate = parseRecordedOnValue(body.recordedOn);
    if (!parsedDate.ok) fieldErrors.recordedOn = parsedDate.message;
    else updates.recorded_on = parsedDate.value;
  }
  if ('tags' in body) {
    const parsedTags = parseTagsValue(body.tags);
    if (!parsedTags.ok) fieldErrors.tags = parsedTags.message;
    else updates.tags = JSON.stringify(parsedTags.value);
  }

  if (Object.keys(fieldErrors).length > 0) {
    return videosError(ctx, 400, 'invalid_video', 'Video patch is invalid.', {
      fieldErrors,
    });
  }
  if (Object.keys(updates).length === 0) {
    return videosError(ctx, 400, 'invalid_video', 'No supported fields to update.');
  }

  const nowIso = new Date().toISOString();
  updates.updated_at = nowIso;
  const columns = Object.keys(updates);
  const setSql = columns.map((column) => `${column} = ?`).join(', ');
  await dbRun(
    ctx.db,
    `UPDATE videos SET ${setSql} WHERE id = ?`,
    ...columns.map((column) => updates[column]),
    videoId,
  );
  await invalidateVideosCache(ctx, nowIso);
  const row = await loadVideoById(ctx.db, videoId);
  if (!row) {
    return videosError(ctx, 500, 'internal_error', 'Video could not be reloaded.');
  }
  const flags = await loadFlagsForVideo(ctx.db, videoId);
  const video: AdminVideo = { ...publicVideoFromRow(row), flags };
  return videosJson(ctx, { ok: true, video });
}

async function handleAdminVideoDelete(ctx: VideosContext, videoId: string): Promise<Response> {
  const existing = await dbFirst<{ id: string }>(
    ctx.db,
    'SELECT id FROM videos WHERE id = ?',
    videoId,
  );
  if (!existing) {
    return videosError(ctx, 404, 'video_not_found', 'Video not found.');
  }
  const nowIso = new Date().toISOString();
  await dbBatch(ctx.db, [
    ctx.db.prepare('DELETE FROM video_flags WHERE video_id = ?').bind(videoId),
    ctx.db.prepare('DELETE FROM videos WHERE id = ?').bind(videoId),
  ]);
  await invalidateVideosCache(ctx, nowIso);
  return videosJson(ctx, { ok: true });
}

async function handleAdminVideoFlagDelete(ctx: VideosContext, flagId: string): Promise<Response> {
  const existing = await dbFirst<{ id: string }>(
    ctx.db,
    'SELECT id FROM video_flags WHERE id = ?',
    flagId,
  );
  if (!existing) {
    return videosError(ctx, 404, 'flag_not_found', 'Flag not found.');
  }
  const nowIso = new Date().toISOString();
  await dbRun(ctx.db, 'DELETE FROM video_flags WHERE id = ?', flagId);
  await invalidateVideosCache(ctx, nowIso);
  return videosJson(ctx, { ok: true });
}

// ---------------------------------------------------------------------------
// Admin video-series handlers (/v1/admin/video-series*)
// ---------------------------------------------------------------------------

async function handleAdminSeriesList(ctx: VideosContext): Promise<Response> {
  const rows = await loadSeriesRows(ctx.db);
  return videosJson(ctx, { ok: true, series: rows.map(publicVideoSeriesFromRow) });
}

async function handleAdminSeriesCreate(request: Request, ctx: VideosContext): Promise<Response> {
  const bodyResult = await readJsonBody(request, VIDEO_BODY_MAX_BYTES);
  if (!bodyResult.ok) {
    return videosError(ctx, bodyResult.status, bodyResult.error, bodyResult.message);
  }
  const body = bodyResult.body;
  const fieldErrors: Record<string, string> = {};

  let id: string | null = null;
  // Precedence: playlistId > url > youtubeUrl (youtubeUrl is the Owner console
  // create-body alias for url). Empty/whitespace values count as not supplied.
  const isSourceSupplied = (value: unknown): boolean =>
    value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');
  let sourceField: 'playlistId' | 'url' | 'youtubeUrl' = 'url';
  if (isSourceSupplied(body.playlistId)) sourceField = 'playlistId';
  else if (isSourceSupplied(body.url)) sourceField = 'url';
  else if (isSourceSupplied(body.youtubeUrl)) sourceField = 'youtubeUrl';

  const rawSource =
    sourceField === 'playlistId'
      ? body.playlistId
      : sourceField === 'url'
        ? body.url
        : body.youtubeUrl;
  if (
    rawSource === undefined ||
    rawSource === null ||
    (typeof rawSource === 'string' && !rawSource.trim())
  ) {
    fieldErrors.url = 'Provide a YouTube playlist URL or playlist id.';
  } else if (typeof rawSource !== 'string') {
    fieldErrors[sourceField] =
      sourceField === 'playlistId' ? 'Playlist id must be a string.' : 'URL must be a string.';
  } else {
    id = parsePlaylistId(rawSource);
    if (!id) {
      fieldErrors[sourceField] = 'Enter a valid YouTube playlist URL or playlist id.';
    }
  }

  let category: VideoCategory | null = null;
  if (body.category === undefined || body.category === null) {
    fieldErrors.category = `Category must be one of: ${VIDEO_CATEGORIES.join(', ')}.`;
  } else {
    category = parseCategoryValue(body.category);
    if (!category) fieldErrors.category = `Category must be one of: ${VIDEO_CATEGORIES.join(', ')}.`;
  }

  let title: string | null = null;
  if (body.title !== undefined && body.title !== null) {
    if (typeof body.title !== 'string') {
      fieldErrors.title = 'Title must be a string.';
    } else {
      const parsedTitle = parseTitleValue(body.title);
      if (!parsedTitle.ok) fieldErrors.title = parsedTitle.message;
      else title = parsedTitle.value;
    }
  }

  let creator: string | null = null;
  if (body.creator !== undefined && body.creator !== null) {
    if (typeof body.creator !== 'string') {
      fieldErrors.creator = 'Creator must be a string.';
    } else {
      const parsedCreator = parseCreatorValue(body.creator);
      if (!parsedCreator.ok) fieldErrors.creator = parsedCreator.message;
      else creator = parsedCreator.value;
    }
  }

  let creatorUrl: string | null = null;
  if (body.creatorUrl !== undefined && body.creatorUrl !== null) {
    const parsedUrl = parseCreatorUrlValue(body.creatorUrl);
    if (!parsedUrl.ok) fieldErrors.creatorUrl = parsedUrl.message;
    else creatorUrl = parsedUrl.value;
  }

  let description = '';
  if (body.description !== undefined && body.description !== null) {
    if (typeof body.description !== 'string') {
      fieldErrors.description = 'Description must be a string.';
    } else {
      const parsedDescription = parseDescriptionValue(body.description);
      if (!parsedDescription.ok) fieldErrors.description = parsedDescription.message;
      else description = parsedDescription.value;
    }
  }

  let videoCount: number | null = null;
  if (body.videoCount !== undefined && body.videoCount !== null) {
    const parsedCount = parseVideoCountValue(body.videoCount);
    if (!parsedCount.ok) fieldErrors.videoCount = parsedCount.message;
    else videoCount = parsedCount.value;
  }

  let thumbnailVideoId: string | null = null;
  if (body.thumbnailVideoId !== undefined && body.thumbnailVideoId !== null) {
    const parsedThumb = parseThumbnailVideoIdValue(body.thumbnailVideoId);
    if (!parsedThumb.ok) fieldErrors.thumbnailVideoId = parsedThumb.message;
    else thumbnailVideoId = parsedThumb.value;
  }

  if (Object.keys(fieldErrors).length > 0 || !id || !category) {
    return videosError(ctx, 400, 'invalid_video_series', 'Video series payload is invalid.', {
      fieldErrors,
    });
  }

  const duplicate = await dbFirst<{ id: string }>(
    ctx.db,
    'SELECT id FROM video_series WHERE id = ?',
    id,
  );
  if (duplicate) {
    return videosError(
      ctx,
      409,
      'video_series_exists',
      'A video series with that YouTube playlist id already exists.',
      { playlistId: id },
    );
  }

  if (!title || !creator || !creatorUrl) {
    const oembed = await fetchYouTubePlaylistOEmbed(id);
    if (oembed) {
      if (!title) title = normalizeOEmbedTitle(oembed.title);
      if (!creator) creator = normalizeOEmbedCreator(oembed.creator);
      if (!creatorUrl) creatorUrl = normalizeOEmbedCreatorUrl(oembed.creatorUrl);
    }
  }
  if (!title || !creator) {
    return videosError(
      ctx,
      422,
      'video_series_metadata_unavailable',
      'Could not load title and creator from YouTube. Provide title and creator explicitly.',
      {
        fieldErrors: {
          ...(title ? {} : { title: 'Title is required.' }),
          ...(creator ? {} : { creator: 'Creator is required.' }),
        },
      },
    );
  }

  const nowIso = new Date().toISOString();
  try {
    await dbRun(
      ctx.db,
      `INSERT INTO video_series (id, title, creator, creator_url, category, description, video_count, thumbnail_video_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      title,
      creator,
      creatorUrl ?? '',
      category,
      description,
      videoCount,
      thumbnailVideoId,
      nowIso,
      nowIso,
    );
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return videosError(
        ctx,
        409,
        'video_series_exists',
        'A video series with that YouTube playlist id already exists.',
        { playlistId: id },
      );
    }
    throw error;
  }
  await invalidateVideosCache(ctx, nowIso);
  const row = await loadSeriesById(ctx.db, id);
  if (!row) {
    return videosError(ctx, 500, 'internal_error', 'Video series could not be reloaded.');
  }
  return videosJson(ctx, { ok: true, series: publicVideoSeriesFromRow(row) });
}

async function handleAdminSeriesPatch(
  request: Request,
  ctx: VideosContext,
  seriesId: string,
): Promise<Response> {
  const bodyResult = await readJsonBody(request, VIDEO_BODY_MAX_BYTES);
  if (!bodyResult.ok) {
    return videosError(ctx, bodyResult.status, bodyResult.error, bodyResult.message);
  }
  const body = bodyResult.body;
  const existing = await loadSeriesById(ctx.db, seriesId);
  if (!existing) {
    return videosError(ctx, 404, 'video_series_not_found', 'Video series not found.');
  }

  const updates: Record<string, unknown> = {};
  const fieldErrors: Record<string, string> = {};

  if ('title' in body) {
    if (typeof body.title !== 'string') {
      fieldErrors.title = 'Title must be a string.';
    } else {
      const parsedTitle = parseTitleValue(body.title);
      if (!parsedTitle.ok) fieldErrors.title = parsedTitle.message;
      else if (!parsedTitle.value) fieldErrors.title = 'Title is required.';
      else updates.title = parsedTitle.value;
    }
  }
  if ('creator' in body) {
    if (typeof body.creator !== 'string') {
      fieldErrors.creator = 'Creator must be a string.';
    } else {
      const parsedCreator = parseCreatorValue(body.creator);
      if (!parsedCreator.ok) fieldErrors.creator = parsedCreator.message;
      else if (!parsedCreator.value) fieldErrors.creator = 'Creator is required.';
      else updates.creator = parsedCreator.value;
    }
  }
  if ('creatorUrl' in body) {
    const parsedUrl = parseCreatorUrlValue(body.creatorUrl);
    if (!parsedUrl.ok) fieldErrors.creatorUrl = parsedUrl.message;
    else updates.creator_url = parsedUrl.value ?? '';
  }
  if ('description' in body) {
    if (body.description === null) {
      updates.description = '';
    } else if (typeof body.description !== 'string') {
      fieldErrors.description = 'Description must be a string.';
    } else {
      const parsedDescription = parseDescriptionValue(body.description);
      if (!parsedDescription.ok) fieldErrors.description = parsedDescription.message;
      else updates.description = parsedDescription.value;
    }
  }
  if ('category' in body) {
    const category = parseCategoryValue(body.category);
    if (!category) {
      fieldErrors.category = `Category must be one of: ${VIDEO_CATEGORIES.join(', ')}.`;
    } else {
      updates.category = category;
    }
  }
  if ('videoCount' in body) {
    const parsedCount = parseVideoCountValue(body.videoCount);
    if (!parsedCount.ok) fieldErrors.videoCount = parsedCount.message;
    else updates.video_count = parsedCount.value;
  }
  if ('thumbnailVideoId' in body) {
    const parsedThumb = parseThumbnailVideoIdValue(body.thumbnailVideoId);
    if (!parsedThumb.ok) fieldErrors.thumbnailVideoId = parsedThumb.message;
    else updates.thumbnail_video_id = parsedThumb.value;
  }

  if (Object.keys(fieldErrors).length > 0) {
    return videosError(ctx, 400, 'invalid_video_series', 'Video series patch is invalid.', {
      fieldErrors,
    });
  }
  if (Object.keys(updates).length === 0) {
    return videosError(ctx, 400, 'invalid_video_series', 'No supported fields to update.');
  }

  const nowIso = new Date().toISOString();
  updates.updated_at = nowIso;
  const columns = Object.keys(updates);
  const setSql = columns.map((column) => `${column} = ?`).join(', ');
  await dbRun(
    ctx.db,
    `UPDATE video_series SET ${setSql} WHERE id = ?`,
    ...columns.map((column) => updates[column]),
    seriesId,
  );
  await invalidateVideosCache(ctx, nowIso);
  const row = await loadSeriesById(ctx.db, seriesId);
  if (!row) {
    return videosError(ctx, 500, 'internal_error', 'Video series could not be reloaded.');
  }
  return videosJson(ctx, { ok: true, series: publicVideoSeriesFromRow(row) });
}

async function handleAdminSeriesDelete(
  ctx: VideosContext,
  seriesId: string,
): Promise<Response> {
  const existing = await dbFirst<{ id: string }>(
    ctx.db,
    'SELECT id FROM video_series WHERE id = ?',
    seriesId,
  );
  if (!existing) {
    return videosError(ctx, 404, 'video_series_not_found', 'Video series not found.');
  }
  const nowIso = new Date().toISOString();
  await dbRun(ctx.db, 'DELETE FROM video_series WHERE id = ?', seriesId);
  await invalidateVideosCache(ctx, nowIso);
  return videosJson(ctx, { ok: true });
}

// ---------------------------------------------------------------------------
// Admin router (/v1/admin/videos* + /v1/admin/video-flags/:flagId)
// ---------------------------------------------------------------------------

export async function handleAdminVideos(
  request: Request,
  ctx: VideosContext,
  path: string,
): Promise<Response> {
  const auth = await verifyAdminRequest(request, ctx.env, ctx.db);
  if (!auth.ok) {
    return adminError(
      ctx,
      auth.status,
      auth.error,
      auth.message,
      {},
      auth.retryAfter ? { 'Retry-After': String(auth.retryAfter) } : undefined,
    );
  }

  if (path === '/v1/admin/videos') {
    if (request.method === 'GET') return handleAdminVideoList(ctx);
    if (request.method === 'POST') return handleAdminVideoCreate(request, ctx);
    return videosJson(
      ctx,
      { ok: false, error: 'method_not_allowed', message: 'Use GET or POST.' },
      405,
      { Allow: 'GET, POST, OPTIONS' },
    );
  }

  if (path === '/v1/admin/video-series') {
    if (request.method === 'GET') return handleAdminSeriesList(ctx);
    if (request.method === 'POST') return handleAdminSeriesCreate(request, ctx);
    return videosJson(
      ctx,
      { ok: false, error: 'method_not_allowed', message: 'Use GET or POST.' },
      405,
      { Allow: 'GET, POST, OPTIONS' },
    );
  }

  const seriesMatch = /^\/v1\/admin\/video-series\/([^/]+)$/.exec(path);
  if (seriesMatch) {
    const seriesId = decodeIdSegment(seriesMatch[1]);
    if (!seriesId) return adminError(ctx, 400, 'invalid_id', 'Video series id is invalid.');
    if (request.method === 'PATCH') return handleAdminSeriesPatch(request, ctx, seriesId);
    if (request.method === 'DELETE') return handleAdminSeriesDelete(ctx, seriesId);
    return videosJson(
      ctx,
      { ok: false, error: 'method_not_allowed', message: 'Use PATCH or DELETE.' },
      405,
      { Allow: 'PATCH, DELETE, OPTIONS' },
    );
  }

  const flagMatch = /^\/v1\/admin\/video-flags\/([^/]+)$/.exec(path);
  if (flagMatch) {
    const flagId = decodeIdSegment(flagMatch[1]);
    if (!flagId) return adminError(ctx, 400, 'invalid_id', 'Flag id is invalid.');
    if (request.method !== 'DELETE') {
      return videosJson(
        ctx,
        { ok: false, error: 'method_not_allowed', message: 'Only DELETE is supported.' },
        405,
        { Allow: 'DELETE, OPTIONS' },
      );
    }
    return handleAdminVideoFlagDelete(ctx, flagId);
  }

  const videoMatch = /^\/v1\/admin\/videos\/([^/]+)$/.exec(path);
  if (videoMatch) {
    const videoId = decodeIdSegment(videoMatch[1]);
    if (!videoId) return adminError(ctx, 400, 'invalid_id', 'Video id is invalid.');
    if (request.method === 'PATCH') return handleAdminVideoPatch(request, ctx, videoId);
    if (request.method === 'DELETE') return handleAdminVideoDelete(ctx, videoId);
    return videosJson(
      ctx,
      { ok: false, error: 'method_not_allowed', message: 'Use PATCH or DELETE.' },
      405,
      { Allow: 'PATCH, DELETE, OPTIONS' },
    );
  }

  return adminError(ctx, 404, 'not_found', 'Unknown admin endpoint.');
}

// ---------------------------------------------------------------------------
// Endpoint index
// ---------------------------------------------------------------------------

export function videosEndpointIndex(): Record<string, unknown> {
  return {
    videos: 'GET /v1/videos',
    videoFlag: 'POST /v1/videos/{id}/flag',
    adminVideos: 'GET|POST /v1/admin/videos',
    adminVideo: 'PATCH|DELETE /v1/admin/videos/{id}',
    adminVideoFlag: 'DELETE /v1/admin/video-flags/{flagId}',
    adminVideoSeries: 'GET|POST /v1/admin/video-series',
    adminVideoSeriesItem: 'PATCH|DELETE /v1/admin/video-series/{id}',
  };
}
