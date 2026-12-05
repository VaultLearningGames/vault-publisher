import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { portalHarness } from './portal-harness.ts';
import { TEMPLATE_HEADER } from '../src/bulk-upload/schema.ts';

const HEADER = TEMPLATE_HEADER.join(',');

// The base64 of a committed fixture, to upload through the { name, data } body the portal sends.
const b64 = (name: string) => readFileSync(new URL('./fixtures/bulk-upload/' + name, import.meta.url)).toString('base64');

function csv(rows: string[][]): string {
  return [HEADER, ...rows].join('\n') + '\n';
}

describe('bulk upload dry-run', () => {
  test('a signed-in vault staff user can download the template', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const res = await boss.get('/portal/api/bulk-upload/template');
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.startsWith(HEADER));
  });

  test('a studio maintainer can download the template', async () => {
    const h = portalHarness();
    const member = h.as('member', 'none', 'maintainer');
    const res = await member.get('/portal/api/bulk-upload/template');
    assert.equal(res.status, 200);
  });

  test('a viewer-only studio member cannot download the template', async () => {
    const h = portalHarness();
    const viewer = h.as('viewer', 'none', 'viewer');
    const res = await viewer.get('/portal/api/bulk-upload/template');
    assert.equal(res.status, 403);
  });

  test('dry-run returns ok for a valid file', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const file = csv([
      ['my-game', 'My Game', 'Short', '', 'Field Day Lab', 'Grades 5-8', 'Science', '', 'https://example.com/my-game/', 'yes'],
    ]);
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { csv: file });
    assert.equal(res.status, 200);
    const j = await res.json() as any;
    assert.equal(j.ok, true);
    assert.equal(j.allValid, true);
    assert.equal(j.results.length, 1);
    assert.equal(j.results[0].slug, 'my-game');
    assert.equal(j.results[0].ok, true);
  });

  test('dry-run reports a row with a missing title as invalid', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const file = csv([
      ['my-game', ''],
    ]);
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { csv: file });
    const j = await res.json() as any;
    assert.equal(j.ok, true);
    assert.equal(j.allValid, false);
    assert.equal(j.results[0].ok, false);
    assert.ok(j.results[0].errors.some((e: string) => e.includes('Title')));
  });

  test('dry-run detects a slug that already exists', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    // Create an existing listing first.
    h.db.createListing(h.db.studioBySlug('fieldday')!.id, 'existing-game', {
      title: 'Existing', short_description: '', about: '', makers: ['Field Day Lab'], grades: [], subjects: [], topics: [],
      standards: [], related_curriculum: '', gameplay_video: '', hero_image: '', thumb_image: '', screenshots: [],
      card_title: '', card_excerpt: '', card_categories: [], card_tags: [],
      seo_title: '', seo_description: '', page_address: '', aliases: [],
      page_layout: 'standard', theme: 'light', hero_background: null, logo_image: null,
      play_source: 'url', play_url: '', cdn_path: '', embed: true, fit: '', min_width: null, min_height: null,
    }, 'test');
    const file = csv([
      ['existing-game', 'New Game'],
    ]);
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { csv: file });
    const j = await res.json() as any;
    assert.equal(j.allValid, false);
    assert.ok(j.results[0].errors.some((e: string) => e.includes('already taken')));
  });

  test('dry-run detects duplicate slugs within the file', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const file = csv([
      ['dup-game', 'First'],
      ['dup-game', 'Second'],
    ]);
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { csv: file });
    const j = await res.json() as any;
    assert.equal(j.allValid, false);
    assert.equal(j.results[0].ok, true);
    assert.equal(j.results[1].ok, false);
    assert.ok(j.results[1].errors.some((e: string) => e.includes('more than once')));
  });

  test('dry-run reports an invalid play_url', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const file = csv([
      ['my-game', 'My Game', '', '', '', '', '', '', 'not-a-url', ''],
    ]);
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { csv: file });
    const j = await res.json() as any;
    assert.equal(j.allValid, false);
    assert.ok(j.results[0].errors.some((e: string) => e.includes('Play URL') || e.includes('https')));
  });

  test('dry-run rejects an empty file', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { csv: '' });
    assert.equal(res.status, 400);
  });

  test('dry-run accepts a real .xlsx file (Google Sheets export)', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    // Uploads go through the { name, data } body (base64) that the portal sends for binary files.
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { name: 'games.xlsx', data: b64('games.xlsx') });
    assert.equal(res.status, 200);
    const j = await res.json() as any;
    assert.equal(j.ok, true);
    assert.equal(j.allValid, true);
    // The fixture has a header, the template example row (skipped), then alpha and beta.
    assert.deepEqual(j.results.map((r: any) => r.slug), ['alpha', 'beta']);
    assert.deepEqual(j.results.map((r: any) => r.row), [3, 4]);
  });

  test('dry-run accepts the same data uploaded as a CSV', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { name: 'games.csv', data: b64('games.csv') });
    assert.equal(res.status, 200);
    const j = await res.json() as any;
    assert.equal(j.allValid, true);
    assert.deepEqual(j.results.map((r: any) => r.slug), ['alpha', 'beta']);
  });

  test('dry-run rejects an empty upload', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { name: 'empty.xlsx', data: '' });
    assert.equal(res.status, 400);
  });

  test('dry-run rejects an invalid slug format', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const file = csv([
      ['my game', 'Has A Space'],
      ['foo/bar', 'Has A Slash'],
    ]);
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { csv: file });
    const j = await res.json() as any;
    assert.equal(j.allValid, false);
    assert.ok(j.results[0].errors.some((e: string) => e.includes('page address')));
    assert.ok(j.results[1].errors.some((e: string) => e.includes('page address')));
  });

  test('dry-run rejects a slug that is too long', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const file = csv([[ 'a'.repeat(65), 'Too Long' ]]);
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { csv: file });
    const j = await res.json() as any;
    assert.equal(j.allValid, false);
    assert.ok(j.results[0].errors.some((e: string) => e.includes('page address')));
  });

  test('dry-run proves no game records are created', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const before = h.db.listings().length;
    const file = csv([
      ['new-game-1', 'New Game 1'],
      ['new-game-2', 'New Game 2'],
    ]);
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { csv: file });
    assert.equal(res.status, 200);
    const after = h.db.listings().length;
    assert.equal(before, after);
  });

  test('dry-run rejects a file with unknown headers', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const file = 'banana,title\nx,y\n';
    const res = await boss.post('/portal/api/bulk-upload/dry-run', { csv: file });
    assert.equal(res.status, 400);
  });
});

