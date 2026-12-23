import { BufferJSON, migrateAuthState, SignalDataTypeMap, useMultiFileAuthState, useSqliteAuthState } from '@whiskeysockets/baileys';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, link } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

export const AUTH_DIRECTORY = 'auth_db';
const AUTH_DATABASE = join(AUTH_DIRECTORY, 'auth.sqlite');
const LEGACY_DIRECTORY = 'auth_info';
const KEY_TYPES = [
  'pre-key', 'session', 'sender-key-memory', 'sender-key', 'app-state-sync-key',
  'app-state-sync-version', 'lid-mapping', 'device-list', 'tctoken', 'identity-key', 'message-secret',
] as const satisfies readonly (keyof SignalDataTypeMap)[];

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function prepareDirectory(): Promise<void> {
  await mkdir(AUTH_DIRECTORY, { recursive: true, mode: 0o700 });
  await chmod(AUTH_DIRECTORY, 0o700);
}

export async function openAuthState(): ReturnType<typeof useSqliteAuthState> {
  const legacyExists = await exists(LEGACY_DIRECTORY);
  if (legacyExists && !(await exists(AUTH_DATABASE))) {
    throw new Error('Legacy auth_info exists. Stop the bot and run npm run migrate:auth before connecting.');
  }
  await prepareDirectory();
  const auth = await useSqliteAuthState({ dbPath: AUTH_DATABASE, driver: 'node:sqlite' });
  try {
    if (legacyExists && !auth.state.creds.me?.id) {
      throw new Error('SQLite auth has no paired account. Check the migrated database before connecting.');
    }
    await chmod(AUTH_DATABASE, 0o600);
    return auth;
  } catch (error) {
    auth.close();
    throw error;
  }
}

function normalized(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
}

export async function migrateLegacyAuth(): Promise<number> {
  if (await exists(AUTH_DATABASE)) throw new Error('SQLite auth database already exists. Migration would overwrite the existing session.');
  const entries = await readdir(LEGACY_DIRECTORY, { withFileTypes: true });
  const names = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
  if (!names.has('creds.json')) throw new Error('Missing legacy credentials.');
  let expectedRecords = 0;
  for (const entry of entries) {
    if (!entry.isFile()) throw new Error('Unexpected non-file in legacy auth directory.');
    if (entry.name === 'creds.json') continue;
    if (entry.name.endsWith('.json.bak') && names.has(entry.name.slice(0, -4))) continue;
    if (!entry.name.endsWith('.json') || !KEY_TYPES.some(type => entry.name.startsWith(`${type}-`))) {
      throw new Error('Unexpected or incomplete legacy auth file. Review the source before migrating.');
    }
    expectedRecords++;
  }

  const source = await useMultiFileAuthState(LEGACY_DIRECTORY);
  if (!source.state.creds.me?.id) throw new Error('Legacy credentials have no paired account.');
  await prepareDirectory();
  const stagingDirectory = await mkdtemp(join(AUTH_DIRECTORY, '.migration-'));
  const stagedDatabase = join(stagingDirectory, 'auth.sqlite');
  try {
    const target = await useSqliteAuthState({ dbPath: stagedDatabase, driver: 'node:sqlite' });
    try {
      const result = await migrateAuthState({ from: source.state, to: target.state, skipExisting: false });
      if (!result.creds.copied || !result.verified || result.warnings.length) {
        throw new Error('Baileys auth migration did not verify cleanly.');
      }
      await target.saveCreds();
    } finally {
      target.close();
    }

    const verification = await useSqliteAuthState({ dbPath: stagedDatabase, driver: 'node:sqlite' });
    let checked = 0;
    try {
      if (!isDeepStrictEqual(normalized(source.state.creds), normalized(verification.state.creds))) {
        throw new Error('Migrated credentials differ from legacy credentials.');
      }
      for (const type of KEY_TYPES) {
        for await (const [id, value] of source.state.keys.list!(type)) {
          const stored = (await verification.state.keys.get(type, [id]))[id];
          if (stored === undefined || !isDeepStrictEqual(normalized(value), normalized(stored))) {
            throw new Error(`Migrated ${type} record differs from legacy record.`);
          }
          checked++;
        }
      }
      if (checked !== expectedRecords) throw new Error('Migrated record count differs from legacy file count.');
    } finally {
      verification.close();
    }

    const database = new DatabaseSync(stagedDatabase);
    try {
      database.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
      if (database.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
        throw new Error('Migrated database failed the SQLite integrity check.');
      }
    } finally {
      database.close();
    }
    await chmod(stagedDatabase, 0o600);
    // Publish only the complete database, without replacing an existing session.
    await link(stagedDatabase, AUTH_DATABASE);
    return checked;
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }
}

if (require.main === module) {
  migrateLegacyAuth().then(count => {
    console.log(`Migrated and verified ${count} Signal records and credentials. Legacy files retained.`);
  }).catch(error => {
    console.error('Auth migration failed:', error instanceof Error ? error.message : 'Unexpected error');
    process.exitCode = 1;
  });
}
