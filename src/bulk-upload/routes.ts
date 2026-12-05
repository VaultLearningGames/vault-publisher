// Bulk game upload: CSV template download, dry-run validation, and bulk create.
// Vault staff (vault.content.edit) can bulk upload for any studio; studio members
// (studio.edit) can bulk upload for their own studio only.
// Failure behaviour: all-or-nothing (reject the whole file if any row is invalid).

import type { Context, Hono } from 'hono';
import { fail, jsonBody } from '../app.ts';
import type { Db, Studio, User } from '../db.ts';
import { isListingSlug } from '../listings.ts';
import { inheritedListing, normalize, problems, type ListingFields } from '../listings.ts';
import { templateCsv, type BulkRow } from './schema.ts';
import { parseUploadBytes, type ParsedRow } from './parse.ts';
import type { PortalDeps } from '../portal/routes.ts';
import type { ListingHelpers } from '../portal/listings.ts';

// The maximum size of an uploaded spreadsheet accepted in one request (1 MB is plenty for 200 rows).
const MAX_UPLOAD_BYTES = 1024 * 1024;

// Per-row validation result for the dry-run response.
export interface RowResult {
  row: number;
  slug: string;
  title: string;
  ok: boolean;
  errors: string[];
}

// Builds the listing draft a row becomes. Dry-run validation and the actual create MUST use this
// one function, so "every row is valid" in the preview means the create writes exactly what was
// validated. When a target studio is known, an empty "made by" defaults to the studio's name — the
// same rule the single-game path uses (src/listings.ts).
function buildDraft(row: BulkRow, studioName?: string): ListingFields {
  return inheritedListing(normalize({
    title: row.title,
    short_description: row.short_description,
    about: row.about,
    makers: row.makers.length ? row.makers : (studioName ? [studioName] : []),
    grades: row.grades,
    subjects: row.subjects,
    topics: row.topics,
    play_url: row.play_url,
    embed: row.embed,
  }));
}

// Validates all parsed rows against the database and against each other. Returns per-row results
// (ok + errors) and a boolean for whether the whole file is valid. `studioName` (the studio the
// upload targets, when known) is applied to the draft exactly as createAll will apply it.
export function validateRows(db: Db, rows: ParsedRow[], studioName?: string): { results: RowResult[]; allValid: boolean } {
  const results: RowResult[] = [];
  const seenSlugs = new Map<string, number>(); // slug -> first row number

  // All existing listings' slugs, page addresses, and aliases (for clash detection).
  const existing = db.listings();
  const taken = new Map<string, string>(); // address -> slug of the listing that has it
  for (const l of existing) {
    taken.set(l.slug, l.slug);
    if (l.draft.page_address) taken.set(l.draft.page_address, l.slug);
    for (const a of l.draft.aliases) taken.set(a, l.slug);
  }

  for (const pr of rows) {
    const errors: string[] = [];
    const slug = pr.row_?.slug ?? '';
    const title = pr.row_?.title ?? '';

    if (!pr.ok) {
      // Field-level errors from mapRow.
      for (const e of pr.errors ?? []) errors.push(e.message);
      results.push({ row: pr.row, slug, title, ok: false, errors });
      continue;
    }

    const row = pr.row_!;

    // The page address must be a valid slug (lowercase letters, numbers and dashes; not
    // starting or ending in a dash; at most 64 characters) — the same check the single-game
    // path applies before db.createListing. Without it a slug like "my game", "foo/bar" or
    // ".." would be written straight to the database.
    if (!isListingSlug(slug)) {
      errors.push('The page address can use lowercase letters, numbers and dashes.');
    } else if (db.listing(slug)) {
      errors.push('The slug is already taken by an existing listing.');
    } else if (taken.has(slug)) {
      errors.push('The slug is already used as a page address or alias by ' + taken.get(slug) + '.');
    }

    // Duplicate within this upload (only worth reporting for an otherwise-usable slug).
    if (isListingSlug(slug)) {
      if (seenSlugs.has(slug)) {
        errors.push('The slug appears more than once in this file (first on row ' + seenSlugs.get(slug) + ').');
      } else {
        seenSlugs.set(slug, pr.row);
      }
    }

    // Field-level validation using the existing problems() function, on the exact draft createAll
    // will write (same builder, same studio default).
    const draft = buildDraft(row, studioName);
    for (const e of problems(draft, { forPublish: false, cdnReady: false })) {
      errors.push(e);
    }

    results.push({ row: pr.row, slug, title, ok: errors.length === 0, errors });
  }

  return { results, allValid: results.every((r) => r.ok) };
}

// The uploaded file's name from a request body, defaulting to a CSV name.
function uploadName(b: Record<string, unknown>): string {
  return typeof b.name === 'string' && b.name ? b.name : 'upload.csv';
}

// The uploaded file's bytes from a request body. The portal sends { name, data } where `data` is
// the file's base64 (so a binary .xlsx survives the JSON transport); a plain { csv } string is
// also accepted (CSV call sites and tests). Enforces the size cap here, before parsing.
function uploadBytes(b: Record<string, unknown>): Uint8Array {
  let bytes: Uint8Array | undefined;
  if (typeof b.data === 'string' && b.data.length) {
    let buf: Buffer;
    try { buf = Buffer.from(b.data, 'base64'); } catch { fail(400, 'The file could not be read.'); }
    bytes = buf!;
  } else if (typeof b.csv === 'string' && b.csv.length) {
    bytes = Buffer.from(b.csv, 'utf8');
  }
  if (!bytes || bytes.length === 0) fail(400, 'The file content is missing.');
  if (bytes.length > MAX_UPLOAD_BYTES) fail(413, 'The file is too large (max 1 MB).');
  return bytes;
}

