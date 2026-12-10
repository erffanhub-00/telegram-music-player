import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encryptText, decryptText, ensureInstallerSchema } from '../installer/worker.js';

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

test('installer schema migration adds user-info columns idempotently', async () => {
  const statements = [];
  const oldColumns = ['user_id', 'chat_id', 'step', 'updated_at'];
  const env2 = {
    DB: {
      prepare(sql) {
        statements.push(sql);
        return {
          run: async () => ({}),
          all: async () => ({ results: oldColumns.map((name) => ({ name })) }),
        };
      },
    },
  };
  await ensureInstallerSchema(env2);
  await ensureInstallerSchema(env2); // memoized: no duplicate ALTERs
  const alters = statements.filter((sql) => sql.startsWith('ALTER TABLE'));
  assert.deepEqual(alters, [
    'ALTER TABLE installer_users ADD COLUMN username TEXT',
    'ALTER TABLE installer_users ADD COLUMN first_name TEXT',
    'ALTER TABLE installer_users ADD COLUMN installed_at INTEGER',
    'ALTER TABLE installer_users ADD COLUMN last_update_at INTEGER',
  ]);
});
