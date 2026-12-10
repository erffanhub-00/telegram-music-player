import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encryptText, decryptText } from '../installer/worker.js';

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
