// The old studios.json seed, now applied to the database only where a seed list is given (tests and one-time
// setup); the service reads nothing from disk at startup (docs/json-to-sqlite.md).
import type { Db, Studio, StudioRepositoriesFile } from './db.ts';

export type StudiosFileEntry = Omit<Studio, 'id'> & StudioRepositoriesFile;

interface Log { log(message: string): void; error(message: string): void }

// The seed is authoritative for the studios it lists and the repositories it assigns; studios and assignments
// made in the portal are left alone. A conflict (a slug or a repository that belongs to another studio) is logged
// and skipped: it must never stop the sync.
export function syncStudiosFile(db: Db, studios: StudiosFileEntry[], log: Log = console) {
  const synced = db.syncStudios(studios);
  if (synced.skipped.length) log.error(`studios seed: skipped ${synced.skipped.join(', ')}: the slug belongs to another studio (different GitHub owner id)`);
  let repositories = { bound: [] as string[], removed: [] as string[], skipped: [] as string[] };
  try {
    repositories = db.syncStudioRepositories(studios);
  } catch (err) {
    log.error(`studios seed: repositories not synced: ${(err as Error).message}`);
  }
  if (repositories.bound.length) log.log(`studios seed: repositories assigned: ${repositories.bound.join('; ')}`);
  if (repositories.removed.length) log.log(`studios seed: repositories no longer listed, removed: ${repositories.removed.join('; ')}`);
  for (const s of repositories.skipped) log.error(`studios seed: skipped repository ${s}`);
  return { studios: synced, repositories };
}
