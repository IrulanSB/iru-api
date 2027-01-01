/**
 * v4.8 cloud backup storage helpers (BACKUP_DB) shared by accounts.ts (/v1/me,
 * backup_store has no auth import so it can be imported by both accounts.ts and
 * backup.ts without a cycle).
 *
 * Separate free D1 database `iru-api-backups` isolates backup storage from the
 * community ATLAS_DB. Keep all limits/budget constants here so every guard and
 * response uses the same numbers.
 */
import { utcDayFrom, type D1DatabaseLike, type Env } from './core';

// ---------------------------------------------------------------------------
// Limits / budgets (Cloudflare free-tier safe)
// ---------------------------------------------------------------------------

/** Raised legacy cloud-build quotas/payload limits (kept under BUILD_LIMITS for legacy imports). */
export const BUILD_LIMITS = {
  maxActiveBuilds: 150,
  maxActiveBytes: 4 * 1024 * 1024, // 4,194,304 bytes of active build+meta JSON
  maxBuildBytes: 256 * 1024, // 262,144
  maxMetaBytes: 32 * 1024, // 32,768
  maxTitleLength: 120,
  maxImportItems: 50,
  maxPageSize: 200,
} as const;

/** Full cloud-backup limits exposed by GET /v1/me/backup/usage and GET /v1/me. */
export const BACKUP_LIMITS = {
  maxActiveBuilds: BUILD_LIMITS.maxActiveBuilds,
  maxActiveBytes: BUILD_LIMITS.maxActiveBytes,
  maxBuildBytes: BUILD_LIMITS.maxBuildBytes,
  maxMetaBytes: BUILD_LIMITS.maxMetaBytes,
  maxTitleLength: BUILD_LIMITS.maxTitleLength,
  maxImportItems: BUILD_LIMITS.maxImportItems,
  maxPageSize: BUILD_LIMITS.maxPageSize,
  maxVersionsPerBuild: 5,
  versionCoalesceMinutes: 15,
  trashRetentionDays: 30,
  maxTotalBytes: 16 * 1024 * 1024, // active + history + trash
  maxHistoryBytes: 8 * 1024 * 1024,
  maxTrashBytes: 4 * 1024 * 1024,
  maxTombstones: 500,
  maxMutationsPerSync: 10,
  maxSyncBodyBytes: 2 * 1024 * 1024,
  mutationRetentionDays: 7,
  dailyWriteCredits: 200,
  dailySyncCalls: 2000,
  saveCreditCost: 8,
  /** Discounted per-account cost when a put coalesces into the <=15-min version row. */
  coalescedSaveCreditCost: 2,
  deleteCreditCost: 4,
  globalDailyWriteCredits: 60_000,
  globalSoftPauseBytes: 250 * 1024 * 1024,
  globalHardPauseBytes: 300 * 1024 * 1024,
} as const;

export const TRASH_RETENTION_MS = BACKUP_LIMITS.trashRetentionDays * 24 * 60 * 60 * 1000;
export const VERSION_COALESCE_MS = BACKUP_LIMITS.versionCoalesceMinutes * 60 * 1000;
export const MUTATION_RETENTION_MS = BACKUP_LIMITS.mutationRetentionDays * 24 * 60 * 60 * 1000;

export function publicBackupLimits(): Record<string, number> {
  return {
    maxActiveBuilds: BACKUP_LIMITS.maxActiveBuilds,
    maxActiveBytes: BACKUP_LIMITS.maxActiveBytes,
    maxBuildBytes: BACKUP_LIMITS.maxBuildBytes,
    maxMetaBytes: BACKUP_LIMITS.maxMetaBytes,
    maxTitleLength: BACKUP_LIMITS.maxTitleLength,
    maxImportItems: BACKUP_LIMITS.maxImportItems,
    maxPageSize: BACKUP_LIMITS.maxPageSize,
    maxVersionsPerBuild: BACKUP_LIMITS.maxVersionsPerBuild,
    versionCoalesceMinutes: BACKUP_LIMITS.versionCoalesceMinutes,
    trashRetentionDays: BACKUP_LIMITS.trashRetentionDays,
    maxTotalBytes: BACKUP_LIMITS.maxTotalBytes,
    maxHistoryBytes: BACKUP_LIMITS.maxHistoryBytes,
    maxTrashBytes: BACKUP_LIMITS.maxTrashBytes,
    maxTombstones: BACKUP_LIMITS.maxTombstones,
    maxMutationsPerSync: BACKUP_LIMITS.maxMutationsPerSync,
    dailyWriteCredits: BACKUP_LIMITS.dailyWriteCredits,
    dailySyncCalls: BACKUP_LIMITS.dailySyncCalls,
    saveCreditCost: BACKUP_LIMITS.saveCreditCost,
    coalescedSaveCreditCost: BACKUP_LIMITS.coalescedSaveCreditCost,
    deleteCreditCost: BACKUP_LIMITS.deleteCreditCost,
  };
}

