// The database module: a fresh database (in a temp file, as the service's is) runs every migration, and the
// city_points table (v19) holds the analytics map's points.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from '../src/db.ts';
import { cityKey } from '../src/analytics/cities.ts';

const version = (db: Db) => (db.sqlite.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
const tables = (db: Db) => (db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
const POINTS: Record<string, [number, number]> = {
  [cityKey('US', 'Madison')]: [251.7, 116.4],
  [cityKey('DE', 'Cologne')]: [519.3, 94.6],
};

describe('a fresh database', () => {
  test('runs every migration and has the city_points table', () => {
    const db = new Db(':memory:');
    assert.ok(version(db) >= 19, 'version is ' + version(db));
    assert.ok(tables(db).includes('city_points'));
    assert.deepEqual(db.cityPoints(), {});
    db.sqlite.close();
  });
});

describe('city_points', () => {
  test('setCityPoints stores the points and cityPoints reads them back', () => {
    const db = new Db(':memory:');
    assert.equal(db.setCityPoints(POINTS), 2);
    assert.deepEqual(db.cityPoints(), POINTS);
    db.sqlite.close();
  });

  test('setCityPoints is idempotent and replaces the table on a change', () => {
    const db = new Db(':memory:');
    db.setCityPoints(POINTS);
    assert.equal(db.setCityPoints(POINTS), 2); // the same points again change nothing
    assert.deepEqual(db.cityPoints(), POINTS);
    assert.equal(db.setCityPoints({}), 0); // an empty set clears the table
    assert.deepEqual(db.cityPoints(), {});
    db.sqlite.close();
  });

  test('the points survive a restart of the database file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-publisher-cities-'));
    try {
      const path = join(dir, 'publisher.db');
      const first = new Db(path);
      first.setCityPoints(POINTS);
      first.sqlite.close();
      const second = new Db(path);
      assert.deepEqual(second.cityPoints(), POINTS);
      second.sqlite.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
