// Parses an uploaded spreadsheet — a .xlsx (Google Sheets' File -> Download -> Microsoft Excel) or
// a .csv (File -> Download -> CSV) — into mapped row objects. A legacy .xls is rejected with a note
// to re-export, since only the modern .xlsx/CSV formats are produced by Google Sheets today.

import { mapRow, templateCsv, validateHeaders, TEMPLATE_COLUMNS, TEMPLATE_EXAMPLE, type BulkRow, type FieldError } from './schema.ts';
import { readXlsx } from './xlsx.ts';

export interface ParsedRow {
  // The spreadsheet row number (1-based, header is row 1).
  row: number;
  ok: boolean;
  row_?: BulkRow;
  errors?: FieldError[];
}

export interface ParseResult {
  ok: boolean;
  rows?: ParsedRow[];
  errors?: FieldError[];
}

// One parsed CSV record: its cells, and the spreadsheet row it starts on (1-based). The row number
// follows the user's view of the sheet: a newline inside a quoted cell does NOT start a new row
// (Google Sheets keeps a wrapped cell on one row), and a blank line IS a row that then disappears.
export interface CsvRecord {
  cells: string[];
  row: number;
}

// A minimal CSV parser: handles double-quoted fields (with "" escapes), commas inside
// quotes, and newlines inside quotes. Blank lines are dropped as records but still consume
// their row number, so every kept record carries the row the user sees it on.
export function parseCsv(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let rowStart = 1; // the sheet row the current record started on
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      // A newline inside a quoted cell is literal text, not a row break.
      cell += ch; i++; continue;
    }
    if (ch === '"') { inQuotes = true; i++; continue; }
    if (ch === ',') { row.push(cell); cell = ''; i++; continue; }
    if (ch === '\r') { i++; continue; }
    if (ch === '\n') {
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) records.push({ cells: row, row: rowStart });
      rowStart++;
      row = [];
      i++; continue;
    }
    cell += ch; i++;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    if (row.some((c) => c.trim() !== '')) records.push({ cells: row, row: rowStart });
  }
  return records;
}

// The maximum number of data rows (excluding the header) accepted in one upload.
export const MAX_ROWS = 200;

// A cell's value for the given column mapping, or '' when the column is absent or past the end.
function cellOf(cells: string[], mapping: Record<string, number>, key: string): string {
  const idx = mapping[key];
  return idx !== undefined && idx < cells.length ? cells[idx] : '';
}

// The template example row, keyed by column, so an untouched example row can be recognised and
// skipped however its columns are ordered. A genuine game that matches only slug + title is NOT
// dropped — a row is treated as the example only when it equals the template in every column.
const EXAMPLE_BY_KEY: Record<string, string> = Object.fromEntries(
  TEMPLATE_COLUMNS.map((col, i) => [col.key, (TEMPLATE_EXAMPLE[i] ?? '').trim()]),
);

// True only for the template's own example row: every mapped column equals the example's value.
function isExampleRow(cells: string[], mapping: Record<string, number>): boolean {
  for (const col of TEMPLATE_COLUMNS) {
    if (cellOf(cells, mapping, col.key).trim() !== EXAMPLE_BY_KEY[col.key]) return false;
  }
  return true;
}

