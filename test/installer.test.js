import { test } from 'node:test';
import assert from 'node:assert/strict';
import installer, {
  encryptText, decryptText, ensureInstallerSchema, autoUpdateAll,
  splitSqlStatements, saveUser,
} from '../installer/worker.js';

const env = { INSTALLER_KEY: Buffer.alloc(32, 7).toString('base64') };

test('installer crypto roundtrip', async () => {
  const stored = await encryptText(env, 'secret-token-value');
  assert.notEqual(stored, 'secret-token-value');
  assert.equal(await decryptText(env, stored), 'secret-token-value');
});

test('installer crypto uses a fresh IV each time', async () => {
  const a = await encryptText(env, 'same');
  const b = await encryptText(env, 'same');
  assert.notEqual(a, b);
});

test('installer crypto rejects a wrong key', async () => {
  const stored = await encryptText(env, 'secret');
  const other = { INSTALLER_KEY: Buffer.alloc(32, 9).toString('base64') };
  await assert.rejects(decryptText(other, stored));
});

test('installer crypto rejects a weak key and malformed stored tokens', async () => {
  await assert.rejects(encryptText({ INSTALLER_KEY: 'short' }, 'secret'));
  await assert.rejects(decryptText(env, null));
  await assert.rejects(decryptText(env, 'not-a-stored-token'));
});

test('installer schema migration adds every missing column idempotently', async () => {
  const statements = [];
  const oldColumns = ['user_id', 'chat_id', 'step', 'updated_at'];
  const makeDb = () => ({
    prepare(sql) {
      statements.push(sql);
      return {
        run: async () => ({}),
        all: async () => (sql.includes('sqlite_master')
          ? { results: [] }
          : { results: oldColumns.map((name) => ({ name })) }),
      };
    },
  });
  const env2 = { DB: makeDb() };
  await ensureInstallerSchema(env2);
  await ensureInstallerSchema(env2); // memoized per DB: no duplicate ALTERs
  const alters = statements.filter((sql) => sql.startsWith('ALTER TABLE'));
  assert.deepEqual(alters, [
    'ALTER TABLE installer_users ADD COLUMN username TEXT',
    'ALTER TABLE installer_users ADD COLUMN first_name TEXT',
    'ALTER TABLE installer_users ADD COLUMN bot_token_enc TEXT',
    'ALTER TABLE installer_users ADD COLUMN bot_username TEXT',
    'ALTER TABLE installer_users ADD COLUMN cf_account_id TEXT',
    'ALTER TABLE installer_users ADD COLUMN cf_token_enc TEXT',
    'ALTER TABLE installer_users ADD COLUMN pending_cf_account_id TEXT',
    'ALTER TABLE installer_users ADD COLUMN pending_cf_token_enc TEXT',
    'ALTER TABLE installer_users ADD COLUMN auto_update INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE installer_users ADD COLUMN worker_name TEXT',
    'ALTER TABLE installer_users ADD COLUMN player_url TEXT',
    'ALTER TABLE installer_users ADD COLUMN deployed_sha TEXT',
    'ALTER TABLE installer_users ADD COLUMN update_failed_sha TEXT',
    'ALTER TABLE installer_users ADD COLUMN installed_at INTEGER',
    'ALTER TABLE installer_users ADD COLUMN last_update_at INTEGER',
  ]);
  // A different DB binding must run its own migration, not reuse env2's.
  const before = statements.length;
  await ensureInstallerSchema({ DB: makeDb() });
  assert.ok(statements.length > before);
});

test('installer schema refuses to run against a player database', async () => {
  const env2 = {
    DB: {
      prepare: () => ({
        run: async () => ({}),
        all: async () => ({ results: [{ name: 'tracks' }] }),
      }),
    },
  };
  await assert.rejects(ensureInstallerSchema(env2), /player database/);
});

test('/setup rejects an empty secret when WEBHOOK_SECRET is unset', async () => {
  const res = await installer.fetch(
    new Request('https://installer.example/setup', {
      method: 'POST',
      headers: { 'x-setup-secret': '' },
    }),
    { WEBHOOK_SECRET: '' },
    {},
  );
  assert.equal(res.status, 401);
});

