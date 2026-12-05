// The bulk game upload's template schema: the columns a CSV template has (required vs optional,
// their types, the header aliases a Google Sheets export may use) and the mapping from a raw
// CSV row to a validated row object. Reused by the parser (parse.ts) and the template generator.

export interface ColumnDef {
  key: string;
  label: string;
  required: boolean;
  // Header aliases (lowercase, trimmed) a spreadsheet may use for this column.
  aliases: string[];
  type: 'string' | 'list' | 'boolean' | 'url';
  maxLen: number;
}

// The template's columns, in the order they appear in the downloadable CSV.
export const TEMPLATE_COLUMNS: ColumnDef[] = [
  { key: 'slug', label: 'slug', required: true, aliases: ['slug', 'page address', 'address'], type: 'string', maxLen: 64 },
  { key: 'title', label: 'title', required: true, aliases: ['title'], type: 'string', maxLen: 200 },
  { key: 'short_description', label: 'short description', required: false, aliases: ['short description', 'short_description'], type: 'string', maxLen: 600 },
  { key: 'about', label: 'about', required: false, aliases: ['about', 'about this game', 'description'], type: 'string', maxLen: 5000 },
  { key: 'makers', label: 'made by', required: false, aliases: ['makers', 'made by'], type: 'list', maxLen: 200 },
  { key: 'grades', label: 'grades', required: false, aliases: ['grades'], type: 'list', maxLen: 200 },
  { key: 'subjects', label: 'subjects', required: false, aliases: ['subjects'], type: 'list', maxLen: 200 },
  { key: 'topics', label: 'topics', required: false, aliases: ['topics'], type: 'list', maxLen: 200 },
  { key: 'play_url', label: 'play url', required: false, aliases: ['play url', 'play_url', 'url'], type: 'url', maxLen: 1000 },
  { key: 'embed', label: 'embed', required: false, aliases: ['embed', 'opens in player'], type: 'boolean', maxLen: 5 },
];

// A validated row from the CSV.
export interface BulkRow {
  slug: string;
  title: string;
  short_description: string;
  about: string;
  makers: string[];
  grades: string[];
  subjects: string[];
  topics: string[];
  play_url: string;
  embed: boolean;
}

export interface FieldError {
  field: string;
  message: string;
}

export interface HeaderResult {
  ok: boolean;
  // column key to column index in the header row.
  mapping?: Record<string, number>;
  errors?: FieldError[];
}

// Validates the header row of an uploaded CSV. Returns the column mapping (key to index) or the errors.
export function validateHeaders(headers: string[]): HeaderResult {
  const errors: FieldError[] = [];
  const mapping: Record<string, number> = {};

  // Build a lookup: alias (lowercase, trimmed) to column key.
  const aliasMap = new Map<string, string>();
  for (const col of TEMPLATE_COLUMNS) {
    for (const a of col.aliases) aliasMap.set(a, col.key);
  }

  for (let i = 0; i < headers.length; i++) {
    const raw = headers[i].trim().toLowerCase();
    if (raw === '') continue; // empty header cell (trailing comma)
    const key = aliasMap.get(raw);
    if (key === undefined) {
      errors.push({ field: 'header ' + (i + 1), message: 'Unknown column "' + headers[i].trim() + '".' });
      continue;
    }
    if (key in mapping) {
      errors.push({ field: 'header ' + (i + 1), message: 'Column "' + headers[i].trim() + '" appears more than once.' });
      continue;
    }
    mapping[key] = i;
  }

  for (const col of TEMPLATE_COLUMNS) {
    if (col.required && !(col.key in mapping)) {
      errors.push({ field: col.key, message: 'Missing required column "' + col.label + '".' });
    }
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, mapping };
}

// Coerces a raw cell value for a column of the given type. No truncation: over-length values are
// reported as field errors in mapRow rather than silently cut short, so a user never loses data.
function coerce(col: ColumnDef, raw: string): string | string[] | boolean {
  const v = raw.trim();
  switch (col.type) {
    case 'string':
    case 'url':
      return v;
    case 'list':
      return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : [];
    case 'boolean':
      return v === 'yes' || v === 'true' || v === '1';
  }
}

