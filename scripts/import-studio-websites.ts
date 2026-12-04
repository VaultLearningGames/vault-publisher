// One-time import of studio-websites.json into the database (the file is no longer read at startup; its data now
// lives in studios.website). Idempotent: it fills in the website of every studio that exists and has never had one
// set, exactly as the startup seeding did (an edit made in the portal always wins, and a cleared website stays
// cleared). Run it on staging and production before deploying the code that drops the file:
//
//   node scripts/import-studio-websites.ts            # studio-websites.json, $DB_PATH or data/publisher.db
//   node scripts/import-studio-websites.ts FILE --db PATH
//
// Entries for slugs that match no studio are dead data (the seed only ever touched existing studios) and are
// reported, not imported.
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Db } from '../src/db.ts';

// The result of importing one file: the studios it set, the entries it could not use, and the entries with no studio.
export interface StudioWebsitesImport {
  set: string[];
  invalid: string[];
  unknown: string[];
}

// Applies a studio-websites.json file ({ "slug": "https://…" }) to the database. Never overrides a website the
// portal set (or cleared); running it again changes nothing.
export function importStudioWebsites(db: Db, file: string): StudioWebsitesImport {
  const websites = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  const { set, invalid } = db.seedStudioWebsites(websites);
  const unknown = Object.keys(websites).filter((slug) => !set.includes(slug) && !invalid.includes(slug) && db.studioBySlug(slug) === undefined);
  return { set, invalid, unknown };
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, options: { db: { type: 'string' } }, allowPositionals: true });
  const file = positionals[0] ?? 'studio-websites.json';
  const dbPath = values.db ?? env.DB_PATH ?? 'data/publisher.db';
  const db = new Db(dbPath);
  try {
    const r = importStudioWebsites(db, file);
    console.log(`set ${r.set.length}: ${r.set.join(', ') || 'none'}`);
    if (r.invalid.length) console.log(`skipped, not a website: ${r.invalid.join(', ')}`);
    if (r.unknown.length) console.log(`skipped, no such studio: ${r.unknown.join(', ')}`);
    return 0;
  } finally {
    db.sqlite.close();
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