test('auto-update redeploys an installed player and notifies the user', async () => {
  const sha = 'a'.repeat(40);
  const cfTokenEnc = await encryptText(env, 'cf-token-value');
  const user = {
    user_id: '42',
    chat_id: '42',
    step: 'idle',
    cf_account_id: 'b'.repeat(32),
    cf_token_enc: cfTokenEnc,
    player_url: 'https://telegram-music-player.example.workers.dev',
    deployed_sha: 'c'.repeat(40),
    update_failed_sha: null,
    installed_at: 1,
    last_update_at: 1,
  };
  const saved = [];
  const env2 = {
    ...env,
    BOT_TOKEN: '123456789:installer-token',
    DB: {
      prepare(sql) {
        return {
          bind: (...args) => ({
            all: async () => ({ results: [user] }),
            // meta.changes = 1: the atomic idle -> deploying claim wins.
            run: async () => { saved.push({ sql, args }); return { meta: { changes: 1 } }; },
          }),
          all: async () => ({ results: [user] }),
          run: async () => { saved.push({ sql, args: [] }); return { meta: { changes: 1 } }; },
        };
      },
    },
  };
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { 'content-type': 'application/json' },
    });
    if (u.includes('api.github.com')) return json({ sha });
    if (u.includes('raw.githubusercontent.com')) {
      // Modules are discovered from the entry's imports, not hardcoded.
      return new Response(u.endsWith('src/worker.js')
        ? "import './tracks.js';\nimport './pages.js';\n"
        : '// code\n');
    }
    if (u.includes('/workers/scripts/telegram-music-player/settings')) {
      return json({
        success: true,
        result: {
          bindings: [
            { name: 'DB', type: 'd1', database_id: 'db-1' },
            { name: 'BOT_TOKEN', type: 'secret_text' },
            { name: 'WEBHOOK_SECRET', type: 'secret_text' },
            { name: 'ADMIN_SECRET', type: 'secret_text' },
          ],
        },
      });
    }
    if (u.includes('/workers/subdomain')) {
      return json({ success: true, result: { subdomain: 'example' } });
    }
    if (u.includes('api.cloudflare.com')) return json({ success: true, result: {} });
    if (u.includes('api.telegram.org')) return json({ ok: true, result: {} });
    throw new Error(`unexpected fetch: ${u}`);
  };
  try {
    await autoUpdateAll(env2);
  } finally {
    globalThis.fetch = realFetch;
  }
  // Source downloaded once, worker uploaded, user notified.
  assert.equal(calls.filter((u) => u.includes('raw.githubusercontent.com')).length, 4);
  assert.ok(calls.some((u) => u.includes('/workers/scripts/telegram-music-player')));
  assert.ok(calls.some((u) => u.includes('api.telegram.org') && u.includes('sendMessage')));
  assert.ok(saved.some(({ args }) => args.includes(sha)));
});

test('crypto AAD binds ciphertext to owner/purpose, legacy still decrypts', async () => {
  const bound = await encryptText(env, 'tok', 'cf:42');
  assert.equal(await decryptText(env, bound, 'cf:42'), 'tok');
  await assert.rejects(decryptText(env, bound, 'cf:43'));
  await assert.rejects(decryptText(env, bound, 'bot:42'));
  // Ciphertexts stored before AAD existed keep working (migration path).
  const legacy = await encryptText(env, 'old-tok');
  assert.equal(await decryptText(env, legacy, 'cf:42'), 'old-tok');
});

test('crypto key rotation decrypts with the previous key', async () => {
  const oldEnv = { INSTALLER_KEY: Buffer.alloc(32, 3).toString('base64') };
  const stored = await encryptText(oldEnv, 'tok', 'cf:42');
  const rotated = {
    INSTALLER_KEY: Buffer.alloc(32, 4).toString('base64'),
    INSTALLER_KEY_PREVIOUS: oldEnv.INSTALLER_KEY,
  };
  assert.equal(await decryptText(rotated, stored, 'cf:42'), 'tok');
  // New encryptions use the new key only.
  const fresh = await encryptText(rotated, 'tok2', 'cf:42');
  await assert.rejects(decryptText(oldEnv, fresh, 'cf:42'));
});

test('saveUser stamps updated_at on INSERT, not only on conflict', async () => {
  const statements = [];
  const db = {
    prepare(sql) {
      statements.push(sql);
      return { bind: () => ({ run: async () => ({ meta: { changes: 1 } }) }) };
    },
  };
  await saveUser({ DB: db }, '42', '42', { step: 'await_bot_token' });
  assert.match(statements[0], /INSERT INTO installer_users \(user_id, chat_id, updated_at, step\)/);
  assert.match(statements[0], /VALUES \(\?, \?, unixepoch\(\), \?\)/);
});

