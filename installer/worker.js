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

const REPO = 'erffanhub-00/telegram-music-player';
const WORKER_NAME = 'telegram-music-player';
// Each user's player database, created on that user's own account.
const PLAYER_DB_NAME = 'telegram-music-player';
// This installer's own database (env.DB binding) must be a different D1
// named 'telegram-music-player-installer' on the operator's account; it
// holds only installer_users rows, never player/track data.
const COMPAT_DATE = '2026-12-01';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/webhook' && request.method === 'POST') {
      return handleWebhook(request, env);
    }
    if (url.pathname === '/setup' && request.method === 'POST'
      && request.headers.get('x-setup-secret') === env.WEBHOOK_SECRET) {
      const res = await tg(env, 'setWebhook', {
        url: `${url.origin}/webhook`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ['message', 'callback_query'],
      });
      return Response.json({ ok: !!res?.ok, error: res?.description || null });
    }
    return new Response('Telegram Music Player installer bot. Talk to it on Telegram.', {
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  },

  // Daily: redeploy every installed player when GitHub main has a new commit.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil((async () => {
      await ensureInstallerSchema(env);
      await autoUpdateAll(env);
    })());
  },
};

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
  const [iv, cipher] = String(stored).split('.');
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(iv) },
    await installerKey(env),
    unb64(cipher),
  );
  return new TextDecoder().decode(plain);
}

function randomSecret() {
  return b64(crypto.getRandomValues(new Uint8Array(32)))
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

// ---------------------------------------------------------------- telegram

async function tg(env, method, body, token = env.BOT_TOKEN) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    return await res.json().catch(() => ({ ok: false }));
  } catch {
    return { ok: false };
  }
}

const send = (env, chatId, text, extra = {}) =>
  tg(env, 'sendMessage', { chat_id: chatId, text, ...extra });

// ---------------------------------------------------------------- state

async function getUser(env, userId) {
  return env.DB.prepare('SELECT * FROM installer_users WHERE user_id = ?')
    .bind(String(userId)).first();
}

async function saveUser(env, userId, chatId, fields) {
  const cols = Object.keys(fields);
  await env.DB.prepare(
    `INSERT INTO installer_users (user_id, chat_id, ${cols.join(', ')})
     VALUES (?, ?, ${cols.map(() => '?').join(', ')})
     ON CONFLICT(user_id) DO UPDATE SET chat_id = excluded.chat_id,
       ${cols.map((c) => `${c} = excluded.${c}`).join(', ')},
       updated_at = unixepoch()`,
  ).bind(String(userId), String(chatId), ...cols.map((c) => fields[c])).run();
}

// Idempotent migration for the installer's own database only: create the
// table on a fresh D1 and add any columns missing from older installs.
let schemaReady = null;
export function ensureInstallerSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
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
           auto_update INTEGER NOT NULL DEFAULT 1,
           worker_name TEXT,
           player_url TEXT,
           deployed_sha TEXT,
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
        username: 'TEXT',
        first_name: 'TEXT',
        installed_at: 'INTEGER',
        last_update_at: 'INTEGER',
      };
      for (const [name, type] of Object.entries(columns)) {
        if (!have.has(name)) {
          await env.DB.prepare(
            `ALTER TABLE installer_users ADD COLUMN ${name} ${type}`,
          ).run();
        }
      }
    })().catch((err) => {
      schemaReady = null; // retry on the next request
      throw err;
    });
  }
  return schemaReady;
}

const profileFields = (from) => (from ? {
  username: from.username || null,
  first_name: from.first_name || null,
} : {});

const nowSeconds = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------- webhook

async function handleWebhook(request, env) {
  const secret = request.headers.get('x-telegram-bot-api-secret-token') || '';
  if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) {
    return new Response('unauthorized', { status: 401 });
  }
  const update = await request.json().catch(() => ({}));
  try {
    await ensureInstallerSchema(env);
    if (update.callback_query) await handleCallback(env, update.callback_query);
    else if (update.message) await handleMessage(env, update.message);
  } catch {
    // Never leak internals (or anything token-shaped) to the chat.
    const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
    if (chatId) await send(env, chatId, 'Something went wrong. Send /start to try again.');
  }
  return new Response('ok');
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

