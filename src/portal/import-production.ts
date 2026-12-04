// Import production content into the staging portal's database. Fetches the production portal's public
// catalog (GET /v1/catalog) and writes the listings and featured games into the local (staging) database.
// The staging portal is for previewing: its content is replaced from production, and this gives a person a
// button to do it on demand rather than waiting for the daily sync.
import type { Db } from '../db.ts';
import type { ListingFields } from '../listings.ts';
import { EMPTY_LISTING } from '../listings.ts';
import { isSlug } from '../paths.ts';
import { normalizeFeatured, saveFeatured } from '../featured.ts';
import type { CardTag } from './listing-enums.ts';

export interface CatalogGame {
  slug: string;
  title: string;
  studio: { slug: string; name: string; url: string | null };
  makers: string[];
  short_description: string;
  about: string;
  grades: string[];
  subjects: string[];
  topics: string[];
  standards: string[];
  related_curriculum: string;
  gameplay_video: string;
  hero_image: string;
  thumb_image: string;
  screenshots: string[];
  card_title: string;
  card_excerpt: string;
  card_categories: CardTag[];
  card_tags: CardTag[];
  seo_title: string;
  seo_description: string;
  created_at: string;
  page_address: string;
  aliases: string[];
  page_layout: string;
  theme: string;
  hero_background: string | null;
  logo_image: string | null;
  play: {
    url: string;
    source: 'url' | 'cdn';
    release: string | null;
    embed: boolean;
    fit: number[] | null;
    min_width: number | null;
    min_height: number | null;
  };
  published_at: string | null;
}

export interface CatalogFeatured {
  slug: string;
  blurb: string;
  image: string;
  sequence: number;
}

export interface ProductionCatalog {
  version: number;
  generated_at: string;
  featured: CatalogFeatured[];
  studios: { slug: string; name: string; url: string | null }[];
  games: CatalogGame[];
  images: unknown[];
}

export interface ImportSummary {
  listingsCreated: number;
  listingsUpdated: number;
  featuredImported: number;
  totalGames: number;
}

// Map a production catalog game entry back to the listing's stored fields. The catalog is a projection of
// ListingFields (catalogEntry in listings.ts); the reverse mapping loses cdn_path (folded into play.url) and
// the raw fit string (split into an array), which is acceptable for a staging preview copy.
// When the catalog reports play_source 'cdn', we keep it as 'url' with the resolved CDN URL: the catalog's
// play.url already resolves cdn_path, and a staging listing with play_source 'cdn' but an empty cdn_path and
// no linked game would not render a working play link (catalogGame needs a linked game with a current release).
export function fieldsFromCatalog(g: CatalogGame): ListingFields {
  const base = { ...EMPTY_LISTING };
  return {
    ...base,
    title: g.title,
    short_description: g.short_description,
    about: g.about,
    makers: g.makers,
    grades: g.grades,
    subjects: g.subjects,
    topics: g.topics,
    standards: g.standards,
    related_curriculum: g.related_curriculum,
    gameplay_video: g.gameplay_video,
    hero_image: g.hero_image,
    thumb_image: g.thumb_image,
    screenshots: g.screenshots,
    card_title: g.card_title,
    card_excerpt: g.card_excerpt,
    card_categories: g.card_categories,
    card_tags: g.card_tags,
    seo_title: g.seo_title,
    seo_description: g.seo_description,
    page_address: g.page_address,
    aliases: g.aliases,
    page_layout: g.page_layout,
    theme: g.theme,
    hero_background: g.hero_background,
    logo_image: g.logo_image,
    play_source: 'url',
    play_url: g.play.url,
    embed: g.play.embed,
    fit: g.play.fit ? g.play.fit.join(',') : '',
    min_width: g.play.min_width,
    min_height: g.play.min_height,
  };
}

// Fetch and validate the production catalog from the given URL.
export async function fetchProductionCatalog(url: string, fetchFn: typeof fetch = fetch): Promise<ProductionCatalog> {
  const res = await fetchFn(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Production catalog returned HTTP ${res.status}`);
  const body = (await res.json()) as Record<string, unknown>;
  if (!Array.isArray(body.games) || !Array.isArray(body.featured)) throw new Error('Invalid production catalog response');
  return body as unknown as ProductionCatalog;
}

// Import the production catalog into the local database. Creates or updates each listing (and publishes it),
// and replaces the featured games list. Returns a summary of what was done.
export function importProductionContent(db: Db, catalog: ProductionCatalog, actor: string): ImportSummary {
  let listingsCreated = 0;
  let listingsUpdated = 0;

  db.sqlite.exec('BEGIN');
  try {
    for (const g of catalog.games) {
      if (!isSlug(g.slug)) continue;
      // Find or create the studio.
      let studio = db.studioBySlug(g.studio.slug);
      if (!studio) {
        db.syncStudios([{ slug: g.studio.slug, name: g.studio.name, github_owner: '', github_owner_id: 'vault:' + g.studio.slug }], 'import');
        studio = db.studioBySlug(g.studio.slug)!;
      }
      const fields = fieldsFromCatalog(g);
      const existing = db.listing(g.slug);
      if (existing) {
        db.saveListingDraft(existing.id, fields, actor);
        db.publishListing(existing.id, actor);
        listingsUpdated++;
      } else {
        const l = db.createListing(studio.id, g.slug, fields, actor);
        db.publishListing(l.id, actor);
        listingsCreated++;
      }
    }
    // Import the featured games (replace the whole list).
    const featured = normalizeFeatured(catalog.featured);
    saveFeatured(db, { games: featured, unfeatured: [] }, actor);

    db.sqlite.exec('COMMIT');
  } catch (err) {
    db.sqlite.exec('ROLLBACK');
    throw err;
  }

  db.audit(actor, 'staging.import_production', 'production', {
    listingsCreated, listingsUpdated, totalGames: catalog.games.length, featured: catalog.featured.length,
  });

  return { listingsCreated, listingsUpdated, featuredImported: catalog.featured.length, totalGames: catalog.games.length };
}
