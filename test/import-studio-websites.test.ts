// The one-time import of studio-websites.json into the database: it fills in websites that have never been set,
// never overrides the portal, and is idempotent.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from '../src/db.ts';
import { importStudioWebsites, main } from '../scripts/import-studio-websites.ts';

const FILE = {
  fieldday: 'https://fielddaylab.wisc.edu/',
  vault: 'https://vaultlearninggames.org/',
  cleared: 'https://cleared.example/',
  portal: 'https://portal.example/',
  nosuch: 'https://nosuch.example/',
  bad: 'javascript:x',
};

function setup() {
  const db = new Db(':memory:');
  db.syncStudios([
    { slug: 'fieldday', name: 'Field Day Lab', github_owner: 'fielddaylab', github_owner_id: '1881825' },
    { slug: 'vault', name: 'Vault Learning Games', github_owner: 'VaultLearningGames', github_owner_id: '214136763' },
    { slug: 'cleared', name: 'Cleared', github_owner: '', github_owner_id: 'vault:cleared' },
    { slug: 'portal', name: 'Portal Set', github_owner: '', github_owner_id: 'vault:portal' },
  ]);
  db.setStudioWebsite(db.studioBySlug('portal')!.id, 'https://set.in-portal/');
  db.setStudioWebsite(db.studioBySlug('cleared')!.id, null); // cleared in the portal: stored as ''
  return db;
}

describe('importStudioWebsites', () => {
  test('fills in the never-set websites, never overrides the portal, and reports the rest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-publisher-websites-'));
    const file = join(dir, 'studio-websites.json');
    writeFileSync(file, JSON.stringify(FILE), 'utf8');
    try {
      const db = setup();
      const r = importStudioWebsites(db, file);
      assert.deepEqual(r.set, ['fieldday', 'vault']);
      assert.deepEqual(r.invalid, ['bad']);
      assert.deepEqual(r.unknown, ['nosuch']);
      assert.equal(db.studioBySlug('fieldday')!.website, 'https://fielddaylab.wisc.edu/');
      assert.equal(db.studioBySlug('vault')!.website, 'https://vaultlearninggames.org/');
      assert.equal(db.studioBySlug('portal')!.website, 'https://set.in-portal/'); // the portal's edit wins
      assert.equal(db.studioBySlug('cleared')!.website, ''); // a cleared website is not re-filled
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('is idempotent: a second run changes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-publisher-websites-'));
    const file = join(dir, 'studio-websites.json');
    writeFileSync(file, JSON.stringify(FILE), 'utf8');
    try {
      const db = setup();
      importStudioWebsites(db, file);
      const before = db.studios().map((s) => [s.slug, s.website]).sort();
      const again = importStudioWebsites(db, file);
      assert.deepEqual(again.set, []);
      assert.deepEqual(again.invalid, ['bad']);
      assert.deepEqual(again.unknown, ['nosuch']);
      assert.deepEqual(db.studios().map((s) => [s.slug, s.website]).sort(), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('main', () => {
  test('reads the file and the database from the arguments', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-publisher-websites-'));
    const file = join(dir, 'studio-websites.json');
    const dbPath = join(dir, 'publisher.db');
    writeFileSync(file, JSON.stringify({ fieldday: 'https://fielddaylab.wisc.edu/' }), 'utf8');
    try {
      const seed = new Db(dbPath); // the studio as the service's database has it
      seed.syncStudios([{ slug: 'fieldday', name: 'Field Day Lab', github_owner: 'fielddaylab', github_owner_id: '1881825' }]);
      seed.sqlite.close();
      const code = await main([file, '--db', dbPath], {});
      assert.equal(code, 0);
      const db = new Db(dbPath);
      assert.equal(db.studioBySlug('fieldday')!.website, 'https://fielddaylab.wisc.edu/');
      db.sqlite.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
