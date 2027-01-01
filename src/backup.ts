/**
 * v4.8 Phase B: cloud backup upgrade on the dedicated BACKUP_DB D1 database.
 *
 * - Active builds + 30-day trash (payload retained) + tiny tombstones (500 cap)
 * - Per-build version history (last 5, 15-minute coalesce, restore)
 * - Idempotent sync batches (backup_mutations, 7-day retention)
 * - Per-account quotas (150 builds / 4 MiB active / 256 KiB build / 32 KiB
 *   meta / 16 MiB total with 8 MiB history + 4 MiB trash), per-account daily
 *   budgets (200 write credits, 2000 sync calls) and global free-tier guards
 *   (60k daily write credits, soft pause at 250 MiB, hard fail-closed at
 *   300 MiB). Daily counters reset at UTC midnight.
 * - Legacy /v1/me/builds* handlers in builds.ts reuse the core operations here
 *   with response-compatible shapes and raised limits.
 */
import {
  authFailureResponse,
  authenticateRequest,
  type AccountsContext,
  type PublicUser,
} from './accounts';
import { readJsonBody, sha256Hex, stableStringify } from './atlas';
import { isRecord, jsonResponse, type D1DatabaseLike } from './core';
import {
  BACKUP_LIMITS,
  BUILD_LIMITS,
  MUTATION_RETENTION_MS,
  TRASH_RETENTION_MS,
  VERSION_COALESCE_MS,
  adjustGlobalCounters,
  backupItemFromRow,
  computeBackupUsage,
  consumeAccountBudget,
  consumeGlobalWriteBudget,
  getBackupGlobalStatus,
  getDailyStatus,
  isD1LimitError,
  loadBackupMeta,
  maybeMigrateLegacyBuilds,
  publicBackupLimits,
  recomputeGlobalTotals,
  refundAccountCredits,
  refundGlobalCredits,
  resetsAtIso,
  retryAfterSeconds,
  utf8Bytes,
  type BackupBuildRow,
  type BackupDailyStatus,
  type BackupGlobalStatus,
  type BackupUsage,
  type PublicBuildItemLike,
} from './backup_store';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const BUILD_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** Legacy PUT body cap: 256 KiB build + 32 KiB meta + title/overhead. */
export const BUILD_BODY_MAX_BYTES = 384 * 1024;
/** Legacy import body cap: up to 4 MiB payload + metas + overhead. */
export const IMPORT_BODY_MAX_BYTES = 8 * 1024 * 1024;
export const DELETE_BODY_MAX_BYTES = 1024;
export const BUILD_PAGE_SIZE = BUILD_LIMITS.maxPageSize;
export const SYNC_BODY_MAX_BYTES = BACKUP_LIMITS.maxSyncBodyBytes;
export const RESTORE_BODY_MAX_BYTES = 8 * 1024;
export const CLIENT_MUTATION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
export const MUTATION_OPS = ['put', 'delete', 'restore', 'purge'] as const;
export type MutationOp = (typeof MUTATION_OPS)[number];

const BUILD_COLUMNS =
  'user_id, id, title, build_json, meta_json, version, build_bytes, meta_bytes, created_at, updated_at, deleted_at, trash_expires_at, content_hash';

const CLEANUP_LIMITS = {
  mutationsDelete: 500,
  trashExpire: 100,
  versionPruneBuilds: 100,
  versionPruneRows: 500,
  tombstoneAccounts: 100,
  tombstonesPerAccount: 500,
} as const;

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function backupJson(
  ctx: AccountsContext,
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

function backupError(
  ctx: AccountsContext,
  status: number,
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  return backupJson(ctx, { ok: false, error, message, ...extra }, status);
}

function databaseUnavailable(ctx: AccountsContext): Response {
  return backupError(
    ctx,
    503,
    'database_unavailable',
    'Cloud backup storage is temporarily unavailable.',
  );
}

function quotaLimits(): { maxActiveBuilds: number; maxActiveBytes: number } {
  return {
    maxActiveBuilds: BACKUP_LIMITS.maxActiveBuilds,
    maxActiveBytes: BACKUP_LIMITS.maxActiveBytes,
  };
}

// ---------------------------------------------------------------------------
// Validation (shared with legacy builds.ts)
// ---------------------------------------------------------------------------

export function normalizeBuildTitle(
  raw: unknown,
): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof raw !== 'string') return { ok: false, message: 'Title must be a string.' };
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if ([...cleaned].length > BUILD_LIMITS.maxTitleLength) {
    return { ok: false, message: `Title must be at most ${BUILD_LIMITS.maxTitleLength} characters.` };
  }
  return { ok: true, value: cleaned };
}

export interface ValidatedBuildInput {
  title: string;
  build: Record<string, unknown>;
  meta: Record<string, unknown>;
  buildJson: string;
  metaJson: string;
  /** UTF-8 bytes of build_json. */
  sizeBytes: number;
  metaBytes: number;
  /** UTF-8 bytes of build_json + meta_json (active/history/trash accounting). */
  totalBytes: number;
  baseVersion: number | null;
}

export type BuildInputResult =
  | { ok: true; value: ValidatedBuildInput }
  | {
      ok: false;
      status: 400 | 413;
      error: string;
      message: string;
      fieldErrors: Record<string, string>;
    };

export function validateBuildInput(input: {
  title?: unknown;
  build?: unknown;
  meta?: unknown;
  baseVersion?: unknown;
}): BuildInputResult {
  const fieldErrors: Record<string, string> = {};
  const titleResult = normalizeBuildTitle(input.title);
  if (!titleResult.ok) fieldErrors.title = titleResult.message;

  if (!isRecord(input.build)) fieldErrors.build = 'Build must be a JSON object.';

  let meta: Record<string, unknown> = {};
  if (input.meta !== undefined && input.meta !== null) {
    if (!isRecord(input.meta)) fieldErrors.meta = 'Meta must be a JSON object.';
    else meta = input.meta;
  }

  let baseVersion: number | null = null;
  if (input.baseVersion !== undefined && input.baseVersion !== null) {
    if (
      typeof input.baseVersion !== 'number' ||
      !Number.isInteger(input.baseVersion) ||
      input.baseVersion < 1
    ) {
      fieldErrors.baseVersion = 'baseVersion must be a positive integer or null.';
    } else {
      baseVersion = input.baseVersion;
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_build',
      message: 'Build payload is invalid.',
      fieldErrors,
    };
  }

  const build = input.build as Record<string, unknown>;
  const buildJson = JSON.stringify(build);
  const metaJson = JSON.stringify(meta);
  const sizeBytes = utf8Bytes(buildJson);
  const metaBytes = utf8Bytes(metaJson);
  const sizeErrors: Record<string, string> = {};
  if (sizeBytes > BUILD_LIMITS.maxBuildBytes) {
    sizeErrors.build = `Build JSON must be at most ${BUILD_LIMITS.maxBuildBytes} bytes.`;
  }
  if (metaBytes > BUILD_LIMITS.maxMetaBytes) {
    sizeErrors.meta = `Meta JSON must be at most ${BUILD_LIMITS.maxMetaBytes} bytes.`;
  }
  if (Object.keys(sizeErrors).length > 0) {
    const buildTooBig = sizeErrors.build !== undefined;
    return {
      ok: false,
      status: 413,
      error: buildTooBig ? 'build_too_large' : 'meta_too_large',
      message: buildTooBig ? sizeErrors.build : sizeErrors.meta,
      fieldErrors: sizeErrors,
    };
  }
  return {
    ok: true,
    value: {
      title: titleResult.ok ? titleResult.value : '',
      build,
      meta,
      buildJson,
      metaJson,
      sizeBytes,
      metaBytes,
      totalBytes: sizeBytes + metaBytes,
      baseVersion,
    },
  };
}

export function parseSinceCursor(
  raw: string | null,
): { ok: true; sinceIso: string | null } | { ok: false } {
  if (raw === null) return { ok: true, sinceIso: null };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, sinceIso: null };
  let ms: number;
  if (/^\d{1,16}$/.test(trimmed)) {
    ms = Number(trimmed);
    if (!Number.isSafeInteger(ms)) return { ok: false };
  } else {
    if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return { ok: false };
    ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return { ok: false };
  }
  try {
    return { ok: true, sinceIso: new Date(ms).toISOString() };
  } catch {
    return { ok: false };
  }
}

function parseSinceValue(raw: unknown): { ok: true; sinceIso: string | null } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, sinceIso: null };
  if (typeof raw === 'string') return parseSinceCursor(raw);
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) return parseSinceCursor(String(raw));
  return { ok: false };
}

function validateClientMutationId(raw: unknown): string | null {
  if (typeof raw !== 'string' || !CLIENT_MUTATION_ID_RE.test(raw)) return null;
  return raw;
}

// ---------------------------------------------------------------------------
// Failure type + shared quota helpers
// ---------------------------------------------------------------------------

export interface CoreFailure {
  ok: false;
  status: number;
  error: string;
  message: string;
  extra: Record<string, unknown>;
}

export interface QuotaDeltas {
  activeCount?: number;
  activeBytes?: number;
  versionsBytes?: number;
  trashBytes?: number;
}

async function quotaFailure(
  db: D1DatabaseLike,
  userId: string,
  scope: 'active' | 'history' | 'trash' | 'total' | 'builds',
): Promise<CoreFailure> {
  const usage = await computeBackupUsage(db, userId);
  if (scope === 'builds') {
    return {
      ok: false,
      status: 409,
      error: 'build_quota_exceeded',
      message: `Active build limit reached (max ${BACKUP_LIMITS.maxActiveBuilds}). Delete a build before adding another.`,
      extra: { limits: quotaLimits(), usage },
    };
  }
  const messages: Record<string, string> = {
    active: `Active build storage limit exceeded (max ${BACKUP_LIMITS.maxActiveBytes} bytes).`,
    history: `Version history storage limit exceeded (max ${BACKUP_LIMITS.maxHistoryBytes} bytes).`,
    trash: `Trash storage limit exceeded (max ${BACKUP_LIMITS.maxTrashBytes} bytes).`,
    total: `Account cloud backup storage limit exceeded (max ${BACKUP_LIMITS.maxTotalBytes} bytes).`,
  };
  return {
    ok: false,
    status: 413,
    error: 'storage_quota_exceeded',
    message: messages[scope] ?? 'Cloud backup storage quota exceeded.',
    extra: { scope, limits: quotaLimits(), usage },
  };
}

/** Checks all per-account quotas against projected usage (JS pre-check before guarded writes). */
export async function precheckBackupQuotas(
  db: D1DatabaseLike,
  userId: string,
  deltas: QuotaDeltas,
): Promise<CoreFailure | null> {
  const usage = await computeBackupUsage(db, userId);
  const activeCount = usage.buildsCount + (deltas.activeCount ?? 0);
  const activeBytes = usage.bytesUsed + (deltas.activeBytes ?? 0);
  const versionsBytes = usage.versionsBytes + (deltas.versionsBytes ?? 0);
  const trashBytes = usage.trashBytes + (deltas.trashBytes ?? 0);
  const totalBytes = usage.totalBytes + (deltas.activeBytes ?? 0) + (deltas.versionsBytes ?? 0) + (deltas.trashBytes ?? 0);
  if (activeCount > BACKUP_LIMITS.maxActiveBuilds) {
    return quotaFailure(db, userId, 'builds');
  }
  if (activeBytes > BACKUP_LIMITS.maxActiveBytes) {
    return quotaFailure(db, userId, 'active');
  }
  if (versionsBytes > BACKUP_LIMITS.maxHistoryBytes) {
    return quotaFailure(db, userId, 'history');
  }
  if (trashBytes > BACKUP_LIMITS.maxTrashBytes) {
    return quotaFailure(db, userId, 'trash');
  }
  if (totalBytes > BACKUP_LIMITS.maxTotalBytes) {
    return quotaFailure(db, userId, 'total');
  }
  return null;
}

// ---------------------------------------------------------------------------
// Canonical content hash (migration 0002; shared by all clients)
// ---------------------------------------------------------------------------

function parseStoredJson(raw: string, fallback: unknown): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Canonical backup content hash, stable across clients:
 *   sha256_hex(UTF-8(stableStringify([normalizedTitle, build, meta])))
 * `stableStringify` (src/atlas.ts) recursively sorts object keys by UTF-16
 * code unit, preserves array order, JSON-escapes strings and maps non-finite
 * numbers to null. `build`/`meta` are the parsed JSON objects (meta defaults
 * to `{}`), and the title is the normalized title that is stored server-side.
 */
export async function backupContentHash(
  title: string,
  build: unknown,
  meta: unknown,
): Promise<string> {
  return sha256Hex(stableStringify([title, build, meta]));
}

/** Hash a stored row from its JSON columns (used to lazily hash legacy rows). */
export async function backupStoredContentHash(
  title: string,
  buildJson: string,
  metaJson: string,
): Promise<string> {
  return backupContentHash(
    title,
    parseStoredJson(buildJson, null),
    parseStoredJson(metaJson, {}),
  );
}

