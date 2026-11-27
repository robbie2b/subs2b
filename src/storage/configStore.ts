import fs from 'fs';
import { enableRlsSql } from './dbTools';
import path from 'path';
import bcrypt from 'bcryptjs';
import { Pool } from 'pg';
import { UserConfig } from '../types/config';
import { Logger } from '../utils/logger';
import { ENV } from '../config/env';
import { keepAlive } from '../utils/background';

interface StoredConfigRecord {
  uuid: string;
  passwordHash: string;
  config: UserConfig;
  createdAt: string;
  updatedAt: string;
}

export interface SaveConfigResult {
  success: boolean;
  error?: string;
}

export interface AuthConfigResult {
  success: boolean;
  config?: UserConfig;
  error?: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How old a cached configuration may get before it is read again from the database (ms) */
const CONFIG_RECHECK_MS = 30000;

const SELECT_CONFIG_SQL =
  'SELECT uuid, password_hash, config_data, created_at, updated_at FROM configurations WHERE LOWER(uuid) = $1';

export function isUuid(str: string): boolean {
  return typeof str === 'string' && UUID_REGEX.test(str.trim());
}

function getDataDirectory(): string {
  const custom = (process.env.DATA_DIR || ENV.DATA_DIR || '').trim();
  if (custom) return custom;
  return path.join(__dirname, '..', '..', 'data');
}

function getStoreFilePath(): string {
  return path.join(getDataDirectory(), 'configurations.json');
}

/** Converts a PostgreSQL row into a stored record */
function rowToRecord(row: any, uuid: string = String(row.uuid).toLowerCase()): StoredConfigRecord {
  return {
    uuid,
    passwordHash: row.password_hash,
    config: typeof row.config_data === 'string' ? JSON.parse(row.config_data) : row.config_data,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

/**
 * Stores each addon configuration (identified by a UUID and protected by a password).
 * Uses PostgreSQL when DATABASE_URL is set, otherwise a local JSON file. Records are cached in memory.
 * The UUID is never written to the logs: it is the credential that identifies the addon.
 */
class ConfigStorage {
  private cache: Map<string, StoredConfigRecord> = new Map();
  /** when each cached record was last checked against the database (another instance may have saved a newer one) */
  private checkedAt: Map<string, number> = new Map();
  private pool: Pool | null = null;
  private useDatabase = false;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private lastInitFailure = 0;

  public async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;
    // On Vercel a failed connection is not turned into the local-file fallback (see below): the next request tries
    // again, but not at once, so a database that is down does not make every request wait for the connection timeout
    if (process.env.VERCEL && this.lastInitFailure && Date.now() - this.lastInitFailure < 3000) {
      throw new Error('The database is not reachable right now');
    }

    this.initPromise = (async () => {
      const dbUrl = (process.env.DATABASE_URL || ENV.DATABASE_URL || '').trim();

      if (dbUrl) {
        try {
          Logger.info('Initializing PostgreSQL connection pool...');
          const isLocal = /localhost|127\.0\.0\.1/i.test(dbUrl);
          const ssl = isLocal || dbUrl.includes('sslmode=disable')
            ? false
            : { rejectUnauthorized: false };

          const pool = new Pool({
            connectionString: dbUrl,
            ssl,
            // (few connections per instance on Vercel: many instances share the database's connection limit)
            max: parseInt(process.env.PG_POOL_MAX || '', 10) || (process.env.VERCEL ? 3 : 10),
            // An idle connection is kept for 3 minutes (it was 30 s): the first query after a longer pause had to open a
            // new one, +140 ms (measured on Vercel: 160 ms against 23 ms). Not kept longer: many instances share the
            // database's connection limit. TCP keep-alive stops a quiet connection from being dropped on the way.
            idleTimeoutMillis: process.env.VERCEL ? 180000 : 30000,
            keepAlive: true,
            connectionTimeoutMillis: 10000,
            // no query may hang for ever (a lock nobody releases): it fails after 20 s, with the reason in the log
            query_timeout: 20000,
          });

          pool.on('error', (err) => {
            Logger.error('Unexpected PostgreSQL client error', err);
          });

          // Test connection and ensure table exists
          const client = await pool.connect();
          try {
            await client.query(`
              CREATE TABLE IF NOT EXISTS configurations (
                uuid VARCHAR(64) PRIMARY KEY,
                password_hash TEXT NOT NULL,
                config_data JSONB NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
              );
              CREATE INDEX IF NOT EXISTS idx_configurations_updated_at ON configurations(updated_at);
              ${enableRlsSql('configurations')};
            `);
          } finally {
            client.release();
          }

          this.pool = pool;
          this.useDatabase = true;
          Logger.info('Persistent PostgreSQL database connected and table "configurations" ready.');

          await this.warmupFromDatabase();
          await this.migrateLocalFileToDatabase();

          this.initialized = true;
          return;
        } catch (err: any) {
          this.useDatabase = false;
          if (this.pool) {
            try { await this.pool.end(); } catch {}
            this.pool = null;
          }
          if (process.env.VERCEL) {
            // A serverless instance that fell back to the local file would not find any saved configuration and would
            // answer with the default one (other lists, no keys) for as long as it lives. An error is better: the
            // player is told to try again, and the next request connects again.
            Logger.error('Failed to connect to PostgreSQL at DATABASE_URL: this request fails, the next one tries again.', err);
            this.lastInitFailure = Date.now();
            this.initPromise = null;
            throw new Error('The database is not reachable right now');
          }
          Logger.error('Failed to connect to PostgreSQL at DATABASE_URL. Falling back to local filesystem storage.', err);
        }
      }

      this.useDatabase = false;
      this.loadFromLocalFile();
      this.initialized = true;
      Logger.info('ConfigStorage running with local filesystem storage fallback.');
    })();

    return this.initPromise;
  }

  private async warmupFromDatabase(): Promise<void> {
    if (!this.pool) return;
    try {
      const res = await this.pool.query(
        'SELECT uuid, password_hash, config_data, created_at, updated_at FROM configurations'
      );
      for (const row of res.rows) {
        const record = rowToRecord(row);
        this.cache.set(record.uuid, record);
      }
      Logger.info(`Preloaded ${res.rowCount || 0} configuration(s) from PostgreSQL into memory cache.`);
    } catch (err) {
      Logger.error('Failed to warmup cache from database', err);
    }
  }

  private async migrateLocalFileToDatabase(): Promise<void> {
    if (!this.pool) return;
    try {
      const storeFile = getStoreFilePath();
      if (!fs.existsSync(storeFile)) return;

      const parsed = JSON.parse(fs.readFileSync(storeFile, 'utf-8'));
      if (!parsed || typeof parsed !== 'object') return;

      let migratedCount = 0;
      for (const v of Object.values(parsed)) {
        const rec = v as StoredConfigRecord;
        if (!rec || !rec.uuid || !rec.passwordHash || !rec.config) continue;

        const cleanUuid = rec.uuid.trim().toLowerCase();
        const existing = await this.pool.query('SELECT uuid FROM configurations WHERE LOWER(uuid) = $1', [cleanUuid]);
        if (existing.rowCount === 0) {
          await this.pool.query(
            `INSERT INTO configurations (uuid, password_hash, config_data, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (uuid) DO NOTHING`,
            [
              cleanUuid,
              rec.passwordHash,
              JSON.stringify(rec.config),
              rec.createdAt || new Date().toISOString(),
              rec.updatedAt || new Date().toISOString()
            ]
          );
          this.cache.set(cleanUuid, rec);
          migratedCount++;
        }
      }
      if (migratedCount > 0) {
        Logger.info(`Migrated ${migratedCount} local configuration(s) to PostgreSQL database.`);
      }
    } catch (err) {
      Logger.error('Local file migration to PostgreSQL encountered an error', err);
    }
  }

  private loadFromLocalFile(): void {
    try {
      const dataDir = getDataDirectory();
      const storeFile = getStoreFilePath();

      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }

      if (fs.existsSync(storeFile)) {
        const parsed = JSON.parse(fs.readFileSync(storeFile, 'utf-8'));
        if (typeof parsed === 'object' && parsed !== null) {
          for (const [k, v] of Object.entries(parsed)) {
            this.cache.set(k.toLowerCase(), v as StoredConfigRecord);
          }
        }
      }
    } catch (err) {
      Logger.error('Failed to load configurations from store file', err);
    }
  }

  private persistLocalFile(): void {
    try {
      const dataDir = getDataDirectory();
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }
      fs.writeFileSync(getStoreFilePath(), JSON.stringify(Object.fromEntries(this.cache), null, 2), 'utf-8');
    } catch (err) {
      Logger.error('Failed to persist configurations to file', err);
    }
  }

