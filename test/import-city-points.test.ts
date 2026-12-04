// The one-time import of the analytics map's city points into the city_points table: keys are normalized the way
// the map looks them up, the import replaces the table whole, and a re-run with the same file changes nothing.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from '../src/db.ts';
import { cityPoint } from '../src/analytics/cities.ts';
import { importCityPoints, main, parseCityPoints } from '../scripts/import-city-points.ts';

const FILE = { 'US|Madison': [251.7, 116.4], 'DE|Cologne': [519.3, 94.6], 'de|Köln': [519.3, 94.6] };

describe('parseCityPoints', () => {
  test('normalizes keys the way the map looks cities up', () => {
    const points = parseCityPoints(FILE);
    assert.deepEqual(Object.keys(points).sort(), ['DE|cologne', 'DE|koln', 'US|madison']);
    assert.deepEqual(points['US|madison'], [251.7, 116.4]);
  });

  test('bad files are refused', () => {
    assert.throws(() => parseCityPoints([]), /JSON object/);
    assert.throws(() => parseCityPoints({ 'US|x': [1] }), /US\|x/);
    assert.throws(() => parseCityPoints({ 'US|x': ['a', 'b'] }), /US\|x/);
    assert.throws(() => parseCityPoints({ 'no bar': [1, 2] }), /no bar/);
  });
});

describe('importCityPoints', () => {
  test('stores the points so the map finds cities, and re-running changes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-publisher-city-points-'));
    const file = join(dir, 'cities.json');
    writeFileSync(file, JSON.stringify(FILE), 'utf8');
    try {
      const db = new Db(':memory:');
      assert.equal(importCityPoints(db, file), 3);
      assert.deepEqual(cityPoint(db.cityPoints(), 'US', 'Madison'), [251.7, 116.4]);
      assert.deepEqual(cityPoint(db.cityPoints(), 'DE', 'Köln'), [519.3, 94.6]); // accents dropped, like cityKey
      assert.equal(importCityPoints(db, file), 3); // idempotent
      assert.equal(db.cityPoints()['DE|koln'][1], 94.6);
      db.sqlite.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('main', () => {
  test('reads the file and the database from the arguments', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-publisher-city-points-'));
    const file = join(dir, 'cities.json');
    const dbPath = join(dir, 'publisher.db');
    writeFileSync(file, JSON.stringify(FILE), 'utf8');
    try {
      assert.equal(await main([file, '--db', dbPath], {}), 0);
      const db = new Db(dbPath);
      assert.deepEqual(db.cityPoints()['US|madison'], [251.7, 116.4]);
      db.sqlite.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
