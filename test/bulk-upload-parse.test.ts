import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { crc32, deflateRawSync } from 'node:zlib';
import { MAX_ROWS, parseCsv, parseUpload, parseUploadBytes } from '../src/bulk-upload/parse.ts';
import { readXlsx } from '../src/bulk-upload/xlsx.ts';
import { TEMPLATE_EXAMPLE, TEMPLATE_HEADER, templateCsv } from '../src/bulk-upload/schema.ts';

const HEADER = TEMPLATE_HEADER.join(',');
const bytes = (name: string) => new Uint8Array(readFileSync(new URL('./fixtures/bulk-upload/' + name, import.meta.url)));

describe('parseCsv', () => {
  const cells = (t: string) => parseCsv(t).map((r) => r.cells);

  test('parses a simple CSV', () => {
    assert.deepEqual(cells('a,b,c\n1,2,3\n'), [['a', 'b', 'c'], ['1', '2', '3']]);
  });

  test('handles quoted fields with commas', () => {
    assert.deepEqual(cells('a,b\n"hello, world",2\n'), [['a', 'b'], ['hello, world', '2']]);
  });

  test('handles escaped quotes in quoted fields', () => {
    assert.deepEqual(cells('a\n"say ""hi"""\n'), [['a'], ['say "hi"']]);
  });

  test('handles CRLF line endings', () => {
    assert.deepEqual(cells('a,b\r\n1,2\r\n'), [['a', 'b'], ['1', '2']]);
  });

  test('skips blank lines', () => {
    assert.deepEqual(cells('a,b\n\n1,2\n\n'), [['a', 'b'], ['1', '2']]);
  });

  test('handles a file with no trailing newline', () => {
    assert.deepEqual(cells('a,b\n1,2'), [['a', 'b'], ['1', '2']]);
  });

  test('a blank line still consumes its row number', () => {
    // Blank lines are dropped as records but each advances the sheet row, so later rows keep the
    // number the user sees.
    const recs = parseCsv('a,b\n\n1,2\n');
    assert.deepEqual(recs, [{ cells: ['a', 'b'], row: 1 }, { cells: ['1', '2'], row: 3 }]);
  });

  test('a newline inside a quoted cell does not start a new row', () => {
    const recs = parseCsv('a,b\ng1,"line one\nline two"\ng2,t2\n');
    assert.deepEqual(recs, [
      { cells: ['a', 'b'], row: 1 },
      { cells: ['g1', 'line one\nline two'], row: 2 },
      { cells: ['g2', 't2'], row: 3 },
    ]);
  });
});

