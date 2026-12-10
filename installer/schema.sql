-- Installer bot state. Tokens are stored only AES-GCM encrypted
-- (INSTALLER_KEY secret): the user's bot token only during setup,
-- the Cloudflare token only with auto-update opt-in.
CREATE TABLE IF NOT EXISTS installer_users (
  user_id TEXT PRIMARY KEY,
  chat_id TEXT,
  step TEXT NOT NULL DEFAULT 'idle',
  bot_token_enc TEXT,
  bot_username TEXT,
  cf_account_id TEXT,
  cf_token_enc TEXT,
  auto_update INTEGER NOT NULL DEFAULT 0,
  worker_name TEXT,
  player_url TEXT,
  deployed_sha TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