/**
 * Returns the persisted hash, or lazily computes it from the stored JSON for
 * rows migrated before 0002 (NULL content_hash). Never writes to D1.
 */
export async function backupRowContentHash(
  row: Pick<BackupBuildRow, 'title' | 'build_json' | 'meta_json' | 'content_hash'>,
): Promise<string> {
  if (typeof row.content_hash === 'string' && row.content_hash.length === 64) {
    return row.content_hash;
  }
  return backupStoredContentHash(row.title, row.build_json, row.meta_json);
}

// ---------------------------------------------------------------------------
// Low-level row helpers
// ---------------------------------------------------------------------------

export async function loadBackupBuild(
  db: D1DatabaseLike,
  userId: string,
  id: string,
): Promise<BackupBuildRow | null> {
  return db
    .prepare(`SELECT ${BUILD_COLUMNS} FROM backup_builds WHERE user_id = ? AND id = ?`)
    .bind(userId, id)
    .first<BackupBuildRow>();
}

async function queryBackupBuilds(
  db: D1DatabaseLike,
  sql: string,
  ...params: unknown[]
): Promise<BackupBuildRow[]> {
  const result = await db.prepare(sql).bind(...params).all<BackupBuildRow>();
  return Array.isArray(result.results) ? result.results : [];
}

interface VersionMetaRow {
  version: number;
  build_bytes: number;
  meta_bytes: number;
  updated_at: string;
}

interface VersionPlan {
  coalesce: boolean;
  oldVersion: number | null;
  pruneVersions: number[];
  versionsDelta: number;
  rowsDelta: number;
  projectedVersionsBytes: number;
}

async function loadVersionMeta(
  db: D1DatabaseLike,
  userId: string,
  buildId: string,
): Promise<VersionMetaRow[]> {
  const res = await db
    .prepare(
      `SELECT version, build_bytes, meta_bytes, updated_at FROM backup_versions
       WHERE user_id = ? AND build_id = ? ORDER BY version DESC`,
    )
    .bind(userId, buildId)
    .all<VersionMetaRow>();
  return Array.isArray(res.results) ? res.results : [];
}

async function loadVersionsTotal(db: D1DatabaseLike, userId: string): Promise<number> {
  const row = await db
    .prepare('SELECT COALESCE(SUM(build_bytes + meta_bytes), 0) AS bytes FROM backup_versions WHERE user_id = ?')
    .bind(userId)
    .first<{ bytes: number }>();
  return Number(row?.bytes ?? 0);
}

function planVersionSnapshot(
  rows: VersionMetaRow[],
  versionsTotal: number,
  version: number,
  newTotal: number,
  forceNew: boolean,
  nowMs: number,
): VersionPlan {
  const latest = rows[0];
  const latestMs = latest ? Date.parse(latest.updated_at) : NaN;
  const coalesce =
    !forceNew &&
    latest !== undefined &&
    Number(latest.version) === version - 1 &&
    Number.isFinite(latestMs) &&
    nowMs - latestMs < VERSION_COALESCE_MS;
  if (coalesce && latest) {
    const oldBytes = Number(latest.build_bytes) + Number(latest.meta_bytes);
    const rest = rows.slice(1);
    const all = [{ version, bytes: newTotal }, ...rest.map((r) => ({ version: Number(r.version), bytes: Number(r.build_bytes) + Number(r.meta_bytes) }))]
      .sort((a, b) => b.version - a.version);
    const keep = new Set(all.slice(0, BACKUP_LIMITS.maxVersionsPerBuild).map((r) => r.version));
    const pruneVersions = rest.filter((r) => !keep.has(Number(r.version))).map((r) => Number(r.version));
    const pruneBytes = rest
      .filter((r) => pruneVersions.includes(Number(r.version)))
      .reduce((sum, r) => sum + Number(r.build_bytes) + Number(r.meta_bytes), 0);
    const versionsDelta = newTotal - oldBytes - pruneBytes;
    return {
      coalesce: true,
      oldVersion: Number(latest.version),
      pruneVersions,
      versionsDelta,
      rowsDelta: -pruneVersions.length,
      projectedVersionsBytes: versionsTotal + versionsDelta,
    };
  }
  const all = [{ version, bytes: newTotal }, ...rows.map((r) => ({ version: Number(r.version), bytes: Number(r.build_bytes) + Number(r.meta_bytes) }))]
    .sort((a, b) => b.version - a.version);
  const keep = new Set(all.slice(0, BACKUP_LIMITS.maxVersionsPerBuild).map((r) => r.version));
  const pruneVersions = rows.filter((r) => !keep.has(Number(r.version))).map((r) => Number(r.version));
  const pruneBytes = rows
    .filter((r) => pruneVersions.includes(Number(r.version)))
    .reduce((sum, r) => sum + Number(r.build_bytes) + Number(r.meta_bytes), 0);
  const versionsDelta = newTotal - pruneBytes;
  return {
    coalesce: false,
    oldVersion: null,
    pruneVersions,
    versionsDelta,
    rowsDelta: 1 - pruneVersions.length,
    projectedVersionsBytes: versionsTotal + versionsDelta,
  };
}

interface SnapshotInput {
  version: number;
  title: string;
  buildJson: string;
  metaJson: string;
  buildBytes: number;
  metaBytes: number;
}

interface SnapshotResult {
  ok: true;
  versionsDelta: number;
  rowsDelta: number;
  coalesced: boolean;
}

async function recordVersionSnapshot(
  db: D1DatabaseLike,
  userId: string,
  buildId: string,
  snapshot: SnapshotInput,
  nowIso: string,
  opts: { forceNew?: boolean } = {},
): Promise<SnapshotResult | CoreFailure> {
  const nowMs = Date.parse(nowIso);
  const rows = await loadVersionMeta(db, userId, buildId);
  const versionsTotal = await loadVersionsTotal(db, userId);
  const newTotal = snapshot.buildBytes + snapshot.metaBytes;
  const plan = planVersionSnapshot(
    rows,
    versionsTotal,
    snapshot.version,
    newTotal,
    opts.forceNew === true,
    nowMs,
  );
  if (plan.projectedVersionsBytes > BACKUP_LIMITS.maxHistoryBytes) {
    return quotaFailure(db, userId, 'history');
  }
  const usage = await computeBackupUsage(db, userId);
  const projectedTotal = usage.totalBytes - usage.versionsBytes + plan.projectedVersionsBytes;
  if (projectedTotal > BACKUP_LIMITS.maxTotalBytes) {
    return quotaFailure(db, userId, 'total');
  }
  if (plan.coalesce && plan.oldVersion !== null) {
    const excluded = [plan.oldVersion, ...plan.pruneVersions];
    const placeholders = excluded.map(() => '?').join(', ');
    const update = await db
      .prepare(
        `UPDATE backup_versions
         SET version = ?, title = ?, build_json = ?, meta_json = ?, build_bytes = ?, meta_bytes = ?, updated_at = ?
         WHERE user_id = ? AND build_id = ? AND version = ?
           AND (SELECT COALESCE(SUM(build_bytes + meta_bytes), 0) FROM backup_versions
                WHERE user_id = ? AND NOT (build_id = ? AND version IN (${placeholders}))) + ? <= ?`,
      )
      .bind(
        snapshot.version,
        snapshot.title,
        snapshot.buildJson,
        snapshot.metaJson,
        snapshot.buildBytes,
        snapshot.metaBytes,
        nowIso,
        userId,
        buildId,
        plan.oldVersion,
        userId,
        buildId,
        ...excluded,
        newTotal,
        BACKUP_LIMITS.maxHistoryBytes,
      )
      .run();
    if (Number(update.meta?.changes ?? 0) !== 1) {
      return quotaFailure(db, userId, 'history');
    }
    if (plan.pruneVersions.length > 0) {
      const ph = plan.pruneVersions.map(() => '?').join(', ');
      await db
        .prepare(`DELETE FROM backup_versions WHERE user_id = ? AND build_id = ? AND version IN (${ph})`)
        .bind(userId, buildId, ...plan.pruneVersions)
        .run();
    }
    return {
      ok: true,
      versionsDelta: plan.versionsDelta,
      rowsDelta: plan.rowsDelta,
      coalesced: true,
    };
  }
  let pruneClause = '';
  const pruneParams: unknown[] = [];
  if (plan.pruneVersions.length > 0) {
    const ph = plan.pruneVersions.map(() => '?').join(', ');
    pruneClause = `AND NOT (build_id = ? AND version IN (${ph}))`;
    pruneParams.push(buildId, ...plan.pruneVersions);
  }
  const insert = await db
    .prepare(
      `INSERT OR IGNORE INTO backup_versions (
         user_id, build_id, version, title, build_json, meta_json, build_bytes, meta_bytes,
         created_at, updated_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COALESCE(SUM(build_bytes + meta_bytes), 0) FROM backup_versions
              WHERE user_id = ? ${pruneClause}) + ? <= ?`,
    )
    .bind(
      userId,
      buildId,
      snapshot.version,
      snapshot.title,
      snapshot.buildJson,
      snapshot.metaJson,
      snapshot.buildBytes,
      snapshot.metaBytes,
      nowIso,
      nowIso,
      userId,
      ...pruneParams,
      newTotal,
      BACKUP_LIMITS.maxHistoryBytes,
    )
    .run();
  if (Number(insert.meta?.changes ?? 0) !== 1) {
    return quotaFailure(db, userId, 'history');
  }
  if (plan.pruneVersions.length > 0) {
    const ph = plan.pruneVersions.map(() => '?').join(', ');
    await db
      .prepare(`DELETE FROM backup_versions WHERE user_id = ? AND build_id = ? AND version IN (${ph})`)
      .bind(userId, buildId, ...plan.pruneVersions)
      .run();
  }
  return {
    ok: true,
    versionsDelta: plan.versionsDelta,
    rowsDelta: plan.rowsDelta,
    coalesced: false,
  };
}

async function finalizeUsage(
  db: D1DatabaseLike,
  _userId: string,
  delta: { activeBytes: number; versionsBytes: number; trashBytes: number; rows: number },
  nowIso: string,
): Promise<void> {
  // Hot-path writes no longer recompute the unused backup_accounts cached
  // counters (usage is always computed from actual rows; guards use limits
  // checks / real sums). recomputeAccountCounters stays for lazy migration.
  await adjustGlobalCounters(db, delta, nowIso);
}