// Reads the upload from the request body as { name, bytes }.
async function readUpload(c: Context): Promise<{ name: string; bytes: Uint8Array }> {
  const b = await jsonBody(c);
  return { name: uploadName(b), bytes: uploadBytes(b) };
}

export function registerBulkUpload(app: Hono, h: ListingHelpers) {
  const { db } = h;

  // Who may bulk upload: a vault user who can edit game/studio content, or a member who can edit
  // at least one studio (the same rights as adding a single game). isStaff is broader — a vault
  // user with, say, only vault.users.maintain must not be able to create listings here.
  const canBulkUpload = (u: User) => h.vaultCan(u, 'vault.content.edit') || db.studios().some((s) => h.studioCan(u, s, 'studio.edit'));

  // Download the template CSV.
  app.get('/portal/api/bulk-upload/template', (c) => {
    const u = h.apiUser(c);
    if (!canBulkUpload(u)) fail(403, 'Only Vault staff who can edit game/studio content, and studio members who can edit, can bulk upload.');
    return c.body(templateCsv(), 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="bulk-game-template.csv"',
    });
  });

  // Dry-run: validate the uploaded spreadsheet and return per-row results. Writes nothing. When a
  // target studio is supplied, it is applied to the draft exactly as the create will, so the
  // preview is faithful ("all rows valid" ⇒ the create writes precisely what was validated).
  app.post('/portal/api/bulk-upload/dry-run', async (c) => {
    const u = h.apiUser(c);
    if (!canBulkUpload(u)) fail(403, 'Only Vault staff who can edit game/studio content, and studio members who can edit, can bulk upload.');

    const b = await jsonBody(c);
    const name = uploadName(b);
    const bytes = uploadBytes(b);
    const parsed = parseUploadBytes(name, bytes);
    if (!parsed.ok) {
      return c.json({ ok: false, errors: parsed.errors }, 400);
    }

    // An optional target studio (slug) — from the studio page's dialog, or the vault page's select.
    const studio = db.studioBySlug(String(b.studio ?? ''));
    const { results, allValid } = validateRows(db, parsed.rows!, studio ? studio.name : undefined);
    return c.json({ ok: true, allValid, results });
  });

  // Shared create logic: validate all rows, then create them all in one transaction, so a failure
  // part-way (a constraint, a DB error) rolls every earlier insert back and keeps the whole
  // upload all-or-nothing.
  function createAll(s: Studio, u: User, name: string, bytes: Uint8Array) {
    const parsed = parseUploadBytes(name, bytes);
    if (!parsed.ok) fail(400, parsed.errors!.map((e) => e.message).join(' '));

    const { results, allValid } = validateRows(db, parsed.rows!, s.name);
    if (!allValid) {
      const bad = results.filter((r) => !r.ok);
      const msg = bad.map((r) => 'Row ' + r.row + ' (' + (r.slug || r.title || '?') + '): ' + r.errors.join('; ')).join(' ');
      fail(400, msg);
    }

    const created: string[] = [];
    const actor = h.actor(u);
    db.sqlite.exec('BEGIN');
    try {
      for (const pr of parsed.rows!) {
        const row = pr.row_!;
        // Same builder as validateRows, with the target studio → an identical draft is written.
        const draft = buildDraft(row, s.name);
        db.createListing(s.id, row.slug, draft, actor);
        db.audit(actor, 'listing.create', s.slug + ':' + row.slug, { via: 'bulk upload' });
        created.push(row.slug);
      }
      db.sqlite.exec('COMMIT');
    } catch (err) {
      db.sqlite.exec('ROLLBACK');
      throw err;
    }
    return created;
  }

  // Studio-scoped create: studio members with studio.edit, or vault staff with vault.content.edit.
  app.post('/portal/api/s/:studio/bulk-upload/create', async (c) => {
    const u = h.apiUser(c);
    const s = db.studioBySlug(c.req.param('studio'));
    if (!s) fail(404, 'unknown studio');
    const canEdit = h.vaultCan(u, 'vault.content.edit') || h.studioCan(u, s, 'studio.edit');
    if (!canEdit) fail(403, 'Only studio members who can edit, and Vault staff who can edit game/studio content, can bulk upload.');

    const { name, bytes } = await readUpload(c);
    const created = createAll(s, u, name, bytes);
    return c.json({ ok: true, created }, 201);
  });

  // Vault-staff create: a vault user who can edit game/studio content only — the same permission
  // the single-game POST /portal/api/vault/listings requires — with the studio in the body.
  app.post('/portal/api/vault/bulk-upload/create', async (c) => {
    const u = h.apiUser(c);
    if (!h.vaultCan(u, 'vault.content.edit')) fail(403, 'Only Vault staff who can edit game/studio content can bulk upload here.');
    const b = await jsonBody(c);
    const s = db.studioBySlug(String(b.studio ?? ''));
    if (!s) fail(400, 'Choose a studio.');
    const name = uploadName(b);
    const bytes = uploadBytes(b);
    const created = createAll(s, u, name, bytes);
    return c.json({ ok: true, created }, 201);
  });
}