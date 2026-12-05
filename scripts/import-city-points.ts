// Import the analytics map's city points (src/analytics/cities.json) into the city_points table. Deployments
// don't need this: opening a database file seeds the table from the bundled file when it is empty (db.ts, the
// v19 seed). This is the operator's tool for the same job — to seed a database before a deploy, or to re-import
// after a change to the file. Idempotent: the table is replaced with the file's points, so a re-run with the
// same file changes nothing.
//
//   node scripts/import-city-points.ts src/analytics/cities.json --db PATH   (PATH: $DB_PATH or data/publisher.db)
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Db } from '../src/db.ts';
import { parseCityPoints } from '../src/analytics/cities.ts';

export { parseCityPoints };

// Reads the file and replaces the table's points with it. Returns how many were stored.
export function importCityPoints(db: Db, file: string): number {
  return db.setCityPoints(parseCityPoints(JSON.parse(readFileSync(file, 'utf8'))));
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, options: { db: { type: 'string' } }, allowPositionals: true });
  const file = positionals[0] ?? 'src/analytics/cities.json';
  const dbPath = values.db ?? env.DB_PATH ?? 'data/publisher.db';
  const db = new Db(dbPath);
  try {
    console.log(`${importCityPoints(db, file)} city points imported from ${file} into ${dbPath}`);
    return 0;
  } finally {
    db.sqlite.close();
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