describe('parseUpload', () => {
  test('parses a valid CSV file', () => {
    const csv = HEADER + '\nmy-game,My Game,Short desc,,Field Day Lab,Grades 5-8,Science,Physics,https://example.com/my-game/,yes\n';
    const r = parseUpload('games.csv', csv);
    assert.equal(r.ok, true);
    assert.equal(r.rows!.length, 1);
    assert.equal(r.rows![0].row, 2);
    assert.equal(r.rows![0].ok, true);
    assert.equal(r.rows![0].row_!.slug, 'my-game');
    assert.equal(r.rows![0].row_!.title, 'My Game');
  });

  test('skips the template example row', () => {
    // The template CSV has a header and an example row (my-game / My Game Title).
    const csv = templateCsv();
    // Add one real data row after the example.
    const withData = csv + 'real-game,Real Game\n';
    const r = parseUpload('games.csv', withData);
    assert.equal(r.ok, true);
    assert.equal(r.rows!.length, 1);
    assert.equal(r.rows![0].row_!.slug, 'real-game');
  });

  test('reports row numbers for errors', () => {
    const csv = HEADER + '\n,Missing Slug\nvalid-game,Valid Game\n';
    const r = parseUpload('games.csv', csv);
    assert.equal(r.ok, true);
    assert.equal(r.rows!.length, 2);
    assert.equal(r.rows![0].row, 2);
    assert.equal(r.rows![0].ok, false);
    assert.ok(r.rows![0].errors!.some((e) => e.field === 'slug'));
    assert.equal(r.rows![1].row, 3);
    assert.equal(r.rows![1].ok, true);
  });

  test('row numbers match the sheet across blank lines', () => {
    // A blank sheet line is dropped but still occupies a row, so the next game is reported at its
    // real row, not a compressed one.
    const csv = HEADER + '\n\ng1,Game One\n\ng2,Game Two\n';
    const r = parseUpload('games.csv', csv);
    assert.equal(r.ok, true);
    assert.deepEqual(r.rows!.map((x) => x.row), [3, 5]);
  });

  test('a wrapped cell is reported at its own row', () => {
    // A multi-line (quoted) cell stays one sheet row: game-two sits on row 3, not row 4.
    const csv = HEADER + '\ng1,"About\nwrapped"\ng2,Game Two\n';
    const r = parseUpload('games.csv', csv);
    assert.equal(r.ok, true);
    assert.deepEqual(r.rows!.map((x) => x.row), [2, 3]);
  });

  test('rejects an empty file', () => {
    const r = parseUpload('empty.csv', '');
    assert.equal(r.ok, false);
    assert.ok(r.errors!.some((e) => e.message.includes('empty')));
  });

  test('rejects a file with only a header', () => {
    const r = parseUpload('header-only.csv', HEADER + '\n');
    assert.equal(r.ok, false);
    assert.ok(r.errors!.some((e) => e.message.includes('no data rows')));
  });

  test('rejects a .xlsx file', () => {
    const r = parseUpload('games.xlsx', 'whatever');
    assert.equal(r.ok, false);
    assert.ok(r.errors!.some((e) => e.message.includes('CSV')));
  });

  test('rejects a .xls file', () => {
    const r = parseUpload('games.xls', 'whatever');
    assert.equal(r.ok, false);
    assert.ok(r.errors!.some((e) => e.message.includes('CSV')));
  });

  test('rejects a file over the row cap', () => {
    const lines = [HEADER];
    for (let i = 0; i < MAX_ROWS + 1; i++) {
      lines.push('game-' + i + ',Game ' + i);
    }
    const csv = lines.join('\n') + '\n';
    const r = parseUpload('big.csv', csv);
    assert.equal(r.ok, false);
    assert.ok(r.errors!.some((e) => e.message.includes(String(MAX_ROWS))));
  });

  test('accepts a file at the row cap', () => {
    const lines = [HEADER];
    for (let i = 0; i < MAX_ROWS; i++) {
      lines.push('game-' + i + ',Game ' + i);
    }
    const csv = lines.join('\n') + '\n';
    const r = parseUpload('big.csv', csv);
    assert.equal(r.ok, true);
    assert.equal(r.rows!.length, MAX_ROWS);
  });

  test('rejects a file with unknown headers', () => {
    const r = parseUpload('bad.csv', 'banana,title\nx,y\n');
    assert.equal(r.ok, false);
    assert.ok(r.errors!.some((e) => e.message.includes('banana')));
  });

  test('rejects a file missing the required slug column', () => {
    const r = parseUpload('bad.csv', 'title\nMy Game\n');
    assert.equal(r.ok, false);
    assert.ok(r.errors!.some((e) => e.field === 'slug'));
  });

  test('the template CSV round-trips through the parser', () => {
    // The template has a header and one example row. The example row is skipped,
    // so the result is "no data rows".
    const csv = templateCsv();
    const r = parseUpload('template.csv', csv);
    assert.equal(r.ok, false);
    assert.ok(r.errors!.some((e) => e.message.includes('no data rows')));

    // Add a real row: it should parse.
    const withData = csv + 'test-game,Test Game\n';
    const r2 = parseUpload('template.csv', withData);
    assert.equal(r2.ok, true);
    assert.equal(r2.rows!.length, 1);
    assert.equal(r2.rows![0].row_!.slug, 'test-game');
  });

  test('the template example row parses back to its own values, column by column', () => {
    // The generated template's example row must parse to exactly TEMPLATE_EXAMPLE — each value in
    // its own column — proving the template quotes cells like "Grades 5-8, Grades 9-12" correctly.
    const records = parseCsv(templateCsv());
    assert.equal(records.length, 2); // header + example
    assert.deepEqual(records[1].cells, TEMPLATE_EXAMPLE);
  });

  test('a game that only matches the example slug + title is NOT skipped', () => {
    // Only an UNTOUCHED example row (identical in every column) is skipped. A real game that
    // happens to share the example slug and title, but differs elsewhere, must survive.
    const csv = HEADER + '\nmy-game,My Game Title,,,,,,,,,\n';
    const r = parseUpload('games.csv', csv);
    assert.equal(r.ok, true);
    assert.equal(r.rows!.length, 1);
    assert.equal(r.rows![0].row_!.slug, 'my-game');
  });

  test('an untouched example row (all columns) is the only thing skipped', () => {
    // The full example row plus one blank difference: change just embed → it is kept.
    const full = TEMPLATE_EXAMPLE.map((v, i) => (i === 9 ? 'no' : v)); // embed yes → no
    const quoted = full.map((v) => (/[",]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v)).join(',');
    const csv = HEADER + '\n' + quoted + '\n';
    const r = parseUpload('games.csv', csv);
    assert.equal(r.ok, true);
    assert.equal(r.rows!.length, 1);
    assert.equal(r.rows![0].row_!.embed, false);
  });
});

describe('parseUploadBytes (real fixtures)', () => {
  test('reads a real .xlsx export, skipping the example row', () => {
    const r = parseUploadBytes('games.xlsx', bytes('games.xlsx'));
    assert.equal(r.ok, true);
    assert.deepEqual(r.rows!.map((x) => x.row_!.slug), ['alpha', 'beta']);
    assert.deepEqual(r.rows!.map((x) => x.row), [3, 4]);
    assert.equal(r.rows![0].row_!.title, 'Alpha Game');
    assert.equal(r.rows![1].row_!.embed, false);
  });

  test('reads the same data from a CSV file', () => {
    const r = parseUploadBytes('games.csv', bytes('games.csv'));
    assert.equal(r.ok, true);
    assert.deepEqual(r.rows!.map((x) => x.row_!.slug), ['alpha', 'beta']);
  });

  test('rejects an empty file', () => {
    for (const name of ['empty.xlsx', 'empty.csv']) {
      const r = parseUploadBytes(name, bytes(name));
      assert.equal(r.ok, false, name);
      assert.ok(r.errors!.some((e) => e.message.includes('empty')), name);
    }
  });
});

// Builds a minimal (valid-layout) deflate zip from { name, data } entries. Mirrors the structure
// the xlsx reader parses (local header + central directory + EOCD).
function makeZip(entries: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const packed = deflateRawSync(e.data);
    const crc = crc32(e.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(e.data.length, 22); local.writeUInt16LE(name.length, 26);
    parts.push(local, name, packed);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE((3 << 8) | 20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt16LE(0, 8); dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(crc, 16); dir.writeUInt32LE(packed.length, 20); dir.writeUInt32LE(e.data.length, 24); dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE(0, 42); // placeholder local offset (reader uses the real one below)
    central.push(dir, name);

    // Fix the central directory's stored local offset (offset 42).
    dir.writeUInt32LE(offset, 42);
    offset += local.length + name.length + packed.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

describe('parseUploadBytes refuses a zip bomb', () => {
  test('an .xlsx whose worksheet inflates past the cap is refused, not inflated to OOM', () => {
    // A worksheet part that decompresses to far more than the reader's per-part/total limit. It is
    // ~40 MB of one repeated byte, so it compresses to a few KB — exactly a "zip bomb".
    const bomb = makeZip([{ name: 'xl/worksheets/sheet1.xml', data: Buffer.alloc(40 * 1024 * 1024, 0x41) }]);
    assert.ok(bomb.length < 1024 * 1024, 'the crafted .xlsx stays under the 1 MB upload cap');

    // parseUploadBytes must return the friendly re-export error (readXlsx's guard is caught) and
    // must not throw or inflate the bomb.
    const r = parseUploadBytes('bomb.xlsx', new Uint8Array(bomb));
    assert.equal(r.ok, false);
    assert.ok(r.errors!.some((e) => /could not be read|re-export/i.test(e.message)), 'a re-export hint is returned');
  });
});

// An .xlsx from Excel/Google Sheets commonly has styled-but-empty cells written self-closing
// (`<c r="A2" s="1"/>`) and empty rows written self-closing (`<row r="3"/>`). A self-closing tag
// must not be read as an open tag that swallows the next element.
const SC_SHEET = '<worksheet><sheetData>'
  + '<row r="1"><c r="A1" t="inlineStr"><is><t>slug</t></is></c><c r="B1" t="inlineStr"><is><t>title</t></is></c><c r="C1" t="inlineStr"><is><t>play url</t></is></c></row>'
  + '<row r="2"><c r="A2" s="1"/><c r="B2" t="inlineStr"><is><t>Alpha</t></is></c><c r="C2" t="inlineStr"><is><t>https://x/a/</t></is></c></row>'
  + '<row r="3"/>'
  + '<row r="4"><c r="A4" t="inlineStr"><is><t>beta</t></is></c><c r="B4" t="inlineStr"><is><t>Beta</t></is></c><c r="C4" t="inlineStr"><is><t>https://x/b/</t></is></c></row>'
  + '</sheetData></worksheet>';

describe('readXlsx handles self-closing cells and rows', () => {
  test('an empty self-closing cell keeps its column and a self-closing row keeps its row number', () => {
    const buf = new Uint8Array(makeZip([{ name: 'xl/worksheets/sheet1.xml', data: Buffer.from(SC_SHEET, 'utf8') }]));
    const rows = readXlsx(buf);

    // Four rows, at their declared sheet numbers — row 3 (self-closing) does not swallow row 4.
    assert.deepEqual(rows.map((r) => r.row), [1, 2, 3, 4]);

    // Row 2: the self-closing empty cell A2 stays an empty slug column; B2 stays the title and C2
    // stays the URL — nothing shifts one column left.
    assert.deepEqual(rows[1].cells, ['', 'Alpha', 'https://x/a/']);

    // Row 3 is empty; row 4 keeps its own three values.
    assert.deepEqual(rows[2].cells, []);
    assert.deepEqual(rows[3].cells, ['beta', 'Beta', 'https://x/b/']);
  });

  test('the self-closing cell does not shift values into the wrong column through the parser', () => {
    const buf = new Uint8Array(makeZip([{ name: 'xl/worksheets/sheet1.xml', data: Buffer.from(SC_SHEET, 'utf8') }]));
    const r = parseUploadBytes('sc.xlsx', buf);
    assert.equal(r.ok, true);
    // Header is row 1; the data rows are the (invalid, empty-slug) Alpha row and the valid beta row.
    const bySlug = Object.fromEntries(r.rows!.map((x) => [x.row_?.slug ?? '(invalid)', x]));
    assert.ok(bySlug['beta'], 'beta parsed as the slug, not shifted');
    assert.equal(bySlug['beta'].row_!.title, 'Beta');
    // The Alpha row kept slug empty (its self-closing A2 cell) → invalid for missing slug, not a
    // row where "Alpha" leaked into the slug.
    const alphaRow = r.rows!.find((x) => x.row === 2)!;
    assert.equal(alphaRow.ok, false);
    assert.ok(alphaRow.errors!.some((e) => e.field === 'slug'));
  });
});

describe('xlsx blank rows are skipped', () => {
  test('a blank gap row (self-closing) and a row of empty cells are dropped, row numbers kept', () => {
    const sheet = '<worksheet><sheetData>'
      + '<row r="1"><c r="A1" t="inlineStr"><is><t>slug</t></is></c><c r="B1" t="inlineStr"><is><t>title</t></is></c></row>'
      + '<row r="2"><c r="A2" t="inlineStr"><is><t>alpha</t></is></c><c r="B2" t="inlineStr"><is><t>Alpha Game</t></is></c></row>'
      + '<row r="3"/>'
      + '<row r="4"><c r="A4" s="1"/><c r="B4" s="2"/></row>' // styled-but-empty cells → blank row
      + '<row r="5"><c r="A5" t="inlineStr"><is><t>beta</t></is></c><c r="B5" t="inlineStr"><is><t>Beta Game</t></is></c></row>'
      + '</sheetData></worksheet>';
    const buf = new Uint8Array(makeZip([{ name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet, 'utf8') }]));

    const r = parseUploadBytes('gaps.xlsx', buf);
    // Without the blank-row fix, rows 3 and 4 would map to "Slug/Title is required" and, under the
    // all-or-nothing rule, reject this otherwise-valid file.
    assert.equal(r.ok, true);
    assert.deepEqual(r.rows!.map((x) => x.row_!.slug), ['alpha', 'beta']);
    // Row numbers follow the sheet: beta is row 5, not a compressed row 3.
    assert.deepEqual(r.rows!.map((x) => x.row), [2, 5]);
    assert.ok(r.rows!.every((x) => x.ok));
  });
});

describe('xlsx sharedStrings with empty runs', () => {
  test('an empty attributed <t/> and a self-closing <si/> do not shift the following strings', () => {
    // Index order: 0 'slug', 1 '' (<si/>), 2 '' (<t xml:space="preserve"/>), 3 'title',
    // 4 'alpha', 5 'Alpha Game'. If an empty entry swallowed the next one, 'alpha'/'Alpha Game'
    // would land under the wrong indices and the row would come out blank or wrong.
    const shared = '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="6" uniqueCount="6">'
      + '<si><t>slug</t></si><si/><si><t xml:space="preserve"/></si><si><t>title</t></si><si><t>alpha</t></si><si><t>Alpha Game</t></si>'
      + '</sst>';
    const sheet = '<worksheet><sheetData>'
      + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>3</v></c></row>'
      + '<row r="2"><c r="A2" t="s"><v>4</v></c><c r="B2" t="s"><v>5</v></c></row>'
      + '</sheetData></worksheet>';
    const buf = new Uint8Array(makeZip([
      { name: 'xl/sharedStrings.xml', data: Buffer.from(shared, 'utf8') },
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet, 'utf8') },
    ]));

    const rows = readXlsx(buf);
    assert.deepEqual(rows[1].cells, ['alpha', 'Alpha Game']);

    const r = parseUploadBytes('emptyrun.xlsx', buf);
    assert.equal(r.ok, true);
    assert.equal(r.rows![0].row_!.slug, 'alpha');
    assert.equal(r.rows![0].row_!.title, 'Alpha Game');
  });
});

describe('readXlsx bounds the cell column index', () => {
  test('a crafted huge column reference is refused, not turned into a giant sparse array', () => {
    // A single cell whose reference maps to a column index in the millions (`AAAAAA1` ≈ 1.2e7).
    // Without a ceiling, `cells[ci] = value` plus the sparse-array fill loop would allocate
    // gigabytes / hang the process — the zip-bomb byte caps do NOT catch this. The reader must
    // bail out, and parseUploadBytes must surface the friendly re-export error.
    const sheet = '<worksheet><sheetData>'
      + '<row r="1"><c r="A1" t="inlineStr"><is><t>slug</t></is></c><c r="B1" t="inlineStr"><is><t>title</t></is></c></row>'
      + '<row r="2"><c r="AAAAAA2" t="s"><v>0</v></c></row>'
      + '</sheetData></worksheet>';
    const buf = new Uint8Array(makeZip([{ name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet, 'utf8') }]));
    assert.ok(buf.length < 1024 * 1024, 'the crafted .xlsx stays under the 1 MB upload cap');

    assert.throws(() => readXlsx(buf), /too many columns/i);
    const r = parseUploadBytes('wide.xlsx', buf);
    assert.equal(r.ok, false);
    assert.ok(r.errors!.some((e) => /could not be read|re-export/i.test(e.message)), 'a re-export hint is returned');
  });

  test('a column within the ceiling is accepted (the guard is not over-eager)', () => {
    // Column "ALL" is index 1049-1 = ... but we only need < 1024. "AN" = 26*1+14-1 = 39 (< 1024).
    const sheet = '<worksheet><sheetData>'
      + '<row r="1"><c r="A1" t="inlineStr"><is><t>slug</t></is></c><c r="AN1" t="inlineStr"><is><t>title</t></is></c></row>'
      + '<row r="2"><c r="A2" t="inlineStr"><is><t>alpha</t></is></c><c r="AN2" t="inlineStr"><is><t>Alpha Game</t></is></c></row>'
      + '</sheetData></worksheet>';
    const buf = new Uint8Array(makeZip([{ name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet, 'utf8') }]));
    const rows = readXlsx(buf);
    // AN is column index 39, so the row array is 40 long with the title at index 39.
    assert.equal(rows[1].cells.length, 40);
    assert.equal(rows[1].cells[39], 'Alpha Game');
  });
});

describe('readXlsx bounds the number of rows read', () => {
  test('a sheet with more rows than the structural ceiling is refused with the row-limit message', () => {
    // 10,001 self-closing rows — just over the reader's structural ceiling (MAX_ROWS_TO_READ=10000),
    // far over the product cap (200). Each `<row/>` is a few bytes, so the file stays tiny; the point
    // is that readXlsx must stop before materialising the whole sheet, and the caller must report the
    // row limit rather than inflating/parsing all of them first.
    const sheet = '<worksheet><sheetData>'
      + Array.from({ length: 10_001 }, (_, i) => `<row r="${i + 1}"/>`).join('')
      + '</sheetData></worksheet>';
    const buf = new Uint8Array(makeZip([{ name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet, 'utf8') }]));
    assert.ok(buf.length < 1024 * 1024, 'the crafted .xlsx stays under the 1 MB upload cap');

    assert.throws(() => readXlsx(buf), /too many rows/i);
    const r = parseUploadBytes('huge.xlsx', buf);
    assert.equal(r.ok, false);
    assert.ok(
      r.errors!.some((e) => /too many rows/i.test(e.message) && e.message.includes(String(MAX_ROWS))),
      'the product row limit is reported',
    );
  });
});