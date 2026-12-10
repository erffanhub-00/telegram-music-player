// Installer bot: builds a personal Telegram Music Player for each user on
// the user's own Cloudflare account.
//
// Flow: /start -> bot token -> Cloudflare account ID -> Cloudflare API
// token -> deploy (D1 + Worker + cron + webhook).
// Tokens are never logged. Token messages are deleted from the chat.
// The user's bot token is stored AES-GCM encrypted only during setup and
// deleted right after deploy. Automatic updates are mandatory for every
// installed player, so the Cloudflare token is always kept AES-GCM
// encrypted to redeploy new versions; there is no opt-out.
//
// Credentials from a new setup/update are staged in pending_* columns and
// only committed over the working cf_* credentials after a successful
// deploy, so a failed or cancelled reinstall never breaks the mandatory
// auto-updates of an already-installed player.
//
// State changes that start a deploy (or advance a setup step) are claimed
// with a conditional UPDATE ... WHERE step = <expected>, and Telegram
// update_ids are claimed in installer_processed_updates, so a retried or
// duplicated webhook can never deploy twice. /forget erases the user's
// installer row (and its encrypted tokens) entirely; the player on their
// own Cloudflare account is theirs and is not touched.

const REPO = 'erffanhub-00/telegram-music-player';
const WORKER_NAME = 'telegram-music-player';
// Each user's player database, created on that user's own account.
const PLAYER_DB_NAME = 'telegram-music-player';
// This installer's own database (env.DB binding) must be a different D1
// named 'telegram-music-player-installer' on the operator's account; it
// holds only installer_users rows, never player/track data.
const COMPAT_DATE = '2026-12-01';
// Abandoned setups must not keep encrypted tokens around forever.
const SETUP_TTL_SECONDS = 3600;
const DEPLOYING_TTL_SECONDS = 1800;
// Bound one cron run: the rest are picked up by the next run (users whose
// last attempt did not fail for this version are ordered first, so a
// block of revoked tokens cannot starve everyone behind them forever).
const AUTO_UPDATE_LIMIT = 200;
// Webhook dedupe rows only need to outlive Telegram's retry window.
const PROCESSED_UPDATE_TTL_SECONDS = 7 * 24 * 3600;

const BOT_TOKEN_RE = /^\d{5,}:[A-Za-z0-9_-]{30,}$/;
// Unanchored twin: a bot token pasted inside a command or sentence is
// still a secret sitting in the chat and must be deleted.
const BOT_TOKEN_ANYWHERE_RE = /\d{5,}:[A-Za-z0-9_-]{30,}/;
const CF_TOKEN_RE = /^[A-Za-z0-9._-]{20,200}$/;

// Heuristic for "this standalone message is a Cloudflare token" outside
// the step that asked for one. Deliberately stricter than CF_TOKEN_RE so
// ordinary long words are left alone; a 32-hex account ID is not a secret.
function looksLikeCfToken(text) {
  return CF_TOKEN_RE.test(text)
    && text.length >= 32
    && !/^[a-f0-9]{32}$/i.test(text)
    && /[0-9]/.test(text)
    && /[A-Za-z]/.test(text);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/webhook' && request.method === 'POST') {
      return handleWebhook(request, env, ctx);
    }
    if (url.pathname === '/setup' && request.method === 'POST') {
      // Require a non-empty configured secret: an empty header must never
      // match an unset/empty WEBHOOK_SECRET.
      if (!env.WEBHOOK_SECRET
        || !safeEqual(request.headers.get('x-setup-secret') || '', env.WEBHOOK_SECRET)) {
        return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
      }
      try {
        await ensureInstallerSchema(env);
      } catch {
        return Response.json(
          { ok: false, error: 'installer database is not ready' },
          { status: 500 },
        );
      }
      const res = await tg(env, 'setWebhook', {
        url: `${url.origin}/webhook`,
        secret_token: env.WEBHOOK_SECRET,
        // edited_message only so a token edited into an old message can
        // still be deleted; it never advances setup state.
        allowed_updates: ['message', 'callback_query', 'edited_message'],
      });
      return Response.json(
        { ok: !!res?.ok, error: res?.ok ? null : (res?.description || 'setWebhook failed') },
        { status: res?.ok ? 200 : 502 },
      );
    }
    return new Response('Telegram Music Player installer bot. Talk to it on Telegram.', {
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  },

  // Daily: redeploy every installed player when GitHub main has a new commit.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        await ensureInstallerSchema(env);
        await cleanupStaleSetups(env);
        await autoUpdateAll(env);
      } catch (err) {
        console.error('installer scheduled run failed:', safeError(err));
      }
    })());
  },
};

// Constant-time comparison (length difference still leaks length only).
function safeEqual(a, b) {
  const ea = new TextEncoder().encode(String(a));
  const eb = new TextEncoder().encode(String(b));
  let diff = ea.length ^ eb.length;
  const len = Math.max(ea.length, eb.length);
  for (let i = 0; i < len; i++) diff |= (ea[i] || 0) ^ (eb[i] || 0);
  return diff === 0;
}

// ---------------------------------------------------------------- crypto

async function installerKey(env, rawOverride) {
  const raw = String(rawOverride ?? env.INSTALLER_KEY ?? '');
  if (!raw) throw new Error('INSTALLER_KEY secret is not set');
  let bytes;
  try {
    bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  } catch {
    bytes = new Uint8Array();
  }
  if (bytes.length !== 32) {
    // Back-compat: a long passphrase is hashed to a key. A short one is
    // rejected outright instead of silently protecting every user's
    // Cloudflare token with a guessable key.
    if (raw.length < 32) {
      throw new Error('INSTALLER_KEY must be base64 for 32 bytes (openssl rand -base64 32)');
    }
    bytes = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw)),
    );
  }
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// `aad` binds a ciphertext to its owner and purpose (e.g. "cf:<user_id>"),
// so a ciphertext copied into another user's row or another column will
// not decrypt. Encryption always uses the current INSTALLER_KEY.
export async function encryptText(env, plain, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      ...(aad ? { additionalData: new TextEncoder().encode(aad) } : {}),
    },
    await installerKey(env),
    new TextEncoder().encode(plain),
  );
  return `${b64(iv)}.${b64(cipher)}`;
}

export async function decryptText(env, stored, aad) {
  const parts = String(stored || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('stored token is missing or malformed');
  }
  // Key rotation: set INSTALLER_KEY to the new key and
  // INSTALLER_KEY_PREVIOUS to the old one; old ciphertexts keep working
  // and anything re-encrypted (next setup/update) moves to the new key.
  // The no-AAD attempt is the migration path for ciphertexts stored
  // before AAD binding existed.
  const raws = [env.INSTALLER_KEY, env.INSTALLER_KEY_PREVIOUS]
    .filter((raw, i, all) => raw && all.indexOf(raw) === i);
  if (!raws.length) throw new Error('INSTALLER_KEY secret is not set');
  let lastError;
  for (const raw of raws) {
    const key = await installerKey(env, raw);
    for (const useAad of aad ? [true, false] : [false]) {
      try {
        const plain = await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: unb64(parts[0]),
            ...(useAad
              ? { additionalData: new TextEncoder().encode(aad) }
              : {}),
          },
          key,
          unb64(parts[1]),
        );
        return new TextDecoder().decode(plain);
      } catch (err) {
        lastError = err;
      }
    }
  }
  throw lastError || new Error('stored token could not be decrypted');
}

