import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../src/db.ts';
import { EMPTY_LISTING } from '../src/listings.ts';
import { readFeatured } from '../src/featured.ts';
import { fieldsFromCatalog, fetchProductionCatalog, importProductionContent, type CatalogGame, type ProductionCatalog } from '../src/portal/import-production.ts';

// A minimal valid catalog game entry (all optional/empty fields at their defaults).
function game(slug: string, studio: string, overrides: Partial<CatalogGame> = {}): CatalogGame {
  return {
    slug, title: slug, studio: { slug, name: studio, url: null },
    makers: [studio], short_description: '', about: '', grades: [], subjects: [], topics: [],
    standards: [], related_curriculum: '', gameplay_video: '', hero_image: '', thumb_image: '',
    screenshots: [], card_title: slug, card_excerpt: '', card_categories: [], card_tags: [],
    seo_title: slug, seo_description: '', created_at: '2026-01-01T00:00:00Z',
    page_address: slug, aliases: [], page_layout: 'standard', theme: 'light',
    hero_background: null, logo_image: null,
    play: { url: '', source: 'url', release: null, embed: true, fit: null, min_width: null, min_height: null },
    published_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function catalog(games: CatalogGame[], featured: { slug: string; blurb: string; image: string; sequence: number }[] = []): ProductionCatalog {
  return { version: 1, generated_at: '2026-01-01T00:00:00Z', featured, studios: [], games, images: [] };
}

describe('fieldsFromCatalog', () => {
  test('maps catalog fields to listing fields', () => {
    const g = game('wake', 'Field Day Lab', {
      title: 'Wake', short_description: 'A test game', play: { url: 'https://example.com', source: 'url', release: null, embed: false, fit: [100, 200, 300, 400, 500, 600], min_width: 320, min_height: 240 },
    });
    const f = fieldsFromCatalog(g);
    assert.equal(f.title, 'Wake');
    assert.equal(f.short_description, 'A test game');
    assert.equal(f.play_source, 'url');
    assert.equal(f.play_url, 'https://example.com');
    assert.equal(f.embed, false);
    assert.equal(f.fit, '100,200,300,400,500,600');
    assert.equal(f.min_width, 320);
    assert.equal(f.min_height, 240);
    // Defaults preserved for empty fields
    assert.equal(f.page_layout, 'standard');
    assert.equal(f.theme, 'light');
  });

  test('maps CDN play source to url with the resolved CDN address', () => {
    const g = game('aqualab', 'Field Day Lab', {
      play: { url: 'https://cdn.test/fieldday/aqualab/', source: 'cdn', release: 'v1.0', embed: true, fit: null, min_width: null, min_height: null },
    });
    const f = fieldsFromCatalog(g);
    // play_source becomes 'url': the catalog gives the resolved address, not the cdn_path, and a listing
    // with play_source 'cdn' needs a linked CDN game (which an import does not create).
    assert.equal(f.play_source, 'url');
    assert.equal(f.play_url, 'https://cdn.test/fieldday/aqualab/');
  });
});

describe('fetchProductionCatalog', () => {
  test('returns the catalog on success', async () => {
    const cat = catalog([game('wake', 'fieldday')]);
    const fetchFn = (async (url: string) => new Response(JSON.stringify(cat), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
    const result = await fetchProductionCatalog('https://prod.test/v1/catalog', fetchFn);
    assert.equal(result.games.length, 1);
    assert.equal(result.games[0].slug, 'wake');
  });

  test('throws on HTTP error', async () => {
    const fetchFn = (async () => new Response('Not Found', { status: 404 })) as typeof fetch;
    await assert.rejects(() => fetchProductionCatalog('https://prod.test/v1/catalog', fetchFn), /HTTP 404/);
  });

  test('throws on invalid response shape', async () => {
    const fetchFn = (async () => new Response(JSON.stringify({ foo: 'bar' }), { status: 200 })) as typeof fetch;
    await assert.rejects(() => fetchProductionCatalog('https://prod.test/v1/catalog', fetchFn), /Invalid/);
  });
});

describe('importProductionContent', () => {
  let db: Db;

  function setup() {
    db = new Db(':memory:');
    db.syncStudios([{ slug: 'fieldday', name: 'Field Day Lab', github_owner: 'fielddaylab', github_owner_id: '1881825' }]);
  }

  test('creates new listings from the catalog', () => {
    setup();
    const cat = catalog([
      game('wake', 'Field Day Lab', { title: 'Wake' }),
      game('aqualab', 'Field Day Lab', { title: 'Aqualab' }),
    ]);
    const summary = importProductionContent(db, cat, 'test:user');
    assert.equal(summary.listingsCreated, 2);
    assert.equal(summary.listingsUpdated, 0);
    assert.equal(summary.totalGames, 2);
    assert.ok(db.listing('wake'));
    assert.ok(db.listing('aqualab'));
    // Listings are published
    assert.ok(db.listing('wake')!.published);
    assert.equal(db.listing('wake')!.draft.title, 'Wake');
  });

  test('updates existing listings from the catalog', () => {
    setup();
    // Create a listing first
    db.createListing(db.studioBySlug('fieldday')!.id, 'wake', { ...EMPTY_LISTING, title: 'Old Title' }, 'test:user');
    const cat = catalog([game('wake', 'Field Day Lab', { title: 'New Title' })]);
    const summary = importProductionContent(db, cat, 'test:user');
    assert.equal(summary.listingsCreated, 0);
    assert.equal(summary.listingsUpdated, 1);
    assert.equal(db.listing('wake')!.draft.title, 'New Title');
  });

  test('creates studios that do not exist locally', () => {
    setup();
    const cat = catalog([game('newgame', 'New Studio', { studio: { slug: 'new-studio', name: 'New Studio', url: null } })]);
    const summary = importProductionContent(db, cat, 'test:user');
    assert.equal(summary.listingsCreated, 1);
    assert.ok(db.studioBySlug('new-studio'));
  });

  test('imports featured games', () => {
    setup();
    const cat = catalog([game('wake', 'Field Day Lab')], [
      { slug: 'wake', blurb: 'Great game', image: '', sequence: 1 },
    ]);
    const summary = importProductionContent(db, cat, 'test:user');
    assert.equal(summary.featuredImported, 1);
    const featured = readFeatured(db);
    assert.equal(featured.games.length, 1);
    assert.equal(featured.games[0].slug, 'wake');
  });

  test('skips games with invalid slugs', () => {
    setup();
    const cat = catalog([
      game('valid', 'Field Day Lab'),
      game('Invalid Slug', 'Field Day Lab'), // not a valid slug
    ]);
    const summary = importProductionContent(db, cat, 'test:user');
    assert.equal(summary.listingsCreated, 1);
    assert.ok(db.listing('valid'));
  });

  test('writes an audit row on success', () => {
    setup();
    const cat = catalog([game('wake', 'Field Day Lab'), game('aqualab', 'Field Day Lab')]);
    importProductionContent(db, cat, 'test:user');
    const audit = db.recentAudit(10);
    assert.ok(audit.some((a) => a.action === 'staging.import_production'));
  });

  test('rolls back on mid-transaction failure: nothing is written and the error propagates', () => {
    setup();
    const cat = catalog([
      game('wake', 'Field Day Lab', { title: 'Wake' }),
      game('aqualab', 'Field Day Lab', { title: 'Aqualab' }),
    ]);
    // Force publishListing to throw on the second call (the second game).
    const original = db.publishListing.bind(db);
    let calls = 0;
    db.publishListing = (id: number, by: string) => {
      calls++;
      if (calls === 2) throw new Error('simulated failure');
      return original(id, by);
    };
    assert.throws(() => importProductionContent(db, cat, 'test:user'), /simulated failure/);
    // The transaction was rolled back: neither listing exists, not even the first.
    assert.equal(db.listing('wake'), undefined);
    assert.equal(db.listing('aqualab'), undefined);
  });

  test('imported CDN listing is usable (play_source url with resolved address)', () => {
    setup();
    const cat = catalog([
      game('aqualab', 'Field Day Lab', {
        play: { url: 'https://cdn.test/fieldday/aqualab/', source: 'cdn', release: 'v1.0', embed: true, fit: null, min_width: null, min_height: null },
      }),
    ]);
    importProductionContent(db, cat, 'test:user');
    const l = db.listing('aqualab')!;
    // play_source is 'url': the listing doesn't reference a CDN game (the import doesn't link them), so
    // it must not claim play_source 'cdn' — that would need a linked game with a release to render a play link.
    assert.equal(l.draft.play_source, 'url');
    assert.equal(l.draft.play_url, 'https://cdn.test/fieldday/aqualab/');
    // The listing is published and readable.
    assert.ok(l.published);
    assert.equal(l.published!.play_url, 'https://cdn.test/fieldday/aqualab/');
  });
});
