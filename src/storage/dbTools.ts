import type { Pool } from 'pg';

/**
 * Small helpers that keep the database from stalling the server.
 *
 * A table is created on first use. "CREATE TABLE IF NOT EXISTS" waits, with no end, behind any session holding a lock
 * on the same name (1.4.7/1.4.8: the source_blocks table never got created and the query hung for hours). So the
 * table is looked up first (a catalog read that nothing blocks), and created only when missing, giving up after 5 s
 * of waiting for a lock: the error says so instead of hanging.
 */

const LOCK_WAIT = '5s';

/**
 * SQL that switches Row Level Security on for a table, only when it is off (then nothing is locked). Supabase serves
 * every table of the public schema through its web API; with RLS on and no policy, that API cannot read or change
 * the table, while this server (the tables' owner) is not affected.
 */
export function enableRlsSql(table: string): string {
  return `DO $rls$ BEGIN
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.${table}'::regclass) THEN
      ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;
    END IF;
  END $rls$`;
}

/** Does the table exist (committed)? */
export async function tableExists(pool: Pool, table: string): Promise<boolean> {
  const res = await pool.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${table}`]);
  return res.rows[0]?.ok === true;
}

/** Creates a table (and its indexes, with RLS on) unless it exists; never waits more than 5 s for a lock */
export async function ensureTableSafely(pool: Pool, table: string, ddl: string): Promise<void> {
  if (await tableExists(pool, table)) return;
  const client = await pool.connect();
  try {
    await client.query(`BEGIN; SET LOCAL lock_timeout = '${LOCK_WAIT}'; ${ddl}; ${enableRlsSql(table)}; COMMIT;`);
    client.release();
  } catch (err) {
    // the connection is left inside the failed transaction (or still busy, after a query timeout): it is closed,
    // not given back, and the database rolls back what was started
    client.release(err instanceof Error ? err : true);
    throw err;
  }
}

/**
 * Adds a column (and whatever else `statements` do) to a table that already exists, once: when the column is missing.
 * Same care as table creation: a lookup nothing can block, then one transaction that gives up after 5 s of waiting.
 */
export async function addColumnSafely(pool: Pool, table: string, column: string, statements: string[]): Promise<void> {
  const has = await pool.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`, [table, column]);
  if (has.rows.length > 0) return;
  const client = await pool.connect();
  try {
    await client.query(`BEGIN; SET LOCAL lock_timeout = '${LOCK_WAIT}'; ${statements.join('; ')}; COMMIT;`);
    client.release();
  } catch (err) {
    client.release(err instanceof Error ? err : true);
    throw err;
  }
}

/** What the database is doing now: sessions of this database that are not idle, and who waits for whom */
export async function databaseActivity(pool: Pool): Promise<unknown> {
  const sessions = await pool.query(`
    SELECT pid, state, wait_event_type, wait_event,
           round(extract(epoch FROM now() - xact_start))::int AS transaction_seconds,
           round(extract(epoch FROM now() - query_start))::int AS query_seconds,
           pg_blocking_pids(pid) AS blocked_by,
           application_name, left(query, 300) AS query
    FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND state IS DISTINCT FROM 'idle'
    ORDER BY xact_start NULLS LAST
    LIMIT 50`);
  const tables = await pool.query(`
    SELECT t AS table, to_regclass('public.' || t) IS NOT NULL AS exists,
           CASE WHEN to_regclass('public.' || t) IS NULL THEN NULL ELSE round(pg_total_relation_size(to_regclass('public.' || t)) / 1048576.0, 1) END AS mb,
           CASE WHEN to_regclass('public.' || t) IS NULL THEN NULL ELSE (SELECT reltuples::bigint FROM pg_class WHERE oid = to_regclass('public.' || t)) END AS approx_rows
    FROM unnest(ARRAY['configurations', 'usage_events', 'subsync_decisions', 'subsync_references', 'source_blocks', 'download_failures', 'activity_events', 'aligned_cache', 'request_counts', 'source_speeds']) AS t`);
  // the Subsync results kept (exact numbers; the rows `w|…` are "work in progress" markers, not results)
  let alignedCache: unknown = null;
  if (tables.rows.some(t => t.table === 'aligned_cache' && t.exists)) {
    alignedCache = (await pool.query(`
      SELECT count(*) FILTER (WHERE cache_key NOT LIKE 'w|%')::int AS results,
             count(*) FILTER (WHERE cache_key LIKE 'w|%')::int AS markers,
             round(coalesce(sum(bytes) FILTER (WHERE cache_key NOT LIKE 'w|%'), 0) / 1048576.0, 2) AS mb,
             round(coalesce(avg(bytes) FILTER (WHERE cache_key NOT LIKE 'w|%'), 0))::int AS avg_bytes,
             min(created_at) FILTER (WHERE cache_key NOT LIKE 'w|%') AS oldest,
             max(created_at) FILTER (WHERE cache_key NOT LIKE 'w|%') AS newest,
             count(*) FILTER (WHERE cache_key NOT LIKE 'w|%' AND last_used > created_at + INTERVAL '1 minute')::int AS reused_hours_later
      FROM aligned_cache`)).rows[0];
  }
  return {
    pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
    tables: tables.rows,
    alignedCache,
    sessions: sessions.rows
  };
}
