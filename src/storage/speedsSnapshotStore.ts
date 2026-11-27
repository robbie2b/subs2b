import { configStorage } from './configStore';
import { ensureTableSafely } from './dbTools';
import { ownerOf } from '../utils/requestContext';
import { Logger } from '../utils/logger';
import type { ProviderSpeed } from './usageStore';

/**
 * The statistics of the sources (how fast each answers, how often each wins) as ONE small row per profile. They are
 * computed from the latest 150 searches (a read of ~250 KB); a new server instance used to wait for that read and
 * usually went without (the wait is capped at 250 ms), so its first list ran without them: Subs.ro was left out of
 * the list more often. Now the instance that computes them also leaves them here, and a new instance reads this one
 * row (a few KB) at once, and refreshes them in the background.
 */

let tableReady: Promise<boolean> | null = null;

async function ensureTable(): Promise<boolean> {
  if (!tableReady) {
    tableReady = (async () => {
      const pool = await configStorage.getPool();
      if (!pool) return false;
      try {
        await ensureTableSafely(pool, 'source_speeds', `
          CREATE TABLE IF NOT EXISTS source_speeds (
            owner VARCHAR(32) PRIMARY KEY,
            at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            data JSONB NOT NULL
          )`);
        return true;
      } catch (err) {
        Logger.error('Could not prepare the source statistics table (tried again in 10 min)', err);
        setTimeout(() => { tableReady = null; }, 10 * 60 * 1000).unref();
        return false;
      }
    })();
  }
  return tableReady;
}

/** The snapshot of a profile (with the time it was made), or null: none, no database, or not read within `capMs` */
export async function loadSpeedsSnapshot(configKey: string, capMs = 400): Promise<{ at: number; speeds: Map<string, ProviderSpeed> } | null> {
  const work = (async () => {
    if (!(await ensureTable())) return null;
    const pool = await configStorage.getPool();
    const res = await pool!.query('SELECT at, data FROM source_speeds WHERE owner = $1', [ownerOf(configKey)]);
    if (res.rows.length === 0 || !Array.isArray(res.rows[0].data)) return null;
    const speeds = new Map<string, ProviderSpeed>();
    for (const [id, s] of res.rows[0].data as Array<[string, ProviderSpeed]>) speeds.set(id, s);
    return { at: new Date(res.rows[0].at as string).getTime(), speeds };
  })();
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), capMs);
    timer.unref?.();
    work.then(v => { clearTimeout(timer); resolve(v); }, () => { clearTimeout(timer); resolve(null); });
  });
}

/** Keeps the statistics for the other instances. Never throws. */
export async function saveSpeedsSnapshot(configKey: string, speeds: Map<string, ProviderSpeed>): Promise<void> {
  if (speeds.size === 0) return;
  try {
    if (!(await ensureTable())) return;
    const pool = await configStorage.getPool();
    await pool!.query(
      `INSERT INTO source_speeds (owner, at, data) VALUES ($1, NOW(), $2::jsonb)
       ON CONFLICT (owner) DO UPDATE SET at = NOW(), data = EXCLUDED.data`,
      [ownerOf(configKey), JSON.stringify([...speeds.entries()])]
    );
  } catch (err) {
    Logger.warn('Could not keep the source statistics', { reason: err instanceof Error ? err.message : String(err) });
  }
}