test('schema migration tolerates a duplicate-column race and backfills updated_at', async () => {
  const statements = [];
  const columns = [
    'user_id', 'chat_id', 'username', 'first_name', 'step', 'bot_token_enc',
    'bot_username', 'cf_account_id', 'cf_token_enc', 'pending_cf_account_id',
    'pending_cf_token_enc', 'auto_update', 'worker_name', 'player_url',
    'deployed_sha', 'update_failed_sha', 'installed_at', 'last_update_at',
    // updated_at missing: a concurrent isolate adds it first.
  ];
  const db = {
    prepare(sql) {
      statements.push(sql);
      return {
        run: async () => {
          if (sql.startsWith('ALTER TABLE')) {
            throw new Error('duplicate column name: updated_at');
          }
          return {};
        },
        all: async () => (sql.includes('sqlite_master')
          ? { results: [] }
          : { results: columns.map((name) => ({ name })) }),
      };
    },
  };
  await ensureInstallerSchema({ DB: db }); // must not throw
  assert.ok(statements.some((sql) => sql.includes('WHERE updated_at = 0')));
  assert.ok(statements.some((sql) => sql.includes('installer_processed_updates')));
});

test('splitSqlStatements ignores semicolons in strings and comments', () => {
  const schema = [
    '-- comment; with semicolon',
    "CREATE TABLE a (x TEXT DEFAULT 'a;b', y TEXT DEFAULT 'it''s');",
    '/* block; comment */ CREATE TABLE b (z TEXT DEFAULT "--not a comment");',
    'CREATE INDEX i ON a (x)', // no trailing semicolon/newline
  ].join('\n');
  const statements = splitSqlStatements(schema);
  assert.equal(statements.length, 3);
  assert.match(statements[0], /'a;b'/);
  assert.match(statements[0], /'it''s'/);
  assert.match(statements[1], /"--not a comment"/);
  assert.match(statements[2], /^CREATE INDEX/);
});

// --- webhook-level tests with a dispatching fake D1 + Telegram fetch ---

const ALL_COLUMNS = [
  'user_id', 'chat_id', 'username', 'first_name', 'step', 'bot_token_enc',
  'bot_username', 'cf_account_id', 'cf_token_enc', 'pending_cf_account_id',
  'pending_cf_token_enc', 'auto_update', 'worker_name', 'player_url',
  'deployed_sha', 'update_failed_sha', 'installed_at', 'last_update_at',
  'updated_at',
];

function webhookHarness({ user = null, telegramOk = true, cfStatus = 200 } = {}) {
  const statements = [];
  const telegram = [];
  const seenUpdates = new Set();
  const db = {
    prepare(sql) {
      const record = (args) => statements.push({ sql, args });
      const run = async (args = []) => {
        record(args);
        if (sql.includes('installer_processed_updates') && sql.startsWith('INSERT')) {
          if (seenUpdates.has(args[0])) return { meta: { changes: 0 } };
          seenUpdates.add(args[0]);
        }
        return { meta: { changes: 1 } };
      };
      const all = async (args = []) => {
        record(args);
        if (sql.includes('sqlite_master')) return { results: [] };
        if (sql.includes('PRAGMA')) {
          return { results: ALL_COLUMNS.map((name) => ({ name })) };
        }
        return { results: [] };
      };
      return {
        bind: (...args) => ({
          run: () => run(args),
          all: () => all(args),
          first: async () => { record(args); return user; },
        }),
        run: () => run(),
        all: () => all(),
        first: async () => user,
      };
    },
  };
  const harnessEnv = {
    ...env,
    DB: db,
    BOT_TOKEN: '123456789:installer-token',
    WEBHOOK_SECRET: 'webhook-secret',
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { 'content-type': 'application/json' },
    });
    if (u.includes('api.telegram.org')) {
      telegram.push({
        method: u.split('/').pop(),
        body: JSON.parse(init.body || '{}'),
      });
      return json({ ok: telegramOk, result: {} });
    }
    if (u.includes('api.cloudflare.com')) {
      return cfStatus === 200
        ? json({ success: true, result: {} })
        : json(
          { success: false, errors: [{ message: 'Invalid access token' }] },
          cfStatus,
        );
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  const post = (update) => installer.fetch(
    new Request('https://installer.example/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': 'webhook-secret',
      },
      body: JSON.stringify(update),
    }),
    harnessEnv,
    {},
  );
  const restore = () => { globalThis.fetch = realFetch; };
  const sentTexts = () => telegram
    .filter((t) => t.method === 'sendMessage')
    .map((t) => t.body.text);
  return { statements, telegram, post, restore, sentTexts, env: harnessEnv };
}

const messageUpdate = (updateId, text, extra = {}) => ({
  update_id: updateId,
  message: {
    message_id: 10,
    chat: { id: 42, type: 'private' },
    from: { id: 42, first_name: 'Test' },
    text,
    ...extra,
  },
});

const installedUser = (overrides = {}) => ({
  user_id: '42',
  chat_id: '42',
  step: 'idle',
  player_url: 'https://telegram-music-player.example.workers.dev',
  cf_account_id: 'b'.repeat(32),
  cf_token_enc: 'stored',
  deployed_sha: 'c'.repeat(40),
  update_failed_sha: null,
  installed_at: 1,
  last_update_at: 1,
  updated_at: Math.floor(Date.now() / 1000),
  ...overrides,
});