  /** Finds a record in the memory cache, then in the database (and caches it) */
  private async findRecord(cleanUuid: string): Promise<StoredConfigRecord | undefined> {
    const cached = this.cache.get(cleanUuid);
    if (cached) {
      // Several server instances (Vercel) each keep their own copy: a save reaches the others only through the database.
      // A copy older than 30 s is read again IN THE BACKGROUND: the request in hand uses the copy it has (it used to wait
      // for the read: ~160 ms in 1 list of 3, because the idle connection had been closed at 30 s, just when this fires).
      // The next request has the new copy; a save made on another instance reaches this one one request later.
      const last = this.checkedAt.get(cleanUuid);
      if (last === undefined) this.checkedAt.set(cleanUuid, Date.now());
      else if (this.useDatabase && this.pool && Date.now() - last > CONFIG_RECHECK_MS) {
        this.checkedAt.set(cleanUuid, Date.now());
        const pool = this.pool;
        const reread = (async () => {
          try {
            const res = await pool.query(SELECT_CONFIG_SQL, [cleanUuid]);
            if (res.rows.length > 0) this.cache.set(cleanUuid, rowToRecord(res.rows[0], cleanUuid));
          } catch (err: any) {
            Logger.error('Failed to refresh a configuration from the database', err);
          }
        })();
        keepAlive(reread);
      }
      return this.cache.get(cleanUuid) ?? cached;
    }

    if (this.useDatabase && this.pool) {
      try {
        const res = await this.pool.query(SELECT_CONFIG_SQL, [cleanUuid]);
        if (res.rows.length > 0) {
          const record = rowToRecord(res.rows[0], cleanUuid);
          this.cache.set(cleanUuid, record);
          return record;
        }
      } catch (err: any) {
        Logger.error('Failed to fetch a configuration from the database', err);
      }
    }
    return undefined;
  }

