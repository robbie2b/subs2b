// A configuration older than 30 s is read again in the background: the request in hand never waits for it.
// Needs TEST_DATABASE_URL (a local Postgres); without it the checks are skipped.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || '';
delete process.env.VERCEL;

import { configStorage } from '../src/storage/configStore';
import { mergeWithDefaults } from '../src/config/userConfig';

let failed = 0;
function check(label: string, ok: boolean, info?: unknown): void {
  if (ok) console.log('  ok  ' + label);
  else { failed++; console.error('FAIL ' + label, info !== undefined ? JSON.stringify(info) : ''); }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) { console.log('  (no TEST_DATABASE_URL: skipped)'); return; }
  await configStorage.initialize();
  const pool = (await configStorage.getPool())!;
  const uuid = 'e0000000-0000-4000-8000-0000000000a1';
  await configStorage.saveConfigAsync(uuid, 'pw-reread', mergeWithDefaults({ providers: {}, customAddons: [], instanceName: 'first' }));
  const one = await configStorage.getConfigByUuidAsync(uuid);
  check('the saved configuration is read', one?.instanceName === 'first', one?.instanceName);

  // another instance saves a new name: only the database has it
  const changed = JSON.stringify(mergeWithDefaults({ providers: {}, customAddons: [], instanceName: 'second' }));
  await pool.query('UPDATE configurations SET config_data = $2::jsonb WHERE LOWER(uuid) = $1', [uuid, changed]);

  // 31 s old: the copy is used at once (no wait), and read again in the background
  (configStorage as unknown as { checkedAt: Map<string, number> }).checkedAt.set(uuid, Date.now() - 31000);
  const t0 = Date.now();
  const stale = await configStorage.getConfigByUuidAsync(uuid);
  const ms = Date.now() - t0;
  check('an old copy answers at once, without waiting for the database', ms < 15 && stale?.instanceName === 'first', { ms, name: stale?.instanceName });
  await sleep(400);
  const fresh = await configStorage.getConfigByUuidAsync(uuid);
  check('the next request has the new copy', fresh?.instanceName === 'second', fresh?.instanceName);

  await pool.query('DELETE FROM configurations WHERE LOWER(uuid) = $1', [uuid]);
}

main().then(() => { if (failed) { console.error(`${failed} FAIL`); process.exit(1); } console.log('configReread: all ok'); process.exit(0); }).catch(e => { console.error(e); process.exit(1); });
