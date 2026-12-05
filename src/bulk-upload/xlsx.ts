// A dependency-free reader for .xlsx spreadsheets (an .xlsx is a ZIP of XML parts). The project
// has no spreadsheet library and the card says uploads come "from google sheets", whose File ->
// Download -> Microsoft Excel (.xlsx) export produces exactly this shape: a ZIP whose first
// worksheet is xl/worksheets/sheet1.xml with cells that reference xl/sharedStrings.xml (or use
// inline strings). We unzip with Node's built-in zlib and pull the cell text out of the XML — no
// third-party dependency, no formula evaluation (the template only ever holds literal text).
//
// This is intentionally small: it reads the strings a bulk upload needs and nothing else (no
// styles, number formats, charts, or macros). Anything it cannot read is reported as an error the
// caller surfaces to the user, rather than being silently mis-parsed.

import { inflateRawSync } from 'node:zlib';

export interface XlsxCell { cells: string[]; row: number }

function readU16(b: Uint8Array, o: number): number { return b[o] | (b[o + 1] << 8); }
function readU32(b: Uint8Array, o: number): number { return ((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0); }

const EOCD_SIG = 0x06054b50; // PK 05 06 — end of central directory
const CD_SIG = 0x02014b50; // PK 01 02 — central directory file header

// Zip-bomb guards, mirroring the web-build zip reader (public/setup.js). An .xlsx is untrusted
// bytes from any studio maintainer, and a ~1 MB crafted archive can inflate to gigabytes. We cap
// the number of parts, the size of any single part, and the total inflated size — all of which
// bound memory well before an OOM, and are far above a real 200-row Google-Sheets export (~KBs).
const MAX_ENTRIES = 128; // a Sheets export has a handful of parts (workbook, sheet, strings…).
const MAX_INFLATED_PER_ENTRY = 8 * 1024 * 1024; // 8 MB per part.
const MAX_INFLATED_TOTAL = 8 * 1024 * 1024; // 8 MB total across all parts.

// Structural ceilings on the parsed worksheet, independent of the zip-bomb size limits above. A
// crafted cell reference like `AAAAAA1` maps to column ~3.2e8; without a ceiling that turns one
// sub-1 KB .xlsx into a ~3.2e8-long sparse array (then a fill loop over it) — an OOM/hang the byte
// limits above do NOT catch. These bound memory before any such allocation: a real Google-Sheets
// upload of the 10-column template is far under both. (The product row limit is still enforced on
// the parsed rows in parse.ts/finish(), which gives the user the precise "too many rows" message;
// this ceiling only stops a pathological sheet from being materialised whole.)
const MAX_COLUMNS = 1024; // widest column index a cell reference may name.
const MAX_ROWS_TO_READ = 10_000; // structural ceiling on rows parsed (>> the product MAX_ROWS).

// Unzips into a map of entry name to (already-inflated) bytes. Supports stored (0) and deflate (8).
export function unzip(bytes: Uint8Array): Map<string, Uint8Array> {
  // Locate the end-of-central-directory record (a comment can trail it, so scan backwards).
  let eocd = -1;
  const floor = Math.max(0, bytes.length - 66000);
  for (let i = bytes.length - 22; i >= floor; i--) {
    if (readU32(bytes, i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not an xlsx file');

  const count = readU16(bytes, eocd + 10);
  if (count > MAX_ENTRIES) throw new Error('the xlsx has too many parts');
  let p = readU32(bytes, eocd + 16);
  const out = new Map<string, Uint8Array>();
  const decoder = new TextDecoder();
  let totalInflated = 0;

  for (let n = 0; n < count; n++) {
    if (readU32(bytes, p) !== CD_SIG) break;
    const method = readU16(bytes, p + 10);
    const compSize = readU32(bytes, p + 20);
    const nameLen = readU16(bytes, p + 28);
    const extraLen = readU16(bytes, p + 30);
    const commentLen = readU16(bytes, p + 32);
    const localOff = readU32(bytes, p + 42);
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));

    const localNameLen = readU16(bytes, localOff + 26);
    const localExtraLen = readU16(bytes, localOff + 28);
    const dataStart = localOff + 30 + localNameLen + localExtraLen;
    const comp = bytes.subarray(dataStart, dataStart + compSize);

    let data: Uint8Array;
    if (method === 0) data = comp;
    else if (method === 8) {
      // Bound the inflated output before it is allocated: a crafted part cannot expand past the
      // per-part limit, and the running total cannot exceed the overall limit.
      const budget = MAX_INFLATED_TOTAL - totalInflated;
      if (budget <= 0) throw new Error('the xlsx unpacks to more than the allowed limit');
      try {
        data = new Uint8Array(inflateRawSync(comp, { maxOutputLength: Math.min(MAX_INFLATED_PER_ENTRY, budget) }));
      } catch {
        // Output exceeded the cap (a zip bomb) or the deflated stream is corrupt.
        throw new Error('the xlsx could not be unpacked (it may be compressed too aggressively)');
      }
    } else throw new Error('unsupported xlsx compression method ' + method);

    totalInflated += data.byteLength;
    if (totalInflated > MAX_INFLATED_TOTAL) throw new Error('the xlsx unpacks to more than the allowed limit');
    out.set(name, data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

// Decodes the XML entities Excel writes into cell text.
function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole: string, code: string) => {
    if (code === 'amp') return '&';
    if (code === 'lt') return '<';
    if (code === 'gt') return '>';
    if (code === 'quot') return '"';
    if (code === 'apos') return "'";
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return whole;
  });
}

// Concatenates every <t> text run inside a shared-string or inline-string block. Rich-text cells
// split a value across several runs, so we join them in document order. A self-closing `<t/>`
// (e.g. `<t xml:space="preserve"/>`, an empty-but-attributed run) is matched FIRST — otherwise the
// open-tag branch's `\s[^>]*` eats the trailing `/` and lazily swallows the next run, shifting text.
function textOfRuns(xml: string): string {
  let out = '';
  const re = /<t(?:\s[^>]*)?\/>|<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) if (m[1] !== undefined) out += decodeEntities(m[1]);
  return out;
}

// "AB" -> 27 (0-based column index of a spreadsheet cell reference's letters).
function columnIndex(ref: string): number {
  let col = 0;
  for (const ch of ref) {
    if (ch >= 'A' && ch <= 'Z') col = col * 26 + (ch.charCodeAt(0) - 64);
    else if (ch >= 'a' && ch <= 'z') col = col * 26 + (ch.charCodeAt(0) - 96);
    else break;
  }
  return col - 1;
}

// Reads the first worksheet of an .xlsx buffer into rows of cell strings, each tagged with its
// 1-based sheet row number (the row's "r" attribute, so a sparse sheet keeps the numbers the user
// sees). Throws if the buffer isn't a readable xlsx.
export function readXlsx(bytes: Uint8Array): XlsxCell[] {
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error('not an xlsx file');
  const files = unzip(bytes);
  const decoder = new TextDecoder();

  // Shared strings (indexed text cells reference this table).
  const shared: string[] = [];
  const ss = files.get('xl/sharedStrings.xml');
  if (ss) {
    const xml = decoder.decode(ss);
    // Self-closing `<si/>` (an empty shared string) is matched first so it can't swallow the next
    // entry and shift every following string by one.
    const si = /<si(?:\s[^>]*)?\/>|<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
    let m: RegExpExecArray | null;
    while ((m = si.exec(xml)) !== null) shared.push(textOfRuns(m[0]));
  }

  // First worksheet: prefer sheet1.xml, else the lowest-numbered worksheet part.
  let sheet: Uint8Array | undefined = files.get('xl/worksheets/sheet1.xml');
  if (!sheet) {
    const names = [...files.keys()].filter((k) => /^xl\/worksheets\/[^/]+\.xml$/.test(k)).sort();
    if (names.length) sheet = files.get(names[0]!);
  }
  if (!sheet) throw new Error('the xlsx file has no worksheet');
  const xml = decoder.decode(sheet);

  const rows: XlsxCell[] = [];
  // Self-closing `<row/>` MUST be tried first: the paired-tag branch's `[^>]*` would otherwise
  // match the trailing `/`, treat `<row r="1"/>` as an open tag, and swallow the next row up to its
  // `</row>`, merging that row's cells under the wrong row number.
  const rowRe = /<row(?:\s[^>]*)?\/>|<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    if (rows.length >= MAX_ROWS_TO_READ) throw new Error('the xlsx has too many rows');
    const rowXml = rowMatch[0];
    const rowAttr = rowXml.match(/\br="(\d+)"/);
    const rowNum = rowAttr ? parseInt(rowAttr[1]!, 10) : rows.length + 1;

    const cells: string[] = [];
    // Self-closing `<c/>` first, for the same reason as rowRe: otherwise a styled-but-empty cell
    // like `<c r="A2" s="1"/>` (common in Sheets/Excel exports) is read as an open tag that swallows
    // the next cell, shifting every following value one column left (a title landing in `slug`).
    const cellRe = /<c(?:\s[^>]*)?\/>|<c(?:\s[^>]*)?>([\s\S]*?)<\/c>/g;
    let cellMatch: RegExpExecArray | null;
    let autoCol = 0;
    while ((cellMatch = cellRe.exec(rowXml)) !== null) {
      const c = cellMatch[0];
      const ref = c.match(/\br="([A-Za-z]+)\d+"/);
      const t = c.match(/\bt="([^"]*)"/);
      const type = t ? t[1] : '';
      let value = '';
      if (type === 's') {
        const v = c.match(/<v[^>]*>(\d+)<\/v>/);
        if (v) value = shared[Number(v[1])] ?? '';
      } else if (type === 'inlineStr') {
        const isBlock = c.match(/<is(?:\s[^>]*)?>[\s\S]*?<\/is>/);
        if (isBlock) value = textOfRuns(isBlock[0]);
      } else {
        const v = c.match(/<v[^>]*>([\s\S]*?)<\/v>/);
        if (v) value = decodeEntities(v[1]);
      }
      const ci = ref ? columnIndex(ref[1]!) : autoCol;
      // Bail on an absurd column index (e.g. a crafted `<c r="AAAAAA1"/>` → ~3.2e8) BEFORE writing
      // into the array, so we never materialise a giant sparse array. Throws out to readXlsx's
      // caller, which surfaces the friendly 'could not be read / re-export' error.
      if (!Number.isFinite(ci) || ci < 0 || ci >= MAX_COLUMNS) throw new Error('the xlsx has a cell in too many columns');
      cells[ci] = value;
      autoCol = ci + 1;
    }
    for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = '';
    rows.push({ cells, row: rowNum });
  }
  return rows;
}