describe('bulk upload create', () => {
  test('vault staff can create listings via the studio endpoint', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const file = csv([
      ['new-game-1', 'New Game 1'],
      ['new-game-2', 'New Game 2'],
    ]);
    const res = await boss.post('/portal/api/s/fieldday/bulk-upload/create', { csv: file });
    assert.equal(res.status, 201);
    const j = await res.json() as any;
    assert.equal(j.ok, true);
    assert.deepEqual(j.created, ['new-game-1', 'new-game-2']);
    assert.ok(h.db.listing('new-game-1'));
    assert.ok(h.db.listing('new-game-2'));
  });

  test('a studio maintainer can create listings for their own studio', async () => {
    const h = portalHarness();
    const member = h.as('member', 'none', 'maintainer');
    const file = csv([
      ['studio-game', 'Studio Game'],
    ]);
    const res = await member.post('/portal/api/s/fieldday/bulk-upload/create', { csv: file });
    assert.equal(res.status, 201);
    assert.ok(h.db.listing('studio-game'));
  });

  test('a studio viewer cannot create listings', async () => {
    const h = portalHarness();
    const viewer = h.as('viewer', 'none', 'viewer');
    const file = csv([
      ['viewer-game', 'Viewer Game'],
    ]);
    const res = await viewer.post('/portal/api/s/fieldday/bulk-upload/create', { csv: file });
    assert.equal(res.status, 403);
  });

  test('a studio member cannot create listings for another studio', async () => {
    const h = portalHarness();
    // 'member' is a maintainer of 'fieldday' but not of 'ucalgary'.
    const member = h.as('member', 'none', 'maintainer');
    const file = csv([
      ['other-studio-game', 'Other Studio Game'],
    ]);
    const res = await member.post('/portal/api/s/ucalgary/bulk-upload/create', { csv: file });
    assert.equal(res.status, 403);
  });

  test('vault staff can create listings via the vault endpoint', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const file = csv([
      ['vault-game', 'Vault Game'],
    ]);
    const res = await boss.post('/portal/api/vault/bulk-upload/create', { csv: file, studio: 'fieldday' });
    assert.equal(res.status, 201);
    const j = await res.json() as any;
    assert.deepEqual(j.created, ['vault-game']);
    assert.ok(h.db.listing('vault-game'));
  });

  test('a non-staff user cannot use the vault endpoint', async () => {
    const h = portalHarness();
    const member = h.as('member', 'none', 'maintainer');
    const file = csv([
      ['vault-game-2', 'Vault Game 2'],
    ]);
    const res = await member.post('/portal/api/vault/bulk-upload/create', { csv: file, studio: 'fieldday' });
    assert.equal(res.status, 403);
  });

  test('a vault user without vault.content.edit cannot bulk-create via the vault endpoint', async () => {
    const h = portalHarness();
    // Vault staff (isStaff true) but WITHOUT vault.content.edit — the single-game vault path
    // requires content.edit, so the bulk path must too.
    const people = h.as('people-admin', ['vault.users.maintain']);
    const file = csv([['game-by-people-admin', 'Game By People Admin']]);
    const res = await people.post('/portal/api/vault/bulk-upload/create', { csv: file, studio: 'fieldday' });
    assert.equal(res.status, 403);
    assert.ok(!h.db.listing('game-by-people-admin'));
  });

  test('a vault user without vault.content.edit cannot dry-run or download the template', async () => {
    const h = portalHarness();
    const people = h.as('people-admin', ['vault.users.maintain']);
    assert.equal((await people.post('/portal/api/bulk-upload/dry-run', { csv: csv([['g', 'G']]) })).status, 403);
    assert.equal((await people.get('/portal/api/bulk-upload/template')).status, 403);
  });

  test('mid-file failure rolls back: earlier rows are not left behind', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const before = h.db.listings().length;
    // Force the second create to fail part-way, so the first insert must be rolled back.
    const realCreate = h.db.createListing.bind(h.db);
    let n = 0;
    h.db.createListing = (studioId: number, slug: string, draft: unknown, by: string) => {
      n++;
      if (n === 2) throw new Error('simulated mid-file DB failure');
      return realCreate(studioId, slug, draft as never, by);
    };
    const file = csv([
      ['roll-a', 'Roll A'],
      ['roll-b', 'Roll B'],
    ]);
    // A mid-file throw becomes a 500 via onError; the transaction must have rolled back row 1.
    const res = await boss.post('/portal/api/s/fieldday/bulk-upload/create', { csv: file });
    assert.equal(res.status, 500);
    assert.equal(h.db.listings().length, before);
    assert.ok(!h.db.listing('roll-a'));
    assert.ok(!h.db.listing('roll-b'));
  });

  test('all-or-nothing: a file with one invalid row creates nothing', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const before = h.db.listings().length;
    const file = csv([
      ['valid-game', 'Valid Game'],
      ['', 'Missing Slug'],
    ]);
    const res = await boss.post('/portal/api/s/fieldday/bulk-upload/create', { csv: file });
    assert.equal(res.status, 400);
    const after = h.db.listings().length;
    assert.equal(before, after);
  });

  test('a duplicate slug in the file is rejected', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const file = csv([
      ['dup-game', 'First'],
      ['dup-game', 'Second'],
    ]);
    const res = await boss.post('/portal/api/s/fieldday/bulk-upload/create', { csv: file });
    assert.equal(res.status, 400);
    assert.ok(!h.db.listing('dup-game'));
  });

  test('a slug that already exists is rejected', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    h.db.createListing(h.db.studioBySlug('fieldday')!.id, 'existing', {
      title: 'Existing', short_description: '', about: '', makers: ['Field Day Lab'], grades: [], subjects: [], topics: [],
      standards: [], related_curriculum: '', gameplay_video: '', hero_image: '', thumb_image: '', screenshots: [],
      card_title: '', card_excerpt: '', card_categories: [], card_tags: [],
      seo_title: '', seo_description: '', page_address: '', aliases: [],
      page_layout: 'standard', theme: 'light', hero_background: null, logo_image: null,
      play_source: 'url', play_url: '', cdn_path: '', embed: true, fit: '', min_width: null, min_height: null,
    }, 'test');
    const file = csv([
      ['existing', 'New Game'],
    ]);
    const res = await boss.post('/portal/api/s/fieldday/bulk-upload/create', { csv: file });
    assert.equal(res.status, 400);
  });

  test('an over-cap file is rejected', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const lines = [TEMPLATE_HEADER.join(',')];
    for (let i = 0; i < 201; i++) lines.push('game-' + i + ',Game ' + i);
    const file = lines.join('\n') + '\n';
    const res = await boss.post('/portal/api/s/fieldday/bulk-upload/create', { csv: file });
    assert.equal(res.status, 400);
    assert.ok(h.db.listings().length === 0);
  });
});