// ---------------------------------------------------------------------------
// Binding + rows
// ---------------------------------------------------------------------------

export function getBackupDb(env: Env | undefined): D1DatabaseLike | undefined {
  const db = (env as unknown as { BACKUP_DB?: unknown } | undefined)?.BACKUP_DB;
  return db && typeof db === 'object' && typeof (db as D1DatabaseLike).prepare === 'function'
    ? (db as D1DatabaseLike)
    : undefined;
}

export interface BackupBuildRow {
  user_id: string;
  id: string;
  title: string;
  build_json: string;
  meta_json: string;
  version: number;
  build_bytes: number;
  meta_bytes: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  trash_expires_at: string | null;
  /** Nullable canonical content hash (migration 0002); NULL rows are lazily hashed from JSON. */
  content_hash?: string | null;
}

export interface BackupVersionRow {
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
}

export interface BackupAccountRow {
  user_id: string;
  active_builds: number;
  active_bytes: number;
  versions_rows: number;
  versions_bytes: number;
  trash_rows: number;
  trash_bytes: number;
  tombstone_rows: number;
  rows_total: number;
  day: string;
  daily_credits: number;
  daily_sync_calls: number;
  updated_at: string;
}

export interface BackupMetaRow {
  id: number;
  total_bytes: number;
  total_active_bytes: number;
  total_versions_bytes: number;
  total_trash_bytes: number;
  total_rows: number;
  paused: number;
  paused_reason: string | null;
  paused_at: string | null;
  day: string;
  daily_write_credits: number;
  daily_sync_calls: number;
  last_cleanup_at: string | null;
  updated_at: string;
}

export interface BackupUsage {
  buildsCount: number;
  bytesUsed: number;
  versionsCount: number;
  versionsBytes: number;
  trashCount: number;
  trashBytes: number;
  tombstoneCount: number;
  tombstonedCount: number;
  totalBuilds: number;
  totalBytes: number;
  rows: number;
}

export interface BackupGlobalStatus {
  ok: boolean;
  paused: boolean;
  resetsAt: string;
  reason?: string;
}

export interface BackupDailyStatus {
  creditsRemaining: number;
  creditsUsed: number;
  creditsLimit: number;
  syncCallsRemaining: number;
  syncCallsUsed: number;
  syncCallsLimit: number;
  resetsAt: string;
}

