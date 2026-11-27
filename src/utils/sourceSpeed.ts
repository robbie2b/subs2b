import { keepAlive } from './background';
import { getProviderSpeeds, ProviderSpeed } from '../storage/usageStore';
import { Logger } from './logger';
import { loadSpeedsSnapshot, saveSpeedsSnapshot } from '../storage/speedsSnapshotStore';

/**
 * How fast each source usually answers (from the latest searches), for the dynamic timeout: a source the user ranks
 * higher than the one with the good subtitle is waited for only as long as it usually takes. Read in the background and
 * kept in memory; until it is known (a new server instance) the callers use a fixed fallback.
 */

const REFRESH_MS = 10 * 60 * 1000;
const known = new Map<string, { at: number; speeds: Map<string, ProviderSpeed> }>();
/** a refresh (snapshot, then the full computation) is under way for this profile */
const refreshing = new Set<string>();
/** counts the speeds set from outside, so a read that was under way while they were set does not overwrite them */
const versions = new Map<string, number>();

/** What is known now (maybe nothing), and a refresh in the background when it is old */
export function sourceSpeeds(configKey: string | undefined): Map<string, ProviderSpeed> | null {
  if (!configKey) return null;
  const entry = known.get(configKey);
  if ((!entry || Date.now() - entry.at > REFRESH_MS) && !refreshing.has(configKey)) {
    refreshing.add(configKey);
    const versionAtStart = versions.get(configKey) ?? 0;
    // (what was set while the read was under way is newer than the read: it is not overwritten)
    const unchanged = () => (versions.get(configKey) ?? 0) === versionAtStart;
    keepAlive((async () => {
      try {
        // A new instance has nothing: the small snapshot that another instance left is read first (one row), so the
        // first list already has statistics; the full computation (150 searches) follows in the background.
        if (!entry) {
          const t0 = Date.now();
          const snap = await loadSpeedsSnapshot(configKey);
          Logger.info(`[SPEEDS] snapshot ${snap ? `found (made ${Math.round((Date.now() - snap.at) / 1000)} s ago)` : 'not found'} in ${Date.now() - t0} ms`);
          if (snap && unchanged() && !known.has(configKey)) known.set(configKey, { at: snap.at, speeds: snap.speeds });
        }
        const t1 = Date.now();
        const speeds = await getProviderSpeeds(configKey);
        Logger.info(`[SPEEDS] statistics computed in ${Date.now() - t1} ms (${speeds.size} sources)`);
        // (an empty result, with nothing stored to compute from, does not replace statistics another instance left)
        if (unchanged() && (speeds.size > 0 || !known.has(configKey))) {
          known.set(configKey, { at: Date.now(), speeds });
          await saveSpeedsSnapshot(configKey, speeds);
        }
      } catch (err) {
        Logger.warn('Source speeds could not be read', { reason: err instanceof Error ? err.message : String(err) });
      } finally {
        refreshing.delete(configKey);
      }
    })());
  }
  return entry ? entry.speeds : null;
}

/**
 * The speeds, waiting a moment for them when this instance has none yet. The wait ends as soon as there is something
 * (the snapshot of another instance, a few ms away) and never lasts longer than `maxWaitMs`.
 */
export async function awaitSourceSpeeds(configKey: string | undefined, maxWaitMs = 250): Promise<Map<string, ProviderSpeed> | null> {
  const now = sourceSpeeds(configKey);
  if (now || !configKey) return now;
  const started = Date.now();
  while (Date.now() - started < maxWaitMs && !known.has(configKey) && refreshing.has(configKey)) await new Promise(r => setTimeout(r, 10));
  return known.get(configKey)?.speeds ?? null;
}

/** For tests */
export function setSourceSpeeds(configKey: string, speeds: Map<string, ProviderSpeed>): void {
  versions.set(configKey, (versions.get(configKey) ?? 0) + 1);
  known.set(configKey, { at: Date.now(), speeds });
}

export function clearSourceSpeeds(): void {
  known.clear();
}