// Turns parsed records (header + data rows) into rows: validate headers, drop the untouched
// example row, cap the row count, and map. Shared by the CSV and .xlsx paths.
function finish(records: CsvRecord[]): ParseResult {
  // Drop all-blank rows (every cell empty) for BOTH formats. parseCsv already omits them, but the
  // .xlsx path receives every <row> from readXlsx — including the empty/gap rows Excel and Google
  // Sheets emit inside the used range (a self-closing `<row/>`, or a row of styled-but-empty `<c/>`
  // cells). Left in, such a row maps to "Slug/Title is required" and, under the all-or-nothing
  // rule, rejects the whole otherwise-valid file. Each record carries its own sheet row number, so
  // dropping a blank row never renumbers the rows that follow.
  const kept = records.filter((rec) => rec.cells.some((c) => c.trim() !== ''));

  if (kept.length === 0) {
    return { ok: false, errors: [{ field: 'file', message: 'The file is empty.' }] };
  }

  const headers = kept[0].cells;
  const headerResult = validateHeaders(headers);
  if (!headerResult.ok) return { ok: false, errors: headerResult.errors };
  const mapping = headerResult.mapping!;

  // Data records = everything after the header, minus the untouched example row (blank rows are gone).
  const dataRecords = kept.slice(1).filter((rec) => !isExampleRow(rec.cells, mapping));

  if (dataRecords.length > MAX_ROWS) {
    return { ok: false, errors: [{ field: 'file', message: 'The file has ' + dataRecords.length + ' rows; the maximum is ' + MAX_ROWS + '.' }] };
  }

  const result: ParsedRow[] = dataRecords.map((rec) => {
    const r = mapRow(rec.cells, mapping);
    // The row number is the sheet row the record started on, so it always matches the user's view.
    if (r.ok) return { row: rec.row, ok: true, row_: r.row };
    return { row: rec.row, ok: false, errors: r.errors };
  });

  if (result.length === 0) {
    return { ok: false, errors: [{ field: 'file', message: 'The file has no data rows.' }] };
  }

  return { ok: true, rows: result };
}

// Parses CSV text into mapped rows.
function parseUploadText(text: string): ParseResult {
  return finish(parseCsv(text));
}

// Parses an uploaded spreadsheet's bytes into mapped rows. `.xlsx` is unzipped and read (see
// xlsx.ts); a legacy `.xls` is rejected; anything else is treated as CSV text. `fileName` selects
// the format, matching the extension the browser reports for the chosen file.
export function parseUploadBytes(fileName: string, bytes: Uint8Array): ParseResult {
  if (bytes.length === 0) {
    return { ok: false, errors: [{ field: 'file', message: 'The file is empty.' }] };
  }
  if (/\.xls$/i.test(fileName)) {
    return { ok: false, errors: [{ field: 'file', message: 'Please export as .xlsx or CSV from Google Sheets (File > Download) and upload that file instead.' }] };
  }
  if (/\.xlsx$/i.test(fileName)) {
    let rows: { cells: string[]; row: number }[];
    try {
      rows = readXlsx(bytes);
    } catch (err) {
      // readXlsx enforces a structural row ceiling (MAX_ROWS_TO_READ) so a huge sheet is never
      // materialised whole; when it bails for that reason, report the product limit exactly as
      // finish() does for a CSV. Every other throw (zip bomb, absurd column, corrupt XML) is an
      // unreadable file and gets the friendly re-export message.
      const reason = err instanceof Error ? err.message : '';
      if (/too many rows/i.test(reason)) {
        return { ok: false, errors: [{ field: 'file', message: 'The file has too many rows; the maximum is ' + MAX_ROWS + '.' }] };
      }
      return { ok: false, errors: [{ field: 'file', message: 'That .xlsx file could not be read. Re-export it from Google Sheets (File > Download > Microsoft Excel .xlsx) and try again.' }] };
    }
    return finish(rows.map((r) => ({ cells: r.cells, row: r.row })));
  }
  return parseUploadText(new TextDecoder().decode(bytes));
}

// Parses an uploaded file whose content is already a string (a CSV). Kept for CSV-only call sites
// and tests; a .xlsx/.xls name is rejected because reading those needs the file's bytes.
export function parseUpload(fileName: string, text: string): ParseResult {
  if (/\.(xlsx|xls)$/i.test(fileName)) {
    return { ok: false, errors: [{ field: 'file', message: 'Please export as .xlsx or CSV from Google Sheets (File > Download) and upload that file instead.' }] };
  }
  return parseUploadText(text);
}

// Re-export for convenience.
export { templateCsv };