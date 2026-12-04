// Makes the analytics map's city points from GeoNames' cities15000 (every city of 15,000 people or more; CC BY 4.0,
// geonames.org): "<country code>|<city name>" (lowercase, accents dropped; GA4's countryId and city) to the city's
// point on public/world-map.svg (see projection.ts), stored in the city_points table (docs/json-to-sqlite.md).
// Where names repeat in a country the most populous city wins; big cities are also found by their English and other
// ASCII names (GA writes "Cologne", GeoNames "Köln"). Run once by hand against a database; nothing is downloaded
// at build or run time. The database is replaced whole (the same import as scripts/import-city-points.ts).
//   node scripts/world-cities.ts path/to/cities15000.txt [--db PATH]   (PATH: $DB_PATH or data/publisher.db;
//   the dump is from https://download.geonames.org/export/dump/cities15000.zip)
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Db } from '../src/db.ts';
import { cityKey } from '../src/analytics/cities.ts';
import { project } from '../src/analytics/projection.ts';

export function buildCityPoints(dump: string): Record<string, [number, number]> {
  const rows = dump.split('\n').filter(Boolean).map((l) => l.split('\t'))
    .map((f) => ({ name: f[1], ascii: f[2], alts: f[3], lat: +f[4], lon: +f[5], cc: f[8], pop: +f[14] }))
    .sort((a, b) => b.pop - a.pop);
  const r = (n: number) => Math.round(n * 10) / 10;
  const out: Record<string, [number, number]> = {};
  for (const c of rows) {
    const [x, y] = project(c.lon, c.lat);
    const names = [c.name, c.ascii, ...(c.pop >= 500_000 ? c.alts.split(',').filter((a) => /^[A-Za-z .'-]{3,40}$/.test(a)) : [])];
    for (const n of names) { const k = cityKey(c.cc, n); if (!(k in out)) out[k] = [r(x), r(y)]; }
  }
  return out;
}

const { values, positionals } = parseArgs({ options: { db: { type: 'string' } }, allowPositionals: true });
const dump = positionals[0];
if (!dump || positionals.length > 1) {
  console.error('usage: node scripts/world-cities.ts path/to/cities15000.txt [--db PATH]');
  process.exit(2);
}
const dbPath = values.db ?? process.env.DB_PATH ?? 'data/publisher.db';
const points = buildCityPoints(readFileSync(dump, 'utf8'));
const db = new Db(dbPath);
try {
  console.log(`${db.setCityPoints(points)} names for ${dump} stored in ${dbPath}`);
} finally {
  db.sqlite.close();
}