export interface PublicBuildItemLike {
  id: string;
  title: string;
  build: unknown;
  meta: unknown;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export function isTrashRow(row: Pick<BackupBuildRow, 'deleted_at' | 'trash_expires_at'>): boolean {
  return row.deleted_at != null && row.trash_expires_at != null;
}

export function isTombstoneRow(row: Pick<BackupBuildRow, 'deleted_at' | 'trash_expires_at'>): boolean {
  return row.deleted_at != null && row.trash_expires_at == null;
}

/** Legacy-compatible public item: trashed builds and tombstones expose build/meta as null. */
export function backupItemFromRow(row: BackupBuildRow): PublicBuildItemLike {
  if (row.deleted_at != null) {
    return {
      id: row.id,
      title: row.title,
      build: null,
      meta: null,
      version: Number(row.version),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at,
    };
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
  return {
    id: row.id,
    title: row.title,
    build,
    meta,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: null,
  };
}

export const encoder = new TextEncoder();

export function utf8Bytes(value: string): number {
  return encoder.encode(value).length;
}

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------

export function nextUtcMidnightMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

export function resetsAtIso(nowMs: number): string {
  return new Date(nextUtcMidnightMs(nowMs)).toISOString();
}

export function retryAfterSeconds(nowMs: number): number {
  return Math.max(1, Math.ceil((nextUtcMidnightMs(nowMs) - nowMs) / 1000));
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

interface BuildAggRow {
  active_count: number;
  active_bytes: number;
  trash_count: number;
  trash_bytes: number;
  tombstone_count: number;
  build_rows: number;
}

interface VersionAggRow {
  versions_count: number;
  versions_bytes: number;
}

export async function computeBackupUsage(db: D1DatabaseLike, userId: string): Promise<BackupUsage> {
  const buildAgg = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS active_count,
         COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN build_bytes + meta_bytes ELSE 0 END), 0) AS active_bytes,
         COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS trash_count,
         COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL THEN build_bytes + meta_bytes ELSE 0 END), 0) AS trash_bytes,
         COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL AND trash_expires_at IS NULL THEN 1 ELSE 0 END), 0) AS tombstone_count,
         COUNT(*) AS build_rows
       FROM backup_builds WHERE user_id = ?`,
    )
    .bind(userId)
    .first<BuildAggRow>();
  const versionAgg = await db
    .prepare(
      `SELECT COUNT(*) AS versions_count, COALESCE(SUM(build_bytes + meta_bytes), 0) AS versions_bytes
       FROM backup_versions WHERE user_id = ?`,
    )
    .bind(userId)
    .first<VersionAggRow>();
  const activeCount = Number(buildAgg?.active_count ?? 0);
  const activeBytes = Number(buildAgg?.active_bytes ?? 0);
  const trashCount = Number(buildAgg?.trash_count ?? 0);
  const trashBytes = Number(buildAgg?.trash_bytes ?? 0);
  const tombstoneCount = Number(buildAgg?.tombstone_count ?? 0);
  const buildRows = Number(buildAgg?.build_rows ?? 0);
  const versionsCount = Number(versionAgg?.versions_count ?? 0);
  const versionsBytes = Number(versionAgg?.versions_bytes ?? 0);
  return {
    buildsCount: activeCount,
    bytesUsed: activeBytes,
    versionsCount,
    versionsBytes,
    trashCount,
    trashBytes,
    tombstoneCount,
    tombstonedCount: trashCount + tombstoneCount,
    totalBuilds: buildRows,
    totalBytes: activeBytes + versionsBytes + trashBytes,
    rows: buildRows + versionsCount,
  };
}

// ---------------------------------------------------------------------------
// Global guard row
// ---------------------------------------------------------------------------

export async function ensureBackupMeta(db: D1DatabaseLike, nowIso: string): Promise<void> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO backup_meta (id, day, updated_at) VALUES (1, '', ?)`,
    )
    .bind(nowIso)
    .run();
}

export async function loadBackupMeta(db: D1DatabaseLike): Promise<BackupMetaRow | null> {
  return db.prepare('SELECT * FROM backup_meta WHERE id = 1').first<BackupMetaRow>();
}

export function globalStatusFromMeta(meta: BackupMetaRow | null, nowMs: number): BackupGlobalStatus {
  const day = utcDayFrom(nowMs);
  const creditsUsed = meta && meta.day === day ? Number(meta.daily_write_credits) || 0 : 0;
  const totalBytes = Number(meta?.total_bytes ?? 0);
  let paused = false;
  let reason: string | undefined;
  if (meta && Number(meta.paused) === 1) {
    paused = true;
    reason = meta.paused_reason || 'manual';
  } else if (totalBytes >= BACKUP_LIMITS.globalHardPauseBytes) {
    paused = true;
    reason = 'storage_hard';
  } else if (totalBytes >= BACKUP_LIMITS.globalSoftPauseBytes) {
    paused = true;
    reason = 'storage_soft';
  } else if (creditsUsed >= BACKUP_LIMITS.globalDailyWriteCredits) {
    paused = true;
    reason = 'daily_write_budget';
  }
  const resetsAt = resetsAtIso(nowMs);
  return paused ? { ok: false, paused: true, resetsAt, reason: reason as string } : { ok: true, paused: false, resetsAt };
}

export async function getBackupGlobalStatus(
  db: D1DatabaseLike,
  nowMs: number,
): Promise<{ status: BackupGlobalStatus; meta: BackupMetaRow | null }> {
  const meta = await loadBackupMeta(db);
  return { status: globalStatusFromMeta(meta, nowMs), meta };
}

