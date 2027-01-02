-- iru-api v5.2 owner-curated YouTube series/playlists. Additive migration on
-- top of 0001..0005; existing tables/rows keep their data. Every statement is
-- idempotent (`IF NOT EXISTS`); D1/Wrangler tracks applied migrations in
-- d1_migrations, running this once after 0005.
-- Apply with:
--   npx wrangler d1 migrations apply ATLAS_DB --local
--   npx wrangler d1 migrations apply ATLAS_DB --remote   (manual owner action)

-- Owner-curated YouTube playlists/series. id is the YouTube playlist id.
-- All rows are public; only the owner/admin can create, edit or delete rows.
CREATE TABLE IF NOT EXISTS video_series (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  creator TEXT NOT NULL,
  creator_url TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL CHECK (category IN ('guides', 'builds', 'runs', 'news', 'community')),
  description TEXT NOT NULL DEFAULT '',
  video_count INTEGER,
  thumbnail_video_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