async function trimUserTombstones(
  db: D1DatabaseLike,
  userId: string,
  protectId: string,
): Promise<number> {
  const countRow = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM backup_builds
       WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NULL`,
    )
    .bind(userId)
    .first<{ c: number }>();
  const excess = Number(countRow?.c ?? 0) - BACKUP_LIMITS.maxTombstones;
  if (excess <= 0) return 0;
  const res = await db
    .prepare(
      `SELECT id FROM backup_builds
       WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NULL AND id != ?
       ORDER BY updated_at ASC, id ASC LIMIT ?`,
    )
    .bind(userId, protectId, excess)
    .all<{ id: string }>();
  const ids = (Array.isArray(res.results) ? res.results : []).map((r) => r.id);
  if (ids.length === 0) return 0;
  const ph = ids.map(() => '?').join(', ');
  const del = await db
    .prepare(
      `DELETE FROM backup_builds
       WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NULL AND id IN (${ph})`,
    )
    .bind(userId, ...ids)
    .run();
  return Number(del.meta?.changes ?? 0);
}

// ---------------------------------------------------------------------------
// Core mutation operations (shared by sync API + legacy builds endpoints)
// ---------------------------------------------------------------------------

export interface PutOk {
  ok: true;
  created: boolean;
  item: PublicBuildItemLike;
  /** True when the active row already has identical canonical content (no D1 writes, 0 credits). */
  unchanged?: boolean;
  /** True when the update coalesced into the <=15-minute version snapshot (2 credits vs 8). */
  coalesced?: boolean;
}
export type PutResult = PutOk | CoreFailure;

export async function applyPutCore(
  db: D1DatabaseLike,
  userId: string,
  id: string,
  v: ValidatedBuildInput,
  baseVersion: number | null,
  nowIso: string,
): Promise<PutResult> {
  const nowMs = Date.parse(nowIso);
  const metaBytes = v.metaBytes;
  const buildBytes = v.sizeBytes;
  const totalBytes = v.totalBytes;
  const newHash = await backupContentHash(v.title, v.build, v.meta);

  if (baseVersion === null) {
    const existing = await loadBackupBuild(db, userId, id);
    if (existing) {
      if (existing.deleted_at === null && (await backupRowContentHash(existing)) === newHash) {
        return {
          ok: true,
          created: false,
          unchanged: true,
          item: backupItemFromRow(existing),
        };
      }
      return {
        ok: false,
        status: 409,
        error: 'version_conflict',
        message: 'Build version conflict; merge with the server copy and retry.',
        extra: { server: backupItemFromRow(existing) },
      };
    }
    const pre = await precheckBackupQuotas(db, userId, {
      activeCount: 1,
      activeBytes: totalBytes,
      versionsBytes: totalBytes,
    });
    if (pre) return pre;

    const insert = await db
      .prepare(
        `INSERT OR IGNORE INTO backup_builds (
           user_id, id, title, build_json, meta_json, version, build_bytes, meta_bytes,
           created_at, updated_at, deleted_at, trash_expires_at, content_hash
         )
         SELECT ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, NULL, ?
         WHERE (SELECT COUNT(*) FROM backup_builds WHERE user_id = ? AND deleted_at IS NULL) < ?
           AND (SELECT COALESCE(SUM(build_bytes + meta_bytes), 0) FROM backup_builds WHERE user_id = ? AND deleted_at IS NULL) + ? <= ?`,
      )
      .bind(
        userId,
        id,
        v.title,
        v.buildJson,
        v.metaJson,
        buildBytes,
        metaBytes,
        nowIso,
        nowIso,
        newHash,
        userId,
        BACKUP_LIMITS.maxActiveBuilds,
        userId,
        totalBytes,
        BACKUP_LIMITS.maxActiveBytes,
      )
      .run();
    if (Number(insert.meta?.changes ?? 0) !== 1) {
      const raced = await loadBackupBuild(db, userId, id);
      if (raced) {
        return {
          ok: false,
          status: 409,
          error: 'version_conflict',
          message: 'Build version conflict; merge with the server copy and retry.',
          extra: { server: backupItemFromRow(raced) },
        };
      }
      const usage = await computeBackupUsage(db, userId);
      if (usage.buildsCount + 1 > BACKUP_LIMITS.maxActiveBuilds) {
        return quotaFailure(db, userId, 'builds');
      }
      return quotaFailure(db, userId, 'active');
    }
    const snapshot = await recordVersionSnapshot(
      db,
      userId,
      id,
      {
        version: 1,
        title: v.title,
        buildJson: v.buildJson,
        metaJson: v.metaJson,
        buildBytes,
        metaBytes,
      },
      nowIso,
      { forceNew: true },
    );
    if (!snapshot.ok) {
      await db
        .prepare('DELETE FROM backup_builds WHERE user_id = ? AND id = ? AND version = 1 AND deleted_at IS NULL')
        .bind(userId, id)
        .run();
      return snapshot;
    }
    await finalizeUsage(
      db,
      userId,
      {
        activeBytes: totalBytes,
        versionsBytes: snapshot.versionsDelta,
        trashBytes: 0,
        rows: 1 + snapshot.rowsDelta,
      },
      nowIso,
    );
    const row = await loadBackupBuild(db, userId, id);
    if (!row) {
      return {
        ok: false,
        status: 500,
        error: 'internal_error',
        message: 'Build could not be loaded.',
        extra: {},
      };
    }
    return { ok: true, created: true, item: backupItemFromRow(row) };
  }

  const existing = await loadBackupBuild(db, userId, id);
  if (!existing) {
    return { ok: false, status: 404, error: 'build_not_found', message: 'Build not found.', extra: {} };
  }
  if (existing.deleted_at !== null) {
    return {
      ok: false,
      status: 409,
      error: 'version_conflict',
      message: 'Build version conflict; merge with the server copy and retry.',
      extra: { server: backupItemFromRow(existing) },
    };
  }
  if ((await backupRowContentHash(existing)) === newHash) {
    return {
      ok: true,
      created: false,
      unchanged: true,
      item: backupItemFromRow(existing),
    };
  }
  if (Number(existing.version) !== baseVersion) {
    return {
      ok: false,
      status: 409,
      error: 'version_conflict',
      message: 'Build version conflict; merge with the server copy and retry.',
      extra: { server: backupItemFromRow(existing) },
    };
  }
  const newVersion = Number(existing.version) + 1;
  const oldTotal = Number(existing.build_bytes) + Number(existing.meta_bytes);
  const rows = await loadVersionMeta(db, userId, id);
  const versionsTotal = await loadVersionsTotal(db, userId);
  const plan = planVersionSnapshot(rows, versionsTotal, newVersion, totalBytes, false, nowMs);
  const pre = await precheckBackupQuotas(db, userId, {
    activeBytes: totalBytes - oldTotal,
    versionsBytes: plan.versionsDelta,
  });
  if (pre) return pre;

  const update = await db
    .prepare(
      `UPDATE backup_builds
       SET title = ?, build_json = ?, meta_json = ?, version = ?, build_bytes = ?, meta_bytes = ?, updated_at = ?, content_hash = ?
       WHERE user_id = ? AND id = ? AND version = ? AND deleted_at IS NULL
         AND (SELECT COALESCE(SUM(build_bytes + meta_bytes), 0) FROM backup_builds
              WHERE user_id = ? AND deleted_at IS NULL AND id != ?) + ? <= ?`,
    )
    .bind(
      v.title,
      v.buildJson,
      v.metaJson,
      newVersion,
      buildBytes,
      metaBytes,
      nowIso,
      newHash,
      userId,
      id,
      baseVersion,
      userId,
      id,
      totalBytes,
      BACKUP_LIMITS.maxActiveBytes,
    )
    .run();
  if (Number(update.meta?.changes ?? 0) !== 1) {
    const raced = await loadBackupBuild(db, userId, id);
    if (!raced) {
      return { ok: false, status: 404, error: 'build_not_found', message: 'Build not found.', extra: {} };
    }
    if (raced.deleted_at !== null || Number(raced.version) !== baseVersion) {
      return {
        ok: false,
        status: 409,
        error: 'version_conflict',
        message: 'Build version conflict; merge with the server copy and retry.',
        extra: { server: backupItemFromRow(raced) },
      };
    }
    return quotaFailure(db, userId, 'active');
  }
  const snapshot = await recordVersionSnapshot(
    db,
    userId,
    id,
    {
      version: newVersion,
      title: v.title,
      buildJson: v.buildJson,
      metaJson: v.metaJson,
      buildBytes,
      metaBytes,
    },
    nowIso,
    { forceNew: false },
  );
  if (!snapshot.ok) {
    // Roll back the active row so a failed history write never leaves an unsaved version.
    await db
      .prepare(
        `UPDATE backup_builds
         SET title = ?, build_json = ?, meta_json = ?, version = ?, build_bytes = ?, meta_bytes = ?, updated_at = ?, content_hash = ?
         WHERE user_id = ? AND id = ? AND version = ?`,
      )
      .bind(
        existing.title,
        existing.build_json,
        existing.meta_json,
        existing.version,
        existing.build_bytes,
        existing.meta_bytes,
        existing.updated_at,
        existing.content_hash ?? null,
        userId,
        id,
        newVersion,
      )
      .run();
    return snapshot;
  }
  await finalizeUsage(
    db,
    userId,
    {
      activeBytes: totalBytes - oldTotal,
      versionsBytes: snapshot.versionsDelta,
      trashBytes: 0,
      rows: snapshot.rowsDelta,
    },
    nowIso,
  );
  const row = await loadBackupBuild(db, userId, id);
  if (!row) {
    return { ok: false, status: 500, error: 'internal_error', message: 'Build could not be loaded.', extra: {} };
  }
  return { ok: true, created: false, coalesced: snapshot.coalesced, item: backupItemFromRow(row) };
}

export interface DeleteOk {
  ok: true;
  alreadyDeleted: boolean;
  item: PublicBuildItemLike;
}
export type DeleteResult = DeleteOk | CoreFailure;

export async function applyDeleteCore(
  db: D1DatabaseLike,
  userId: string,
  id: string,
  baseVersion: number | null,
  nowIso: string,
): Promise<DeleteResult> {
  const row = await loadBackupBuild(db, userId, id);
  if (!row) {
    return { ok: false, status: 404, error: 'build_not_found', message: 'Build not found.', extra: {} };
  }
  if (row.deleted_at !== null) {
    return { ok: true, alreadyDeleted: true, item: backupItemFromRow(row) };
  }
  if (baseVersion !== null && Number(row.version) !== baseVersion) {
    return {
      ok: false,
      status: 409,
      error: 'version_conflict',
      message: 'Build version conflict; merge with the server copy and retry.',
      extra: { server: backupItemFromRow(row) },
    };
  }
  const rowTotal = Number(row.build_bytes) + Number(row.meta_bytes);
  const pre = await precheckBackupQuotas(db, userId, {
    activeBytes: -rowTotal,
    trashBytes: rowTotal,
  });
  if (pre) return pre;
  const nowMs = Date.parse(nowIso);
  const expiresAt = new Date(nowMs + TRASH_RETENTION_MS).toISOString();
  const guardVersion = baseVersion ?? Number(row.version);
  const update = await db
    .prepare(
      `UPDATE backup_builds
       SET deleted_at = ?, updated_at = ?, trash_expires_at = ?, version = version + 1, content_hash = NULL
       WHERE user_id = ? AND id = ? AND version = ? AND deleted_at IS NULL
         AND (SELECT COALESCE(SUM(build_bytes + meta_bytes), 0) FROM backup_builds
              WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL) + ? <= ?`,
    )
    .bind(
      nowIso,
      nowIso,
      expiresAt,
      userId,
      id,
      guardVersion,
      userId,
      rowTotal,
      BACKUP_LIMITS.maxTrashBytes,
    )
    .run();
  if (Number(update.meta?.changes ?? 0) !== 1) {
    const latest = await loadBackupBuild(db, userId, id);
    if (!latest) {
      return { ok: false, status: 404, error: 'build_not_found', message: 'Build not found.', extra: {} };
    }
    if (latest.deleted_at !== null) {
      return { ok: true, alreadyDeleted: true, item: backupItemFromRow(latest) };
    }
    if (baseVersion === null || Number(latest.version) !== baseVersion) {
      return {
        ok: false,
        status: 409,
        error: 'version_conflict',
        message: 'Build version conflict; merge with the server copy and retry.',
        extra: { server: backupItemFromRow(latest) },
      };
    }
    return quotaFailure(db, userId, 'trash');
  }
  await finalizeUsage(
    db,
    userId,
    { activeBytes: -rowTotal, versionsBytes: 0, trashBytes: rowTotal, rows: 0 },
    nowIso,
  );
  const latest = await loadBackupBuild(db, userId, id);
  if (!latest) {
    return { ok: false, status: 404, error: 'build_not_found', message: 'Build not found.', extra: {} };
  }
  return { ok: true, alreadyDeleted: false, item: backupItemFromRow(latest) };
}

export interface PurgeOk {
  ok: true;
  alreadyPurged: boolean;
  item: PublicBuildItemLike;
}
export type PurgeResult = PurgeOk | CoreFailure;

export async function applyPurgeCore(
  db: D1DatabaseLike,
  userId: string,
  id: string,
  nowIso: string,
): Promise<PurgeResult> {
  const row = await loadBackupBuild(db, userId, id);
  if (!row) {
    return { ok: false, status: 404, error: 'build_not_found', message: 'Build not found.', extra: {} };
  }
  if (row.deleted_at === null) {
    return {
      ok: false,
      status: 409,
      error: 'not_in_trash',
      message: 'Build is active; move it to trash before purging.',
      extra: { server: backupItemFromRow(row) },
    };
  }
  if (row.trash_expires_at === null) {
    return { ok: true, alreadyPurged: true, item: backupItemFromRow(row) };
  }
  const rowTotal = Number(row.build_bytes) + Number(row.meta_bytes);
  const versionAgg = await db
    .prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(build_bytes + meta_bytes), 0) AS b
       FROM backup_versions WHERE user_id = ? AND build_id = ?`,
    )
    .bind(userId, id)
    .first<{ c: number; b: number }>();
  const versionCount = Number(versionAgg?.c ?? 0);
  const versionBytes = Number(versionAgg?.b ?? 0);

  const update = await db
    .prepare(
      `UPDATE backup_builds
       SET build_json = 'null', meta_json = 'null', build_bytes = 0, meta_bytes = 0, trash_expires_at = NULL, content_hash = NULL
       WHERE user_id = ? AND id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL`,
    )
    .bind(userId, id)
    .run();
  if (Number(update.meta?.changes ?? 0) !== 1) {
    const latest = await loadBackupBuild(db, userId, id);
    if (!latest) {
      return { ok: false, status: 404, error: 'build_not_found', message: 'Build not found.', extra: {} };
    }
    if (latest.trash_expires_at === null) {
      return { ok: true, alreadyPurged: true, item: backupItemFromRow(latest) };
    }
    return { ok: false, status: 409, error: 'not_in_trash', message: 'Build is not in trash.', extra: {} };
  }
  await db
    .prepare('DELETE FROM backup_versions WHERE user_id = ? AND build_id = ?')
    .bind(userId, id)
    .run();
  const removedTombstones = await trimUserTombstones(db, userId, id);
  await finalizeUsage(
    db,
    userId,
    {
      activeBytes: 0,
      versionsBytes: -versionBytes,
      trashBytes: -rowTotal,
      rows: -(versionCount + removedTombstones),
    },
    nowIso,
  );
  const latest = await loadBackupBuild(db, userId, id);
  if (!latest) {
    return { ok: false, status: 404, error: 'build_not_found', message: 'Build not found.', extra: {} };
  }
  return { ok: true, alreadyPurged: false, item: backupItemFromRow(latest) };
}

