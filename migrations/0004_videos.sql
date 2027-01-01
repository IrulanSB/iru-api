-- iru-api v5 community videos: owner-curated YouTube catalog + signed-in user
-- flags. Additive migration on top of 0001..0003; existing tables/rows keep
-- their data. Every statement is idempotent (`IF NOT EXISTS`); D1/Wrangler
-- tracks applied migrations in d1_migrations, running this once after 0003.
-- Apply with:
--   npx wrangler d1 migrations apply ATLAS_DB --local
--   npx wrangler d1 migrations apply ATLAS_DB --remote   (manual owner action)

-- Owner-curated community videos. id is the 11-character YouTube video id.
-- All rows are public (no submission/review states); only the owner/admin can
-- create, edit or delete rows. Flags are never exposed on public endpoints.
CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  creator TEXT NOT NULL,
  creator_url TEXT,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL CHECK (category IN ('guides', 'builds', 'runs', 'news', 'community')),
  duration_seconds INTEGER,
  recorded_on TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_videos_recorded ON videos(recorded_on DESC, created_at DESC);

-- One flag per signed-in account per video (UNIQUE), repeat flags update the
-- existing row's reason/note/updated_at. Deleting a video deletes its flags.
CREATE TABLE IF NOT EXISTS video_flags (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('outdated', 'wrong-metadata', 'broken-link', 'other')),
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (video_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_video_flags_video ON video_flags(video_id);
CREATE INDEX IF NOT EXISTS idx_video_flags_account ON video_flags(account_id);