/**
 * Atomically reserves global write credits if the backup system is not paused
 * (manual pause, storage soft/hard guard) and the global daily budget allows it.
 */
export async function consumeGlobalWriteBudget(
  db: D1DatabaseLike,
  input: { credits: number; syncCalls?: number },
  nowMs: number,
): Promise<{ ok: true } | { ok: false; status: BackupGlobalStatus }> {
  const nowIso = new Date(nowMs).toISOString();
  const existing = await db.prepare('SELECT id FROM backup_meta WHERE id = 1').first<{ id: number }>();
  if (!existing) await ensureBackupMeta(db, nowIso);
  const day = utcDayFrom(nowMs);
  const credits = Math.max(0, Math.floor(input.credits || 0));
  const syncCalls = Math.max(0, Math.floor(input.syncCalls || 0));
  const update = await db
    .prepare(
      `UPDATE backup_meta
       SET day = ?,
           daily_write_credits = CASE WHEN day = ? THEN daily_write_credits + ? ELSE ? END,
           daily_sync_calls = CASE WHEN day = ? THEN daily_sync_calls + ? ELSE ? END,
           updated_at = ?
       WHERE id = 1
         AND paused = 0
         AND total_bytes < ?
         AND (CASE WHEN day = ? THEN daily_write_credits ELSE 0 END) + ? <= ?
         AND (CASE WHEN day = ? THEN daily_sync_calls ELSE 0 END) + ? <= ?`,
    )
    .bind(
      day,
      day,
      credits,
      credits,
      day,
      syncCalls,
      syncCalls,
      nowIso,
      BACKUP_LIMITS.globalSoftPauseBytes,
      day,
      credits,
      BACKUP_LIMITS.globalDailyWriteCredits,
      day,
      syncCalls,
      Number.MAX_SAFE_INTEGER,
    )
    .run();
  if (Number(update.meta?.changes ?? 0) === 1) return { ok: true };
  const meta = await loadBackupMeta(db);
  return { ok: false, status: globalStatusFromMeta(meta, nowMs) };
}

export interface GlobalCounterDelta {
  activeBytes?: number;
  versionsBytes?: number;
  trashBytes?: number;
  rows?: number;
}

/** Best-effort incremental global counter update (reconciled hourly by cron). */
export async function adjustGlobalCounters(
  db: D1DatabaseLike,
  delta: GlobalCounterDelta,
  nowIso: string,
): Promise<void> {
  const active = Math.trunc(delta.activeBytes ?? 0);
  const versions = Math.trunc(delta.versionsBytes ?? 0);
  const trash = Math.trunc(delta.trashBytes ?? 0);
  const rows = Math.trunc(delta.rows ?? 0);
  const total = active + versions + trash;
  if (active === 0 && versions === 0 && trash === 0 && rows === 0) return;
  await db
    .prepare(
      `UPDATE backup_meta
       SET total_active_bytes = MAX(0, total_active_bytes + ?),
           total_versions_bytes = MAX(0, total_versions_bytes + ?),
           total_trash_bytes = MAX(0, total_trash_bytes + ?),
           total_bytes = MAX(0, total_bytes + ?),
           total_rows = MAX(0, total_rows + ?),
           updated_at = ?
       WHERE id = 1`,
    )
    .bind(active, versions, trash, total, rows, nowIso)
    .run();
}

