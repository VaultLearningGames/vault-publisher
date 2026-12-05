# Bulk game upload

Create multiple new site listings at once from a spreadsheet exported from Google Sheets — either
an Excel (`.xlsx`) file or a CSV file.

## Who can use it

- **Vault staff** (with `vault.content.edit`): bulk upload for any studio.
- **Studio members** (with `studio.edit`): bulk upload for their own studio only.

## How to use it

1. **Download the template**: on the Vault → Games page (or your studio's page), click **Bulk upload**, then **Download the template**.
2. **Fill in the template**: one game per row. The required columns are `slug` and `title`; the rest are optional.
3. **Export from Google Sheets**: File → Download → **Microsoft Excel (.xlsx)**, or File → Download → **CSV**.
4. **Upload**: in the Bulk upload dialog, choose the `.xlsx` or CSV file and click **Check**.
5. **Review the preview**: the dialog shows each row as valid or invalid, with the specific errors.
6. **Create**: when every row is valid, click **Create**. The listings are created as drafts; they appear on the site once Vault publishes them.

## Template columns

| Column | Required | Description |
|--------|----------|-------------|
| `slug` | **yes** | The game's URL slug (lowercase letters, numbers, dashes). |
| `title` | **yes** | The game's display title. |
| `short description` | no | A one-line description. |
| `about` | no | A longer description. |
| `made by` | no | Comma-separated maker names (defaults to the studio's name). |
| `grades` | no | Comma-separated grade bands, e.g. `Grades 5-8, Grades 9-12`. |
| `subjects` | no | Comma-separated subjects. |
| `topics` | no | Comma-separated topics. |
| `play url` | no | The game's web address (`https://…`). |
| `embed` | no | `yes` (default) or `no`. |

## Limits

- Maximum **200 rows** per file.
- Maximum file size **1 MB**.
- Both `.xlsx` and CSV are accepted (Google Sheets exports either). The legacy `.xls` format is not — export as `.xlsx` or CSV.

## Failure behaviour

The upload is **all-or-nothing**: if any row has an error, the entire file is rejected and no listings are created. The error preview shows every invalid row and its specific problems, so you can fix them and re-upload.