function capitalise(s: string): string { return s.charAt(0).toUpperCase() + s.slice(1); }

// Adds a field error if a value is longer than the column's maximum length.
function checkLength(errors: FieldError[], col: ColumnDef, value: string): void {
  if (value.length > col.maxLen) {
    errors.push({ field: col.key, message: capitalise(col.label) + ' is over ' + col.maxLen + ' characters (this one is ' + value.length + ').' });
  }
}

// Maps a raw CSV row (array of cell strings) to a BulkRow, using the header mapping.
// Returns the row or the field-level errors.
export function mapRow(cells: string[], mapping: Record<string, number>): { ok: true; row: BulkRow } | { ok: false, errors: FieldError[] } {
  const errors: FieldError[] = [];
  const get = (key: string): string => {
    const idx = mapping[key];
    return idx !== undefined && idx < cells.length ? cells[idx] : '';
  };

  const slug = get('slug').trim().toLowerCase();
  const title = get('title').trim();
  const short_description = get('short_description').trim();
  const about = get('about').trim();
  const play_url = get('play_url').trim();
  const colMap = Object.fromEntries(TEMPLATE_COLUMNS.map((c) => [c.key, c]));

  // Over-length values are rejected with a field error, never silently truncated. (A too-long slug
  // was never truncated; it is caught by the slug-format check in validateRows, so it is not listed here.)
  checkLength(errors, colMap.title!, title);
  checkLength(errors, colMap.short_description!, short_description);
  checkLength(errors, colMap.about!, about);
  checkLength(errors, colMap.play_url!, play_url);

  const lists = (['makers', 'grades', 'subjects', 'topics'] as const).map((key) => {
    const col = colMap[key]!;
    const items = coerce(col, get(key)) as string[];
    if (items.some((it) => it.length > col.maxLen)) {
      errors.push({ field: key, message: capitalise(col.label) + ' entries must be ' + col.maxLen + ' characters or fewer.' });
    }
    return items;
  });
  const [makers, grades, subjects, topics] = lists;

  const embedRaw = get('embed').trim();
  const embed = embedRaw === '' ? true : (coerce(colMap.embed!, get('embed')) as boolean);

  if (!slug) errors.push({ field: 'slug', message: 'Slug is required.' });
  if (!title) errors.push({ field: 'title', message: 'Title is required.' });
  if (play_url && !/^https?:\/\/[^\s]+$/i.test(play_url)) errors.push({ field: 'play_url', message: 'Play URL must start with https://' });

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    row: { slug, title, short_description, about, makers, grades, subjects, topics, play_url, embed },
  };
}

// The template's header row, for the downloadable CSV.
export const TEMPLATE_HEADER: string[] = TEMPLATE_COLUMNS.map((c) => c.label);

// The example row's cell values, in the template's column order. A cell's value in this array is
// exactly what the parser will see after un-quoting, so the parser can recognise an untouched
// example row (and only that row) to skip it — see TEMPLATE_EXAMPLE use in parse.ts.
export const TEMPLATE_EXAMPLE: string[] = [
  'my-game',
  'My Game Title',
  'A short description of the game.',
  'A longer about text.',
  'Field Day Lab',
  'Grades 5-8, Grades 9-12',
  'Science, Math',
  'Physics',
  'https://example.com/my-game/',
  'yes',
];

// Quotes one CSV cell per RFC 4180: wraps it in double quotes (doubling any embedded quotes) when
// it contains a comma, a quote, or a newline. Cells without those are returned unchanged.
export function csvCell(v: string): string {
  return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}

// A CSV line from cell values, each one quoted as needed.
function csvLine(vals: string[]): string {
  return vals.map(csvCell).join(',');
}

// The template as a CSV string (header row plus one example row). Cells are quoted so a value
// containing a comma (e.g. "Grades 5-8, Grades 9-12") stays one cell and the example row parses
// back to exactly TEMPLATE_EXAMPLE.
export function templateCsv(): string {
  return csvLine(TEMPLATE_HEADER) + '\n' + csvLine(TEMPLATE_EXAMPLE) + '\n';
}