  /** The PostgreSQL pool when a database is in use (null with local file storage) */
  public async getPool(): Promise<Pool | null> {
    await this.initialize();
    return this.useDatabase ? this.pool : null;
  }

  public async getConfigByUuidAsync(uuid: string): Promise<UserConfig | null> {
    await this.initialize();
    const record = await this.findRecord(uuid.trim().toLowerCase());
    return record ? record.config : null;
  }

  public async saveConfigAsync(
    uuid: string,
    passwordPlain: string,
    config: UserConfig
  ): Promise<SaveConfigResult> {
    await this.initialize();

    const cleanUuid = uuid.trim().toLowerCase();

    if (!isUuid(cleanUuid)) {
      return { success: false, error: 'Invalid UUID format.' };
    }

    if (!passwordPlain || passwordPlain.trim() === '') {
      return { success: false, error: 'A password is required to save the configuration.' };
    }

    const existing = await this.findRecord(cleanUuid);

    if (existing) {
      if (!bcrypt.compareSync(passwordPlain, existing.passwordHash)) {
        return { success: false, error: 'Invalid UUID or password.' };
      }

      existing.config = config;
      existing.updatedAt = new Date().toISOString();
      this.cache.set(cleanUuid, existing);

      if (this.useDatabase && this.pool) {
        try {
          await this.pool.query(
            `UPDATE configurations
             SET config_data = $1, updated_at = NOW()
             WHERE LOWER(uuid) = $2`,
            [JSON.stringify(config), cleanUuid]
          );
        } catch (err: any) {
          const errMsg = err?.message || String(err);
          Logger.error('Failed to update a configuration in PostgreSQL', err);
          return { success: false, error: `Database write failed: ${errMsg}` };
        }
      } else {
        this.persistLocalFile();
      }

      Logger.info('Configuration updated');
      return { success: true };
    }

    const passwordHash = bcrypt.hashSync(passwordPlain, bcrypt.genSaltSync(10));
    const now = new Date().toISOString();
    this.cache.set(cleanUuid, { uuid: cleanUuid, passwordHash, config, createdAt: now, updatedAt: now });

    if (this.useDatabase && this.pool) {
      try {
        await this.pool.query(
          `INSERT INTO configurations (uuid, password_hash, config_data, created_at, updated_at)
           VALUES ($1, $2, $3, NOW(), NOW())`,
          [cleanUuid, passwordHash, JSON.stringify(config)]
        );
      } catch (err: any) {
        const errMsg = err?.message || String(err);
        Logger.error('Failed to insert a configuration into PostgreSQL', err);
        return { success: false, error: `Database write failed: ${errMsg}` };
      }
    } else {
      this.persistLocalFile();
    }

    Logger.info('Configuration created');
    return { success: true };
  }

  public async authenticateAndGetConfigAsync(
    uuid: string,
    passwordPlain: string
  ): Promise<AuthConfigResult> {
    await this.initialize();

    const cleanUuid = uuid.trim().toLowerCase();
    const invalid: AuthConfigResult = { success: false, error: 'Invalid UUID or password.' };

    if (!isUuid(cleanUuid) || !passwordPlain) {
      return invalid;
    }

    const existing = await this.findRecord(cleanUuid);
    if (!existing || !bcrypt.compareSync(passwordPlain, existing.passwordHash)) {
      return invalid;
    }

    return { success: true, config: existing.config };
  }
}

export const configStorage = new ConfigStorage();
