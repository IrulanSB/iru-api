-- iru-api Workstream D Phase 1: accounts, bearer sessions, recovery codes and
-- per-user cloud builds. Additive migration: existing tables in 0001_init.sql
-- are untouched. Apply with:
--   npx wrangler d1 migrations apply ATLAS_DB --remote

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  pbkdf2_iterations INTEGER NOT NULL DEFAULT 100000,
  -- JSON array of { hash: sha256-hex, usedAt: ISO | null }. Raw codes are never stored.
  recovery_codes_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))
);

-- Sessions: token_hash is sha256(token) hex; raw bearer tokens are never stored.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- Cloud builds: client-generated ids are scoped per user via composite PK.
-- Every query must filter by user_id; tombstones keep deleted_at non-null and
-- clear build_json/meta_json/size_bytes so quota is freed.
CREATE TABLE IF NOT EXISTS user_builds (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  build_json TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_user_builds_user_updated ON user_builds(user_id, updated_at);