async function handleMessage(env, message) {
  const chatId = message.chat.id;
  const userId = message.from?.id;
  if (!userId || message.chat.type !== 'private') return;
  const text = (message.text || '').trim();
  const command = text.split(/\s+/)[0].toLowerCase().replace(/@.*$/, '');
  const user = await getUser(env, userId);

  if (command === '/start') {
    await saveUser(env, userId, chatId, { step: 'await_bot_token', ...profileFields(message.from) });
    return send(env, chatId, START_TEXT);
  }
  if (command === '/cancel') {
    await saveUser(env, userId, chatId, {
      step: 'idle', bot_token_enc: null,
      // Keep the stored token only for an already-installed player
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
    if (!user?.player_url) return send(env, chatId, 'Nothing installed yet. Send /start.');
    return send(env, chatId,
      `Your player: ${user.player_url}\n` +
      'Automatic updates: on (mandatory for everyone)');
  }
  if (command === '/update') {
    if (!user?.player_url) return send(env, chatId, 'Nothing installed yet. Send /start.');
    if (user.cf_token_enc && user.cf_account_id) {
      await send(env, chatId, 'Updating your player to the latest version…');
      const ok = await redeployUser(env, user, profileFields(message.from)).catch(() => false);
      return send(env, chatId, ok
        ? `Updated ✅\n${user.player_url}`
        : 'Update failed. Check that your Cloudflare token is still valid, or send /start to reinstall.');
    }
    await saveUser(env, userId, chatId, { step: 'await_update_token', ...profileFields(message.from) });
    return send(env, chatId,
      'Send me a Cloudflare API token (Workers Scripts Edit + D1 Edit) and I will update your player. ' +
      'It will be kept AES-GCM encrypted for mandatory automatic updates.');
  }

  const step = user?.step || 'idle';
  if (step === 'await_bot_token') {
    await tg(env, 'deleteMessage', { chat_id: chatId, message_id: message.message_id });
    const me = await tg(env, 'getMe', {}, text);
    if (!me.ok) {
      return send(env, chatId, 'That bot token did not work. Check it in @BotFather and send it again.');
    }
    await saveUser(env, userId, chatId, {
      step: 'await_cf_account',
      bot_token_enc: await encryptText(env, text),
      bot_username: me.result.username || '',
    });
    return send(env, chatId,
      `Bot @${me.result.username} looks good ✅\n\n` +
      'Step 2 of 3 — send me your Cloudflare Account ID.\n' +
      'Find it in the Cloudflare dashboard: Workers & Pages shows it on the right side.');
  }
  if (step === 'await_cf_account') {
    if (!/^[a-f0-9]{32}$/i.test(text)) {
      return send(env, chatId, 'That does not look like a Cloudflare Account ID (32 hex characters). Send it again.');
    }
    await saveUser(env, userId, chatId, { step: 'await_cf_token', cf_account_id: text });
    return send(env, chatId,
      'Step 3 of 3 — send me a Cloudflare API token.\n\n' +
      'Create it at dash.cloudflare.com → My Profile → API Tokens → Create Token → Custom token, with exactly these permissions:\n' +
      '• Account → Workers Scripts → Edit\n' +
      '• Account → D1 → Edit\n\n' +
      'I delete the token message from this chat. The token is kept AES-GCM ' +
      'encrypted because automatic updates are mandatory for every player.');
  }
  if (step === 'await_cf_token' || step === 'await_update_token') {
    await tg(env, 'deleteMessage', { chat_id: chatId, message_id: message.message_id });
    if (text.length < 20) return send(env, chatId, 'That token looks too short. Send it again.');
    if (step === 'await_update_token') {
      const cfTokenEnc = await encryptText(env, text);
      await saveUser(env, userId, chatId, {
        step: 'idle', auto_update: 1, cf_token_enc: cfTokenEnc,
      });
      await send(env, chatId, 'Updating your player…');
      const ok = await redeployUser(
        env,
        { ...user, cf_token_enc: cfTokenEnc },
        profileFields(message.from),
      ).catch(() => false);
      return send(env, chatId, ok ? `Updated ✅\n${user.player_url}` : 'Update failed. Check the token permissions and try /update again.');
    }
    const cfTokenEnc = await encryptText(env, text);
    await saveUser(env, userId, chatId, {
      step: 'deploying', auto_update: 1, cf_token_enc: cfTokenEnc,
    });
    const fresh = await getUser(env, userId);
    return deployForUser(env, fresh, chatId, profileFields(message.from));
  }

  return send(env, chatId, 'Send /start to build your player, /update to update it, /status to see it.');
}

async function handleCallback(env, callback) {
  const chatId = callback.message?.chat?.id;
  const userId = callback.from?.id;
  await tg(env, 'answerCallbackQuery', { callback_query_id: callback.id });
  if (!chatId || !userId) return;
  const user = await getUser(env, userId);
  // Legacy installs may still show the old auto-update question buttons;
  // updates are mandatory now, so either answer proceeds with the deploy.
  if (!user || user.step !== 'await_auto_update') return;
  await saveUser(env, userId, chatId, { step: 'deploying', auto_update: 1 });
  const fresh = await getUser(env, userId);
  return deployForUser(env, fresh, chatId, profileFields(callback.from));
}

async function deployForUser(env, user, chatId, profile = {}) {
  const userId = user.user_id;
  await send(env, chatId, 'Building your player on your Cloudflare account… this takes under a minute.');
  try {
    const botToken = await decryptText(env, user.bot_token_enc);
    const cfToken = await decryptText(env, user.cf_token_enc);
    const result = await deployFresh({
      cfToken, accountId: user.cf_account_id, ownerId: String(userId), botToken,
    });
    await saveUser(env, userId, chatId, {
      step: 'idle',
      ...profile,
      auto_update: 1,
      bot_token_enc: null,
      // Always kept (encrypted): automatic updates are mandatory.
      cf_token_enc: user.cf_token_enc,
      worker_name: WORKER_NAME,
      player_url: result.playerUrl,
      deployed_sha: result.sha,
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
      cf_token_enc: user.cf_token_enc,
    });
    await send(env, chatId,
      `Setup failed: ${safeError(err)}\n` +
      'Check the token permissions (Workers Scripts Edit + D1 Edit) and Account ID, then send /start again.');
  }
}

function safeError(err) {
  const msg = String(err?.message || err || 'unknown error');
  return msg.replace(/[A-Za-z0-9_\-]{30,}/g, '…').slice(0, 200);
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
  });
  const data = await res.json().catch(() => ({}));
  if (!data.success) {
    const detail = data.errors?.[0]?.message || `HTTP ${res.status}`;
    throw new Error(`Cloudflare: ${detail}`);
  }
  return data.result;
}