function randomSecret() {
  return b64(crypto.getRandomValues(new Uint8Array(32)))
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

// ---------------------------------------------------------------- telegram

async function tg(env, method, body, token = env?.BOT_TOKEN) {
  if (!token) return { ok: false, description: 'bot token is not set' };
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(15000),
    });
    return await res.json().catch(() => ({ ok: false }));
  } catch {
    return { ok: false };
  }
}

const send = (env, chatId, text, extra = {}) =>
  tg(env, 'sendMessage', { chat_id: chatId, text, ...extra });

// Delete a message that contained a token. Returns a warning to append to
// the next reply when Telegram refuses, so the user can delete it manually
// instead of believing it is gone.
async function deleteTokenMessage(env, chatId, messageId) {
  const res = await tg(env, 'deleteMessage', { chat_id: chatId, message_id: messageId });
  return res?.ok
    ? ''
    : '\n\n⚠️ I could not delete your token message — please delete it from this chat yourself.';
}

// ---------------------------------------------------------------- state

async function getUser(env, userId) {
  return env.DB.prepare('SELECT * FROM installer_users WHERE user_id = ?')
    .bind(String(userId)).first();
}

export async function saveUser(env, userId, chatId, fields) {
  const cols = Object.keys(fields);
  const assignments = cols.map((c) => `${c} = excluded.${c}`);
  // updated_at is stamped on INSERT too, not only on conflict: a migrated
  // table's added updated_at column defaults to 0, and a first row left
  // at 0 looks instantly stale and expires the setup it just started.
  await env.DB.prepare(
    `INSERT INTO installer_users (user_id, chat_id, updated_at${cols.length ? `, ${cols.join(', ')}` : ''})
     VALUES (?, ?, unixepoch()${cols.length ? `, ${cols.map(() => '?').join(', ')}` : ''})
     ON CONFLICT(user_id) DO UPDATE SET
       chat_id = COALESCE(excluded.chat_id, installer_users.chat_id),
       ${assignments.length ? `${assignments.join(', ')},` : ''}
       updated_at = unixepoch()`,
  ).bind(String(userId), chatId == null ? null : String(chatId),
    ...cols.map((c) => fields[c])).run();
}

// Atomic state transition: apply `fields` only if the row still matches
// `whereSql` (e.g. step = 'await_cf_token'). Returns true when this caller
// won the transition; a concurrent duplicate webhook gets false and must
// not deploy/advance a second time. Column names come only from internal
// literals, never from user input.
async function claimTransition(env, userId, chatId, fields, whereSql, whereParams = []) {
  const cols = Object.keys(fields);
  const assignments = cols.map((c) => `${c} = ?`);
  const res = await env.DB.prepare(
    `UPDATE installer_users
        SET chat_id = COALESCE(?, chat_id), updated_at = unixepoch()${assignments.length ? `, ${assignments.join(', ')}` : ''}
      WHERE user_id = ? AND (${whereSql})`,
  ).bind(
    chatId == null ? null : String(chatId),
    ...cols.map((c) => fields[c]),
    String(userId),
    ...whereParams,
  ).run();
  return res?.meta?.changes === 1;
}