/** Recomputes global storage totals from actual rows (used by cron + legacy migration). */
export async function recomputeGlobalTotals(
  db: D1DatabaseLike,
  nowIso: string,
): Promise<{ totalBytes: number; activeBytes: number; versionsBytes: number; trashBytes: number; rows: number }> {
  const ensure = await db.prepare('SELECT id FROM backup_meta WHERE id = 1').first<{ id: number }>();
  if (!ensure) await ensureBackupMeta(db, nowIso);
  const builds = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN build_bytes + meta_bytes ELSE 0 END), 0) AS active_bytes,
         COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL THEN build_bytes + meta_bytes ELSE 0 END), 0) AS trash_bytes,
         COUNT(*) AS build_rows
       FROM backup_builds`,
    )
    .first<{ active_bytes: number; trash_bytes: number; build_rows: number }>();
  const versions = await db
    .prepare(
      `SELECT COUNT(*) AS version_rows, COALESCE(SUM(build_bytes + meta_bytes), 0) AS versions_bytes
       FROM backup_versions`,
    )
    .first<{ version_rows: number; versions_bytes: number }>();
  const activeBytes = Number(builds?.active_bytes ?? 0);
  const trashBytes = Number(builds?.trash_bytes ?? 0);
  const versionsBytes = Number(versions?.versions_bytes ?? 0);
  const rows = Number(builds?.build_rows ?? 0) + Number(versions?.version_rows ?? 0);
  const totalBytes = activeBytes + versionsBytes + trashBytes;
  await db
    .prepare(
      `UPDATE backup_meta
       SET total_active_bytes = ?, total_versions_bytes = ?, total_trash_bytes = ?,
           total_bytes = ?, total_rows = ?, updated_at = ?
       WHERE id = 1`,
    )
    .bind(activeBytes, versionsBytes, trashBytes, totalBytes, rows, nowIso)
    .run();
  return { totalBytes, activeBytes, versionsBytes, trashBytes, rows };
}

// ---------------------------------------------------------------------------
// Per-account daily budgets + counters
// ---------------------------------------------------------------------------

function clampRemaining(limit: number, used: number): number {
  return Math.max(0, Math.min(limit, limit - Math.max(0, used)));
}

export async function getDailyStatus(
  db: D1DatabaseLike,
  userId: string,
  nowMs: number,
): Promise<BackupDailyStatus> {
  const row = await db
    .prepare('SELECT day, daily_credits, daily_sync_calls FROM backup_accounts WHERE user_id = ?')
    .bind(userId)
    .first<{ day: string; daily_credits: number; daily_sync_calls: number }>();
  const today = utcDayFrom(nowMs);
  const creditsUsed = row && row.day === today ? Math.max(0, Number(row.daily_credits) || 0) : 0;
  const syncCallsUsed = row && row.day === today ? Math.max(0, Number(row.daily_sync_calls) || 0) : 0;
  return {
    creditsRemaining: clampRemaining(BACKUP_LIMITS.dailyWriteCredits, creditsUsed),
    creditsUsed,
    creditsLimit: BACKUP_LIMITS.dailyWriteCredits,
    syncCallsRemaining: clampRemaining(BACKUP_LIMITS.dailySyncCalls, syncCallsUsed),
    syncCallsUsed,
    syncCallsLimit: BACKUP_LIMITS.dailySyncCalls,
    resetsAt: resetsAtIso(nowMs),
  };
}

export type AccountBudgetResult =
  | { ok: true; daily: BackupDailyStatus }
  | { ok: false; reason: 'credits' | 'sync_calls'; daily: BackupDailyStatus };

/**
 * Atomically charges per-account daily credits and/or sync calls. Counters from
 * an earlier UTC day are reset inside the same conditional UPDATE.
 */
export async function consumeAccountBudget(
  db: D1DatabaseLike,
  userId: string,
  input: { credits?: number; syncCalls?: number },
  nowMs: number,
): Promise<AccountBudgetResult> {
  const nowIso = new Date(nowMs).toISOString();
  const today = utcDayFrom(nowMs);
  const credits = Math.max(0, Math.floor(input.credits || 0));
  const syncCalls = Math.max(0, Math.floor(input.syncCalls || 0));
  await db
    .prepare(
      `INSERT OR IGNORE INTO backup_accounts (user_id, day, daily_credits, daily_sync_calls, updated_at)
       VALUES (?, '', 0, 0, ?)`,
    )
    .bind(userId, nowIso)
    .run();
  const update = await db
    .prepare(
      `UPDATE backup_accounts
       SET day = ?,
           daily_credits = CASE WHEN day = ? THEN daily_credits + ? ELSE ? END,
           daily_sync_calls = CASE WHEN day = ? THEN daily_sync_calls + ? ELSE ? END,
           updated_at = ?
       WHERE user_id = ?
         AND (CASE WHEN day = ? THEN daily_credits ELSE 0 END) + ? <= ?
         AND (CASE WHEN day = ? THEN daily_sync_calls ELSE 0 END) + ? <= ?`,
    )
    .bind(
      today,
      today,
      credits,
      credits,
      today,
      syncCalls,
      syncCalls,
      nowIso,
      userId,
      today,
      credits,
      BACKUP_LIMITS.dailyWriteCredits,
      today,
      syncCalls,
      BACKUP_LIMITS.dailySyncCalls,
    )
    .run();
  if (Number(update.meta?.changes ?? 0) === 1) {
    return { ok: true, daily: await getDailyStatus(db, userId, nowMs) };
  }
  const row = await db
    .prepare('SELECT day, daily_credits, daily_sync_calls FROM backup_accounts WHERE user_id = ?')
    .bind(userId)
    .first<{ day: string; daily_credits: number; daily_sync_calls: number }>();
  const usedCredits = row && row.day === today ? Number(row.daily_credits) || 0 : 0;
  const usedSync = row && row.day === today ? Number(row.daily_sync_calls) || 0 : 0;
  const reason: 'credits' | 'sync_calls' =
    usedCredits + credits > BACKUP_LIMITS.dailyWriteCredits ? 'credits' : 'sync_calls';
  return { ok: false, reason, daily: await getDailyStatus(db, userId, nowMs) };
}

/** Refunds previously reserved credits (used if the global guard loses a race). */
export async function refundAccountCredits(
  db: D1DatabaseLike,
  userId: string,
  credits: number,
  nowMs: number,
): Promise<void> {
  if (credits <= 0) return;
  const today = utcDayFrom(nowMs);
  await db
    .prepare(
      `UPDATE backup_accounts
       SET daily_credits = MAX(0, daily_credits - ?), updated_at = ?
       WHERE user_id = ? AND day = ?`,
    )
    .bind(credits, new Date(nowMs).toISOString(), userId, today)
    .run();
}

/** Refunds previously reserved global write credits (used if a race failure writes nothing). */
export async function refundGlobalCredits(
  db: D1DatabaseLike,
  credits: number,
  nowMs: number,
): Promise<void> {
  if (credits <= 0) return;
  const today = utcDayFrom(nowMs);
  await db
    .prepare(
      `UPDATE backup_meta
       SET daily_write_credits = MAX(0, daily_write_credits - ?), updated_at = ?
       WHERE id = 1 AND day = ?`,
    )
    .bind(credits, new Date(nowMs).toISOString(), today)
    .run();
}

/** Refreshes backup_accounts cached counters from actual rows without touching daily budgets. */
export async function recomputeAccountCounters(
  db: D1DatabaseLike,
  userId: string,
  nowIso: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO backup_accounts (
         user_id, active_builds, active_bytes, versions_rows, versions_bytes,
         trash_rows, trash_bytes, tombstone_rows, rows_total,
         day, daily_credits, daily_sync_calls, updated_at
       )
       VALUES (
         ?,
         (SELECT COUNT(*) FROM backup_builds WHERE user_id = ? AND deleted_at IS NULL),
         (SELECT COALESCE(SUM(build_bytes + meta_bytes), 0) FROM backup_builds WHERE user_id = ? AND deleted_at IS NULL),
         (SELECT COUNT(*) FROM backup_versions WHERE user_id = ?),
         (SELECT COALESCE(SUM(build_bytes + meta_bytes), 0) FROM backup_versions WHERE user_id = ?),
         (SELECT COUNT(*) FROM backup_builds WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL),
         (SELECT COALESCE(SUM(build_bytes + meta_bytes), 0) FROM backup_builds WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NOT NULL),
         (SELECT COUNT(*) FROM backup_builds WHERE user_id = ? AND deleted_at IS NOT NULL AND trash_expires_at IS NULL),
         (SELECT COUNT(*) FROM backup_builds WHERE user_id = ?) + (SELECT COUNT(*) FROM backup_versions WHERE user_id = ?),
         '', 0, 0, ?
       )
       ON CONFLICT(user_id) DO UPDATE SET
         active_builds = excluded.active_builds,
         active_bytes = excluded.active_bytes,
         versions_rows = excluded.versions_rows,
         versions_bytes = excluded.versions_bytes,
         trash_rows = excluded.trash_rows,
         trash_bytes = excluded.trash_bytes,
         tombstone_rows = excluded.tombstone_rows,
         rows_total = excluded.rows_total,
         updated_at = excluded.updated_at`,
    )
    .bind(
      userId,
      userId,
      userId,
      userId,
      userId,
      userId,
      userId,
      userId,
      userId,
      userId,
      nowIso,
    )
    .run();
}