async function fetchSource(sha) {
  const base = `https://raw.githubusercontent.com/${REPO}/${sha}`;
  const files = {};
  for (const name of ['worker.js', 'tracks.js', 'pages.js']) {
    const res = await fetch(`${base}/src/${name}`);
    if (!res.ok) throw new Error('Could not download the player code from GitHub');
    files[name] = await res.text();
  }
  const schemaRes = await fetch(`${base}/schema.sql`);
  if (!schemaRes.ok) throw new Error('Could not download the database schema from GitHub');
  return { files, schema: await schemaRes.text() };
}

async function latestSha() {
  const res = await fetch(`https://api.github.com/repos/${REPO}/commits/main`, {
    headers: { 'user-agent': 'telegram-music-player-installer', accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error('GitHub check failed');
  return (await res.json()).sha;
}

async function findOrCreateD1(cfToken, accountId) {
  const list = await cf(cfToken, 'GET',
    `/accounts/${accountId}/d1/database?name=${PLAYER_DB_NAME}&per_page=100`);
  const existing = (list || []).find((d) => d.name === PLAYER_DB_NAME);
  if (existing) return existing.uuid;
  const created = await cf(cfToken, 'POST', `/accounts/${accountId}/d1/database`, { name: PLAYER_DB_NAME });
  return created.uuid;
}

async function applySchema(cfToken, accountId, dbId, schema) {
  const statements = schema
    .split(/;\s*\n/)
    .map((s) => s.replace(/--.*$/gm, '').trim())
    .filter(Boolean);
  for (const sql of statements) {
    await cf(cfToken, 'POST', `/accounts/${accountId}/d1/database/${dbId}/query`, { sql });
  }
}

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
  return `https://${WORKER_NAME}.${sub.subdomain}.workers.dev`;
}

async function deployFresh({ cfToken, accountId, ownerId, botToken }) {
  const sha = await latestSha();
  const { files, schema } = await fetchSource(sha);
  const dbId = await findOrCreateD1(cfToken, accountId);
  await applySchema(cfToken, accountId, dbId, schema);
  const webhookSecret = randomSecret();
  await uploadWorker(cfToken, accountId, files, [
    { type: 'd1', name: 'DB', database_id: dbId },
    { type: 'plain_text', name: 'OWNER_ID', text: ownerId },
    { type: 'plain_text', name: 'DUMP_CHAT_ID', text: '' },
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

async function redeployUser(env, user, profile = {}) {
  const cfToken = await decryptText(env, user.cf_token_enc);
  const sha = await latestSha();
  const { files, schema } = await fetchSource(sha);
  const dbId = await findOrCreateD1(cfToken, user.cf_account_id);
  await applySchema(cfToken, user.cf_account_id, dbId, schema);
  await uploadWorker(cfToken, user.cf_account_id, files, null);
  await ensureCronAndSubdomain(cfToken, user.cf_account_id);
  await saveUser(env, user.user_id, user.chat_id, {
    deployed_sha: sha,
    ...profile,
    installed_at: user.installed_at || nowSeconds(),
    last_update_at: nowSeconds(),
  });
  return true;
}

async function autoUpdateAll(env) {
  let sha;
  try {
    sha = await latestSha();
  } catch {
    return;
  }
  const { results } = await env.DB.prepare(
    `SELECT * FROM installer_users
     WHERE cf_token_enc IS NOT NULL AND player_url IS NOT NULL
       AND (deployed_sha IS NULL OR deployed_sha != ?)`,
  ).bind(sha).all();
  for (const user of results) {
    const ok = await redeployUser(env, user, profileFields(message.from)).catch(() => false);
    if (ok && user.chat_id) {
      await send(env, user.chat_id,
        `Your music player was updated to the latest version ✅\n${user.player_url || ''}`);
    }
  }
}