test('/forget erases the installer row and explains the player stays', async () => {
  const h = webhookHarness({ user: installedUser() });
  try {
    const res = await h.post(messageUpdate(1, '/forget'));
    assert.equal(res.status, 200);
  } finally { h.restore(); }
  assert.ok(h.statements.some(({ sql }) => sql.startsWith('DELETE FROM installer_users')));
  assert.match(h.sentTexts().join('\n'), /Forgotten/);
  assert.match(h.sentTexts().join('\n'), /player itself was not deleted/);
});

test('a token sent while deploying is deleted, not left in the chat', async () => {
  const h = webhookHarness({ user: installedUser({ step: 'deploying' }) });
  try {
    await h.post(messageUpdate(2, `123456789:${'A'.repeat(35)}`));
  } finally { h.restore(); }
  assert.ok(h.telegram.some((t) => t.method === 'deleteMessage'));
  assert.match(h.sentTexts().join('\n'), /in progress/);
  assert.match(h.sentTexts().join('\n'), /deleted that token/);
});

test('a Cloudflare-token-shaped message in idle is deleted', async () => {
  const h = webhookHarness({ user: installedUser() });
  try {
    await h.post(messageUpdate(3, `cfut_${'a1'.repeat(20)}`));
  } finally { h.restore(); }
  assert.ok(h.telegram.some((t) => t.method === 'deleteMessage'));
});

test('a duplicate webhook delivery is processed only once', async () => {
  const h = webhookHarness({ user: installedUser() });
  try {
    await h.post(messageUpdate(4, '/status'));
    await h.post(messageUpdate(4, '/status')); // Telegram retry
  } finally { h.restore(); }
  assert.equal(h.sentTexts().length, 1);
});

test('/update token asks for a replacement even with a stored token', async () => {
  const h = webhookHarness({ user: installedUser() });
  try {
    await h.post(messageUpdate(5, '/update token'));
  } finally { h.restore(); }
  assert.match(h.sentTexts().join('\n'), /Send me a Cloudflare API token/);
  assert.ok(h.statements.some(({ sql, args }) => (
    sql.startsWith('UPDATE installer_users') && args.includes('await_update_token')
  )));
});

test('/update with a revoked stored token asks for a replacement', async () => {
  const cfTokenEnc = await encryptText(env, 'revoked-token', 'cf:42');
  const h = webhookHarness({
    user: installedUser({ cf_token_enc: cfTokenEnc }),
    cfStatus: 401,
  });
  try {
    await h.post(messageUpdate(6, '/update'));
  } finally { h.restore(); }
  const texts = h.sentTexts().join('\n');
  assert.match(texts, /stored Cloudflare token was rejected/);
  assert.match(texts, /Send me a new Cloudflare API token/);
  assert.ok(h.statements.some(({ args }) => args.includes('await_update_token')));
});

test('auto-update failure notice is not marked told when the send fails', async () => {
  const sha = 'a'.repeat(40);
  const cfTokenEnc = await encryptText(env, 'cf-token-value', 'cf:42');
  const user = installedUser({ cf_token_enc: cfTokenEnc });
  const saved = [];
  const selects = [];
  const env2 = {
    ...env,
    BOT_TOKEN: '123456789:installer-token',
    DB: {
      prepare(sql) {
        return {
          bind: (...args) => ({
            all: async () => { selects.push(sql); return { results: [user] }; },
            run: async () => {
              saved.push({ sql, args });
              return { meta: { changes: 1 } };
            },
          }),
          all: async () => ({ results: [user] }),
          run: async () => ({ meta: { changes: 1 } }),
        };
      },
    },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { 'content-type': 'application/json' },
    });
    if (u.includes('api.github.com')) return json({ sha });
    if (u.includes('raw.githubusercontent.com')) return new Response('// code\n');
    if (u.includes('api.cloudflare.com')) {
      return json(
        { success: false, errors: [{ message: 'Invalid access token' }] },
        401,
      );
    }
    if (u.includes('api.telegram.org')) return json({ ok: false });
    throw new Error(`unexpected fetch: ${u}`);
  };
  try {
    await autoUpdateAll(env2);
  } finally {
    globalThis.fetch = realFetch;
  }
  // The run is bounded, and update_failed_sha was not recorded because
  // Telegram never accepted the notice, so the next run retries telling.
  assert.ok(selects.some((sql) => /LIMIT \d+/.test(sql)));
  assert.ok(!saved.some(({ sql }) => sql.includes('update_failed_sha')));
  // The user was still claimed and released back to idle.
  assert.ok(saved.some(({ args }) => args.includes('deploying')));
  assert.ok(saved.some(({ args }) => args.includes('idle')));
});
