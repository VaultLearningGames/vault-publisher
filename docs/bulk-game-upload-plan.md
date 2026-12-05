# Bulk game upload plan

## Existing single-game creation entrypoint

The portal creates a new site listing (a draft) through:

- **DB call**: `db.createListing(studioId, slug, draft, actor)` in `src/db.ts`.
- **Portal handler**: `createListing(u, s, b)` in `src/portal/listings.ts` (line 429). It:
  1. Validates `slug` with `isListingSlug` (lowercase letters, numbers, dashes; 1–64 chars).
  2. Rejects a slug already taken by another listing (`db.listing(slug)`).
  3. Rejects a slug that collides with another listing's page address or alias.
  4. Normalises the draft via `normalize({ title, makers: [s.name] })` from `src/listings.ts`.
  5. Requires a non-empty `title`.
  6. Optionally links to a CDN game (`b.game`).
  7. Calls `db.createListing` and `db.audit`.

The two API endpoints that use it:
- `POST /portal/api/s/:studio/listings` — studio members with `studio.edit` or vault staff with `vault.content.edit`.
- `POST /portal/api/vault/listings` — vault staff only (chooses the studio in the body).

## Required / optional fields and validation

From `createListing` and `normalize` in `src/listings.ts`:

| Field | Required | Notes |
|-------|----------|-------|
| `slug` | **yes** | Must be a valid slug (a-z, 0-9, dash; 1–64 chars). Must not collide with an existing listing's slug, page address, or alias. |
| `title` | **yes** | Non-empty after trimming. Max 200 chars. |
| `short_description` | no | Max 600 chars. |
| `about` | no | Max 5000 chars. |
| `makers` | no | Comma-separated names. Defaults to the studio's name. |
| `grades` | no | Comma-separated grade bands (must be from `GRADES` in `listings.ts`). |
| `subjects` | no | Comma-separated subjects. |
| `topics` | no | Comma-separated topics. |
| `play_url` | no | Must be a valid `http(s)://` URL if present. |
| `embed` | no | `yes`/`no` (default `yes`). |

## How vault-staff vs studio permissions are enforced today

From `src/permissions.ts`:

- **Vault staff** (`vault.content.edit`): can create and edit listings for **any** studio.
- **Studio members** (`studio.edit`): can create and edit listings for **their own** studio only.
- The portal checks these in `listingPieces`:
  - `canEdit(u, s) = h.vaultCan(u, 'vault.content.edit') || h.studioCan(u, s, 'studio.edit')`
  - `canPublish(u) = h.vaultCan(u, 'vault.content.edit')`

The bulk upload will follow the same pattern:
- Vault staff: bulk upload for any studio (studio chosen in the request).
- Studio members with `studio.edit`: bulk upload for their own studio only.

## Where the upload UI fits

The portal is a server-rendered HTML app (`src/portal/routes.ts`). The bulk upload page:
- For **vault staff**: appears on the Vault → Games page (`/vault/listings`) as a "Bulk upload" button, alongside the existing "Add Game" form.
- For **studio members** with `studio.edit`: appears on the studio's games page as a "Bulk upload" button.

The page offers:
1. A "Download template" link (serves a CSV with the template headers).
2. A file input (accepts `.xlsx` or `.csv`).
3. An "Upload" button that calls the dry-run endpoint.
4. A per-row error preview (showing which rows are valid/invalid and why).
5. A "Create" button (enabled only when all rows are valid) that calls the create endpoint.
6. A results summary (created count).

## Spreadsheet parsing (Excel .xlsx and CSV)

The card's comment says "use xls from google sheets", so the upload accepts a spreadsheet exported
from Google Sheets: **Excel `.xlsx`** (File → Download → Microsoft Excel) **or CSV**
(File → Download → CSV).

No spreadsheet library is added as a dependency. Instead:

- `.xlsx` (which is a ZIP of XML parts) is read by a small dependency-free reader
  (`src/bulk-upload/xlsx.ts`): it unzips with Node's built-in `zlib`, then pulls the cell text out
  of the first worksheet (`xl/worksheets/sheet1.xml`), resolving shared strings
  (`xl/sharedStrings.xml`) and inline strings. It reads only the strings a bulk upload needs — no
  styles, number formats, charts, or formula evaluation.
- CSV is read by a small shared CSV parser (`src/bulk-upload/parse.ts`) that handles quoted fields
  (`""` escapes), commas and newlines inside quotes, blank lines, and a header row.
- A legacy `.xls` is rejected with a note to re-export as `.xlsx` or CSV (Google Sheets produces
  neither the legacy binary format nor anything else).

The upload transport carries the file's bytes as base64 (`{ name, data }`) so a binary `.xlsx`
survives the JSON request; a plain `{ csv }` string is also accepted for CSV. `parse.ts` picks the
format from the file's extension.

## Agreed template columns

The CSV template has these columns (in this order):

| Column | Required | Description |
|--------|----------|-------------|
| `slug` | **yes** | The game's URL slug (lowercase, numbers, dashes). |
| `title` | **yes** | The game's display title. |
| `short_description` | no | A one-line description. |
| `about` | no | A longer description. |
| `makers` | no | Comma-separated maker names. |
| `grades` | no | Comma-separated grade bands (e.g. "Grades 5-8, Grades 9-12"). |
| `subjects` | no | Comma-separated subjects. |
| `topics` | no | Comma-separated topics. |
| `play_url` | no | The game's web address (https://…). |
| `embed` | no | `yes` or `no` (default `yes`). |

Header aliases (case-insensitive, trimmed):
- `slug`: `slug`, `page address`, `address`
- `title`: `title`
- `short_description`: `short description`, `short_description`
- `about`: `about`, `about this game`, `description`
- `makers`: `makers`, `made by`
- `grades`: `grades`
- `subjects`: `subjects`
- `topics`: `topics`
- `play_url`: `play url`, `play_url`, `url`
- `embed`: `embed`, `opens in player`

## Failure behaviour

**All-or-nothing** (per the card's comment "reject whole and explain errors"):
- The dry-run endpoint returns per-row results (valid/invalid + field-level errors).
- If **any** row is invalid, the create endpoint rejects the **entire** upload and returns all the errors.
- No partial creation: either all rows are created, or none are.

## Row cap

A file with more than **200 rows** (excluding the header) is rejected with a clear error.