describe('bulk upload UI', () => {
  test('vault staff see the bulk upload dialog on the vault listings page', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const res = await boss.get('/vault/listings');
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes('id="bulk-upload"'), 'bulk upload dialog is present');
    assert.ok(body.includes('bulk-upload-dry-run'), 'dry-run button is present');
    assert.ok(body.includes('bulk-upload-create'), 'create button is present');
    assert.ok(body.includes('bulk-upload-results'), 'results area is present');
    assert.ok(body.includes('bulk-upload/template'), 'template download link is present');
  });

  test('a studio maintainer sees the bulk upload dialog on the studio page', async () => {
    const h = portalHarness();
    const member = h.as('member', 'none', 'maintainer');
    const res = await member.get('/s/fieldday');
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes('id="bulk-upload"'), 'bulk upload dialog is present');
    assert.ok(body.includes('data-studio="fieldday"'), 'studio slug is in the dialog');
  });

  test('a studio viewer does not see the bulk upload dialog on the studio page', async () => {
    const h = portalHarness();
    const viewer = h.as('viewer', 'none', 'viewer');
    const res = await viewer.get('/s/fieldday');
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(!body.includes('id="bulk-upload"'), 'bulk upload dialog is absent for viewers');
  });

  test('a non-member does not see the bulk upload dialog on the studio page', async () => {
    const h = portalHarness();
    // 'outsider' is not a member of any studio.
    const outsider = h.as('outsider');
    const res = await outsider.get('/s/fieldday');
    // They get a 404 (unknown studio) since they're not a member.
    assert.equal(res.status, 404);
  });

  test('the dry-run button is disabled initially', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const res = await boss.get('/vault/listings');
    const body = await res.text();
    assert.ok(body.includes('id="bulk-upload-dry-run" disabled'), 'dry-run button starts disabled');
    assert.ok(body.includes('id="bulk-upload-create" disabled'), 'create button starts disabled');
  });
});

