// A new instance gets the statistics of the sources from the snapshot that another one left: one small row.
// The database part runs only when TEST_DATABASE_URL is set.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || '';
delete process.env.VERCEL;

import { configStorage } from '../src/storage/configStore';
import { loadSpeedsSnapshot, saveSpeedsSnapshot } from '../src/storage/speedsSnapshotStore';
import { awaitSourceSpeeds, clearSourceSpeeds } from '../src/utils/sourceSpeed';
import type { ProviderSpeed } from '../src/storage/usageStore';

let failed = 0;
function check(label: string, ok: boolean, info?: unknown): void {
  if (ok) console.log('  ok  ' + label);
  else { failed++; console.error('FAIL ' + label, info !== undefined ? JSON.stringify(info) : ''); }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function main(): Promise<void> {
  const KEY = 'e0000000-0000-4000-8000-0000000000f1';
  const mark: ProviderSpeed = { p75: 1304, failRate: 0.02, searches: 120, winRate: 0.77, inTopRate: 0.9, ranked: 100 };

  check('without a database nothing is found and nothing throws', (await loadSpeedsSnapshot(KEY)) === null || !!process.env.DATABASE_URL);
  if (!process.env.DATABASE_URL) {
    const t = Date.now();
    const none = await awaitSourceSpeeds(KEY);
    check('without a database the wait is short and gives nothing', (none === null || none.size === 0) && Date.now() - t < 400, Date.now() - t);
    console.log('  (no TEST_DATABASE_URL: database checks skipped)');
    return;
  }
  await configStorage.initialize();
  const pool = (await configStorage.getPool())!;
  await loadSpeedsSnapshot(KEY, 3000); // creates the table
  await pool.query('DELETE FROM source_speeds');

  await saveSpeedsSnapshot(KEY, new Map([['org.stremio.subsro', mark]]));
  const snap = await loadSpeedsSnapshot(KEY, 3000);
  check('the snapshot is kept and read back', !!snap && snap.speeds.get('org.stremio.subsro')?.winRate === 0.77, snap && [...snap.speeds]);

  await saveSpeedsSnapshot(KEY, new Map());
  const still = await loadSpeedsSnapshot(KEY, 3000);
  check('an empty map never replaces the snapshot', !!still && still.speeds.size === 1);

  // a "new instance": nothing in memory; the first wait returns the snapshot at once
  clearSourceSpeeds();
  const t0 = Date.now();
  const first = await awaitSourceSpeeds(KEY, 250);
  const ms = Date.now() - t0;
  check('a new instance has the statistics of another one at once', first?.get('org.stremio.subsro')?.winRate === 0.77 && ms < 250, { ms, got: first && [...first.keys()] });

  await sleep(500); // the full computation ends (no searches stored: empty) and does not erase the snapshot
  const after = await loadSpeedsSnapshot(KEY, 3000);
  check('the background refresh with no data leaves the snapshot alone', !!after && after.speeds.size === 1);

  await pool.query('DROP TABLE source_speeds');
}

main().then(() => { if (failed) { console.error(`${failed} FAIL`); process.exit(1); } console.log('speedsSnapshot: all ok'); process.exit(0); }).catch(e => { console.error(e); process.exit(1); });
