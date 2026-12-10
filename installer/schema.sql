-- Installer bot state, in its OWN D1 database named
-- "telegram-music-player-installer" on the installer operator's account.
-- Never bind this to a player database: each user's player has a separate
-- D1 named "telegram-music-player" on that user's own Cloudflare account,
-- and no player/track data belongs here -- only clean installer user info.
-- Tokens are stored only AES-GCM encrypted (INSTALLER_KEY secret): the
-- user's bot token only during setup; the Cloudflare token is always kept
-- because automatic updates are mandatory for every installed player.
-- New setup/update credentials are staged in pending_* and committed over
-- cf_* only after a successful deploy, so a failed reinstall never breaks
-- an installed player's mandatory auto-updates.
CREATE TABLE IF NOT EXISTS installer_users (
  user_id TEXT PRIMARY KEY,
  chat_id TEXT,
  username TEXT,
  first_name TEXT,
  step TEXT NOT NULL DEFAULT 'idle',
  bot_token_enc TEXT,
  bot_username TEXT,
  cf_account_id TEXT,
  cf_token_enc TEXT,
  pending_cf_account_id TEXT,
  pending_cf_token_enc TEXT,
  auto_update INTEGER NOT NULL DEFAULT 1, -- always 1: updates are mandatory
  worker_name TEXT,
  player_url TEXT,
  deployed_sha TEXT,
  update_failed_sha TEXT, -- last version whose auto-update failure was reported
  installed_at INTEGER,
  last_update_at INTEGER,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Existing installer databases: the worker adds any missing columns above
-- idempotently at startup (PRAGMA table_info + ALTER TABLE ... ADD COLUMN),
-- so re-running this file or upgrading never mixes or duplicates data.
