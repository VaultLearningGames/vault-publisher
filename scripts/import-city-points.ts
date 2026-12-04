// One-time import of the analytics map's city points (src/analytics/cities.json) into the city_points table, so
// the service reads them from the database. Idempotent: the table is replaced with the file's points, so a re-run
// with the same file changes nothing. Run it on staging and production before deploying the code that drops the
// file (docs/json-to-sqlite.md):
//
//   node scripts/import-city-points.ts src/analytics/cities.json --db PATH   (PATH: $DB_PATH or data/publisher.db)
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Db } from '../src/db.ts';
import { cityKey } from '../src/analytics/cities.ts';

// A cities.json file: an object mapping "COUNTRY|city" to [x, y]. Keys are re-derived with cityKey so an entry
// that wouldn't be found the way the map looks it up (accents, case) is fixed on the way in.
export function parseCityPoints(raw: unknown): Record<string, [number, number]> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('the file must be a JSON object');
  const out: Record<string, [number, number]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(value) || value.length !== 2 || !value.every((n) => typeof n === 'number' && Number.isFinite(n))) {
      throw new Error(`"${key}": the point must be [x, y] of finite numbers`);
    }
    const [countryId, ...cityParts] = key.split('|');
    const city = cityParts.join('|');
    if (!countryId || !city) throw new Error(`"${key}": the key must be COUNTRY|city`);
    out[cityKey(countryId, city)] = [value[0], value[1]];
  }
  return out;
}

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
