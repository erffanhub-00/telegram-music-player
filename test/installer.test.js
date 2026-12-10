import { test } from 'node:test';
import assert from 'node:assert/strict';
import installer, {
  encryptText, decryptText, ensureInstallerSchema, autoUpdateAll,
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
            run: async () => { saved.push({ sql, args }); return {}; },
          }),
          all: async () => ({ results: [user] }),
          run: async () => { saved.push({ sql, args: [] }); return {}; },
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
    if (u.includes('raw.githubusercontent.com')) return new Response('// code\n');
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
