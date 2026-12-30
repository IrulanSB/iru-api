-- iru-api v4.8 Phase B: cloud backup upgrade (separate D1 database BACKUP_DB).
-- Additive migration for the dedicated backup database. Apply with:
--   npx wrangler d1 migrations apply BACKUP_DB --remote
-- Active builds, version history, trash, idempotent mutation records, per-account
-- budgets/counters and global guard counters live here so backup storage is
-- isolated from the community ATLAS_DB database (2nd of 10 free D1 databases).

-- Cloud builds: active rows (deleted_at NULL), trash rows (deleted_at and
-- trash_expires_at non-NULL, payload retained) and tiny tombstones
-- (deleted_at non-NULL, trash_expires_at NULL, build_json/meta_json = 'null').
CREATE TABLE IF NOT EXISTS backup_builds (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  build_json TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  build_bytes INTEGER NOT NULL DEFAULT 0,
  meta_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  trash_expires_at TEXT,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_backup_builds_user_updated ON backup_builds(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_backup_builds_trash_expires
  ON backup_builds(trash_expires_at) WHERE trash_expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_backup_builds_tombstones
  ON backup_builds(user_id, updated_at)
  WHERE deleted_at IS NOT NULL AND trash_expires_at IS NULL;

-- Per-build version history: last 5 versions kept; saves within 15 minutes
-- coalesce into the current version row. Rows are deleted when the trash is
-- permanently purged.
CREATE TABLE IF NOT EXISTS backup_versions (
  user_id TEXT NOT NULL,
  build_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  title TEXT NOT NULL DEFAULT '',
  build_json TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  build_bytes INTEGER NOT NULL DEFAULT 0,
  meta_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, build_id, version)
);

CREATE INDEX IF NOT EXISTS idx_backup_versions_user_updated ON backup_versions(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_backup_versions_user_build ON backup_versions(user_id, build_id, version);

-- Idempotency results for sync mutations and restore requests (7-day retention).
CREATE TABLE IF NOT EXISTS backup_mutations (
  user_id TEXT NOT NULL,
  client_mutation_id TEXT NOT NULL,
  op TEXT NOT NULL,
  build_id TEXT NOT NULL,
  status INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (user_id, client_mutation_id)
);

CREATE INDEX IF NOT EXISTS idx_backup_mutations_expires ON backup_mutations(expires_at);

-- Per-account counters/usage and daily write budgets (UTC day resets).
CREATE TABLE IF NOT EXISTS backup_accounts (
  user_id TEXT PRIMARY KEY,
  active_builds INTEGER NOT NULL DEFAULT 0,
  active_bytes INTEGER NOT NULL DEFAULT 0,
  versions_rows INTEGER NOT NULL DEFAULT 0,
  versions_bytes INTEGER NOT NULL DEFAULT 0,
  trash_rows INTEGER NOT NULL DEFAULT 0,
  trash_bytes INTEGER NOT NULL DEFAULT 0,
  tombstone_rows INTEGER NOT NULL DEFAULT 0,
  rows_total INTEGER NOT NULL DEFAULT 0,
  day TEXT NOT NULL DEFAULT '',
  daily_credits INTEGER NOT NULL DEFAULT 0,
  daily_sync_calls INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- Global guard row (id = 1): total bytes/rows, manual pause flag (paused) and
-- global daily counters. Soft pause is derived at >= 250 MiB, hard fail-closed
-- guard at >= 300 MiB (both enforced by backup_store.ts).
CREATE TABLE IF NOT EXISTS backup_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  total_bytes INTEGER NOT NULL DEFAULT 0,
  total_active_bytes INTEGER NOT NULL DEFAULT 0,
  total_versions_bytes INTEGER NOT NULL DEFAULT 0,
  total_trash_bytes INTEGER NOT NULL DEFAULT 0,
  total_rows INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  paused_reason TEXT,
  paused_at TEXT,
  day TEXT NOT NULL DEFAULT '',
  daily_write_credits INTEGER NOT NULL DEFAULT 0,
  daily_sync_calls INTEGER NOT NULL DEFAULT 0,
  last_cleanup_at TEXT,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO backup_meta (id, updated_at) VALUES (1, '1970-01-01T00:00:00.000Z');