// Idempotent migration for the installer's own database only: create the
// table on a fresh D1 and add any columns missing from older installs.
// Memoized per DB binding, so a different binding never reuses another
// database's "ready" promise.
const schemaReadyByDb = new WeakMap();
export function ensureInstallerSchema(env) {
  let ready = schemaReadyByDb.get(env.DB);
  if (!ready) {
    ready = (async () => {
      // Separation guard: refuse to run against a player database, which
      // would mix installer rows (and encrypted tokens) into player data.
      const { results: tables } = await env.DB.prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table'
          AND name IN ('tracks', 'channels', 'channel_imports')`,
      ).all();
      if ((tables || []).length) {
        throw new Error('installer DB binding points at a player database');
      }
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS installer_users (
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
           auto_update INTEGER NOT NULL DEFAULT 1,
           worker_name TEXT,
           player_url TEXT,
           deployed_sha TEXT,
           update_failed_sha TEXT,
           installed_at INTEGER,
           last_update_at INTEGER,
           updated_at INTEGER NOT NULL DEFAULT (unixepoch())
         )`,
      ).run();
      const { results } = await env.DB.prepare(
        'PRAGMA table_info(installer_users)',
      ).all();
      const have = new Set((results || []).map((r) => r.name));
      const columns = {
        chat_id: 'TEXT',
        username: 'TEXT',
        first_name: 'TEXT',
        step: "TEXT NOT NULL DEFAULT 'idle'",
        bot_token_enc: 'TEXT',
        bot_username: 'TEXT',
        cf_account_id: 'TEXT',
        cf_token_enc: 'TEXT',
        pending_cf_account_id: 'TEXT',
        pending_cf_token_enc: 'TEXT',
        auto_update: 'INTEGER NOT NULL DEFAULT 1',
        worker_name: 'TEXT',
        player_url: 'TEXT',
        deployed_sha: 'TEXT',
        update_failed_sha: 'TEXT',
        installed_at: 'INTEGER',
        last_update_at: 'INTEGER',
        // ALTER TABLE cannot add a non-constant default; new rows still get
        // unixepoch() from the CREATE TABLE default on fresh databases,
        // and saveUser always stamps updated_at on conflict updates.
        updated_at: 'INTEGER NOT NULL DEFAULT 0',
      };
      for (const [name, type] of Object.entries(columns)) {
        if (!have.has(name)) {
          try {
            await env.DB.prepare(
              `ALTER TABLE installer_users ADD COLUMN ${name} ${type}`,
            ).run();
          } catch (err) {
            // Two isolates migrating at once both see the column missing;
            // the loser must not fail the request over a column that now
            // exists. Any other ALTER failure is real and propagates.
            if (!/duplicate column/i.test(String(err?.message || err))) throw err;
          }
        }
      }
      // Rows written before saveUser stamped updated_at on INSERT (or by
      // the ALTER above, whose default is 0) would look instantly stale
      // and have their in-progress setup expired on the next message.
      // 0 is never a legitimate stamp, so backfill it once.
      await env.DB.prepare(
        'UPDATE installer_users SET updated_at = unixepoch() WHERE updated_at = 0 OR updated_at IS NULL',
      ).run();
      // Telegram webhook dedupe: one row per claimed update_id.
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS installer_processed_updates (
           update_id INTEGER PRIMARY KEY,
           processed_at INTEGER NOT NULL DEFAULT (unixepoch())
         )`,
      ).run();
    })().catch((err) => {
      schemaReadyByDb.delete(env.DB); // retry on the next request
      throw err;
    });
    schemaReadyByDb.set(env.DB, ready);
  }
  return ready;
}

const profileFields = (from) => (from ? {
  username: from.username || null,
  first_name: from.first_name || null,
} : {});

const nowSeconds = () => Math.floor(Date.now() / 1000);

// Drop encrypted tokens from setups that were abandoned (or whose deploy
// died mid-flight) instead of retaining them indefinitely. The committed
// cf_token_enc of an installed player is always kept: updates are mandatory.
async function cleanupStaleSetups(env) {
  await env.DB.prepare(
    `UPDATE installer_users
        SET step = 'idle', bot_token_enc = NULL,
            pending_cf_account_id = NULL, pending_cf_token_enc = NULL,
            cf_token_enc = CASE WHEN player_url IS NULL THEN NULL ELSE cf_token_enc END,
            updated_at = unixepoch()
      WHERE (step LIKE 'await_%' AND updated_at > 0 AND updated_at < unixepoch() - ?)
         OR (step = 'deploying' AND updated_at > 0 AND updated_at < unixepoch() - ?)`,
  ).bind(SETUP_TTL_SECONDS, DEPLOYING_TTL_SECONDS).run();
  await env.DB.prepare(
    'DELETE FROM installer_processed_updates WHERE processed_at < unixepoch() - ?',
  ).bind(PROCESSED_UPDATE_TTL_SECONDS).run();
}

// Same expiry for the user talking to us right now, so a stale 'deploying'
// row never locks them out and a stale setup never resumes with old tokens.
async function expireStaleSetup(env, user, chatId) {
  if (!user) return user;
  // updated_at = 0 means a pre-fix/migrated row, not an ancient setup:
  // never expire on it (ensureInstallerSchema backfills it to now).
  if (!Number(user.updated_at)) return user;
  const age = nowSeconds() - Number(user.updated_at || 0);
  const stale = (String(user.step || '').startsWith('await_') && age > SETUP_TTL_SECONDS)
    || (user.step === 'deploying' && age > DEPLOYING_TTL_SECONDS);
  if (!stale) return user;
  const cleared = {
    step: 'idle',
    bot_token_enc: null,
    pending_cf_account_id: null,
    pending_cf_token_enc: null,
    cf_token_enc: user.player_url ? user.cf_token_enc : null,
  };
  await saveUser(env, user.user_id, chatId, cleared);
  return { ...user, ...cleared, updated_at: nowSeconds() };
}

const isDeploying = (user) => user?.step === 'deploying';

// ---------------------------------------------------------------- webhook

async function handleWebhook(request, env, ctx) {
  const secret = request.headers.get('x-telegram-bot-api-secret-token') || '';
  if (!env.WEBHOOK_SECRET || !safeEqual(secret, env.WEBHOOK_SECRET)) {
    return new Response('unauthorized', { status: 401 });
  }
  const update = await request.json().catch(() => ({}));
  try {
    await ensureInstallerSchema(env);
    // Claim the update_id atomically: Telegram retries deliveries, and a
    // retry must not re-run a setup step or deploy a second time.
    if (Number.isInteger(update.update_id)) {
      const claimed = await env.DB.prepare(
        'INSERT OR IGNORE INTO installer_processed_updates (update_id) VALUES (?)',
      ).bind(update.update_id).run();
      if (claimed?.meta?.changes !== 1) return new Response('ok');
    }
    if (update.callback_query) await handleCallback(env, update.callback_query, ctx);
    else if (update.message) await handleMessage(env, update.message, ctx);
    else if (update.edited_message) await handleEditedMessage(env, update.edited_message);
  } catch {
    // Never leak internals (or anything token-shaped) to the chat.
    const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
    if (chatId) await send(env, chatId, 'Something went wrong. Send /start to try again.');
  }
  return new Response('ok');
}

// Run a long deploy/update without holding the webhook response open
// (Telegram retries slow webhooks, which would re-deliver token messages).
// Falls back to awaiting when there is no execution context (tests/local).
function runLong(ctx, task) {
  const promise = Promise.resolve().then(task);
  if (ctx?.waitUntil) {
    ctx.waitUntil(promise.catch(() => {}));
    return undefined;
  }
  return promise;
}

// An edited message never advances setup; its only job is removing a
// token someone edited into an old message.
async function handleEditedMessage(env, message) {
  if (!message.from?.id || message.chat?.type !== 'private') return;
  const text = `${message.text || ''} ${message.caption || ''}`;
  if (BOT_TOKEN_ANYWHERE_RE.test(text) || looksLikeCfToken(text.trim())) {
    const warning = await deleteTokenMessage(env, message.chat.id, message.message_id);
    await send(env, message.chat.id,
      `I deleted that edited message because it contained a token.${warning}`);
  }
}

// Cloudflare rejected the stored credentials themselves (revoked/rotated
// token, wrong account), as opposed to a transient deploy failure. Those
// are exactly the cases where asking for a replacement token helps.
const isCredentialError = (err) => err?.status === 401 || err?.status === 403;

const START_TEXT =
  '🎵 I will build your own Telegram Music Player on your Cloudflare account.\n\n' +
  'You need two things first:\n' +
  '1. Your own bot: create it with @BotFather and copy its token.\n' +
  '2. A free Cloudflare account.\n\n' +
  'Automatic updates are included for everyone: your Cloudflare token is ' +
  'kept encrypted so new versions are deployed for you.\n\n' +
  'Step 1 of 3 — send me your bot token.\n' +
  'I delete token messages from this chat and never store your bot token after setup.\n' +
  'Send /forget at any time to erase everything I store about you (your player itself stays yours).';

async function handleMessage(env, message, ctx) {
  const chatId = message.chat.id;
  const userId = message.from?.id;
  if (!userId || message.chat.type !== 'private') return;
  const text = (message.text || '').trim();
  const caption = (message.caption || '').trim();
  const parts = text.split(/\s+/);
  const command = (parts[0] || '').toLowerCase().replace(/@.*$/, '');
  const arg = (parts[1] || '').toLowerCase();
  const user = await expireStaleSetup(env, await getUser(env, userId), chatId);
  const step = user?.step || 'idle';
  const expectingBotToken = step === 'await_bot_token';
  const expectingCfToken = step === 'await_cf_token' || step === 'await_update_token';

  // Token deletion comes first, in EVERY state: a token sent while a
  // deploy is running, in idle, inside a command argument, or in a photo
  // caption must still be removed from the chat, never left sitting
  // there. Only the exact token the current step asked for (as the whole
  // text message) is allowed through, and that handler deletes it too.
  const expectedToken = (expectingBotToken && BOT_TOKEN_RE.test(text))
    || (expectingCfToken && CF_TOKEN_RE.test(text) && !BOT_TOKEN_ANYWHERE_RE.test(text));
  const tokenSent = BOT_TOKEN_ANYWHERE_RE.test(text)
    || BOT_TOKEN_ANYWHERE_RE.test(caption)
    || looksLikeCfToken(text)
    || looksLikeCfToken(caption);
  if (tokenSent && !expectedToken) {
    const warning = await deleteTokenMessage(env, chatId, message.message_id);
    return send(env, chatId, isDeploying(user)
      ? `Setup is already in progress — please wait for it to finish. I deleted that token message.${warning}`
      : `I deleted that token — only send tokens when I ask for them. Send /start to begin.${warning}`);
  }

  if (isDeploying(user) && command !== '/status') {
    return send(env, chatId, command === '/forget'
      ? 'Setup is in progress — wait for it to finish, then send /forget again.'
      : 'Setup is already in progress — please wait for it to finish.');
  }

  if (command === '/start') {
    const fields = {
      step: 'await_bot_token',
      bot_token_enc: null,
      pending_cf_account_id: null,
      pending_cf_token_enc: null,
      ...profileFields(message.from),
    };
    // Claim the transition so a /start racing a deploy claim cannot
    // reset the row underneath the running deploy.
    const claimed = user
      ? await claimTransition(env, userId, chatId, fields,
        "step IS NULL OR step <> 'deploying'")
      : (await saveUser(env, userId, chatId, fields), true);
    if (!claimed) {
      return send(env, chatId, 'Setup is already in progress — please wait for it to finish.');
    }
    return send(env, chatId, START_TEXT);
  }
  if (command === '/cancel') {
    if (user) {
      const claimed = await claimTransition(env, userId, chatId, {
        step: 'idle', bot_token_enc: null,
        pending_cf_account_id: null, pending_cf_token_enc: null,
        // Keep the committed token only for an already-installed player
        // (mandatory auto-updates); drop a half-finished setup's token.
        cf_token_enc: user.player_url ? user.cf_token_enc : null,
      }, "step IS NULL OR step <> 'deploying'");
      if (!claimed) {
        return send(env, chatId, 'Setup is already in progress — please wait for it to finish.');
      }
    }
    return send(env, chatId, 'Cancelled. Send /start whenever you are ready.');
  }
  if (command === '/forget') {
    if (!user) return send(env, chatId, 'I have nothing stored about you.');
    // Erase the whole installer row, encrypted tokens included. The
    // conditional delete loses to a deploy claimed in the meantime, so
    // a finishing deploy can never resurrect a forgotten row.
    const res = await env.DB.prepare(
      "DELETE FROM installer_users WHERE user_id = ? AND (step IS NULL OR step <> 'deploying')",
    ).bind(String(userId)).run();
    if (res?.meta?.changes !== 1) {
      return send(env, chatId,
        'Setup is in progress — wait for it to finish, then send /forget again.');
    }
    return send(env, chatId,
      'Forgotten ✅ I erased everything I stored about you, including your encrypted Cloudflare token, ' +
      'so automatic updates have stopped.\n' +
      'Your player itself was not deleted — it is on your own Cloudflare account and keeps running. ' +
      'Delete its Worker/D1 there and revoke the API token if you want it gone completely. ' +
      'Send /start any time to set up again.');
  }
  if (command === '/stopupdates') {
    return send(env, chatId,
      'Automatic updates are mandatory for every player, so they cannot be turned off while I store your token. ' +
      'Your Cloudflare token stays stored AES-GCM encrypted and is only used to deploy new versions. ' +
      'Send /forget to erase it (that also stops updates; your player keeps running).');
  }
  if (command === '/status') {
    if (isDeploying(user)) return send(env, chatId, 'Setup is in progress…');
    if (!user?.player_url) return send(env, chatId, 'Nothing installed yet. Send /start.');
    return send(env, chatId,
      `Your player: ${user.player_url}\n` +
      'Automatic updates: on (mandatory for everyone)\n' +
      'Send /update to update now, /update token to replace your Cloudflare token, /forget to erase your stored data.');
  }
  if (command === '/update') {
    if (!user?.player_url) return send(env, chatId, 'Nothing installed yet. Send /start.');
    if (user.step && user.step !== 'idle') {
      return send(env, chatId, 'Finish or /cancel the current setup first, then send /update.');
    }
    const wantsNewToken = arg === 'token' || arg === 'replace';
    if (!wantsNewToken && user.cf_token_enc && user.cf_account_id) {
      const claimed = await claimTransition(env, userId, chatId,
        { step: 'deploying', ...profileFields(message.from) },
        "step IS NULL OR step = 'idle'");
      if (!claimed) {
        return send(env, chatId, 'Setup is already in progress — please wait for it to finish.');
      }
      const snapshot = { ...user, step: 'deploying' };
      return runLong(ctx, async () => {
        await send(env, chatId, 'Updating your player to the latest version…');
        try {
          const ok = await redeployUser(env, snapshot, profileFields(message.from));
          await saveUser(env, userId, chatId, { step: 'idle' }).catch(() => {});
          await send(env, chatId,
            `Updated ✅\n${typeof ok === 'string' ? ok : snapshot.player_url}`);
        } catch (err) {
          if (isCredentialError(err)) {
            // The stored token was revoked/rotated: do not just fail —
            // ask for a replacement. The old token stays committed
            // until the new one proves itself in a successful deploy.
            await saveUser(env, userId, chatId,
              { step: 'await_update_token', pending_cf_token_enc: null }).catch(() => {});
            await send(env, chatId,
              'Your stored Cloudflare token was rejected (revoked or rotated?). ' +
              'Send me a new Cloudflare API token (Workers Scripts Edit + D1 Edit) and I will update your player with it. ' +
              'It will be kept AES-GCM encrypted for mandatory automatic updates, or send /cancel.');
          } else {
            await saveUser(env, userId, chatId, { step: 'idle' }).catch(() => {});
            await send(env, chatId,
              'Update failed. Send /update to retry, /update token to replace your Cloudflare token, or /start to reinstall.');
          }
        }
      });
    }
    // No usable stored token, or the user explicitly asked to replace it.
    const needAccount = !user.cf_account_id;
    const claimed = await claimTransition(env, userId, chatId, {
      step: needAccount ? 'await_update_account' : 'await_update_token',
      ...profileFields(message.from),
    }, "step IS NULL OR step = 'idle'");
    if (!claimed) {
      return send(env, chatId, 'Setup is already in progress — please wait for it to finish.');
    }
    return send(env, chatId, needAccount
      ? 'Send me your Cloudflare Account ID (32 hex characters), then a Cloudflare API token, and I will update your player.'
      : 'Send me a Cloudflare API token (Workers Scripts Edit + D1 Edit) and I will update your player. ' +
        'It replaces your stored token only after a successful update, and is kept AES-GCM encrypted for mandatory automatic updates.');
  }

  if (expectingBotToken) {
    if (!text) return send(env, chatId, 'Send your bot token as a text message, or /cancel.');
    const warning = await deleteTokenMessage(env, chatId, message.message_id);
    if (!BOT_TOKEN_RE.test(text)) {
      return send(env, chatId,
        `That does not look like a bot token (it looks like 123456789:AA…). Check it in @BotFather and send it again.${warning}`);
    }
    const me = await tg(env, 'getMe', {}, text);
    if (!me.ok) {
      return send(env, chatId, `That bot token did not work. Check it in @BotFather and send it again.${warning}`);
    }
    const claimed = await claimTransition(env, userId, chatId, {
      step: 'await_cf_account',
      bot_token_enc: await encryptText(env, text, `bot:${userId}`),
      bot_username: me.result.username || '',
    }, "step = 'await_bot_token'");
    if (!claimed) {
      return send(env, chatId, `That step was already completed. Send /status to see where things stand.${warning}`);
    }
    return send(env, chatId,
      `Bot @${me.result.username} looks good ✅\n\n` +
      'Step 2 of 3 — send me your Cloudflare Account ID.\n' +
      'Find it in the Cloudflare dashboard: Workers & Pages shows it on the right side.' +
      warning);
  }
  if (step === 'await_cf_account' || step === 'await_update_account') {
    // Shorter token-shaped strings the early heuristic leaves alone are
    // still secrets here, where only a 32-hex account ID is expected.
    if (text && CF_TOKEN_RE.test(text) && !/^[a-f0-9]{32}$/i.test(text)) {
      const warning = await deleteTokenMessage(env, chatId, message.message_id);
      return send(env, chatId,
        `That looked like a token, so I deleted it. First send your Cloudflare Account ID (32 hex characters).${warning}`);
    }
    if (!/^[a-f0-9]{32}$/i.test(text)) {
      return send(env, chatId, 'That does not look like a Cloudflare Account ID (32 hex characters). Send it again.');
    }
    const forUpdate = step === 'await_update_account';
    const claimed = await claimTransition(env, userId, chatId, {
      step: forUpdate ? 'await_update_token' : 'await_cf_token',
      pending_cf_account_id: text,
    }, 'step = ?', [step]);
    if (!claimed) {
      return send(env, chatId, 'That step was already completed. Send /status to see where things stand.');
    }
    return send(env, chatId, forUpdate
      ? 'Now send me a Cloudflare API token (Workers Scripts Edit + D1 Edit) and I will update your player. ' +
        'It will be kept AES-GCM encrypted for mandatory automatic updates.'
      : 'Step 3 of 3 — send me a Cloudflare API token.\n\n' +
        'Create it at dash.cloudflare.com → My Profile → API Tokens → Create Token → Custom token, with exactly these permissions:\n' +
        '• Account → Workers Scripts → Edit\n' +
        '• Account → D1 → Edit\n\n' +
        'I delete the token message from this chat. The token is kept AES-GCM ' +
        'encrypted because automatic updates are mandatory for every player.');
  }
  if (expectingCfToken) {
    if (!text) return send(env, chatId, 'Send your Cloudflare API token as a text message, or /cancel.');
    const warning = await deleteTokenMessage(env, chatId, message.message_id);
    if (!CF_TOKEN_RE.test(text)) {
      return send(env, chatId, `That token does not look right. Send it again.${warning}`);
    }
    const pendingCfTokenEnc = await encryptText(env, text, `cf:${userId}`);
    // Claim the deploy: a duplicate delivery of this token message (or a
    // second token sent at the same time) loses here instead of
    // deploying twice. Its message was still deleted above.
    const claimed = await claimTransition(env, userId, chatId, {
      step: 'deploying', auto_update: 1, pending_cf_token_enc: pendingCfTokenEnc,
    }, 'step = ?', [step]);
    if (!claimed) {
      return send(env, chatId, `Setup is already in progress — please wait for it to finish.${warning}`);
    }
    if (step === 'await_update_token') {
      const snapshot = { ...user, step: 'deploying', pending_cf_token_enc: pendingCfTokenEnc };
      return runLong(ctx, async () => {
        await send(env, chatId, `Updating your player…${warning}`);
        // Commit the new token (and account, if staged) only if it
        // actually redeploys the player; otherwise the previously
        // stored credentials stay in place.
        try {
          const ok = await redeployUser(env, snapshot, profileFields(message.from), {
            cfTokenEnc: pendingCfTokenEnc,
            commitCfTokenEnc: pendingCfTokenEnc,
            cfAccountId: user.pending_cf_account_id || user.cf_account_id,
            commitCfAccountId: user.pending_cf_account_id || undefined,
          });
          await saveUser(env, userId, chatId, {
            step: 'idle', pending_cf_token_enc: null, pending_cf_account_id: null,
          }).catch(() => {});
          await send(env, chatId,
            `Updated ✅\n${typeof ok === 'string' ? ok : snapshot.player_url}`);
        } catch (err) {
          if (isCredentialError(err)) {
            await saveUser(env, userId, chatId,
              { step: 'await_update_token', pending_cf_token_enc: null }).catch(() => {});
            await send(env, chatId,
              'That Cloudflare token was rejected. Check its permissions (Workers Scripts Edit + D1 Edit) ' +
              'and that it belongs to the right account, then send a new token, or /cancel.');
          } else {
            await saveUser(env, userId, chatId, {
              step: 'idle', pending_cf_token_enc: null, pending_cf_account_id: null,
            }).catch(() => {});
            await send(env, chatId,
              'Update failed. Send /update to retry, /update token to replace your Cloudflare token, or /start to reinstall.');
          }
        }
      });
    }
    const fresh = await getUser(env, userId);
    return runLong(ctx, () => deployForUser(env, fresh, chatId, profileFields(message.from), warning));
  }

  return send(env, chatId,
    'Send /start to build your player, /update to update it, /update token to replace your Cloudflare token, ' +
    '/status to see it, /forget to erase your stored data.');
}

async function handleCallback(env, callback, ctx) {
  const chatId = callback.message?.chat?.id;
  const userId = callback.from?.id;
  await tg(env, 'answerCallbackQuery', { callback_query_id: callback.id });
  // Private chats only, like messages: a group callback must not move the
  // user's chat_id (auto-update notices) or deploy into a group thread.
  if (!chatId || !userId || callback.message?.chat?.type !== 'private') return;
  const user = await expireStaleSetup(env, await getUser(env, userId), chatId);
  // Legacy installs may still show the old auto-update question buttons;
  // updates are mandatory now, so either answer proceeds with the deploy.
  if (!user || user.step !== 'await_auto_update') return;
  const claimed = await claimTransition(env, userId, chatId,
    { step: 'deploying', auto_update: 1 }, "step = 'await_auto_update'");
  if (!claimed) return; // a duplicate callback already claimed the deploy
  const fresh = await getUser(env, userId);
  return runLong(ctx, () => deployForUser(env, fresh, chatId, profileFields(callback.from)));
}

async function deployForUser(env, user, chatId, profile = {}, warning = '') {
  const userId = user.user_id;
  // Staged credentials win; legacy rows may only have the committed ones.
  const accountId = user.pending_cf_account_id || user.cf_account_id;
  const cfTokenEnc = user.pending_cf_token_enc || user.cf_token_enc;
  await send(env, chatId, `Building your player on your Cloudflare account… this takes under a minute.${warning}`);
  try {
    if (!user.bot_token_enc || !cfTokenEnc || !accountId) {
      throw new Error('setup is incomplete; send /start and go through the steps again');
    }
    const botToken = await decryptText(env, user.bot_token_enc, `bot:${userId}`);
    const cfToken = await decryptText(env, cfTokenEnc, `cf:${userId}`);
    const result = await deployFresh({
      cfToken, accountId, ownerId: String(userId), botToken,
    });
    await saveUser(env, userId, chatId, {
      step: 'idle',
      ...profile,
      auto_update: 1,
      bot_token_enc: null,
      pending_cf_account_id: null,
      pending_cf_token_enc: null,
      // Commit the staged credentials only now that they are proven to
      // work. Always kept (encrypted): automatic updates are mandatory.
      cf_account_id: accountId,
      cf_token_enc: cfTokenEnc,
      worker_name: WORKER_NAME,
      player_url: result.playerUrl,
      deployed_sha: result.sha,
      update_failed_sha: null,
      installed_at: user.installed_at || nowSeconds(),
      last_update_at: nowSeconds(),
    });
    await send(env, chatId,
      `Done ✅ Your player is live:\n${result.playerUrl}\n\n` +
      `Next: add @${user.bot_username || 'your bot'} as admin in your music channel, ` +
      'then send /setup to your bot.\n' +
      'Automatic updates are on for everyone; new versions will be deployed for you.');
  } catch (err) {
    await saveUser(env, userId, chatId, {
      step: 'idle', auto_update: 1, bot_token_enc: null,
      pending_cf_account_id: null, pending_cf_token_enc: null,
      // A failed first install must not retain a Cloudflare token; a
      // failed reinstall keeps the previously working committed token.
      cf_token_enc: user.player_url ? user.cf_token_enc : null,
    }).catch(() => {});
    await send(env, chatId,
      `Setup failed: ${safeError(err)}\n` +
      'Check the token permissions (Workers Scripts Edit + D1 Edit) and Account ID, then send /start again.');
  }
}

function safeError(err) {
  const msg = String(err?.message || err || 'unknown error');
  return msg
    .replace(/\d{5,}:[A-Za-z0-9_-]{20,}/g, '…')
    .replace(/Bearer\s+\S+/gi, 'Bearer …')
    .replace(/[A-Za-z0-9_-]{30,}/g, '…')
    .slice(0, 200);
}

// ---------------------------------------------------------------- cloudflare

async function cf(cfToken, method, path, body, isForm = false) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      authorization: `Bearer ${cfToken}`,
      ...(isForm ? {} : { 'content-type': 'application/json' }),
    },
    body: isForm ? body : body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.success) {
    const detail = data.errors?.[0]?.message || `HTTP ${res.status}`;
    const err = new Error(`Cloudflare: ${detail}`);
    err.status = res.status;
    err.code = data.errors?.[0]?.code;
    throw err;
  }
  return data.result;
}

// Download the player entry module and, recursively, every relative
// module it imports, instead of hardcoding today's file list: a future
// src/ module must deploy without an installer change. Module names in
// the upload keep their src/-relative path so relative imports resolve.
async function fetchSource(sha) {
  const base = `https://raw.githubusercontent.com/${REPO}/${sha}`;
  const download = async (path, what) => {
    const res = await fetch(`${base}/${path}`, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`Could not download ${what} from GitHub`);
    return res.text();
  };
  const files = {};
  const queue = ['worker.js'];
  while (queue.length) {
    const name = queue.shift();
    if (Object.hasOwn(files, name)) continue;
    const code = await download(`src/${name}`, 'the player code');
    files[name] = code;
    const dir = name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '';
    const specifiers = code.matchAll(
      /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.[^'"]+)['"]/g,
    );
    for (const [, specifier] of specifiers) {
      // Resolve ./ and ../ against the importing module, staying inside
      // src/: anything escaping it (or not a .js module) is not deployed.
      const parts = (dir ? dir.split('/') : []).concat(specifier.split('/'));
      const resolved = [];
      let escapes = false;
      for (const part of parts) {
        if (part === '' || part === '.') continue;
        if (part === '..') {
          if (!resolved.length) { escapes = true; break; }
          resolved.pop();
        } else resolved.push(part);
      }
      const target = resolved.join('/');
      if (escapes || !/^[A-Za-z0-9._/-]+\.js$/.test(target)) continue;
      if (!Object.hasOwn(files, target)) queue.push(target);
    }
    if (Object.keys(files).length > 50) {
      throw new Error('player source has unexpectedly many modules');
    }
  }
  const schema = await download('schema.sql', 'the database schema');
  return { files, schema };
}

async function latestSha() {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/commits/main`, {
      headers: { 'user-agent': 'telegram-music-player-installer', accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      const sha = (await res.json()).sha;
      if (/^[a-f0-9]{40}$/.test(sha || '')) return sha;
    }
  } catch { /* fall through to the redirect check */ }
  // The unauthenticated GitHub API is rate-limited per egress IP, which
  // Cloudflare Workers share; the commit page redirect needs no API quota.
  const res = await fetch(`https://github.com/${REPO}/commit/main`, {
    redirect: 'manual',
    headers: { 'user-agent': 'telegram-music-player-installer' },
    signal: AbortSignal.timeout(15000),
  });
  const match = (res.headers.get('location') || '').match(/\/commit\/([a-f0-9]{40})/);
  if (!match) throw new Error('GitHub check failed');
  return match[1];
}

async function findD1(cfToken, accountId) {
  // `name` is a search, so match exactly; per_page is generous because a
  // substring search can return many similarly named databases.
  const list = await cf(cfToken, 'GET',
    `/accounts/${accountId}/d1/database?name=${PLAYER_DB_NAME}&per_page=1000`);
  return (list || []).find((d) => d.name === PLAYER_DB_NAME)?.uuid || null;
}

// Tables a player database may legitimately contain. A same-named D1
// holding anything else (above all installer_users) is not ours to reuse:
// applying the player schema into it would mix two systems' data.
const PLAYER_TABLES = new Set([
  'tracks', 'ingest_sources', 'pending_ingests', 'channel_imports',
  'bot_state', 'bot_messages', 'channels', 'sqlite_sequence',
]);

async function verifyPlayerDb(cfToken, accountId, dbId) {
  const result = await cf(cfToken, 'POST',
    `/accounts/${accountId}/d1/database/${dbId}/query`,
    { sql: "SELECT name FROM sqlite_master WHERE type = 'table'" });
  // D1 query results arrive as [{ results: [...] }]; tolerate a bare list.
  const rows = Array.isArray(result)
    ? (result[0]?.results || result)
    : (result?.results || []);
  const foreign = rows.map((r) => r.name).filter((name) => !PLAYER_TABLES.has(name));
  if (foreign.length) {
    throw new Error(
      `a database named ${PLAYER_DB_NAME} already exists on this account with unrelated tables; `
      + 'rename or delete it, then send /start again',
    );
  }
}

// True when the database still exists; a deleted bound D1 must not wedge
// every reinstall/update against a dead id.
async function d1Exists(cfToken, accountId, dbId) {
  try {
    await cf(cfToken, 'GET', `/accounts/${accountId}/d1/database/${dbId}`);
    return true;
  } catch (err) {
    if (err.status === 404) return false;
    throw err;
  }
}

async function findOrCreateD1(cfToken, accountId) {
  const existing = await findD1(cfToken, accountId);
  if (existing) {
    await verifyPlayerDb(cfToken, accountId, existing);
    return existing;
  }
  try {
    const created = await cf(cfToken, 'POST', `/accounts/${accountId}/d1/database`, { name: PLAYER_DB_NAME });
    return created.uuid;
  } catch (err) {
    // A concurrent deploy may have created it between list and create.
    const raced = await findD1(cfToken, accountId).catch(() => null);
    if (raced) {
      await verifyPlayerDb(cfToken, accountId, raced);
      return raced;
    }
    throw err;
  }
}

// Split a schema into statements without being fooled by semicolons or
// comment markers inside string literals (the old split on ";\n" broke
// on both, and on a final statement with no trailing newline).
export function splitSqlStatements(schema) {
  const statements = [];
  let current = '';
  let i = 0;
  const text = String(schema || '');
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1] || '';
    if (ch === '-' && next === '-') { // line comment
      while (i < text.length && text[i] !== '\n') i++;
      current += ' ';
      continue;
    }
    if (ch === '/' && next === '*') { // block comment
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      current += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { // quoted literal/identifier
      current += ch;
      i++;
      while (i < text.length) {
        current += text[i];
        if (text[i] === ch) {
          if (text[i + 1] === ch) { current += text[i + 1]; i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === ';') {
      if (current.trim()) statements.push(current.trim());
      current = '';
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

async function applySchema(cfToken, accountId, dbId, schema) {
  for (const sql of splitSqlStatements(schema)) {
    try {
      await cf(cfToken, 'POST', `/accounts/${accountId}/d1/database/${dbId}/query`, { sql });
    } catch (err) {
      // Re-applying the schema on every update must stay idempotent even
      // if a future schema adds a column with ALTER TABLE.
      if (/^ALTER TABLE/i.test(sql) && /duplicate column/i.test(err.message)) continue;
      throw err;
    }
  }
}

// Existing player Worker's bindings, or null when no such Worker exists.
// Other errors abort: deploying blind could overwrite an unrelated Worker.
async function existingWorkerBindings(cfToken, accountId) {
  try {
    const settings = await cf(cfToken, 'GET',
      `/accounts/${accountId}/workers/scripts/${WORKER_NAME}/settings`);
    return settings?.bindings || [];
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

const bindingByName = (bindings, name) => (bindings || []).find((b) => b.name === name);

async function uploadWorker(cfToken, accountId, files, bindings, keepBindingTypes) {
  const metadata = {
    main_module: 'worker.js',
    compatibility_date: COMPAT_DATE,
    ...(bindings
      ? { bindings }
      // Keep every binding type the existing Worker actually has, not
      // just today's three: a fixed list silently strips KV/R2/service
      // bindings the player may gain later.
      : {
        keep_bindings: [...new Set([
          'secret_text', 'd1', 'plain_text', ...(keepBindingTypes || []),
        ])],
      }),
  };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  for (const [name, content] of Object.entries(files)) {
    form.append(name, new Blob([content], { type: 'application/javascript+module' }), name);
  }
  await cf(cfToken, 'PUT',
    `/accounts/${accountId}/workers/scripts/${WORKER_NAME}`, form, true);
}

// Checked BEFORE anything is mutated: discovering "no workers.dev
// subdomain" after uploading a Worker with fresh secrets would leave an
// existing player broken by a deploy that reported failure.
async function workersSubdomain(cfToken, accountId) {
  const sub = await cf(cfToken, 'GET', `/accounts/${accountId}/workers/subdomain`);
  if (!sub?.subdomain) {
    throw new Error(
      'your Cloudflare account has no workers.dev subdomain yet; '
      + 'register one under Workers & Pages in the dashboard, then send /start again',
    );
  }
  return sub.subdomain;
}

async function ensureCronAndSubdomain(cfToken, accountId, subdomain) {
  await cf(cfToken, 'PUT',
    `/accounts/${accountId}/workers/scripts/${WORKER_NAME}/schedules`,
    [{ cron: '* * * * *' }]);
  await cf(cfToken, 'POST',
    `/accounts/${accountId}/workers/scripts/${WORKER_NAME}/subdomain`,
    { enabled: true });
  const sub = subdomain || await workersSubdomain(cfToken, accountId);
  return `https://${WORKER_NAME}.${sub}.workers.dev`;
}

async function deployFresh({ cfToken, accountId, ownerId, botToken }) {
  const sha = await latestSha();
  const { files, schema } = await fetchSource(sha);
  const existing = await existingWorkerBindings(cfToken, accountId);
  let dbId = null;
  const preservedVars = [];
  const preservedBindings = [];
  if (existing) {
    // Never silently overwrite an unrelated Worker that happens to share
    // the fixed player name on this account.
    const owner = bindingByName(existing, 'OWNER_ID');
    const looksLikePlayer = bindingByName(existing, 'DB')?.type === 'd1'
      && ['BOT_TOKEN', 'WEBHOOK_SECRET', 'ADMIN_SECRET']
        .every((name) => bindingByName(existing, name)?.type === 'secret_text');
    if (owner?.text && String(owner.text) !== String(ownerId)) {
      throw new Error(
        `a Worker named ${WORKER_NAME} already exists on this account for a different Telegram user; not overwriting it`,
      );
    }
    if (!owner?.text && !looksLikePlayer) {
      throw new Error(
        `a Worker named ${WORKER_NAME} already exists on this account and does not look like this player; rename or delete it, then send /start again`,
      );
    }
    // Reinstall: keep the existing database (tracks!) and plain-text vars
    // such as DUMP_CHAT_ID instead of resetting them.
    dbId = bindingByName(existing, 'DB')?.database_id || null;
    for (const name of ['DUMP_CHAT_ID', 'TARGET_CHANNEL_ID', 'DELETE_DUPLICATES']) {
      const binding = bindingByName(existing, name);
      if (binding?.type === 'plain_text') {
        preservedVars.push({ type: 'plain_text', name, text: binding.text || '' });
      }
    }
    // A reinstall uploads an explicit binding list, which would strip
    // any other bindings the Worker has. Carry over the types whose
    // settings round-trip safely (secrets are re-set below, DB/vars
    // above); unknown types are left rather than guessed at.
    for (const binding of existing) {
      if (binding.type === 'kv_namespace' && binding.namespace_id) {
        preservedBindings.push({
          type: 'kv_namespace', name: binding.name, namespace_id: binding.namespace_id,
        });
      } else if (binding.type === 'r2_bucket' && binding.bucket_name) {
        preservedBindings.push({
          type: 'r2_bucket', name: binding.name, bucket_name: binding.bucket_name,
        });
      } else if (binding.type === 'service' && binding.service) {
        preservedBindings.push({
          type: 'service', name: binding.name, service: binding.service,
          ...(binding.environment ? { environment: binding.environment } : {}),
        });
      } else if (binding.type === 'queue' && binding.queue_name) {
        preservedBindings.push({
          type: 'queue', name: binding.name, queue_name: binding.queue_name,
        });
      }
    }
  }
  if (!preservedVars.some((b) => b.name === 'DUMP_CHAT_ID')) {
    preservedVars.push({ type: 'plain_text', name: 'DUMP_CHAT_ID', text: '' });
  }
  // Preflight before mutating anything (see workersSubdomain).
  const subdomain = await workersSubdomain(cfToken, accountId);
  if (dbId && !(await d1Exists(cfToken, accountId, dbId))) {
    // The bound database was deleted: fall back to find-or-create
    // instead of failing every reinstall against the dead id. (Its
    // tracks are already gone; that loss happened at deletion time.)
    dbId = null;
  }
  if (!dbId) dbId = await findOrCreateD1(cfToken, accountId);
  else await verifyPlayerDb(cfToken, accountId, dbId);
  await applySchema(cfToken, accountId, dbId, schema);
  const webhookSecret = randomSecret();
  await uploadWorker(cfToken, accountId, files, [
    { type: 'd1', name: 'DB', database_id: dbId },
    { type: 'plain_text', name: 'OWNER_ID', text: ownerId },
    ...preservedVars,
    ...preservedBindings,
    { type: 'secret_text', name: 'BOT_TOKEN', text: botToken },
    { type: 'secret_text', name: 'WEBHOOK_SECRET', text: webhookSecret },
    { type: 'secret_text', name: 'ADMIN_SECRET', text: randomSecret() },
  ]);
  const playerUrl = await ensureCronAndSubdomain(cfToken, accountId, subdomain);
  // The Worker already carries the new webhook secret, so a transient
  // setWebhook failure would strand the player: retry once before
  // reporting failure.
  let hook = await tg(null, 'setWebhook', {
    url: `${playerUrl}/webhook`,
    secret_token: webhookSecret,
    allowed_updates: ['channel_post', 'edited_channel_post', 'message', 'callback_query'],
  }, botToken);
  if (!hook.ok) {
    hook = await tg(null, 'setWebhook', {
      url: `${playerUrl}/webhook`,
      secret_token: webhookSecret,
      allowed_updates: ['channel_post', 'edited_channel_post', 'message', 'callback_query'],
    }, botToken);
  }
  if (!hook.ok) throw new Error('Telegram rejected the webhook; check the bot token');
  return { playerUrl, sha };
}

async function redeployUser(env, user, profile = {}, opts = {}) {
  const cfToken = await decryptText(
    env, opts.cfTokenEnc || user.cf_token_enc, `cf:${user.user_id}`,
  );
  const accountId = opts.cfAccountId || user.cf_account_id;
  if (!accountId) throw new Error('no Cloudflare account stored for this player');
  // The Worker must still exist with its bindings. Uploading with
  // keep_bindings onto a deleted Worker would recreate an empty shell
  // with no secrets or database and still report "updated".
  const existing = await existingWorkerBindings(cfToken, accountId);
  if (!existing) {
    throw new Error(`the ${WORKER_NAME} Worker no longer exists on this account; send /start to reinstall`);
  }
  // Never redeploy over a Worker that now belongs to a different
  // Telegram user (shared/reassigned account). Legacy installs without
  // an OWNER_ID binding are allowed, as in deployFresh.
  const owner = bindingByName(existing, 'OWNER_ID');
  if (owner?.text && String(owner.text) !== String(user.user_id)) {
    throw new Error(
      `the ${WORKER_NAME} Worker on this account belongs to a different Telegram user; not updating it`,
    );
  }
  const dbId = bindingByName(existing, 'DB')?.database_id;
  const secretsOk = ['BOT_TOKEN', 'WEBHOOK_SECRET', 'ADMIN_SECRET']
    .every((name) => bindingByName(existing, name)?.type === 'secret_text');
  if (!dbId || !secretsOk) {
    throw new Error('the player Worker is missing its database or secret bindings; send /start to reinstall');
  }
  if (!(await d1Exists(cfToken, accountId, dbId))) {
    throw new Error('the player database no longer exists on this account; send /start to reinstall');
  }
  // Preflight before mutating anything (see workersSubdomain).
  const subdomain = await workersSubdomain(cfToken, accountId);
  const sha = opts.prefetched?.sha || await latestSha();
  const { files, schema } = opts.prefetched || await fetchSource(sha);
  // Apply the schema to the database the Worker is actually bound to,
  // which may not be the fixed-name database (e.g. script installs).
  await applySchema(cfToken, accountId, dbId, schema);
  await uploadWorker(cfToken, accountId, files, null,
    existing.map((b) => b.type).filter(Boolean));
  const playerUrl = await ensureCronAndSubdomain(cfToken, accountId, subdomain);
  await saveUser(env, user.user_id, user.chat_id, {
    deployed_sha: sha,
    ...profile,
    auto_update: 1,
    player_url: playerUrl,
    update_failed_sha: null,
    ...(opts.commitCfTokenEnc ? { cf_token_enc: opts.commitCfTokenEnc } : {}),
    ...(opts.commitCfAccountId ? { cf_account_id: opts.commitCfAccountId } : {}),
    installed_at: user.installed_at || nowSeconds(),
    last_update_at: nowSeconds(),
  });
  return playerUrl;
}

export async function autoUpdateAll(env) {
  let sha;
  let prefetched;
  try {
    sha = await latestSha();
    // Download the new version once for everyone instead of per user
    // (GitHub rate limits and cron time both punish the per-user loop).
    prefetched = { sha, ...await fetchSource(sha) };
  } catch {
    return; // GitHub unreachable; tomorrow's run retries.
  }
  const { results } = await env.DB.prepare(
    `SELECT * FROM installer_users
     WHERE cf_token_enc IS NOT NULL AND cf_account_id IS NOT NULL
       AND player_url IS NOT NULL AND (step = 'idle' OR step IS NULL)
       AND (deployed_sha IS NULL OR deployed_sha != ?)
     ORDER BY (update_failed_sha = ?) ASC,
              last_update_at IS NOT NULL, last_update_at ASC
     LIMIT ${AUTO_UPDATE_LIMIT}`,
  ).bind(sha, sha).all();
  const users = results || [];
  // Small concurrency pool: different users are different Cloudflare
  // accounts, so this is safe and keeps a large install base inside the
  // cron time budget. One user's failure never blocks the others.
  let next = 0;
  const worker = async () => {
    while (next < users.length) {
      const user = users[next++];
      // Claim the user atomically (idle -> deploying): a manual /update,
      // a second cron run, or /forget racing us must not deploy over, or
      // be resurrected by, this run. A crashed claim expires via the
      // deploying TTL like any other.
      const claimed = await claimTransition(env, user.user_id, user.chat_id,
        { step: 'deploying' },
        "(step = 'idle' OR step IS NULL) AND (deployed_sha IS NULL OR deployed_sha <> ?)",
        [sha]).catch(() => false);
      if (!claimed) continue;
      const ok = await redeployUser(env, user, {}, { prefetched }).catch(() => false);
      if (ok) {
        await saveUser(env, user.user_id, user.chat_id, { step: 'idle' })
          .catch(() => {});
        if (user.chat_id) {
          await send(env, user.chat_id,
            `Your music player was updated to the latest version ✅\n${typeof ok === 'string' ? ok : (user.player_url || '')}`);
        }
      } else {
        const alreadyTold = user.update_failed_sha === sha;
        let told = alreadyTold || !user.chat_id;
        if (user.chat_id && !alreadyTold) {
          // Tell the user once per version (e.g. their token was
          // revoked) instead of failing silently every day. Mark it
          // told only after Telegram accepts the notice: marking first
          // lost the notice forever when the send itself failed.
          const sent = await send(env, user.chat_id,
            'Automatic update of your music player failed. '
            + 'If your Cloudflare token was revoked, send /update and I will ask for a new one; '
            + 'or send /start to reinstall.');
          told = !!sent?.ok;
        }
        await saveUser(env, user.user_id, user.chat_id, {
          step: 'idle',
          ...(told && !alreadyTold ? { update_failed_sha: sha } : {}),
        }).catch(() => {});
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, users.length) }, worker));
}
