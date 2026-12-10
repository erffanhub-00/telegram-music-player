CREATE TABLE IF NOT EXISTS tracks (
  source_key TEXT PRIMARY KEY,
  channel_message_id INTEGER,
  file_id TEXT NOT NULL,
  file_unique_id TEXT,
  title TEXT NOT NULL,
  performer TEXT,
  title_norm TEXT,
  performer_norm TEXT,
  duration INTEGER,
  file_size INTEGER,
  mime_type TEXT,
  file_name TEXT,
  caption TEXT,
  thumb_file_id TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  hidden_reason TEXT,
  duplicate_of TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_tracks_visible
  ON tracks (hidden, channel_message_id DESC);

-- Exact-duplicate lock: one canonical row per Telegram file. Duplicate
-- channel posts may still be recorded, but only with duplicate_of set.
CREATE UNIQUE INDEX IF NOT EXISTS idx_tracks_file_unique
  ON tracks (file_unique_id)
  WHERE file_unique_id IS NOT NULL AND duplicate_of IS NULL;

-- Every original post a song was ingested from (forward origin / post link),
-- so the same post can never be added twice.
CREATE TABLE IF NOT EXISTS ingest_sources (
  source_key TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- In-flight ingests. status 'indexing' is a short-lived reservation that
-- blocks double-forwards while indexing catches up (deleted when done;
-- stale ones are cleaned up); status 'awaiting_approval' is a suspected
-- duplicate waiting for the owner's Add / Skip decision, and 'skipping'
-- is the atomic claim while a Skip/expiry is being recorded.
CREATE TABLE IF NOT EXISTS pending_ingests (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  from_chat_id TEXT NOT NULL,
  from_message_id INTEGER NOT NULL,
  source_keys TEXT NOT NULL DEFAULT '[]',
  file_unique_id TEXT,
  title TEXT,
  performer TEXT,
  duration INTEGER,
  file_size INTEGER,
  suspected_of TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL
);

-- Whole-channel scans: the owner gives the bot a channel and every song
-- in it is indexed in place in batches by the cron trigger, resuming from next_id.
CREATE TABLE IF NOT EXISTS channel_imports (
  id TEXT PRIMARY KEY,
  source_chat_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  next_id INTEGER NOT NULL DEFAULT 1,
  last_id INTEGER NOT NULL,
  added INTEGER NOT NULL DEFAULT 0,
  copied_hidden INTEGER NOT NULL DEFAULT 0,
  awaiting_approval INTEGER NOT NULL DEFAULT 0,
  skipped_exact INTEGER NOT NULL DEFAULT 0,
  skipped_non_audio INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  empty_batches INTEGER NOT NULL DEFAULT 0,
  progress_message_id INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Bot conversation state (e.g. waiting for a channel id after /addchannel)
-- and bot replies scheduled for auto-deletion to keep the chat clean.
CREATE TABLE IF NOT EXISTS bot_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_messages (
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  delete_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);

-- Channels the bot indexes (category per channel in the player).
CREATE TABLE IF NOT EXISTS channels (
  chat_id TEXT PRIMARY KEY,
  title TEXT,
  username TEXT,
  scan_interval_hours INTEGER NOT NULL DEFAULT 6,
  last_scanned_id INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER,
  last_full_scan_at INTEGER,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_pending_status
  ON pending_ingests (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_imports_source_status
  ON channel_imports (source_chat_id, status);
-- One active import per channel, enforced by the database: the
-- check-then-insert in the Worker races with itself (manual add vs
-- auto-rescan), and two active jobs would scan the same range twice.
-- Note: creating this on a database that already has duplicate active
-- imports fails until the duplicates are cancelled/removed.
CREATE UNIQUE INDEX IF NOT EXISTS idx_imports_one_active
  ON channel_imports (source_chat_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_tracks_title_norm
  ON tracks (title_norm);
CREATE INDEX IF NOT EXISTS idx_tracks_duplicate_of
  ON tracks (duplicate_of) WHERE duplicate_of IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bot_messages_delete_at
  ON bot_messages (delete_at);
CREATE INDEX IF NOT EXISTS idx_imports_status_created
  ON channel_imports (status, created_at);