export interface RestoreParams {
  version?: number | null;
  fromTrash?: boolean;
  baseVersion: number;
}

export interface RestoreOk {
  ok: true;
  item: PublicBuildItemLike;
  restoredFrom: { version?: number; fromTrash?: true };
}
export type RestoreResult = RestoreOk | CoreFailure;

export async function applyRestoreCore(
  db: D1DatabaseLike,
  userId: string,
  id: string,
  params: RestoreParams,
  nowIso: string,
): Promise<RestoreResult> {
  const nowMs = Date.parse(nowIso);
  const row = await loadBackupBuild(db, userId, id);
  if (!row) {
    return { ok: false, status: 404, error: 'build_not_found', message: 'Build not found.', extra: {} };
  }
  if (params.fromTrash === true) {
    if (row.deleted_at === null) {
      return {
        ok: false,
        status: 409,
        error: 'version_conflict',
        message: 'Build is not in trash; restore conflicts with the active copy.',
        extra: { server: backupItemFromRow(row) },
      };
    }
    if (row.trash_expires_at === null) {
      return {
        ok: false,
        status: 410,
        error: 'version_expired',
        message: 'Trash retention expired; the build can no longer be restored.',
        extra: { server: backupItemFromRow(row) },
      };
    }
    if (row.trash_expires_at <= nowIso) {
      await applyPurgeCore(db, userId, id, nowIso);
      const tomb = await loadBackupBuild(db, userId, id);
      return {
        ok: false,
        status: 410,
        error: 'version_expired',
        message: 'Trash retention expired; the build can no longer be restored.',
        extra: tomb ? { server: backupItemFromRow(tomb) } : {},
      };
    }
    if (Number(row.version) !== params.baseVersion) {
      return {
        ok: false,
        status: 409,
        error: 'version_conflict',
        message: 'Build version conflict; merge with the server copy and retry.',
        extra: { server: backupItemFromRow(row) },
      };
    }
    const rowTotal = Number(row.build_bytes) + Number(row.meta_bytes);
    const newVersion = Number(row.version) + 1;
    const restoredHash = await backupStoredContentHash(row.title, row.build_json, row.meta_json);
    const rows = await loadVersionMeta(db, userId, id);
    const versionsTotal = await loadVersionsTotal(db, userId);
    const plan = planVersionSnapshot(rows, versionsTotal, newVersion, rowTotal, true, nowMs);
    const pre = await precheckBackupQuotas(db, userId, {
      activeCount: 1,
      activeBytes: rowTotal,
      versionsBytes: plan.versionsDelta,
      trashBytes: -rowTotal,
    });
    if (pre) return pre;
    const update = await db
      .prepare(
        `UPDATE backup_builds
         SET deleted_at = NULL, trash_expires_at = NULL, version = ?, updated_at = ?, content_hash = ?
         WHERE user_id = ? AND id = ? AND version = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL
           AND (SELECT COUNT(*) FROM backup_builds WHERE user_id = ? AND deleted_at IS NULL) < ?
           AND (SELECT COALESCE(SUM(build_bytes + meta_bytes), 0) FROM backup_builds WHERE user_id = ? AND deleted_at IS NULL) + ? <= ?`,
      )
      .bind(
        newVersion,
        nowIso,
        restoredHash,
        userId,
        id,
        row.version,
        userId,
        BACKUP_LIMITS.maxActiveBuilds,
        userId,
        rowTotal,
        BACKUP_LIMITS.maxActiveBytes,
      )
      .run();
    if (Number(update.meta?.changes ?? 0) !== 1) {
      const latest = await loadBackupBuild(db, userId, id);
      if (!latest) {
        return { ok: false, status: 404, error: 'build_not_found', message: 'Build not found.', extra: {} };
      }
      if (latest.deleted_at === null || Number(latest.version) !== params.baseVersion) {
        return {
          ok: false,
          status: 409,
          error: 'version_conflict',
          message: 'Build version conflict; merge with the server copy and retry.',
          extra: { server: backupItemFromRow(latest) },
        };
      }
      if (latest.trash_expires_at === null) {
        return {
          ok: false,
          status: 410,
          error: 'version_expired',
          message: 'Trash retention expired; the build can no longer be restored.',
          extra: { server: backupItemFromRow(latest) },
        };
      }
      const usage = await computeBackupUsage(db, userId);
      if (usage.buildsCount + 1 > BACKUP_LIMITS.maxActiveBuilds) return quotaFailure(db, userId, 'builds');
      return quotaFailure(db, userId, 'active');
    }
    const snapshot = await recordVersionSnapshot(
      db,
      userId,
      id,
      {
        version: newVersion,
        title: row.title,
        buildJson: row.build_json,
        metaJson: row.meta_json,
        buildBytes: Number(row.build_bytes),
        metaBytes: Number(row.meta_bytes),
      },
      nowIso,
      { forceNew: true },
    );
    if (!snapshot.ok) {
      await db
        .prepare(
          `UPDATE backup_builds
           SET deleted_at = ?, trash_expires_at = ?, version = ?, updated_at = ?, content_hash = ?
           WHERE user_id = ? AND id = ? AND version = ? AND deleted_at IS NULL`,
        )
        .bind(
          row.deleted_at,
          row.trash_expires_at,
          row.version,
          row.updated_at,
          row.content_hash ?? null,
          userId,
          id,
          newVersion,
        )
        .run();
      return snapshot;
    }
    await finalizeUsage(
      db,
      userId,
      {
        activeBytes: rowTotal,
        versionsBytes: snapshot.versionsDelta,
        trashBytes: -rowTotal,
        rows: snapshot.rowsDelta,
      },
      nowIso,
    );
    const latest = await loadBackupBuild(db, userId, id);
    if (!latest) {
      return { ok: false, status: 500, error: 'internal_error', message: 'Build could not be loaded.', extra: {} };
    }
    return { ok: true, item: backupItemFromRow(latest), restoredFrom: { fromTrash: true } };
  }

  // Restore a historical version snapshot.
  const versionNumber = params.version as number;
  if (row.deleted_at !== null) {
    return {
      ok: false,
      status: 409,
      error: 'version_conflict',
      message: 'Build is deleted; restore it from trash before restoring a version.',
      extra: { server: backupItemFromRow(row) },
    };
  }
  if (Number(row.version) !== params.baseVersion) {
    return {
      ok: false,
      status: 409,
      error: 'version_conflict',
      message: 'Build version conflict; merge with the server copy and retry.',
      extra: { server: backupItemFromRow(row) },
    };
  }
  const versionRow = await db
    .prepare(
      `SELECT user_id, build_id, version, title, build_json, meta_json, build_bytes, meta_bytes, created_at, updated_at
       FROM backup_versions WHERE user_id = ? AND build_id = ? AND version = ?`,
    )
    .bind(userId, id, versionNumber)
    .first<{
      user_id: string;
      build_id: string;
      version: number;
      title: string;
      build_json: string;
      meta_json: string;
      build_bytes: number;
      meta_bytes: number;
      created_at: string;
      updated_at: string;
    }>();
  if (!versionRow) {
    return {
      ok: false,
      status: 410,
      error: 'version_expired',
      message: 'That version is no longer available (history keeps the last 5 versions).',
      extra: {},
    };
  }
  const oldTotal = Number(row.build_bytes) + Number(row.meta_bytes);
  const newTotal = Number(versionRow.build_bytes) + Number(versionRow.meta_bytes);
  const newVersion = Number(row.version) + 1;
  const restoredHash = await backupStoredContentHash(
    versionRow.title,
    versionRow.build_json,
    versionRow.meta_json,
  );
  const rows = await loadVersionMeta(db, userId, id);
  const versionsTotal = await loadVersionsTotal(db, userId);
  const plan = planVersionSnapshot(rows, versionsTotal, newVersion, newTotal, true, nowMs);
  const pre = await precheckBackupQuotas(db, userId, {
    activeBytes: newTotal - oldTotal,
    versionsBytes: plan.versionsDelta,
  });
  if (pre) return pre;
  const update = await db
    .prepare(
      `UPDATE backup_builds
       SET title = ?, build_json = ?, meta_json = ?, build_bytes = ?, meta_bytes = ?, version = ?, updated_at = ?, content_hash = ?
       WHERE user_id = ? AND id = ? AND version = ? AND deleted_at IS NULL
         AND (SELECT COALESCE(SUM(build_bytes + meta_bytes), 0) FROM backup_builds
              WHERE user_id = ? AND deleted_at IS NULL AND id != ?) + ? <= ?`,
    )
    .bind(
      versionRow.title,
      versionRow.build_json,
      versionRow.meta_json,
      versionRow.build_bytes,
      versionRow.meta_bytes,
      newVersion,
      nowIso,
      restoredHash,
      userId,
      id,
      params.baseVersion,
      userId,
      id,
      newTotal,
      BACKUP_LIMITS.maxActiveBytes,
    )
    .run();
  if (Number(update.meta?.changes ?? 0) !== 1) {
    const latest = await loadBackupBuild(db, userId, id);
    if (!latest) {
      return { ok: false, status: 404, error: 'build_not_found', message: 'Build not found.', extra: {} };
    }
    if (latest.deleted_at !== null || Number(latest.version) !== params.baseVersion) {
      return {
        ok: false,
        status: 409,
        error: 'version_conflict',
        message: 'Build version conflict; merge with the server copy and retry.',
        extra: { server: backupItemFromRow(latest) },
      };
    }
    return quotaFailure(db, userId, 'active');
  }
  const snapshot = await recordVersionSnapshot(
    db,
    userId,
    id,
    {
      version: newVersion,
      title: versionRow.title,
      buildJson: versionRow.build_json,
      metaJson: versionRow.meta_json,
      buildBytes: Number(versionRow.build_bytes),
      metaBytes: Number(versionRow.meta_bytes),
    },
    nowIso,
    { forceNew: true },
  );
  if (!snapshot.ok) {
    await db
      .prepare(
        `UPDATE backup_builds
         SET title = ?, build_json = ?, meta_json = ?, build_bytes = ?, meta_bytes = ?, version = ?, updated_at = ?, content_hash = ?
         WHERE user_id = ? AND id = ? AND version = ?`,
      )
      .bind(
        row.title,
        row.build_json,
        row.meta_json,
        row.build_bytes,
        row.meta_bytes,
        row.version,
        row.updated_at,
        row.content_hash ?? null,
        userId,
        id,
        newVersion,
      )
      .run();
    return snapshot;
  }
  await finalizeUsage(
    db,
    userId,
    {
      activeBytes: newTotal - oldTotal,
      versionsBytes: snapshot.versionsDelta,
      trashBytes: 0,
      rows: snapshot.rowsDelta,
    },
    nowIso,
  );
  const latest = await loadBackupBuild(db, userId, id);
  if (!latest) {
    return { ok: false, status: 500, error: 'internal_error', message: 'Build could not be loaded.', extra: {} };
  }
  return {
    ok: true,
    item: backupItemFromRow(latest),
    restoredFrom: { version: versionNumber },
  };
}

// ---------------------------------------------------------------------------
// Auth / responses for budget + paused states
// ---------------------------------------------------------------------------

async function requireBackupAuth(
  request: Request,
  ctx: AccountsContext,
): Promise<
  | { ok: true; userId: string; user: PublicUser; db: D1DatabaseLike }
  | { ok: false; response: Response }
> {
  if (!ctx.backupDb) return { ok: false, response: databaseUnavailable(ctx) };
  const auth = await authenticateRequest(request, ctx.db);
  if (!auth.ok) return { ok: false, response: authFailureResponse(auth, ctx.corsOrigin) };
  return { ok: true, userId: auth.session.user.id, user: auth.session.user, db: ctx.backupDb };
}

function pausedOnLimitErrorResponse(ctx: AccountsContext): Response {
  const nowMs = Date.now();
  const retryAfter = retryAfterSeconds(nowMs);
  const resetsAt = resetsAtIso(nowMs);
  return backupJson(
    ctx,
    {
      ok: false,
      error: 'cloud_backup_paused',
      message: 'Cloud backup is temporarily paused while storage limits recover. Please try again later.',
      reason: 'd1_limit',
      retryAfter,
      resetsAt,
      global: { ok: false, paused: true, resetsAt, reason: 'd1_limit' },
    },
    503,
    { 'Retry-After': String(retryAfter) },
  );
}

async function pausedResponse(
  ctx: AccountsContext,
  db: D1DatabaseLike | undefined,
  userId: string | undefined,
  nowMs: number,
  status: BackupGlobalStatus,
): Promise<Response> {
  const retryAfter = retryAfterSeconds(nowMs);
  const resetsAt = resetsAtIso(nowMs);
  let extra: Record<string, unknown> = {};
  if (db && userId) {
    try {
      const usage = await computeBackupUsage(db, userId);
      const daily = await getDailyStatus(db, userId, nowMs);
      extra = { usage, limits: publicBackupLimits(), daily };
    } catch {
      extra = {};
    }
  }
  return backupJson(
    ctx,
    {
      ok: false,
      error: 'cloud_backup_paused',
      message: 'Cloud backup is temporarily paused; existing builds remain readable. Try again after the pause clears or the UTC day resets.',
      ...(status.reason ? { reason: status.reason } : {}),
      retryAfter,
      resetsAt,
      global: status,
      ...extra,
    },
    503,
    { 'Retry-After': String(retryAfter) },
  );
}

