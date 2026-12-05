# Replacing the remaining JSON files with the SQLite database

The service's data lives in the SQLite database (`data/publisher.db`, replicated to GCS by Litestream) since the
original migration. What was left were a few flat files the service still reads or writes. This page is the
inventory of every tracked `.json` file, who makes it and who reads it, and the decision for each one.

The migration order below is the order the work was done in: the first data set is the one the importer was built
for first, the rest followed.

## The tracked `.json` files

| File | Producer | Consumer | Shell-script dependency | Decision |
|---|---|---|---|---|
| `studios.json` | A Vault admin edits it in git; it ships in the image (Dockerfile `COPY`). | `src/server.ts` at startup: `syncStudiosFile` creates/updates the studios it lists and the repositories it assigns (`src/studios-file.ts` → `Db.syncStudios`, `Db.syncStudioRepositories`). The portal treats those studios and repository assignments as read-only ("change them in studios.json"). `test/repo-bindings.test.ts` reads the shipped file. | none | **Migrated to SQLite.** Its rows already existed in the database (the startup sync wrote them on every boot); the startup sync, the read-only treatment and the file went away. Studios and repository assignments are managed in the portal; `source = 'file'` stays as the historical label for the studios and repositories that came from the file. |
| `studio-websites.json` | A Vault admin edits it in git; it ships in the image. | `src/server.ts` at startup: `Db.seedStudioWebsites` fills in a studio's website when it is still NULL (the portal's edits always win). | none | **Migrated to SQLite (first data set).** A one-time idempotent import (`scripts/import-studio-websites.ts`) wrote the entries into `studios.website` with the same "never override the portal" rule; the startup seeding and the file went away. Entries whose slug matches no studio were dead data (the seed only ever updated existing studios) and are not imported. No seed file is kept for this one: the previous revision seeded websites at every startup, so the live databases already hold them — unlike the city points, which no live database had. |
| `src/analytics/cities.json` | `scripts/world-cities.ts`, run by hand from GeoNames' cities15000 dump (CC BY 4.0); the output is committed. | Was `src/analytics/cities.ts` (`cityPoint`), used by the realtime world map (`src/portal/analytics.ts`). Now only `Db.seedCityPointsFromBundle` (the v19 seed, at database open) and `scripts/import-city-points.ts`. | none | **Migrated to SQLite.** New table `city_points` (migration v19). `scripts/world-cities.ts` now writes the table directly; `cityPoint` reads through the database (`Db.cityPoints()`). The file stays in the repo and image as the **one-time seed for the v19 migration**: opening a database file fills an empty `city_points` from it, so the deploy applies its own data and needs no operator step. Nothing reads it at runtime; it can be removed in a follow-up once this revision has run on staging and production. |
| `scripts/r2-migrate/manifest.json` | The DoIT → R2 copy (`scripts/r2-migrate/upload.ts` flips an entry to `verified` after verifying the copy; an admin commits it). | `scripts/r2-migrate/*` only — a standalone one-off migration CLI (R2 credentials from the environment; it never opens the publisher's database). | none | **Not migrated.** It is the record of a one-off migration tool, not the service's storage: the service reads and writes nothing of it at runtime. When that migration is fully retired the tool can go with it. |
| `package.json`, `package-lock.json`, `tsconfig.json` | — | Node / TypeScript tooling. | — | **Not migrated.** Project configuration, not data. |

## Files outside this repository (not part of the migration)

- `data/squarespace/games.json` inside the vault-site checkout: read by `src/analytics/pages.ts` for the legacy
  page addresses. It belongs to vault-site, not to this repository's storage.
- `card-redirects.json`, `cdn-redirects.json`, `blog-redirects.json` (and `preview-map.json`): written by the
  publisher into the vault-site checkout / preview build as site content and build artifacts, not as the service's
  storage.

## The shell scripts

The only shell scripts in the repository are `scripts/cloudflare-site-hosts.sh` and `scripts/cloudflare-site-rules.sh`.
Both speak JSON exclusively to the Cloudflare API (curl + jq request and response payloads); neither reads or writes
a local `.json` data file, so neither depends on any of the migrated files and neither needs the SQLite helper.
Confirmed unaffected.

## How it was done

1. This inventory (step 1).
2. The `city_points` table, migration v19 of `src/db.ts` (step 2).
3. The idempotent importer for the first data set, `scripts/import-studio-websites.ts` (step 3).
4. The service stopped reading `studio-websites.json` at startup; the website lives in `studios.website` alone (step 4).
5. Shell scripts: confirmed unaffected (step 5).
6. `studios.json` and `src/analytics/cities.json` readers and writers switched to SQLite (step 6).
7. The two seed files the live databases already had the data for (`studios.json`, `studio-websites.json`), the
   startup seeding and the fallbacks removed; the tests use SQLite fixtures (step 7).
8. The v19 data made self-applying (review fix): opening a database file seeds an empty `city_points` from the
   bundled `src/analytics/cities.json` (`Db.seedCityPointsFromBundle`), so the deployment needs no manual
   `import-city-points.ts` run; a table that already has points is never touched. `src/analytics/cities.json`
   stays as that one-time seed until this revision has run on every live system.