describe('bulk upload end-to-end', () => {
  test('happy path: template → upload → dry-run → create', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');

    // 1. Download the template.
    const tplRes = await boss.get('/portal/api/bulk-upload/template');
    assert.equal(tplRes.status, 200);
    const template = await tplRes.text();
    assert.ok(template.startsWith(TEMPLATE_HEADER.join(',')));

    // 2. Build a CSV from the template: drop the example row, add two real rows.
    const headerLine = template.split('\n')[0];
    const csv = [
      headerLine,
      'e2e-game-1,E2E Game 1,First game,,Field Day Lab,Grades 5-8,Science,,https://example.com/e2e-1/,yes',
      'e2e-game-2,E2E Game 2,Second game,,Field Day Lab,Grades 9-12,Math,,https://example.com/e2e-2/,no',
    ].join('\n') + '\n';

    // 3. Dry-run: both rows should be valid.
    const dryRes = await boss.post('/portal/api/bulk-upload/dry-run', { csv });
    assert.equal(dryRes.status, 200);
    const dry = await dryRes.json() as any;
    assert.equal(dry.ok, true);
    assert.equal(dry.allValid, true);
    assert.equal(dry.results.length, 2);
    assert.ok(dry.results.every((r: any) => r.ok));

    // 4. Create: both listings should be created.
    const createRes = await boss.post('/portal/api/s/fieldday/bulk-upload/create', { csv });
    assert.equal(createRes.status, 201);
    const created = await createRes.json() as any;
    assert.equal(created.ok, true);
    assert.deepEqual(created.created, ['e2e-game-1', 'e2e-game-2']);

    // 5. Verify the listings exist in the database.
    const l1 = h.db.listing('e2e-game-1');
    const l2 = h.db.listing('e2e-game-2');
    assert.ok(l1, 'e2e-game-1 exists');
    assert.ok(l2, 'e2e-game-2 exists');
    assert.equal(l1!.draft.title, 'E2E Game 1');
    assert.equal(l2!.draft.title, 'E2E Game 2');
    assert.equal(l1!.draft.play_url, 'https://example.com/e2e-1/');
    assert.equal(l2!.draft.embed, false);
  });

  test('an empty "made by" defaults to the studio, and the dry-run matches the create', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const studioName = h.db.studioBySlug('fieldday')!.name;

    // A row with no "made by" value (empty makers column).
    const file = csv([['default-makers-game', 'Default Makers', '', '', '', 'Grades 5-8', '', '', '', '']]);

    // Dry-run for that studio: valid, and the studio default is applied exactly as create will.
    const dry = await (await boss.post('/portal/api/bulk-upload/dry-run', { csv: file, studio: 'fieldday' })).json() as any;
    assert.equal(dry.allValid, true);

    // Create writes "made by" = the studio's name — the same draft the preview validated.
    const createRes = await boss.post('/portal/api/s/fieldday/bulk-upload/create', { csv: file });
    assert.equal(createRes.status, 201);
    const made = h.db.listing('default-makers-game')!;
    assert.deepEqual(made.draft.makers, [studioName]);
  });

  test('end-to-end: upload a real .xlsx and create the listings', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const upload = { name: 'games.xlsx', data: b64('games.xlsx') };

    const dryRes = await boss.post('/portal/api/bulk-upload/dry-run', upload);
    assert.equal(dryRes.status, 200);
    const dry = await dryRes.json() as any;
    assert.equal(dry.allValid, true);

    const createRes = await boss.post('/portal/api/s/fieldday/bulk-upload/create', upload);
    assert.equal(createRes.status, 201);
    const created = await createRes.json() as any;
    assert.deepEqual(created.created, ['alpha', 'beta']);

    const alpha = h.db.listing('alpha');
    const beta = h.db.listing('beta');
    assert.ok(alpha && beta, 'both listings exist');
    assert.equal(alpha!.draft.title, 'Alpha Game');
    assert.equal(beta!.draft.embed, false); // the fixture's beta row has embed "no"
  });

  test('mixed valid/invalid: the whole file is rejected and nothing is created', async () => {
    const h = portalHarness();
    const boss = h.as('boss', 'admin');
    const before = h.db.listings().length;

    const csv = [
      TEMPLATE_HEADER.join(','),
      'valid-game-1,Valid Game 1',
      ',Missing Slug Row',  // empty slug → invalid
      'valid-game-2,Valid Game 2',
    ].join('\n') + '\n';

    // Dry-run: one row invalid.
    const dryRes = await boss.post('/portal/api/bulk-upload/dry-run', { csv });
    const dry = await dryRes.json() as any;
    assert.equal(dry.ok, true);
    assert.equal(dry.allValid, false);
    const invalidRows = dry.results.filter((r: any) => !r.ok);
    assert.equal(invalidRows.length, 1);

    // Create: rejected (all-or-nothing).
    const createRes = await boss.post('/portal/api/s/fieldday/bulk-upload/create', { csv });
    assert.equal(createRes.status, 400);

    // Nothing was created.
    const after = h.db.listings().length;
    assert.equal(before, after);
    assert.ok(!h.db.listing('valid-game-1'), 'valid-game-1 was not created');
    assert.ok(!h.db.listing('valid-game-2'), 'valid-game-2 was not created');
  });
});