async function budgetExceededResponse(
  ctx: AccountsContext,
  db: D1DatabaseLike,
  userId: string,
  nowMs: number,
  reason: string,
  dailyOverride?: BackupDailyStatus,
): Promise<Response> {
  const retryAfter = retryAfterSeconds(nowMs);
  const resetsAt = resetsAtIso(nowMs);
  const usage = await computeBackupUsage(db, userId);
  const globalStatus = (await getBackupGlobalStatus(db, nowMs)).status;
  const daily = dailyOverride ?? (await getDailyStatus(db, userId, nowMs));
  return backupJson(
    ctx,
    {
      ok: false,
      error: 'sync_budget_exceeded',
      message:
        reason === 'sync_calls'
          ? 'Daily cloud backup sync call budget exceeded. Try again after the UTC day resets.'
          : 'Daily cloud backup write budget exceeded. Try again after the UTC day resets.',
      reason,
      retryAfter,
      resetsAt,
      usage,
      limits: publicBackupLimits(),
      global: globalStatus,
      daily,
    },
    429,
    { 'Retry-After': String(retryAfter) },
  );
}

/**
 * Charges one non-sync write (legacy save/delete/import, restore endpoint, trash
 * purge) against both account and global daily budgets. Returns a response on
 * rejection or null when charged.
 */
export async function chargeLegacyWriteBudget(
  ctx: AccountsContext,
  db: D1DatabaseLike,
  userId: string,
  credits: number,
  nowMs: number,
): Promise<Response | null> {
  const globalStatus = (await getBackupGlobalStatus(db, nowMs)).status;
  if (!globalStatus.ok) return pausedResponse(ctx, db, userId, nowMs, globalStatus);
  const account = await consumeAccountBudget(db, userId, { credits }, nowMs);
  if (!account.ok) {
    return budgetExceededResponse(ctx, db, userId, nowMs, account.reason, account.daily);
  }
  const global = await consumeGlobalWriteBudget(db, { credits }, nowMs);
  if (!global.ok) {
    await refundAccountCredits(db, userId, credits, nowMs);
    return pausedResponse(ctx, db, userId, nowMs, global.status);
  }
  return null;
}

export function legacyFailureResponse(ctx: AccountsContext, failure: CoreFailure): Response {
  return backupError(ctx, failure.status, failure.error, failure.message, failure.extra);
}

// ---------------------------------------------------------------------------
// Sync validation + stored mutation results
// ---------------------------------------------------------------------------

interface MutationResultBase {
  clientMutationId: string;
  status: number;
  ok: boolean;
}
export interface MutationResult extends MutationResultBase {
  error?: string;
  message?: string;
  item?: PublicBuildItemLike;
  server?: PublicBuildItemLike;
  fieldErrors?: Record<string, string>;
  limits?: Record<string, number>;
  usage?: BackupUsage;
  scope?: string;
  created?: boolean;
  unchanged?: boolean;
  coalesced?: boolean;
  alreadyDeleted?: boolean;
  alreadyPurged?: boolean;
  purged?: boolean;
  restored?: boolean;
  restoredFrom?: { version?: number; fromTrash?: true };
  [key: string]: unknown;
}

function mutationErrorResult(
  clientMutationId: string,
  status: number,
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
): MutationResult {
  return { clientMutationId, status, ok: false, error, message, ...extra };
}

function failureToMutationResult(clientMutationId: string, failure: CoreFailure): MutationResult {
  return {
    clientMutationId,
    status: failure.status,
    ok: false,
    error: failure.error,
    message: failure.message,
    ...failure.extra,
  };
}

type ValidatedMutation =
  | { ok: true; op: 'put'; buildId: string; input: ValidatedBuildInput; baseVersion: number | null }
  | { ok: true; op: 'delete'; buildId: string; baseVersion: number | null }
  | { ok: true; op: 'restore'; buildId: string; version: number | null; fromTrash: boolean; baseVersion: number }
  | { ok: true; op: 'purge'; buildId: string }
  | { ok: false; result: MutationResult };

function validateMutationShape(clientId: string, raw: Record<string, unknown>): ValidatedMutation {
  const buildId = raw.buildId;
  if (typeof buildId !== 'string' || !BUILD_ID_RE.test(buildId)) {
    return {
      ok: false,
      result: mutationErrorResult(clientId, 400, 'invalid_id', 'Build id must match [A-Za-z0-9_-]{8,64}.', {
        fieldErrors: { buildId: 'Build id must match [A-Za-z0-9_-]{8,64}.' },
      }),
    };
  }
  const op = raw.op;
  if (typeof op !== 'string' || !(MUTATION_OPS as readonly string[]).includes(op)) {
    return {
      ok: false,
      result: mutationErrorResult(clientId, 400, 'invalid_mutation', 'op must be put, delete, restore or purge.', {
        fieldErrors: { op: 'op must be put, delete, restore or purge.' },
      }),
    };
  }
  if (op === 'put') {
    const validation = validateBuildInput({
      title: raw.title,
      build: raw.build,
      meta: raw.meta,
      baseVersion: raw.baseVersion,
    });
    if (!validation.ok) {
      return {
        ok: false,
        result: mutationErrorResult(clientId, validation.status, validation.error, validation.message, {
          fieldErrors: validation.fieldErrors,
        }),
      };
    }
    return {
      ok: true,
      op: 'put',
      buildId,
      input: validation.value,
      baseVersion: validation.value.baseVersion,
    };
  }
  if (op === 'delete') {
    let baseVersion: number | null = null;
    const fieldErrors: Record<string, string> = {};
    if (raw.baseVersion !== undefined && raw.baseVersion !== null) {
      if (
        typeof raw.baseVersion !== 'number' ||
        !Number.isInteger(raw.baseVersion) ||
        raw.baseVersion < 1
      ) {
        fieldErrors.baseVersion = 'baseVersion must be a positive integer or null.';
      } else {
        baseVersion = raw.baseVersion;
      }
    }
    if (Object.keys(fieldErrors).length > 0) {
      return {
        ok: false,
        result: mutationErrorResult(clientId, 400, 'invalid_mutation', 'Delete mutation is invalid.', { fieldErrors }),
      };
    }
    return { ok: true, op: 'delete', buildId, baseVersion };
  }
  if (op === 'restore') {
    const fieldErrors: Record<string, string> = {};
    const fromTrash = raw.fromTrash === true;
    if (raw.fromTrash !== undefined && typeof raw.fromTrash !== 'boolean') {
      fieldErrors.fromTrash = 'fromTrash must be true or false.';
    }
    let version: number | null = null;
    if (raw.version !== undefined && raw.version !== null) {
      if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) {
        fieldErrors.version = 'version must be a positive integer.';
      } else {
        version = raw.version;
      }
    }
    if (fromTrash && version !== null) {
      fieldErrors.restore = 'Specify either version or fromTrash:true, not both.';
    } else if (!fromTrash && version === null) {
      fieldErrors.restore = 'Specify version or fromTrash:true.';
    }
    if (
      typeof raw.baseVersion !== 'number' ||
      !Number.isInteger(raw.baseVersion) ||
      raw.baseVersion < 1
    ) {
      fieldErrors.baseVersion = 'baseVersion must be a positive integer.';
    }
    if (Object.keys(fieldErrors).length > 0) {
      return {
        ok: false,
        result: mutationErrorResult(clientId, 400, 'invalid_mutation', 'Restore mutation is invalid.', {
          fieldErrors,
        }),
      };
    }
    return {
      ok: true,
      op: 'restore',
      buildId,
      version,
      fromTrash,
      baseVersion: raw.baseVersion as number,
    };
  }
  return { ok: true, op: 'purge', buildId };
}

/**
 * Actual per-account / global credit cost of an applied mutation result.
 * Global credits stay at the full write weight (save=8, delete=4) while the
 * per-account cost discounts coalesced updates (2) and no-op writes (0).
 */
function mutationActualCosts(
  op: MutationOp,
  result: MutationResult,
): { account: number; global: number } {
  if (!result.ok) return { account: 0, global: 0 };
  if (op === 'put') {
    if (result.unchanged === true) return { account: 0, global: 0 };
    if (result.coalesced === true) {
      return {
        account: BACKUP_LIMITS.coalescedSaveCreditCost,
        global: BACKUP_LIMITS.saveCreditCost,
      };
    }
    return { account: BACKUP_LIMITS.saveCreditCost, global: BACKUP_LIMITS.saveCreditCost };
  }
  if (op === 'delete') {
    return result.alreadyDeleted === true
      ? { account: 0, global: 0 }
      : { account: BACKUP_LIMITS.deleteCreditCost, global: BACKUP_LIMITS.deleteCreditCost };
  }
  if (op === 'restore') {
    return { account: BACKUP_LIMITS.saveCreditCost, global: BACKUP_LIMITS.saveCreditCost };
  }
  return result.alreadyPurged === true
    ? { account: 0, global: 0 }
    : { account: BACKUP_LIMITS.deleteCreditCost, global: BACKUP_LIMITS.deleteCreditCost };
}

async function storeMutationResult(
  db: D1DatabaseLike,
  userId: string,
  clientMutationId: string,
  op: string,
  buildId: string,
  result: MutationResult,
  nowIso: string,
  expiresIso: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT OR REPLACE INTO backup_mutations (
         user_id, client_mutation_id, op, build_id, status, result_json, created_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      userId,
      clientMutationId,
      op,
      buildId.slice(0, 128),
      result.status,
      JSON.stringify(result),
      nowIso,
      expiresIso,
    )
    .run();
}

