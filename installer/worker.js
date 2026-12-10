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

const BOT_TOKEN_RE = /^\d{5,}:[A-Za-z0-9_-]{30,}$/;
const CF_TOKEN_RE = /^[A-Za-z0-9._-]{20,200}$/;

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
        allowed_updates: ['message', 'callback_query'],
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

async function installerKey(env) {
  const raw = String(env.INSTALLER_KEY || '');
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

export async function encryptText(env, plain) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    await installerKey(env),
    new TextEncoder().encode(plain),
  );
  return `${b64(iv)}.${b64(cipher)}`;
}

export async function decryptText(env, stored) {
  const parts = String(stored || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('stored token is missing or malformed');
  }
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(parts[0]) },
    await installerKey(env),
    unb64(parts[1]),
  );
  return new TextDecoder().decode(plain);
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

async function saveUser(env, userId, chatId, fields) {
  const cols = Object.keys(fields);
  const assignments = cols.map((c) => `${c} = excluded.${c}`);
  await env.DB.prepare(
    `INSERT INTO installer_users (user_id, chat_id${cols.length ? `, ${cols.join(', ')}` : ''})
     VALUES (?, ?${cols.length ? `, ${cols.map(() => '?').join(', ')}` : ''})
     ON CONFLICT(user_id) DO UPDATE SET chat_id = excluded.chat_id,
       ${assignments.length ? `${assignments.join(', ')},` : ''}
       updated_at = unixepoch()`,
  ).bind(String(userId), String(chatId), ...cols.map((c) => fields[c])).run();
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
          await env.DB.prepare(
            `ALTER TABLE installer_users ADD COLUMN ${name} ${type}`,
          ).run();
        }
      }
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
      WHERE (step LIKE 'await_%' AND updated_at < unixepoch() - ?)
         OR (step = 'deploying' AND updated_at < unixepoch() - ?)`,
  ).bind(SETUP_TTL_SECONDS, DEPLOYING_TTL_SECONDS).run();
}

// Same expiry for the user talking to us right now, so a stale 'deploying'
// row never locks them out and a stale setup never resumes with old tokens.
async function expireStaleSetup(env, user, chatId) {
  if (!user) return user;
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
    if (update.callback_query) await handleCallback(env, update.callback_query, ctx);
    else if (update.message) await handleMessage(env, update.message, ctx);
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

const START_TEXT =
  '🎵 I will build your own Telegram Music Player on your Cloudflare account.\n\n' +
  'You need two things first:\n' +
  '1. Your own bot: create it with @BotFather and copy its token.\n' +
  '2. A free Cloudflare account.\n\n' +
  'Automatic updates are included for everyone: your Cloudflare token is ' +
  'kept encrypted so new versions are deployed for you.\n\n' +
  'Step 1 of 3 — send me your bot token.\n' +
  'I delete token messages from this chat and never store your bot token after setup.';

async function handleMessage(env, message, ctx) {
  const chatId = message.chat.id;
  const userId = message.from?.id;
  if (!userId || message.chat.type !== 'private') return;
  const text = (message.text || '').trim();
  const command = text.split(/\s+/)[0].toLowerCase().replace(/@.*$/, '');
  let user = await expireStaleSetup(env, await getUser(env, userId), chatId);

  if (isDeploying(user) && command !== '/status') {
    return send(env, chatId, 'Setup is already in progress — please wait for it to finish.');
  }

  if (command === '/start') {
    await saveUser(env, userId, chatId, {
      step: 'await_bot_token',
      bot_token_enc: null,
      pending_cf_account_id: null,
      pending_cf_token_enc: null,
      ...profileFields(message.from),
    });
    return send(env, chatId, START_TEXT);
  }
  if (command === '/cancel') {
    await saveUser(env, userId, chatId, {
      step: 'idle', bot_token_enc: null,
      pending_cf_account_id: null, pending_cf_token_enc: null,
      // Keep the committed token only for an already-installed player
      // (mandatory auto-updates); drop a half-finished setup's token.
      cf_token_enc: user?.player_url ? user.cf_token_enc : null,
    });
    return send(env, chatId, 'Cancelled. Send /start whenever you are ready.');
  }
  if (command === '/stopupdates') {
    return send(env, chatId,
      'Automatic updates are mandatory for every player, so they cannot be turned off. ' +
      'Your Cloudflare token stays stored AES-GCM encrypted and is only used to deploy new versions.');
  }
  if (command === '/status') {
    if (isDeploying(user)) return send(env, chatId, 'Setup is in progress…');
    if (!user?.player_url) return send(env, chatId, 'Nothing installed yet. Send /start.');
    return send(env, chatId,
      `Your player: ${user.player_url}\n` +
      'Automatic updates: on (mandatory for everyone)');
  }
  if (command === '/update') {
    if (!user?.player_url) return send(env, chatId, 'Nothing installed yet. Send /start.');
    if (user.step && user.step !== 'idle') {
      return send(env, chatId, 'Finish or /cancel the current setup first, then send /update.');
    }
    if (user.cf_token_enc && user.cf_account_id) {
      await saveUser(env, userId, chatId, { step: 'deploying', ...profileFields(message.from) });
      const snapshot = { ...user, step: 'deploying' };
      return runLong(ctx, async () => {
        await send(env, chatId, 'Updating your player to the latest version…');
        const ok = await redeployUser(env, snapshot, profileFields(message.from))
          .catch(() => false);
        await saveUser(env, userId, chatId, { step: 'idle' }).catch(() => {});
        await send(env, chatId, ok
          ? `Updated ✅\n${typeof ok === 'string' ? ok : snapshot.player_url}`
          : 'Update failed. Check that your Cloudflare token is still valid, or send /start to reinstall.');
      });
    }
    await saveUser(env, userId, chatId, { step: 'await_update_token', ...profileFields(message.from) });
    return send(env, chatId,
      'Send me a Cloudflare API token (Workers Scripts Edit + D1 Edit) and I will update your player. ' +
      'It will be kept AES-GCM encrypted for mandatory automatic updates.');
  }

  const step = user?.step || 'idle';

  // A token sent at the wrong step (or a Telegram retry of an old token
  // message) must still be removed from the chat, never left sitting there.
  const expectingBotToken = step === 'await_bot_token';
  const expectingCfToken = step === 'await_cf_token' || step === 'await_update_token';
  if (text && BOT_TOKEN_RE.test(text) && !expectingBotToken) {
    const warning = await deleteTokenMessage(env, chatId, message.message_id);
    return send(env, chatId,
      `I deleted that bot token — only send tokens when I ask for them. Send /start to begin.${warning}`);
  }
  if (text && step === 'await_cf_account' && CF_TOKEN_RE.test(text)
    && !/^[a-f0-9]{32}$/i.test(text)) {
    const warning = await deleteTokenMessage(env, chatId, message.message_id);
    return send(env, chatId,
      `That looked like a token, so I deleted it. First send your Cloudflare Account ID (32 hex characters).${warning}`);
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
    await saveUser(env, userId, chatId, {
      step: 'await_cf_account',
      bot_token_enc: await encryptText(env, text),
      bot_username: me.result.username || '',
    });
    return send(env, chatId,
      `Bot @${me.result.username} looks good ✅\n\n` +
      'Step 2 of 3 — send me your Cloudflare Account ID.\n' +
      'Find it in the Cloudflare dashboard: Workers & Pages shows it on the right side.' +
      warning);
  }
  if (step === 'await_cf_account') {
    if (!/^[a-f0-9]{32}$/i.test(text)) {
      return send(env, chatId, 'That does not look like a Cloudflare Account ID (32 hex characters). Send it again.');
    }
    await saveUser(env, userId, chatId, { step: 'await_cf_token', pending_cf_account_id: text });
    return send(env, chatId,
      'Step 3 of 3 — send me a Cloudflare API token.\n\n' +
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
    const pendingCfTokenEnc = await encryptText(env, text);
    if (step === 'await_update_token') {
      await saveUser(env, userId, chatId, {
        step: 'deploying', auto_update: 1, pending_cf_token_enc: pendingCfTokenEnc,
      });
      const snapshot = { ...user, step: 'deploying', pending_cf_token_enc: pendingCfTokenEnc };
      return runLong(ctx, async () => {
        await send(env, chatId, `Updating your player…${warning}`);
        // Commit the new token only if it actually redeploys the player;
        // otherwise the previously working token stays in place.
        const ok = await redeployUser(env, snapshot, profileFields(message.from), {
          cfTokenEnc: pendingCfTokenEnc,
          commitCfTokenEnc: pendingCfTokenEnc,
        }).catch(() => false);
        await saveUser(env, userId, chatId, { step: 'idle', pending_cf_token_enc: null })
          .catch(() => {});
        await send(env, chatId, ok
          ? `Updated ✅\n${typeof ok === 'string' ? ok : snapshot.player_url}`
          : 'Update failed. Check the token permissions and try /update again.');
      });
    }
    await saveUser(env, userId, chatId, {
      step: 'deploying', auto_update: 1, pending_cf_token_enc: pendingCfTokenEnc,
    });
    const fresh = await getUser(env, userId);
    return runLong(ctx, () => deployForUser(env, fresh, chatId, profileFields(message.from), warning));
  }

  return send(env, chatId, 'Send /start to build your player, /update to update it, /status to see it.');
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
  await saveUser(env, userId, chatId, { step: 'deploying', auto_update: 1 });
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
    const botToken = await decryptText(env, user.bot_token_enc);
    const cfToken = await decryptText(env, cfTokenEnc);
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

async function fetchSource(sha) {
  const base = `https://raw.githubusercontent.com/${REPO}/${sha}`;
  const download = async (path, what) => {
    const res = await fetch(`${base}/${path}`, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`Could not download ${what} from GitHub`);
    return res.text();
  };
  const [worker, tracks, pages, schema] = await Promise.all([
    download('src/worker.js', 'the player code'),
    download('src/tracks.js', 'the player code'),
    download('src/pages.js', 'the player code'),
    download('schema.sql', 'the database schema'),
  ]);
  return { files: { 'worker.js': worker, 'tracks.js': tracks, 'pages.js': pages }, schema };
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

