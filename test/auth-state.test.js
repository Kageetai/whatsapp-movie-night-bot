const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { useMultiFileAuthState } = require('@whiskeysockets/baileys');
const { migrateLegacyAuth, openAuthState } = require('../dist/services/auth-state');

test('offline migration publishes verified SQLite data, preserves legacy files and refuses overwrite', async (t) => {
  const cwd = process.cwd();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'movie-bot-auth-test-'));
  process.chdir(directory);
  t.after(async () => {
    process.chdir(cwd);
    await fs.rm(directory, { recursive: true, force: true });
  });
  const legacy = await useMultiFileAuthState('auth_info');
  legacy.state.creds.me = { id: '123@s.whatsapp.net' };
  const key = { public: Buffer.alloc(32, 1), private: Buffer.alloc(32, 2) };
  await legacy.state.keys.set({ 'pre-key': { '1': key } });
  await legacy.saveCreds();
  const original = await fs.readFile('auth_info/creds.json');
  await assert.rejects(openAuthState(), /migrate:auth/);
  assert.equal(await migrateLegacyAuth(), 1);
  assert.deepEqual(await fs.readFile('auth_info/creds.json'), original);
  assert.equal((await fs.stat('auth_db')).mode & 0o777, 0o700);
  assert.equal((await fs.stat('auth_db/auth.sqlite')).mode & 0o777, 0o600);
  const auth = await openAuthState();
  try {
    assert.equal(auth.state.creds.me.id, legacy.state.creds.me.id);
    assert.deepEqual(await auth.state.keys.get('pre-key', ['1']), { '1': key });
  } finally { auth.close(); }
  await assert.rejects(migrateLegacyAuth(), /already exists/);
});

test('migration rejects recovery artifacts without creating a database', async (t) => {
  const cwd = process.cwd();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'movie-bot-auth-test-'));
  process.chdir(directory);
  t.after(async () => {
    process.chdir(cwd);
    await fs.rm(directory, { recursive: true, force: true });
  });
  const legacy = await useMultiFileAuthState('auth_info');
  legacy.state.creds.me = { id: '123@s.whatsapp.net' };
  await legacy.saveCreds();
  await fs.writeFile('auth_info/pre-key-5.json.bak', '{}');
  await assert.rejects(migrateLegacyAuth(), /Unexpected or incomplete legacy auth file/);
  await assert.rejects(fs.stat('auth_db/auth.sqlite'), { code: 'ENOENT' });
});