async function loadStoredMutation(
  db: D1DatabaseLike,
  userId: string,
  clientMutationId: string,
  nowIso: string,
): Promise<MutationResult | null> {
  const row = await db
    .prepare(
      `SELECT result_json, expires_at FROM backup_mutations
       WHERE user_id = ? AND client_mutation_id = ?`,
    )
    .bind(userId, clientMutationId)
    .first<{ result_json: string; expires_at: string }>();
  if (!row || row.expires_at <= nowIso) return null;
  try {
    const parsed: unknown = JSON.parse(row.result_json);
    if (!isRecord(parsed)) return null;
    return parsed as unknown as MutationResult;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// POST /v1/me/backup/sync
// ---------------------------------------------------------------------------

type PlannedMutation =
  | { kind: 'replay'; clientId: string; result: MutationResult }
  | { kind: 'dup'; clientId: string; refIndex: number }
  | { kind: 'error'; clientId: string; storeable: boolean; op: string; buildId: string; result: MutationResult }
  | {
      kind: 'mutation';
      clientId: string;
      op: MutationOp;
      buildId: string;
      reservedAccount: number;
      reservedGlobal: number;
      mutation: ValidatedMutation & { ok: true };
    };

interface PlanBuildState {
  deletedAt: string | null;
  trashExpiresAt: string | null;
  version: number;
  /** Canonical content hash, or null when unknown (conservatively forces a write estimate). */
  contentHash: string | null;
}

interface PlanVersionLatest {
  version: number;
  updated_at: string;
}

export async function handleBackupSync(
  request: Request,
  ctx: AccountsContext,
): Promise<Response> {
  try {
    const auth = await requireBackupAuth(request, ctx);
    if (!auth.ok) return auth.response;
    const { userId, db } = auth;

    const parsedBody = await readJsonBody(request, SYNC_BODY_MAX_BYTES);
    if (!parsedBody.ok) {
      return backupError(ctx, parsedBody.status, parsedBody.error, parsedBody.message);
    }
    const body = parsedBody.body;
    const sinceParsed = parseSinceValue(body.since);
    if (!sinceParsed.ok) {
      return backupError(
        ctx,
        400,
        'invalid_since',
        'since must be an ISO-8601 timestamp or millisecond cursor.',
      );
    }
    const rawMutations = body.mutations === undefined ? [] : body.mutations;
    if (!Array.isArray(rawMutations)) {
      return backupError(ctx, 400, 'invalid_sync', 'mutations must be an array.', {
        fieldErrors: { mutations: 'Must be an array of 0-10 mutations.' },
      });
    }
    if (rawMutations.length > BACKUP_LIMITS.maxMutationsPerSync) {
      return backupError(
        ctx,
        400,
        'invalid_sync',
        `Sync accepts at most ${BACKUP_LIMITS.maxMutationsPerSync} mutations per request.`,
        { fieldErrors: { mutations: `Must contain at most ${BACKUP_LIMITS.maxMutationsPerSync} items.` } },
      );
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + MUTATION_RETENTION_MS).toISOString();
    await maybeMigrateLegacyBuilds(ctx.db, db, userId, nowIso);

    // Prefetch stored idempotency results (7-day retention).
    const candidateIds = new Set<string>();
    for (const raw of rawMutations) {
      if (!isRecord(raw)) continue;
      const clientId = validateClientMutationId(raw.clientMutationId);
      if (clientId) candidateIds.add(clientId);
    }
    const storedById = new Map<string, MutationResult>();
    if (candidateIds.size > 0) {
      const ids = [...candidateIds];
      const ph = ids.map(() => '?').join(', ');
      const stored = await db
        .prepare(
          `SELECT client_mutation_id, result_json, expires_at FROM backup_mutations
           WHERE user_id = ? AND client_mutation_id IN (${ph})`,
        )
        .bind(userId, ...ids)
        .all<{ client_mutation_id: string; result_json: string; expires_at: string }>();
      for (const row of Array.isArray(stored.results) ? stored.results : []) {
        if (row.expires_at <= nowIso) continue;
        try {
          const parsed: unknown = JSON.parse(row.result_json);
          if (isRecord(parsed)) {
            const result = parsed as unknown as MutationResult;
            if (typeof result.clientMutationId !== 'string') result.clientMutationId = row.client_mutation_id;
            storedById.set(row.client_mutation_id, result);
          }
        } catch {
          // Ignore corrupt idempotency row; it will be replaced when reprocessed.
        }
      }
    }

    const planned: PlannedMutation[] = [];
    const seenIndex = new Map<string, number>();
    for (let i = 0; i < rawMutations.length; i += 1) {
      const raw = rawMutations[i];
      if (!isRecord(raw)) {
        planned.push({
          kind: 'error',
          clientId: '',
          storeable: false,
          op: 'invalid',
          buildId: '',
          result: mutationErrorResult('', 400, 'invalid_mutation', 'Mutation must be a JSON object.'),
        });
        continue;
      }
      const clientId = validateClientMutationId(raw.clientMutationId);
      if (!clientId) {
        const rawId = typeof raw.clientMutationId === 'string' ? raw.clientMutationId.slice(0, 128) : '';
        planned.push({
          kind: 'error',
          clientId: rawId,
          storeable: false,
          op: typeof raw.op === 'string' ? raw.op.slice(0, 32) : 'invalid',
          buildId: typeof raw.buildId === 'string' ? raw.buildId.slice(0, 128) : '',
          result: mutationErrorResult(rawId, 400, 'invalid_mutation', 'clientMutationId is required.', {
            fieldErrors: { clientMutationId: 'Must be 1-128 chars of [A-Za-z0-9_.:-].' },
          }),
        });
        continue;
      }
      const dupIndex = seenIndex.get(clientId);
      if (dupIndex !== undefined) {
        planned.push({ kind: 'dup', clientId, refIndex: dupIndex });
        continue;
      }
      seenIndex.set(clientId, i);

      const stored = storedById.get(clientId);
      if (stored) {
        planned.push({ kind: 'replay', clientId, result: stored });
        continue;
      }
      const validated = validateMutationShape(clientId, raw);
      if (!validated.ok) {
        planned.push({
          kind: 'error',
          clientId,
          storeable: true,
          op: typeof raw.op === 'string' ? raw.op.slice(0, 32) : 'invalid',
          buildId: typeof raw.buildId === 'string' ? raw.buildId : '',
          result: validated.result,
        });
        continue;
      }
      planned.push({
        kind: 'mutation',
        clientId,
        op: validated.op,
        buildId: validated.buildId,
        reservedAccount: 0,
        reservedGlobal: 0,
        mutation: validated,
      });
    }

    // Pre-plan credit reservations from current rows (with a sequential
    // projection for repeated build ids inside one batch). Only predicted
    // writes are reserved; no-op hash matches and already-deleted/purged or
    // failing states reserve 0. Actual outcomes reconcile after applying.
    const planBuildIds = new Set<string>();
    for (const item of planned) {
      if (item.kind === 'mutation') planBuildIds.add(item.buildId);
    }
    const planStates = new Map<string, PlanBuildState | null>();
    const planLatestVersion = new Map<string, PlanVersionLatest>();
    const planVersionNumbers = new Map<string, Set<number>>();
    if (planBuildIds.size > 0) {
      const ids = [...planBuildIds];
      const ph = ids.map(() => '?').join(', ');
      const rowRes = await db
        .prepare(`SELECT ${BUILD_COLUMNS} FROM backup_builds WHERE user_id = ? AND id IN (${ph})`)
        .bind(userId, ...ids)
        .all<BackupBuildRow>();
      const rowById = new Map<string, BackupBuildRow>();
      for (const row of Array.isArray(rowRes.results) ? rowRes.results : []) rowById.set(row.id, row);
      const verRes = await db
        .prepare(
          `SELECT build_id, version, updated_at FROM backup_versions
           WHERE user_id = ? AND build_id IN (${ph}) ORDER BY build_id ASC, version DESC`,
        )
        .bind(userId, ...ids)
        .all<{ build_id: string; version: number; updated_at: string }>();
      for (const v of Array.isArray(verRes.results) ? verRes.results : []) {
        const versionNum = Number(v.version);
        if (!planLatestVersion.has(v.build_id)) {
          planLatestVersion.set(v.build_id, { version: versionNum, updated_at: v.updated_at });
        }
        let set = planVersionNumbers.get(v.build_id);
        if (!set) {
          set = new Set<number>();
          planVersionNumbers.set(v.build_id, set);
        }
        set.add(versionNum);
      }
      for (const id of ids) {
        const row = rowById.get(id);
        if (!row) {
          planStates.set(id, null);
          continue;
        }
        planStates.set(id, {
          deletedAt: row.deleted_at,
          trashExpiresAt: row.trash_expires_at,
          version: Number(row.version),
          contentHash:
            row.deleted_at === null || row.trash_expires_at !== null
              ? await backupRowContentHash(row)
              : null,
        });
      }
    }

    let totalAccountCredits = 0;
    let totalGlobalCredits = 0;
    const addPlanVersion = (buildId: string, version: number) => {
      planLatestVersion.set(buildId, { version, updated_at: nowIso });
      let set = planVersionNumbers.get(buildId);
      if (!set) {
        set = new Set<number>();
        planVersionNumbers.set(buildId, set);
      }
      set.add(version);
    };
    for (const item of planned) {
      if (item.kind !== 'mutation') continue;
      const m = item.mutation;
      const state = planStates.get(item.buildId) ?? null;
      let account = 0;
      let global = 0;
      if (m.op === 'put') {
        const newHash = await backupContentHash(m.input.title, m.input.build, m.input.meta);
        if (state === null) {
          if (m.baseVersion === null) {
            account = BACKUP_LIMITS.saveCreditCost;
            global = BACKUP_LIMITS.saveCreditCost;
            planStates.set(item.buildId, {
              deletedAt: null,
              trashExpiresAt: null,
              version: 1,
              contentHash: newHash,
            });
            addPlanVersion(item.buildId, 1);
          }
        } else if (state.deletedAt !== null) {
          // 409 conflict (PUT cannot resurrect trashed/tombstoned ids).
        } else if (state.contentHash !== null && state.contentHash === newHash) {
          // Identical active content: no-op, 0 credits and 0 D1 writes.
        } else if (m.baseVersion === null || state.version !== m.baseVersion) {
          // 409 conflict (create-existing or stale baseVersion).
        } else {
          const latest = planLatestVersion.get(item.buildId);
          const latestMs = latest ? Date.parse(latest.updated_at) : NaN;
          const coalesce =
            latest !== undefined &&
            latest.version === state.version &&
            Number.isFinite(latestMs) &&
            nowMs - latestMs < VERSION_COALESCE_MS;
          account = coalesce
            ? BACKUP_LIMITS.coalescedSaveCreditCost
            : BACKUP_LIMITS.saveCreditCost;
          global = BACKUP_LIMITS.saveCreditCost;
          state.version += 1;
          state.contentHash = newHash;
          addPlanVersion(item.buildId, state.version);
        }
      } else if (m.op === 'delete') {
        if (
          state !== null &&
          state.deletedAt === null &&
          (m.baseVersion === null || state.version === m.baseVersion)
        ) {
          account = BACKUP_LIMITS.deleteCreditCost;
          global = BACKUP_LIMITS.deleteCreditCost;
          state.deletedAt = nowIso;
          state.trashExpiresAt = new Date(nowMs + TRASH_RETENTION_MS).toISOString();
          state.version += 1;
        }
      } else if (m.op === 'restore') {
        if (state !== null) {
          if (m.fromTrash) {
            if (
              state.deletedAt !== null &&
              state.trashExpiresAt !== null &&
              state.trashExpiresAt > nowIso &&
              state.version === m.baseVersion
            ) {
              account = BACKUP_LIMITS.saveCreditCost;
              global = BACKUP_LIMITS.saveCreditCost;
              state.deletedAt = null;
              state.trashExpiresAt = null;
              state.version += 1;
              addPlanVersion(item.buildId, state.version);
            }
          } else if (
            state.deletedAt === null &&
            state.version === m.baseVersion &&
            m.version !== null &&
            planVersionNumbers.get(item.buildId)?.has(m.version) === true
          ) {
            account = BACKUP_LIMITS.saveCreditCost;
            global = BACKUP_LIMITS.saveCreditCost;
            state.version += 1;
            // Restored content hash is not projected; force a conservative estimate.
            state.contentHash = null;
            addPlanVersion(item.buildId, state.version);
          }
        }
      } else if (state !== null && state.deletedAt !== null && state.trashExpiresAt !== null) {
        account = BACKUP_LIMITS.deleteCreditCost;
        global = BACKUP_LIMITS.deleteCreditCost;
        state.trashExpiresAt = null;
        state.contentHash = null;
      }
      item.reservedAccount = account;
      item.reservedGlobal = global;
      totalAccountCredits += account;
      totalGlobalCredits += global;
    }

    // Check the global guard before charging when the batch will write, then
    // charge sync call + per-account credits in ONE guarded UPDATE.
    if (totalGlobalCredits > 0) {
      const globalStatus = (await getBackupGlobalStatus(db, nowMs)).status;
      if (!globalStatus.ok) {
        return pausedResponse(ctx, db, userId, nowMs, globalStatus);
      }
    }
    const syncCall = await consumeAccountBudget(
      db,
      userId,
      { syncCalls: 1, credits: totalAccountCredits },
      nowMs,
    );
    if (!syncCall.ok) {
      return budgetExceededResponse(ctx, db, userId, nowMs, syncCall.reason, syncCall.daily);
    }
    if (totalGlobalCredits > 0) {
      const globalCharge = await consumeGlobalWriteBudget(db, { credits: totalGlobalCredits }, nowMs);
      if (!globalCharge.ok) {
        await refundAccountCredits(db, userId, totalAccountCredits, nowMs);
        return pausedResponse(ctx, db, userId, nowMs, globalCharge.status);
      }
    }

    const results: MutationResult[] = new Array(rawMutations.length);
    let actualAccountCredits = 0;
    let actualGlobalCredits = 0;
    for (let i = 0; i < planned.length; i += 1) {
      const item = planned[i];
      if (item.kind === 'replay') {
        results[i] = item.result;
        continue;
      }
      if (item.kind === 'dup') {
        results[i] = { ...results[item.refIndex], clientMutationId: item.clientId };
        continue;
      }
      if (item.kind === 'error') {
        results[i] = item.result;
        if (item.storeable) {
          await storeMutationResult(
            db,
            userId,
            item.clientId,
            item.op,
            item.buildId,
            item.result,
            nowIso,
            expiresIso,
          );
        }
        continue;
      }
      const m = item.mutation;
      let result: MutationResult;
      if (m.op === 'put') {
        const r = await applyPutCore(db, userId, m.buildId, m.input, m.baseVersion, nowIso);
        result = r.ok
          ? {
              clientMutationId: item.clientId,
              status: 200,
              ok: true,
              item: r.item,
              created: r.created,
              ...(r.unchanged === true ? { unchanged: true } : {}),
              ...(r.coalesced === true ? { coalesced: true } : {}),
            }
          : failureToMutationResult(item.clientId, r);
      } else if (m.op === 'delete') {
        const r = await applyDeleteCore(db, userId, m.buildId, m.baseVersion, nowIso);
        result = r.ok
          ? {
              clientMutationId: item.clientId,
              status: 200,
              ok: true,
              item: r.item,
              alreadyDeleted: r.alreadyDeleted,
            }
          : failureToMutationResult(item.clientId, r);
      } else if (m.op === 'restore') {
        const r = await applyRestoreCore(
          db,
          userId,
          m.buildId,
          { version: m.version, fromTrash: m.fromTrash, baseVersion: m.baseVersion },
          nowIso,
        );
        result = r.ok
          ? {
              clientMutationId: item.clientId,
              status: 200,
              ok: true,
              item: r.item,
              restored: true,
              restoredFrom: r.restoredFrom,
            }
          : failureToMutationResult(item.clientId, r);
      } else {
        const r = await applyPurgeCore(db, userId, m.buildId, nowIso);
        result = r.ok
          ? {
              clientMutationId: item.clientId,
              status: 200,
              ok: true,
              item: r.item,
              purged: !r.alreadyPurged,
              alreadyPurged: r.alreadyPurged,
            }
          : failureToMutationResult(item.clientId, r);
      }
      results[i] = result;
      const costs = mutationActualCosts(item.op, result);
      actualAccountCredits += costs.account;
      actualGlobalCredits += costs.global;
      // No-op hash matches write no mutation-result row (idempotent replays
      // still return the same unchanged result and stay free).
      if (!(item.op === 'put' && result.ok && result.unchanged === true)) {
        await storeMutationResult(
          db,
          userId,
          item.clientId,
          item.op,
          item.buildId,
          result,
          nowIso,
          expiresIso,
        );
      }
    }

    // Reconcile reserved credits with actual applied writes: refund account
    // and/or global credits when predicted writes lost a race, failed, were
    // no-ops or coalesced; best-effort extra charge if a race added a write.
    const accountDelta = totalAccountCredits - actualAccountCredits;
    if (accountDelta > 0) {
      await refundAccountCredits(db, userId, accountDelta, nowMs);
    } else if (accountDelta < 0) {
      await consumeAccountBudget(db, userId, { credits: -accountDelta }, nowMs);
    }
    const globalDelta = totalGlobalCredits - actualGlobalCredits;
    if (globalDelta > 0) {
      await refundGlobalCredits(db, globalDelta, nowMs);
    } else if (globalDelta < 0) {
      await consumeGlobalWriteBudget(db, { credits: -globalDelta }, nowMs);
    }

    // Delta/snapshot read after applying the batch.
    const sinceIso = sinceParsed.sinceIso;
    const rows =
      sinceIso === null
        ? await queryBackupBuilds(
            db,
            `SELECT ${BUILD_COLUMNS} FROM backup_builds
             WHERE user_id = ?
             ORDER BY updated_at ASC, id ASC
             LIMIT ?`,
            userId,
            BUILD_PAGE_SIZE + 1,
          )
        : await queryBackupBuilds(
            db,
            `SELECT ${BUILD_COLUMNS} FROM backup_builds
             WHERE user_id = ? AND updated_at >= ?
             ORDER BY updated_at ASC, id ASC
             LIMIT ?`,
            userId,
            sinceIso,
            BUILD_PAGE_SIZE + 1,
          );
    const hasMore = rows.length > BUILD_PAGE_SIZE;
    const items = rows.slice(0, BUILD_PAGE_SIZE).map(backupItemFromRow);
    const nextSince = hasMore && items.length > 0 ? items[items.length - 1].updatedAt : null;
    const maxRow = await db
      .prepare('SELECT MAX(updated_at) AS max_updated FROM backup_builds WHERE user_id = ?')
      .bind(userId)
      .first<{ max_updated: string | null }>();
    let latestUpdatedAt = maxRow?.max_updated ?? null;
    if (sinceIso !== null && (latestUpdatedAt === null || sinceIso > latestUpdatedAt)) {
      latestUpdatedAt = sinceIso;
    }
    const usage = await computeBackupUsage(db, userId);
    const global = (await getBackupGlobalStatus(db, nowMs)).status;
    const daily = await getDailyStatus(db, userId, nowMs);
    return backupJson(ctx, {
      ok: true,
      results,
      items,
      latestUpdatedAt,
      hasMore,
      nextSince,
      usage,
      limits: publicBackupLimits(),
      global,
      daily,
    });
  } catch (error) {
    if (isD1LimitError(error)) return pausedOnLimitErrorResponse(ctx);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// GET /v1/me/backup/usage
// ---------------------------------------------------------------------------

export async function handleBackupUsage(request: Request, ctx: AccountsContext): Promise<Response> {
  try {
    const auth = await requireBackupAuth(request, ctx);
    if (!auth.ok) return auth.response;
    const { userId, db } = auth;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    await maybeMigrateLegacyBuilds(ctx.db, db, userId, nowIso);
    const usage = await computeBackupUsage(db, userId);
    const global = (await getBackupGlobalStatus(db, nowMs)).status;
    const daily = await getDailyStatus(db, userId, nowMs);
    return backupJson(ctx, { ok: true, usage, limits: publicBackupLimits(), global, daily });
  } catch (error) {
    if (isD1LimitError(error)) return pausedOnLimitErrorResponse(ctx);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Version history endpoints
// ---------------------------------------------------------------------------

export async function handleBuildVersionsList(
  request: Request,
  ctx: AccountsContext,
  id: string,
): Promise<Response> {
  try {
    const auth = await requireBackupAuth(request, ctx);
    if (!auth.ok) return auth.response;
    if (!BUILD_ID_RE.test(id)) {
      return backupError(ctx, 400, 'invalid_id', 'Build id must match [A-Za-z0-9_-]{8,64}.');
    }
    const { userId, db } = auth;
    const nowIso = new Date().toISOString();
    await maybeMigrateLegacyBuilds(ctx.db, db, userId, nowIso);
    const row = await loadBackupBuild(db, userId, id);
    if (!row) return backupError(ctx, 404, 'build_not_found', 'Build not found.');
    const res = await db
      .prepare(
        `SELECT version, title, build_bytes, meta_bytes, created_at, updated_at
         FROM backup_versions WHERE user_id = ? AND build_id = ? ORDER BY version DESC`,
      )
      .bind(userId, id)
      .all<{
        version: number;
        title: string;
        build_bytes: number;
        meta_bytes: number;
        created_at: string;
        updated_at: string;
      }>();
    const items = (Array.isArray(res.results) ? res.results : []).map((v) => ({
      buildId: id,
      version: Number(v.version),
      title: v.title,
      sizeBytes: Number(v.build_bytes) + Number(v.meta_bytes),
      buildBytes: Number(v.build_bytes),
      metaBytes: Number(v.meta_bytes),
      createdAt: v.created_at,
      updatedAt: v.updated_at,
      current: row.deleted_at === null && Number(row.version) === Number(v.version),
    }));
    return backupJson(ctx, {
      ok: true,
      buildId: id,
      currentVersion: Number(row.version),
      deletedAt: row.deleted_at,
      items,
      count: items.length,
      limits: {
        maxVersionsPerBuild: BACKUP_LIMITS.maxVersionsPerBuild,
        versionCoalesceMinutes: BACKUP_LIMITS.versionCoalesceMinutes,
        maxHistoryBytes: BACKUP_LIMITS.maxHistoryBytes,
      },
    });
  } catch (error) {
    if (isD1LimitError(error)) return pausedOnLimitErrorResponse(ctx);
    throw error;
  }
}

export async function handleBuildVersionGet(
  request: Request,
  ctx: AccountsContext,
  id: string,
  versionRaw: string,
): Promise<Response> {
  try {
    const auth = await requireBackupAuth(request, ctx);
    if (!auth.ok) return auth.response;
    if (!BUILD_ID_RE.test(id)) {
      return backupError(ctx, 400, 'invalid_id', 'Build id must match [A-Za-z0-9_-]{8,64}.');
    }
    if (!/^\d{1,12}$/.test(versionRaw)) {
      return backupError(ctx, 400, 'invalid_version', 'Version must be a positive integer.');
    }
    const versionNumber = Number(versionRaw);
    if (!Number.isSafeInteger(versionNumber) || versionNumber < 1) {
      return backupError(ctx, 400, 'invalid_version', 'Version must be a positive integer.');
    }
    const { userId, db } = auth;
    const nowIso = new Date().toISOString();
    await maybeMigrateLegacyBuilds(ctx.db, db, userId, nowIso);
    const row = await loadBackupBuild(db, userId, id);
    if (!row) return backupError(ctx, 404, 'build_not_found', 'Build not found.');
    const versionRow = await db
      .prepare(
        `SELECT version, title, build_json, meta_json, build_bytes, meta_bytes, created_at, updated_at
         FROM backup_versions WHERE user_id = ? AND build_id = ? AND version = ?`,
      )
      .bind(userId, id, versionNumber)
      .first<{
        version: number;
        title: string;
        build_json: string;
        meta_json: string;
        build_bytes: number;
        meta_bytes: number;
        created_at: string;
        updated_at: string;
      }>();
    if (!versionRow) return backupError(ctx, 404, 'version_not_found', 'Version not found.');
    let build: unknown = null;
    let meta: unknown = {};
    try {
      build = JSON.parse(versionRow.build_json);
    } catch {
      build = null;
    }
    try {
      meta = JSON.parse(versionRow.meta_json);
    } catch {
      meta = {};
    }
    return backupJson(ctx, {
      ok: true,
      item: {
        buildId: id,
        version: Number(versionRow.version),
        title: versionRow.title,
        build,
        meta,
        sizeBytes: Number(versionRow.build_bytes) + Number(versionRow.meta_bytes),
        buildBytes: Number(versionRow.build_bytes),
        metaBytes: Number(versionRow.meta_bytes),
        createdAt: versionRow.created_at,
        updatedAt: versionRow.updated_at,
      },
    });
  } catch (error) {
    if (isD1LimitError(error)) return pausedOnLimitErrorResponse(ctx);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// POST /v1/me/builds/:id/restore
// ---------------------------------------------------------------------------

function storedResultToEndpointResponse(
  ctx: AccountsContext,
  stored: MutationResult,
  statusOverride?: number,
): Response {
  if (stored.ok) {
    return backupJson(
      ctx,
      {
        ok: true,
        restored: true,
        restoredFrom: stored.restoredFrom ?? {},
        item: stored.item,
      },
      statusOverride ?? 200,
    );
  }
  const {
    clientMutationId: _clientMutationId,
    status,
    ok: _ok,
    error,
    message,
    ...rest
  } = stored;
  return backupError(
    ctx,
    statusOverride ?? status,
    typeof error === 'string' ? error : 'restore_failed',
    typeof message === 'string' ? message : 'Restore failed.',
    rest,
  );
}

export async function handleBuildRestore(
  request: Request,
  ctx: AccountsContext,
  id: string,
): Promise<Response> {
  try {
    const auth = await requireBackupAuth(request, ctx);
    if (!auth.ok) return auth.response;
    if (!BUILD_ID_RE.test(id)) {
      return backupError(ctx, 400, 'invalid_id', 'Build id must match [A-Za-z0-9_-]{8,64}.');
    }
    const parsedBody = await readJsonBody(request, RESTORE_BODY_MAX_BYTES);
    if (!parsedBody.ok) {
      return backupError(ctx, parsedBody.status, parsedBody.error, parsedBody.message);
    }
    const body = parsedBody.body;
    const fieldErrors: Record<string, string> = {};
    const clientId = validateClientMutationId(body.clientMutationId);
    if (!clientId) {
      fieldErrors.clientMutationId = 'clientMutationId is required (1-128 chars of [A-Za-z0-9_.:-]).';
    }
    const fromTrash = body.fromTrash === true;
    if (body.fromTrash !== undefined && typeof body.fromTrash !== 'boolean') {
      fieldErrors.fromTrash = 'fromTrash must be a boolean.';
    }
    let version: number | null = null;
    if (body.version !== undefined && body.version !== null) {
      if (typeof body.version !== 'number' || !Number.isInteger(body.version) || body.version < 1) {
        fieldErrors.version = 'version must be a positive integer.';
      } else {
        version = body.version;
      }
    }
    if (fromTrash && version !== null) {
      fieldErrors.restore = 'Specify either version or fromTrash:true, not both.';
    } else if (!fromTrash && version === null) {
      fieldErrors.restore = 'Specify version or fromTrash:true.';
    }
    if (
      typeof body.baseVersion !== 'number' ||
      !Number.isInteger(body.baseVersion) ||
      body.baseVersion < 1
    ) {
      fieldErrors.baseVersion = 'baseVersion must be a positive integer.';
    }
    if (Object.keys(fieldErrors).length > 0) {
      return backupError(ctx, 400, 'invalid_request', 'Restore payload is invalid.', { fieldErrors });
    }
    const { userId, db } = auth;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + MUTATION_RETENTION_MS).toISOString();
    await maybeMigrateLegacyBuilds(ctx.db, db, userId, nowIso);
    const stored = await loadStoredMutation(db, userId, clientId as string, nowIso);
    if (stored) return storedResultToEndpointResponse(ctx, stored);

    const rejected = await chargeLegacyWriteBudget(
      ctx,
      db,
      userId,
      BACKUP_LIMITS.saveCreditCost,
      nowMs,
    );
    if (rejected) return rejected;
    const restored = await applyRestoreCore(
      db,
      userId,
      id,
      { version, fromTrash, baseVersion: body.baseVersion as number },
      nowIso,
    );
    if (!restored.ok) {
      // Non-writing failure (404/409/410/413): refund the reserved credits.
      await refundAccountCredits(db, userId, BACKUP_LIMITS.saveCreditCost, nowMs);
      await refundGlobalCredits(db, BACKUP_LIMITS.saveCreditCost, nowMs);
    }
    const result: MutationResult = restored.ok
      ? {
          clientMutationId: clientId as string,
          status: 200,
          ok: true,
          item: restored.item,
          restored: true,
          restoredFrom: restored.restoredFrom,
        }
      : failureToMutationResult(clientId as string, restored);
    await storeMutationResult(db, userId, clientId as string, 'restore', id, result, nowIso, expiresIso);
    return storedResultToEndpointResponse(ctx, result);
  } catch (error) {
    if (isD1LimitError(error)) return pausedOnLimitErrorResponse(ctx);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Trash endpoints
// ---------------------------------------------------------------------------

function trashMetaItem(row: BackupBuildRow): Record<string, unknown> {
  return {
    id: row.id,
    title: row.title,
    version: Number(row.version),
    sizeBytes: Number(row.build_bytes) + Number(row.meta_bytes),
    buildBytes: Number(row.build_bytes),
    metaBytes: Number(row.meta_bytes),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    expiresAt: row.trash_expires_at,
  };
}

export async function handleTrashList(request: Request, ctx: AccountsContext): Promise<Response> {
  try {
    const auth = await requireBackupAuth(request, ctx);
    if (!auth.ok) return auth.response;
    const { userId, db } = auth;
    const nowIso = new Date().toISOString();
    await maybeMigrateLegacyBuilds(ctx.db, db, userId, nowIso);
    const rows = await queryBackupBuilds(
      db,
      `SELECT ${BUILD_COLUMNS} FROM backup_builds
       WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL AND trash_expires_at > ?
       ORDER BY deleted_at DESC, id ASC LIMIT ?`,
      userId,
      nowIso,
      BACKUP_LIMITS.maxTombstones,
    );
    const items = rows.map(trashMetaItem);
    return backupJson(ctx, { ok: true, items, count: items.length });
  } catch (error) {
    if (isD1LimitError(error)) return pausedOnLimitErrorResponse(ctx);
    throw error;
  }
}

export async function handleTrashGet(
  request: Request,
  ctx: AccountsContext,
  id: string,
): Promise<Response> {
  try {
    const auth = await requireBackupAuth(request, ctx);
    if (!auth.ok) return auth.response;
    if (!BUILD_ID_RE.test(id)) {
      return backupError(ctx, 400, 'invalid_id', 'Build id must match [A-Za-z0-9_-]{8,64}.');
    }
    const { userId, db } = auth;
    const nowIso = new Date().toISOString();
    await maybeMigrateLegacyBuilds(ctx.db, db, userId, nowIso);
    const row = await loadBackupBuild(db, userId, id);
    if (!row || row.deleted_at === null) {
      return backupError(ctx, 404, 'trash_not_found', 'Build not found in trash.');
    }
    if (row.trash_expires_at === null || row.trash_expires_at <= nowIso) {
      return backupError(
        ctx,
        410,
        'version_expired',
        'Trash retention expired; this build can no longer be restored.',
        row.trash_expires_at === null ? { server: backupItemFromRow(row) } : {},
      );
    }
    let build: unknown = null;
    let meta: unknown = {};
    try {
      build = JSON.parse(row.build_json);
    } catch {
      build = null;
    }
    try {
      meta = JSON.parse(row.meta_json);
    } catch {
      meta = {};
    }
    return backupJson(ctx, {
      ok: true,
      item: {
        id: row.id,
        title: row.title,
        build,
        meta,
        version: Number(row.version),
        sizeBytes: Number(row.build_bytes) + Number(row.meta_bytes),
        buildBytes: Number(row.build_bytes),
        metaBytes: Number(row.meta_bytes),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        deletedAt: row.deleted_at,
        expiresAt: row.trash_expires_at,
      },
    });
  } catch (error) {
    if (isD1LimitError(error)) return pausedOnLimitErrorResponse(ctx);
    throw error;
  }
}

export async function handleTrashPurge(
  request: Request,
  ctx: AccountsContext,
  id: string,
): Promise<Response> {
  try {
    const auth = await requireBackupAuth(request, ctx);
    if (!auth.ok) return auth.response;
    if (!BUILD_ID_RE.test(id)) {
      return backupError(ctx, 400, 'invalid_id', 'Build id must match [A-Za-z0-9_-]{8,64}.');
    }
    const { userId, db } = auth;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    await maybeMigrateLegacyBuilds(ctx.db, db, userId, nowIso);
    const row = await loadBackupBuild(db, userId, id);
    if (!row || row.deleted_at === null) {
      return backupError(ctx, 404, 'trash_not_found', 'Build not found in trash.');
    }
    if (row.trash_expires_at === null) {
      return backupJson(ctx, {
        ok: true,
        purged: false,
        alreadyPurged: true,
        item: backupItemFromRow(row),
      });
    }
    const rejected = await chargeLegacyWriteBudget(
      ctx,
      db,
      userId,
      BACKUP_LIMITS.deleteCreditCost,
      nowMs,
    );
    if (rejected) return rejected;
    const purged = await applyPurgeCore(db, userId, id, nowIso);
    if (!purged.ok) {
      await refundAccountCredits(db, userId, BACKUP_LIMITS.deleteCreditCost, nowMs);
      await refundGlobalCredits(db, BACKUP_LIMITS.deleteCreditCost, nowMs);
      return legacyFailureResponse(ctx, purged);
    }
    if (purged.alreadyPurged) {
      await refundAccountCredits(db, userId, BACKUP_LIMITS.deleteCreditCost, nowMs);
      await refundGlobalCredits(db, BACKUP_LIMITS.deleteCreditCost, nowMs);
    }
    return backupJson(ctx, {
      ok: true,
      purged: !purged.alreadyPurged,
      alreadyPurged: purged.alreadyPurged,
      item: purged.item,
    });
  } catch (error) {
    if (isD1LimitError(error)) return pausedOnLimitErrorResponse(ctx);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Hourly cron cleanup (bounded, free-tier safe)
// ---------------------------------------------------------------------------

export interface BackupCleanupReport {
  ranAt: string;
  expiredVersionsRemoved: number;
  trashExpired: number;
  mutationsDeleted: number;
  tombstonesRemoved: number;
  totalBytes: number;
}

export async function runBackupCleanup(
  backupDb: D1DatabaseLike,
  nowMs: number = Date.now(),
): Promise<BackupCleanupReport> {
  const nowIso = new Date(nowMs).toISOString();
  const today = nowIso.slice(0, 10);
  await recomputeGlobalTotals(backupDb, nowIso); // also ensures backup_meta row exists
  const meta = await loadBackupMeta(backupDb);
  if (meta && meta.day !== today) {
    await backupDb
      .prepare(
        `UPDATE backup_meta SET day = ?, daily_write_credits = 0, daily_sync_calls = 0, updated_at = ? WHERE id = 1`,
      )
      .bind(today, nowIso)
      .run();
  }

  let mutationsDeleted = 0;
  let trashExpired = 0;
  let expiredVersionsRemoved = 0;
  let tombstonesRemoved = 0;

  // 1. Expired idempotency rows (7-day retention), bounded.
  const expiredMutations = await backupDb
    .prepare(
      `SELECT rowid AS rid FROM backup_mutations WHERE expires_at <= ?
       ORDER BY expires_at ASC LIMIT ?`,
    )
    .bind(nowIso, CLEANUP_LIMITS.mutationsDelete)
    .all<{ rid: number }>();
  const mutationRids = (Array.isArray(expiredMutations.results) ? expiredMutations.results : []).map(
    (r) => r.rid,
  );
  if (mutationRids.length > 0) {
    const ph = mutationRids.map(() => '?').join(', ');
    const del = await backupDb
      .prepare(`DELETE FROM backup_mutations WHERE rowid IN (${ph})`)
      .bind(...mutationRids)
      .run();
    mutationsDeleted = Number(del.meta?.changes ?? 0);
  }

  // 2. Expired trash -> tiny tombstones (payload + versions purged), bounded.
  const expiredTrash = await backupDb
    .prepare(
      `SELECT ${BUILD_COLUMNS} FROM backup_builds
       WHERE deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL AND trash_expires_at <= ?
       ORDER BY trash_expires_at ASC LIMIT ?`,
    )
    .bind(nowIso, CLEANUP_LIMITS.trashExpire)
    .all<BackupBuildRow>();
  for (const row of Array.isArray(expiredTrash.results) ? expiredTrash.results : []) {
    const update = await backupDb
      .prepare(
        `UPDATE backup_builds
         SET build_json = 'null', meta_json = 'null', build_bytes = 0, meta_bytes = 0, trash_expires_at = NULL, content_hash = NULL
         WHERE user_id = ? AND id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL`,
      )
      .bind(row.user_id, row.id)
      .run();
    if (Number(update.meta?.changes ?? 0) === 1) {
      await backupDb
        .prepare('DELETE FROM backup_versions WHERE user_id = ? AND build_id = ?')
        .bind(row.user_id, row.id)
        .run();
      trashExpired += 1;
    }
  }

  // 3. Versions beyond the last 5 per build (bounded builds + rows per run).
  const overVersioned = await backupDb
    .prepare(
      `SELECT user_id, build_id FROM backup_versions
       GROUP BY user_id, build_id HAVING COUNT(*) > ?
       LIMIT ?`,
    )
    .bind(BACKUP_LIMITS.maxVersionsPerBuild, CLEANUP_LIMITS.versionPruneBuilds)
    .all<{ user_id: string; build_id: string }>();
  for (const group of Array.isArray(overVersioned.results) ? overVersioned.results : []) {
    if (expiredVersionsRemoved >= CLEANUP_LIMITS.versionPruneRows) break;
    const keep = await backupDb
      .prepare(
        `SELECT version FROM backup_versions WHERE user_id = ? AND build_id = ?
         ORDER BY version DESC LIMIT ?`,
      )
      .bind(group.user_id, group.build_id, BACKUP_LIMITS.maxVersionsPerBuild)
      .all<{ version: number }>();
    const keepVersions = new Set((Array.isArray(keep.results) ? keep.results : []).map((r) => Number(r.version)));
    const extra = await backupDb
      .prepare(
        `SELECT version FROM backup_versions WHERE user_id = ? AND build_id = ?
         ORDER BY version DESC LIMIT ?`,
      )
      .bind(group.user_id, group.build_id, CLEANUP_LIMITS.versionPruneRows)
      .all<{ version: number }>();
    const removeVersions = (Array.isArray(extra.results) ? extra.results : [])
      .map((r) => Number(r.version))
      .filter((v) => !keepVersions.has(v))
      .slice(0, CLEANUP_LIMITS.versionPruneRows - expiredVersionsRemoved);
    if (removeVersions.length === 0) continue;
    const ph = removeVersions.map(() => '?').join(', ');
    const del = await backupDb
      .prepare(
        `DELETE FROM backup_versions WHERE user_id = ? AND build_id = ? AND version IN (${ph})`,
      )
      .bind(group.user_id, group.build_id, ...removeVersions)
      .run();
    expiredVersionsRemoved += Number(del.meta?.changes ?? 0);
  }

  // 4. Tombstones beyond the 500/account cap (oldest removed), bounded accounts.
  const overTombstoned = await backupDb
    .prepare(
      `SELECT user_id, COUNT(*) AS c FROM backup_builds
       WHERE deleted_at IS NOT NULL AND trash_expires_at IS NULL
       GROUP BY user_id HAVING COUNT(*) > ? LIMIT ?`,
    )
    .bind(BACKUP_LIMITS.maxTombstones, CLEANUP_LIMITS.tombstoneAccounts)
    .all<{ user_id: string; c: number }>();
  for (const group of Array.isArray(overTombstoned.results) ? overTombstoned.results : []) {
    const excess = Math.min(
      Number(group.c) - BACKUP_LIMITS.maxTombstones,
      CLEANUP_LIMITS.tombstonesPerAccount,
    );
    if (excess <= 0) continue;
    const old = await backupDb
      .prepare(
        `SELECT id FROM backup_builds
         WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NULL
         ORDER BY updated_at ASC, id ASC LIMIT ?`,
      )
      .bind(group.user_id, excess)
      .all<{ id: string }>();
    const ids = (Array.isArray(old.results) ? old.results : []).map((r) => r.id);
    if (ids.length === 0) continue;
    const ph = ids.map(() => '?').join(', ');
    const del = await backupDb
      .prepare(
        `DELETE FROM backup_builds
         WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NULL AND id IN (${ph})`,
      )
      .bind(group.user_id, ...ids)
      .run();
    tombstonesRemoved += Number(del.meta?.changes ?? 0);
  }

  // Final reconciliation of global counters after bounded cleanup.
  const totals = await recomputeGlobalTotals(backupDb, nowIso);
  await backupDb
    .prepare('UPDATE backup_meta SET last_cleanup_at = ?, updated_at = ? WHERE id = 1')
    .bind(nowIso, nowIso)
    .run();
  return {
    ranAt: nowIso,
    expiredVersionsRemoved,
    trashExpired,
    mutationsDeleted,
    tombstonesRemoved,
    totalBytes: totals.totalBytes,
  };
}