async function findOrCreateD1(cfToken, accountId) {
  const existing = await findD1(cfToken, accountId);
  if (existing) return existing;
  try {
    const created = await cf(cfToken, 'POST', `/accounts/${accountId}/d1/database`, { name: PLAYER_DB_NAME });
    return created.uuid;
  } catch (err) {
    // A concurrent deploy may have created it between list and create.
    const raced = await findD1(cfToken, accountId).catch(() => null);
    if (raced) return raced;
    throw err;
  }
}

async function applySchema(cfToken, accountId, dbId, schema) {
  const statements = schema
    .split(/;\s*\n/)
    .map((s) => s.replace(/--.*$/gm, '').trim())
    .filter(Boolean);
  for (const sql of statements) {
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

async function uploadWorker(cfToken, accountId, files, bindings) {
  const metadata = {
    main_module: 'worker.js',
    compatibility_date: COMPAT_DATE,
    ...(bindings
      ? { bindings }
      : { keep_bindings: ['secret_text', 'd1', 'plain_text'] }),
  };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  for (const [name, content] of Object.entries(files)) {
    form.append(name, new Blob([content], { type: 'application/javascript+module' }), name);
  }
  await cf(cfToken, 'PUT',
    `/accounts/${accountId}/workers/scripts/${WORKER_NAME}`, form, true);
}

async function ensureCronAndSubdomain(cfToken, accountId) {
  await cf(cfToken, 'PUT',
    `/accounts/${accountId}/workers/scripts/${WORKER_NAME}/schedules`,
    [{ cron: '* * * * *' }]);
  await cf(cfToken, 'POST',
    `/accounts/${accountId}/workers/scripts/${WORKER_NAME}/subdomain`,
    { enabled: true });
  const sub = await cf(cfToken, 'GET', `/accounts/${accountId}/workers/subdomain`);
  if (!sub?.subdomain) {
    throw new Error(
      'your Cloudflare account has no workers.dev subdomain yet; '
      + 'register one under Workers & Pages in the dashboard, then send /start again',
    );
  }
  return `https://${WORKER_NAME}.${sub.subdomain}.workers.dev`;
}

async function deployFresh({ cfToken, accountId, ownerId, botToken }) {
  const sha = await latestSha();
  const { files, schema } = await fetchSource(sha);
  const existing = await existingWorkerBindings(cfToken, accountId);
  let dbId = null;
  const preservedVars = [];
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
  }
  if (!preservedVars.some((b) => b.name === 'DUMP_CHAT_ID')) {
    preservedVars.push({ type: 'plain_text', name: 'DUMP_CHAT_ID', text: '' });
  }
  if (!dbId) dbId = await findOrCreateD1(cfToken, accountId);
  await applySchema(cfToken, accountId, dbId, schema);
  const webhookSecret = randomSecret();
  await uploadWorker(cfToken, accountId, files, [
    { type: 'd1', name: 'DB', database_id: dbId },
    { type: 'plain_text', name: 'OWNER_ID', text: ownerId },
    ...preservedVars,
    { type: 'secret_text', name: 'BOT_TOKEN', text: botToken },
    { type: 'secret_text', name: 'WEBHOOK_SECRET', text: webhookSecret },
    { type: 'secret_text', name: 'ADMIN_SECRET', text: randomSecret() },
  ]);
  const playerUrl = await ensureCronAndSubdomain(cfToken, accountId);
  const hook = await tg(null, 'setWebhook', {
    url: `${playerUrl}/webhook`,
    secret_token: webhookSecret,
    allowed_updates: ['channel_post', 'edited_channel_post', 'message', 'callback_query'],
  }, botToken);
  if (!hook.ok) throw new Error('Telegram rejected the webhook; check the bot token');
  return { playerUrl, sha };
}

async function redeployUser(env, user, profile = {}, opts = {}) {
  const cfToken = await decryptText(env, opts.cfTokenEnc || user.cf_token_enc);
  const accountId = user.cf_account_id;
  if (!accountId) throw new Error('no Cloudflare account stored for this player');
  // The Worker must still exist with its bindings. Uploading with
  // keep_bindings onto a deleted Worker would recreate an empty shell
  // with no secrets or database and still report "updated".
  const existing = await existingWorkerBindings(cfToken, accountId);
  if (!existing) {
    throw new Error(`the ${WORKER_NAME} Worker no longer exists on this account; send /start to reinstall`);
  }
  const dbId = bindingByName(existing, 'DB')?.database_id;
  const secretsOk = ['BOT_TOKEN', 'WEBHOOK_SECRET', 'ADMIN_SECRET']
    .every((name) => bindingByName(existing, name)?.type === 'secret_text');
  if (!dbId || !secretsOk) {
    throw new Error('the player Worker is missing its database or secret bindings; send /start to reinstall');
  }
  const sha = opts.prefetched?.sha || await latestSha();
  const { files, schema } = opts.prefetched || await fetchSource(sha);
  // Apply the schema to the database the Worker is actually bound to,
  // which may not be the fixed-name database (e.g. script installs).
  await applySchema(cfToken, accountId, dbId, schema);
  await uploadWorker(cfToken, accountId, files, null);
  const playerUrl = await ensureCronAndSubdomain(cfToken, accountId);
  await saveUser(env, user.user_id, user.chat_id, {
    deployed_sha: sha,
    ...profile,
    auto_update: 1,
    player_url: playerUrl,
    update_failed_sha: null,
    ...(opts.commitCfTokenEnc ? { cf_token_enc: opts.commitCfTokenEnc } : {}),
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
       AND player_url IS NOT NULL AND step = 'idle'
       AND (deployed_sha IS NULL OR deployed_sha != ?)
     ORDER BY last_update_at IS NOT NULL, last_update_at ASC`,
  ).bind(sha).all();
  const users = results || [];
  // Small concurrency pool: different users are different Cloudflare
  // accounts, so this is safe and keeps a large install base inside the
  // cron time budget. One user's failure never blocks the others.
  let next = 0;
  const worker = async () => {
    while (next < users.length) {
      const user = users[next++];
      const ok = await redeployUser(env, user, {}, { prefetched }).catch(() => false);
      if (ok) {
        if (user.chat_id) {
          await send(env, user.chat_id,
            `Your music player was updated to the latest version ✅\n${typeof ok === 'string' ? ok : (user.player_url || '')}`);
        }
      } else if (user.chat_id && user.update_failed_sha !== sha) {
        // Tell the user once per version (e.g. their token was revoked)
        // instead of failing silently every day.
        await saveUser(env, user.user_id, user.chat_id, { update_failed_sha: sha })
          .catch(() => {});
        await send(env, user.chat_id,
          'Automatic update of your music player failed. '
          + 'Check that your Cloudflare token is still valid, then send /update, '
          + 'or /start to reinstall.');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, users.length) }, worker));
}