// ---------------------------------------------------------------------------
// Free-tier D1 error detection
// ---------------------------------------------------------------------------

export function isD1LimitError(error: unknown): boolean {
  const message =
    error instanceof Error ? `${error.name}: ${error.message}` : typeof error === 'string' ? error : String(error);
  return /D1_ERROR|SQLITE_FULL|database or disk is full|daily rows|maximum daily|rows read|rows written|storage limit|database size|D1 DB|too many requests|rate limit|exceeded.*(limit|budget|quota)|limit exceeded/i.test(
    message,
  );
}

// ---------------------------------------------------------------------------
// One-time lazy migration of legacy ATLAS_DB.user_builds rows
// ---------------------------------------------------------------------------

interface LegacyUserBuildRow {
  user_id: string;
  id: string;
  title: string;
  build_json: string;
  meta_json: string;
  version: number;
  size_bytes: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

/**
 * Copies existing Phase 1 `user_builds` rows from ATLAS_DB into BACKUP_DB the
 * first time a user has no backup rows (release continuity for deployed v4.7
 * cloud builds). Best-effort: failures never break the request.
 */
export async function maybeMigrateLegacyBuilds(
  atlasDb: D1DatabaseLike | undefined,
  backupDb: D1DatabaseLike | undefined,
  userId: string,
  nowIso: string,
): Promise<void> {
  if (!atlasDb || !backupDb) return;
  try {
    const existing = await backupDb
      .prepare('SELECT COUNT(*) AS c FROM backup_builds WHERE user_id = ?')
      .bind(userId)
      .first<{ c: number }>();
    if (Number(existing?.c ?? 0) > 0) return;
    const legacy = await atlasDb
      .prepare(
        `SELECT user_id, id, title, build_json, meta_json, version, size_bytes, created_at, updated_at, deleted_at
         FROM user_builds WHERE user_id = ?`,
      )
      .bind(userId)
      .all<LegacyUserBuildRow>();
    const rows = Array.isArray(legacy.results) ? legacy.results : [];
    if (rows.length === 0) return;
    let inserted = 0;
    for (const row of rows) {
      const version = Math.max(1, Number(row.version) || 1);
      const deleted = row.deleted_at != null;
      if (deleted) {
        const res = await backupDb
          .prepare(
            `INSERT OR IGNORE INTO backup_builds (
               user_id, id, title, build_json, meta_json, version, build_bytes, meta_bytes,
               created_at, updated_at, deleted_at, trash_expires_at
             ) VALUES (?, ?, ?, 'null', 'null', ?, 0, 0, ?, ?, ?, NULL)`,
          )
          .bind(userId, row.id, row.title, version, row.created_at, row.updated_at, row.deleted_at)
          .run();
        inserted += Number(res.meta?.changes ?? 0);
        continue;
      }
      const buildJson = typeof row.build_json === 'string' && row.build_json !== 'null' ? row.build_json : '{}';
      const metaJson = typeof row.meta_json === 'string' && row.meta_json !== 'null' ? row.meta_json : '{}';
      const buildBytes = utf8Bytes(buildJson);
      const metaBytes = utf8Bytes(metaJson);
      const res = await backupDb
        .prepare(
          `INSERT OR IGNORE INTO backup_builds (
             user_id, id, title, build_json, meta_json, version, build_bytes, meta_bytes,
             created_at, updated_at, deleted_at, trash_expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .bind(
          userId,
          row.id,
          row.title,
          buildJson,
          metaJson,
          version,
          buildBytes,
          metaBytes,
          row.created_at,
          row.updated_at,
        )
        .run();
      if (Number(res.meta?.changes ?? 0) === 1) {
        inserted += 1;
        await backupDb
          .prepare(
            `INSERT OR IGNORE INTO backup_versions (
               user_id, build_id, version, title, build_json, meta_json, build_bytes, meta_bytes,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            userId,
            row.id,
            version,
            row.title,
            buildJson,
            metaJson,
            buildBytes,
            metaBytes,
            row.updated_at,
            row.updated_at,
          )
          .run();
      }
    }
    if (inserted > 0) {
      await recomputeGlobalTotals(backupDb, nowIso);
      await recomputeAccountCounters(backupDb, userId, nowIso);
    }
  } catch {
    // Best-effort continuity only; never break the request or overwrite rows.
  }
}
