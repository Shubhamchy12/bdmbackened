/**
 * PDF price list / catalogue -> product rows.
 *
 * Plain pdf-parse text glues neighbouring cells together ("SIZEFINISHBOX",
 * "510 X 360 X 815 MM22500"), so this reads text WITH positions from pdf.js and rebuilds
 * lines and cells from x/y coordinates. Three layout strategies run on the result and the
 * one that finds the most products wins:
 *
 *   table      header row + rows below, cells mapped to columns by x (e.g. VARSO MRP list).
 *              A line that only fills the name column is joined to the next row (wrapped names).
 *   codeTable  Code | Description | Dimension | Color | MRP with no name column (e.g. the
 *              Parryware tabular list): one row per code, wrapped descriptions and merged
 *              Color / MRP cells attached to their rows, section titles as the collection.
 *   cards      every product is a card: name, optional type, a small header (SIZE FINISH ...)
 *              and one value line under it (e.g. JK clearing stock).
 *   catalogue  a grid of cards keyed by "Cat. No. <code>" with a price below it
 *              (e.g. CERA). Name, size and finish are taken from the same column above.
 *
 * Output: string[][] where row 0 holds canonical field keys (name, code, size, mrp, ...).
 * Scanned PDFs (images only) have no text layer and are reported as such.
 */
import fs from 'fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

const TILE_TYPES = /\b(GVT|PGVT|VITRIFIED|CERAMIC|PORCELAIN|DOUBLE CHARGE|FULL ?BODY|SLAB|GRANITE|MARBLE|TILES?)\b/i;
const FINISH_WORDS = ['HIGH GLOSS', 'GLOSSY', 'GLOSS', 'MATT', 'MATTE', 'SATIN', 'RUSTIC', 'POLISHED', 'LAPATO', 'SUGAR', 'CARVING', 'ROCKER'];
const QTY_LINE = /^\d+\s*-?\s*(box|boxes|pcs|nos)\.?$/i;
const DIMS = /\d+(?:\.\d+)?\s*[x×*]\s*\d+(?:\.\d+)?(?:\s*[x×*]\s*\d+(?:\.\d+)?)?\s*(mm|cm|ft)?/i;
// One or more prices in a cell: "22500", "` 19,490", "₹ 1,680", "` 7,560 ` 9,450" (one per colour).
const PRICE_CELL = /^(?:(?:[`₹]|rs\.?)?\s*\d{1,3}(?:,\d{2,3})*(?:\.\d+)?\s*)+$|^(?:[`₹]\s*\d+(?:\.\d+)?\s*)+$/i;

// First price in the cell; a multi-colour cell lists the base colour first.
const price = (s) => (String(s ?? '').match(/\d[\d,]*(?:\.\d+)?/)?.[0] || '').replace(/,/g, '');

const COLOUR_WORDS = new Set(['BEIGE', 'COFFEE', 'DARK', 'LIGHT', 'GREY', 'GRAY', 'BLACK', 'WHITE', 'SNOW', 'IVORY', 'MATT', 'MATTE', 'GLOSSY',
  'FRENCH', 'ROSE', 'GOLD', 'SILVER', 'CHROME', 'PLATINUM', 'BRONZE', 'COPPER', 'BROWN', 'BLUE', 'GREEN', 'RED', 'PINK', 'CREAM', 'SILKY',
  'STAR', 'ANTIQUE', 'GUN', 'METAL', 'BRUSHED', 'NICKEL', 'CHAMPAGNE', 'ALMOND', 'PEARL', 'CHARCOAL', 'TITANIUM', 'SAND', '-', '&']);
const isColourOnly = (t) => String(t).toUpperCase().split(/\s+/).filter(Boolean).every((w) => COLOUR_WORDS.has(w));
const PRODUCT_NOUN = /\b(ewcs?|basins?|wash|cisterns?|urinals?|faucets?|mixers?|showers?|taps?|knobs?|couplings?|mirrors?|tanks?|bidets?|sinks?|covers?|plates?|valves?|spouts?|trays?|tiles?|closets?|pans?|wc)\b/i;

// ── 1. Positioned text -> lines of cells ──────────────────────────────────────
// A glyph the PDF gives no Unicode for. In supplier PDFs these are the typographic ligatures
// (ti, tt, ft, tti), so "Compatible" arrives as "Compa?ble". The ligature itself is not in the
// file, so it is put back from the spelling around it; "ti" is by far the most common.
const LOST_GLYPH = '\uE000';
const LIGATURE_FIXES = [
  [/Vi\uE000oria/gi, (m) => `${m.slice(0, 2)}ttoria`], // Vittoria
  [/ua\uE000r/gi, (m) => `${m.slice(0, 2)}ttr`], // Quattro
  [/([aiu])\uE000ng/gi, '$1tting'], // Squatting, Fittings
  [/u\uE000(on|er)/gi, 'utt$1'], // Button, Butter
  [/a\uE000(?=e|[^a-z]|$)/gi, 'att'], // Matte, Matt-Black, Matt
  [/o\uE000(?=\s|$)/gi, 'oft'], // Soft Close
  [/(\d)\uE000/g, '$1'], // a unit mark after a number ("1.5?"): unknown, left out
];
export const repairLostGlyphs = (text) => {
  let t = String(text ?? '');
  if (!t.includes(LOST_GLYPH)) return t;
  for (const [re, to] of LIGATURE_FIXES) t = t.replace(re, to);
  return t.replace(/\uE000/g, 'ti');
};

async function readPositionedText(filePath) {
  const pdfParse = require('pdf-parse/lib/pdf-parse.js');
  const pages = [];
  const pagerender = async (page) => {
    // Whitespace is normalised here instead of by pdf.js, because pdf.js also turns a glyph
    // with no Unicode mapping (\u0000, e.g. the "ti" / "tt" ligatures in the Parryware list)
    // into a plain space, and then "Description" can no longer be told from "Descrip on".
    const tc = await page.getTextContent({ normalizeWhitespace: false });
    const items = tc.items
      .map((it) => ({ ...it, str: String(it.str || '').replace(/\u0000/g, LOST_GLYPH).replace(/\s/g, ' ') }))
      .filter((it) => it.str.trim())
      .map((it) => ({ s: it.str, x: it.transform[4], y: it.transform[5], w: it.width || 0 }));
    pages.push(items);
    return '';
  };
  const data = await pdfParse(await fs.promises.readFile(filePath), { pagerender });
  return { pages, numPages: data.numpages };
}

function toLines(pages) {
  const lines = [];
  pages.forEach((items, pageIndex) => {
    const rows = [];
    for (const it of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
      const row = rows.find((r) => Math.abs(r.y - it.y) <= 2.5);
      if (row) row.items.push(it); else rows.push({ y: it.y, items: [it] });
    }
    for (const r of rows.sort((a, b) => b.y - a.y)) {
      const cells = [];
      for (const it of r.items.sort((a, b) => a.x - b.x)) {
        const last = cells[cells.length - 1];
        const gap = last ? it.x - last.end : Infinity;
        // Glyph-by-glyph text (CERA) has ~0 gaps; real column breaks are much wider.
        if (last && gap < 6) {
          last.text += (gap > 1.5 && !last.text.endsWith(' ') && !it.s.startsWith(' ') ? ' ' : '') + it.s;
          last.end = it.x + it.w;
        } else {
          cells.push({ text: it.s, x: it.x, end: it.x + it.w });
        }
      }
      const clean = cells.map((c) => ({ ...c, text: repairLostGlyphs(c.text).replace(/\s+/g, ' ').trim() })).filter((c) => c.text);
      if (clean.length) lines.push({ page: pageIndex, y: r.y, cells: clean, text: clean.map((c) => c.text).join(' ') });
    }
  });
  return lines;
}

// A line that appears once per page on at least half of the pages is a page header/footer.
function boilerplateSet(lines, numPages) {
  if (numPages < 2) return new Set();
  const perPage = new Map();
  for (const l of lines) {
    const k = l.text.toLowerCase();
    if (!perPage.has(k)) perPage.set(k, new Map());
    const m = perPage.get(k);
    m.set(l.page, (m.get(l.page) || 0) + 1);
  }
  const out = new Set();
  for (const [k, m] of perPage) {
    const oncePerPage = [...m.values()].every((n) => n === 1);
    if (oncePerPage && m.size >= Math.max(2, numPages * 0.5)) out.add(k);
  }
  return out;
}

const nearestColumn = (cols, x, maxDist) => {
  let best = null; let bestD = Infinity;
  for (const c of cols) { const d = Math.abs(c.x - x); if (d < bestD) { bestD = d; best = c; } }
  return bestD <= maxDist ? best : null;
};

const finishFromName = (name) => {
  const up = ` ${String(name).toUpperCase()} `;
  return FINISH_WORDS.find((w) => up.includes(` ${w} `)) || '';
};

// Columns that only take the cells printed under their own header.
const OVERLAP_ONLY = new Set(['godown']);

// ── 2a. Table strategy ────────────────────────────────────────────────────────
// Header text the import has no field for becomes an "extra:<header>" column (set per run
// by pdfToRows). Extra columns only take cells printed under their own header.
let extraKeyForHeader = () => '';
const isExtra = (key) => String(key || '').startsWith('extra:');

function tableStrategy(lines, mapHeader, boiler) {
  let cols = null;
  let pendingName = '';
  const rows = [];
  for (const l of lines) {
    if (boiler.has(l.text.toLowerCase())) continue;
    const keys = l.cells.map((c) => mapHeader(c.text));
    if (keys.includes('name') && keys.filter(Boolean).length >= 2) {
      // A header the import does not know (e.g. "Rampura", "GODOWN") is kept as an empty
      // column, so its values stay in it instead of being glued onto the nearest known column
      // ("FB-02 BDM-1" as the code, "15 MM BDM" as the thickness). Short fragments such as
      // "(Rs)" next to a known header are not columns of their own.
      cols = l.cells.map((c, i) => ({ key: keys[i], x: c.x, end: c.end, text: c.text }))
        .filter((c, i, all) => c.key || (/[a-z]{3}/i.test(c.text) && !all.some((o) => o.key && Math.abs(o.x - c.x) < 25)))
        // The unknown headers that remain are real columns: keep their values under their name.
        .map((c) => (c.key ? c : { ...c, key: extraKeyForHeader(c.text) || undefined }));
      pendingName = '';
      continue;
    }
    if (!cols) continue;
    const obj = {};
    for (const c of l.cells) {
      const cellEnd = c.end ?? c.x;
      // An unknown column only keeps a cell printed under its own header; anything else goes
      // to the nearest known column as before (left-aligned names start beside "GODOWN").
      // GODOWN is read the same way: a narrow column the names start right beside.
      const own = cols.find((k) => (!k.key || isExtra(k.key) || OVERLAP_ONLY.has(k.key)) && c.x < k.end && cellEnd > k.x);
      if (own) { if (own.key) obj[own.key] = obj[own.key] ? `${obj[own.key]} ${c.text}` : c.text; continue; }
      const col = nearestColumn(cols.filter((k) => k.key && !isExtra(k.key) && !OVERLAP_ONLY.has(k.key)), c.x, 160);
      if (!col) continue;
      obj[col.key] = obj[col.key] ? `${obj[col.key]} ${c.text}` : c.text;
    }
    // A wrapped-name line is one with only the name; an extra column alone does not make a data line.
    const others = Object.keys(obj).filter((k) => k !== 'name' && !isExtra(k));
    if (!others.length) {                       // name-only line: a wrapped name, wait for the data line
      if (obj.name) pendingName = pendingName ? `${pendingName} ${obj.name}` : obj.name;
      continue;
    }
    obj.name = [pendingName, obj.name].filter(Boolean).join(' ').trim();
    pendingName = '';
    if (!obj.name) continue;
    if (!obj.finish) { const f = finishFromName(obj.name); if (f) obj.finish = f; }
    rows.push(obj);
  }
  return rows;
}

// ── 2a'. Code table strategy ──────────────────────────────────────────────────
// A price list whose header is Code | Description | Dimension | Color | MRP (e.g. the
// Parryware tabular list): no "Product Name" column, so the table strategy never starts.
// Every row is anchored on its catalogue code, and the other cells are attached to rows:
//   - a cell level with a code (within ALIGN) belongs to that row;
//   - description text above/below the code line is the same row's wrapped description;
//   - a Color / Dimension / MRP cell between rows is a merged cell: it fills every row of
//     its block that has no value of its own (Color "Matte Black" for four codes, one MRP
//     for two codes);
//   - an all-capitals line with no code ("QUATTRO COLLECTION (MATTE BLACK)") starts a new
//     block and is kept as the rows' collection.
// It only runs when a header line has a code column, a price column and a description or
// name column, so PDFs the other strategies already read are not affected.
const PRICE_KEYS = ['mrp', 'retail_rate', 'dealer_rate', 'purchase_rate'];
const CODE_TOKEN = /^(?=[A-Z0-9#*./-]*\d)[A-Z0-9][A-Z0-9./-]{3,}[#*]*$/;
const ALIGN = 4; // points: same printed row
const WRAP = 18; // points: a wrapped description line is at most this far from its code
const MARGIN_SKIP = /^(\*+|ref\.?|page\s*no\.?|catalogue|s\.?\s*no\.?|sr\.?\s*no\.?|\d{1,4})$/i;
const isHeading = (l) => /[A-Z]{3}/.test(l.text) && !/[a-z]/.test(l.text) && !PRICE_CELL.test(l.text.replace(/\/-/g, ''));
const cleanPrice = (s) => price(String(s).replace(/\/-/g, ''));

function codeTableStrategy(lines, mapHeader, boiler) {
  const out = [];
  // Split into blocks: from one header line to the next (normally one per page).
  const blocks = [];
  let current = null;
  let titleAbove = { page: -1, text: '' }; // a section title printed above the page's header row
  let lastSection = ''; // a page without its own title continues the previous page's section
  for (const l of lines) {
    const keys = l.cells.map((c) => mapHeader(c.text));
    const isHeader = keys.includes('code') && keys.some((k) => PRICE_KEYS.includes(k)) && (keys.includes('description') || keys.includes('name'));
    if (isHeader) {
      const known = l.cells.map((c, i) => ({ key: keys[i], x: c.x, end: c.end })).filter((c) => c.key);
      // An unknown header becomes a new column when it is a real word and stands clear of the
      // known headers. A fragment beside a known header ("Ref." before "Code") is not a column.
      const extras = l.cells
        .map((c, i) => ({ key: keys[i] ? '' : extraKeyForHeader(c.text), x: c.x, end: c.end, text: c.text }))
        .filter((c) => c.key && /[a-z]{3}/i.test(c.text)
          && !known.some((k) => Math.min(c.end, k.end) - Math.max(c.x, k.x) > -12));
      const cols = [...known, ...extras.map(({ text, ...c }) => c)];
      if (current?.lastSection) lastSection = current.lastSection;
      const startSection = titleAbove.page === l.page ? titleAbove.text : lastSection;
      current = { page: l.page, headerY: l.y, cols, lines: [], startSection, lastSection: startSection };
      blocks.push(current);
      continue;
    }
    if (current && l.page !== current.page) { lastSection = current.lastSection; current = null; } // a page without a header is not this table
    if (!current) { if (isHeading(l) && !boiler.has(l.text.toLowerCase())) titleAbove = { page: l.page, text: l.text.replace(/\s+/g, ' ').trim() }; continue; }
    if (!boiler.has(l.text.toLowerCase())) {
      current.lines.push(l);
      if (isHeading(l) && !l.cells.some((c) => CODE_TOKEN.test(c.text))) current.lastSection = l.text.replace(/\s+/g, ' ').trim();
    }
  }

  for (const block of blocks) {
    const { cols } = block;
    const codeCol = cols.find((c) => c.key === 'code');
    const textKey = cols.some((c) => c.key === 'name') ? 'name' : 'description';
    // A data cell belongs to the header it overlaps most, else to the nearest header edge.
    const columnOf = (cell) => {
      let best = null; let bestScore = -Infinity;
      for (const c of cols) {
        const overlap = Math.min(cell.end, c.end) - Math.max(cell.x, c.x);
        const score = overlap > 0 ? overlap : -Math.min(Math.abs(cell.x - c.end), Math.abs(cell.end - c.x), Math.abs(cell.x - c.x));
        if (score > bestScore) { bestScore = score; best = c; }
      }
      return best;
    };

    // Pass 1: rows (one per code), section headings, and the other cells with their y.
    const rows = [];
    const loose = []; // { key, text, y }
    const notes = []; // margin text such as "Coming Soon"
    let section = block.startSection || '';
    let sectionNo = 0;
    for (const l of block.lines) {
      const codeCell = l.cells.find((c) => c.end <= codeCol.end + 45 && c.x >= codeCol.x - 25 && CODE_TOKEN.test(c.text));
      if (!codeCell && isHeading(l)) { section = l.text.replace(/\s+/g, ' ').trim(); sectionNo += 1; continue; }
      if (codeCell) rows.push({ y: l.y, section, sectionNo, code: codeCell.text.replace(/[#*]+$/, ''), values: {}, text: [] });
      for (const cell of l.cells) {
        if (cell === codeCell) continue;
        if (cell.end < codeCol.x - 2) { // left margin (page no., "Coming Soon")
          if (!MARGIN_SKIP.test(cell.text)) notes.push({ text: cell.text, y: l.y, sectionNo });
          continue;
        }
        const col = columnOf(cell);
        if (!col) continue;
        // Text printed right after the code ("Mirror", "Standard") sits nearer the Code header
        // than the centred Description header; it is description, never a second code.
        const key = col.key === 'code' || col.key === textKey ? textKey : col.key;
        loose.push({ key, text: cell.text, y: l.y, sectionNo });
      }
    }
    if (!rows.length) continue;
    const nearestRow = (y, sectionNo, filter = () => true) => {
      let best = null; let bestD = Infinity;
      for (const r of rows) {
        if (r.sectionNo !== sectionNo || !filter(r)) continue;
        const d = Math.abs(r.y - y);
        if (d < bestD) { bestD = d; best = r; }
      }
      return { row: best, d: bestD };
    };

    // Pass 2: description text joins its nearest code row (wrapped lines, compatibility notes).
    // A footnote ("#For more info, Refer to …", "*To be purchased separately …") is not part of a name.
    const textPieces = loose.filter((p) => p.key === textKey && !/^[#*]/.test(p.text));
    const twoNearest = (y, sectionNo) => rows.filter((r) => r.sectionNo === sectionNo)
      .map((r) => ({ r, d: Math.abs(r.y - y) })).sort((a, b) => a.d - b.d).slice(0, 2);
    // Level pieces first, so "has its own description" is known before merged cells are shared.
    for (const piece of textPieces) {
      const [a] = twoNearest(piece.y, piece.sectionNo);
      if (a && a.d <= ALIGN) { a.r.text.push(piece); a.r.ownText = true; piece.done = true; }
    }
    for (const piece of textPieces.filter((p) => !p.done)) {
      const [a, b] = twoNearest(piece.y, piece.sectionNo);
      if (!a || a.d > WRAP) continue;
      a.r.text.push(piece);
      // Printed exactly between two codes that have no description of their own: a merged cell
      // ("Pillar Cock" for the body G5001A1 and the trim T5001A1). Both get it.
      if (b && b.d <= WRAP && b.d - a.d <= 2 && !a.r.ownText && !b.r.ownText) b.r.text.push(piece);
    }
    // A description written once, level with the middle row of a group ("Europa (Steel
    // Enamelled)" for three bath sizes): the rows just above and below it, the same distance
    // away and with nothing of their own, share it. Nothing else is copied from a neighbour.
    const inSection = (r) => rows.filter((o) => o.sectionNo === r.sectionNo).sort((p, q) => q.y - p.y);
    for (const r of rows) {
      if (!r.ownText) continue;
      const list = inSection(r);
      const i = list.indexOf(r);
      const above = list[i - 1]; const below = list[i + 1];
      if (!above || !below || above.text.length || below.text.length) continue;
      const da = above.y - r.y; const db = r.y - below.y;
      if (da <= WRAP && db <= WRAP && Math.abs(da - db) <= 3) {
        const shared = r.text.filter((p) => Math.abs(p.y - r.y) <= ALIGN);
        above.text = shared.map((p) => ({ ...p })); below.text = shared.map((p) => ({ ...p }));
      }
    }
    for (const note of notes) {
      const { row, d } = nearestRow(note.y, note.sectionNo);
      if (row && d <= WRAP) row.note = row.note ? `${row.note} ${note.text}` : note.text;
    }

    // Pass 3: every other column. Level cells first, then merged cells fill the rest of their block.
    for (const key of [...new Set(loose.map((p) => p.key))].filter((k) => k !== textKey)) {
      const pieces = loose.filter((p) => p.key === key).sort((a, b) => b.y - a.y);
      // A label written on two lines ("Deep" / "Rose Gold") is one cell: join pieces that are
      // close together when at least one of them is not level with a code.
      const merged = [];
      for (const p of pieces) {
        const last = merged[merged.length - 1];
        const unaligned = (q) => nearestRow(q.y, q.sectionNo).d > ALIGN - 1;
        if (last && last.sectionNo === p.sectionNo && last.lastY - p.y <= 12 && !PRICE_KEYS.includes(key) && key !== 'size' && (unaligned(last) || unaligned(p))) {
          last.text = `${last.text} ${p.text}`; last.y = (last.y + p.y) / 2; last.lastY = p.y;
        } else merged.push({ ...p, lastY: p.y });
      }
      // Labels (colour, finish ...): each row takes the nearest label of its section. That is
      // right both for one colour per row and for one "Matte Black" written once for a group.
      if (!PRICE_KEYS.includes(key) && key !== 'size') {
        for (const r of rows) {
          let best = null; let bestD = Infinity;
          for (const p of merged) { if (p.sectionNo === r.sectionNo && Math.abs(p.y - r.y) < bestD) { bestD = Math.abs(p.y - r.y); best = p; } }
          if (best) r.values[key] = best.text;
        }
        continue;
      }
      const spare = [];
      for (const p of merged) {
        const { row, d } = nearestRow(p.y, p.sectionNo, (r) => r.values[key] === undefined);
        if (row && d <= ALIGN) row.values[key] = p.text; else spare.push(p);
      }
      // Merged cells: each row still without a value takes the nearest spare cell of its
      // block, unless a row that has its own value sits between them.
      for (const r of rows) {
        if (r.values[key] !== undefined) continue;
        let best = null; let bestD = Infinity;
        for (const p of spare) {
          if (p.sectionNo !== r.sectionNo) continue;
          const lo = Math.min(p.y, r.y); const hi = Math.max(p.y, r.y);
          const blocked = rows.some((o) => o !== r && o.sectionNo === r.sectionNo && o.y > lo && o.y < hi && o.values[key] !== undefined && !o.fromSpare?.[key]);
          const d = Math.abs(p.y - r.y);
          if (!blocked && d < bestD) { bestD = d; best = p; }
        }
        // A merged price/size covers its neighbouring rows only.
        if (best && bestD <= WRAP) { r.values[key] = best.text; r.fromSpare = { ...(r.fromSpare || {}), [key]: true }; }
      }
    }

    for (const r of rows) {
      const text = r.text.sort((a, b) => b.y - a.y).map((p) => p.text).join(' ').replace(/\s+/g, ' ').replace(/\*+$/, '').trim();
      const obj = { code: r.code, name: text || r.code };
      for (const [k, v] of Object.entries(r.values)) obj[k] = PRICE_KEYS.includes(k) ? cleanPrice(v) : v.replace(/\s+/g, ' ').trim();
      if (r.section) obj.collection = r.section;
      if (r.note) obj.description = r.note;
      out.push(obj);
    }
  }
  return out;
}

// ── 2b. Card strategy (header + one value line per product) ───────────────────
function cardStrategy(lines, mapHeader, boiler) {
  const rows = [];
  let blockStart = 0;
  for (let i = 0; i < lines.length - 1; i++) {
    const l = lines[i];
    const keys = l.cells.map((c) => mapHeader(c.text));
    if (keys.includes('name') || keys.filter(Boolean).length < 2) continue;
    const valuesLine = lines[i + 1];
    if (valuesLine.page !== l.page) continue;
    const cols = l.cells.map((c, idx) => ({ key: keys[idx], x: c.x }));
    const obj = {};
    for (const c of valuesLine.cells) {
      const col = nearestColumn(cols, c.x, 60);
      if (col?.key) obj[col.key] = c.text;
    }
    // Values that wrap ("MATT" / "CARVING" / "PRO") continue on the lines below, aligned under
    // their column. Every cell of such a line sits under a header column; a name line does not.
    let j = i + 2;
    while (j < lines.length && lines[j].page === l.page) {
      const next = lines[j];
      const hits = next.cells.map((c) => nearestColumn(cols, c.x, 40));
      if (!hits.every(Boolean)) break;
      next.cells.forEach((c, idx) => {
        const key = hits[idx].key;
        if (key && !QTY_LINE.test(c.text)) obj[key] = obj[key] ? `${obj[key]} ${c.text}` : c.text;
      });
      j++;
    }
    const block = lines.slice(blockStart, i)
      .filter((b) => !boiler.has(b.text.toLowerCase()) && !QTY_LINE.test(b.text) && !b.cells.map((c) => mapHeader(c.text)).filter(Boolean).length);
    blockStart = j;
    if (!block.length || !Object.keys(obj).length) continue;
    obj.name = block[0].text;
    const extra = block.slice(1).map((b) => b.text);
    const type = extra.find((t) => TILE_TYPES.test(t));
    if (type) obj.tile_type = type;
    const rest = extra.filter((t) => t !== type);
    if (rest.length) obj.description = rest.join(', ');
    rows.push(obj);
  }
  return rows;
}

// ── 2c. Catalogue strategy ("Cat. No. <code>" + price below) ──────────────────
function catalogueStrategy(lines) {
  const cells = [];
  for (const l of lines) for (const c of l.cells) cells.push({ ...c, page: l.page, y: l.y });
  const CAT = /^#?\s*cat\.?\s*no\.?\s*[.:]?\s*([A-Z0-9][A-Z0-9 \-/]{3,})$/i;
  // Upper-case product name; \p{Lu} so accented names like "CAFÉ - WHITE" qualify.
  const isName = (t) => /^[\p{Lu}0-9][\p{Lu}0-9 &\-./()'+]*$/u.test(t) && (t.match(/\p{Lu}/gu) || []).length >= 3 && !DIMS.test(t) && !/^CAT\b/i.test(t);
  const rows = [];
  for (const cat of cells) {
    const m = cat.text.match(CAT);
    if (!m) continue;
    const code = m[1].replace(/\s+/g, '');
    const samePage = cells.filter((c) => c.page === cat.page);
    // Price: on the code's own line to its right, otherwise the nearest price cell just below,
    // in both cases within the code's column (a neighbouring card starts ~130 units away).
    const inColumn = (c) => c.x >= cat.x - 10 && c.x <= cat.x + 140 && PRICE_CELL.test(c.text);
    const priceCell = samePage
      .filter((c) => Math.abs(c.y - cat.y) <= 2.5 && c.x > cat.x && inColumn(c))
      .sort((a, b) => a.x - b.x)[0]
      || samePage
        .filter((c) => c.y < cat.y - 2.5 && cat.y - c.y <= 25 && inColumn(c))
        .sort((a, b) => (cat.y - a.y) - (cat.y - b.y) || a.x - b.x)[0];
    if (!priceCell) continue;
    // Variant label ("S Trap 220 mm"): left of the price on its line, or, when the price shares
    // the code's line, the line directly below the code.
    const isVariant = (c) => Math.abs(c.x - cat.x) <= 12 && !PRICE_CELL.test(c.text) && !CAT.test(c.text) && !isName(c.text);
    const variant = Math.abs(priceCell.y - cat.y) <= 2.5
      ? samePage.filter((c) => c.y < cat.y && cat.y - c.y <= 12 && isVariant(c)).sort((a, b) => b.y - a.y)[0]
      : samePage.find((c) => Math.abs(c.y - priceCell.y) <= 2.5 && isVariant(c));
    const above = samePage
      .filter((c) => c.y > cat.y && c.y - cat.y <= 100 && Math.abs(c.x - cat.x) <= 12)
      .sort((a, b) => a.y - b.y);                  // nearest first
    const nameCell = above.find((c) => isName(c.text));
    if (!nameCell) continue;
    const dimsCell = above.find((c) => c.y < nameCell.y + 0.1 && DIMS.test(c.text.replace(/\s+/g, '')));

    // Card text between the name and the code, top to bottom: product type, finish, extras.
    const between = above
      .filter((c) => c.y < nameCell.y && c !== dimsCell && !CAT.test(c.text) && !PRICE_CELL.test(c.text) && !isName(c.text))
      .sort((a, b) => b.y - a.y)
      .map((c) => c.text);
    let finish = '';
    const details = [];
    for (let k = 0; k < between.length; k++) {
      const t = between[k];
      if (/^finish\b/i.test(t)) {
        finish = t.replace(/^finish\s*[-:]?\s*/i, '');
        // "Finish:" alone, or "Finish: Matte outside &" — the rest is on the next line.
        if ((!finish || /[&,]$/.test(finish)) && between[k + 1]) finish = `${finish} ${between[++k]}`.trim();
      } else {
        details.push(t);
      }
    }

    let baseName = nameCell.text;
    const row = { code, mrp: price(priceCell.text) };
    if (isColourOnly(baseName)) {
      // Sections like "CARLTON WALL HUNG EWCs" print only the colour on each card; the product
      // type is the descriptive line below it ("Rimless wall hung EWC").
      row.colour = baseName;
      const noun = details.findIndex((t) => PRODUCT_NOUN.test(t));
      if (noun >= 0) {
        const phrase = noun > 0 && !/^(with|pp|duroplast)\b/i.test(details[noun - 1]) ? `${details[noun - 1]} ${details[noun]}` : details[noun];
        baseName = `${phrase} - ${nameCell.text}`;
      }
    }
    row.name = variant ? `${baseName} (${variant.text})` : baseName;
    if (dimsCell) row.size = dimsCell.text.replace(/\s+/g, '');
    if (finish) row.finish = finish;
    if (details.length) row.description = details.join(', ');
    rows.push(row);
  }
  // A code can be picked up twice when two layouts overlap; keep the first.
  const seen = new Set();
  return rows.filter((r) => (seen.has(r.code) ? false : seen.add(r.code)));
}

// ── 2d. Showcase strategy ──────────────────────────────────────────────────────
// A brochure with one detail page per product (e.g. BDM "Glossy Collection"): a collection
// title and a stand-alone size line at the top, the product name in large type, then
// "Surface : Glossy" style labels. Other pages are photos or taglines.
//
// A page is a product page when it has a stand-alone size line AND exactly one line that is
// plausibly a name (letters only, no colon, not the collection title). The rule is
// deliberately strict so taglines and cover pages are never read as products.
const SIZE_LINE = /^\d{2,4}\s*[x×*]\s*\d{2,4}(?:\s*[x×*]\s*\d{1,3})?\s*(?:mm|cm)?$/i;
const COLLECTION_LINE = /\b(collection|series|range|catalogue|catalog)\b/i;
// The name can be split in two cells by a wide gap ("BELLEZA BEIGE" ... "-END").
const tidyName = (t) => t.replace(/\s+/g, ' ').replace(/\s+-\s*(?=\S)/g, '-').replace(/-\s+$/, '').trim();
function showcaseStrategy(lines) {
  const byPage = new Map();
  for (const l of lines) { if (!byPage.has(l.page)) byPage.set(l.page, []); byPage.get(l.page).push(l); }
  const rows = [];
  const seen = new Set();
  for (const [, pageLines] of byPage) {
    const sizeLine = pageLines.find((l) => SIZE_LINE.test(l.text.replace(/\s+/g, ' ').trim()));
    if (!sizeLine) continue;
    const collection = pageLines.find((l) => COLLECTION_LINE.test(l.text));
    const labels = new Map();
    for (const l of pageLines) {
      // "Surface : Glossy" arrives as separate cells: "Surface :" then "Glossy".
      // Several labels can share one line: "Surface : Glossy   Random : 03".
      for (const m of l.text.matchAll(/([A-Za-z]{3,20})\s*:\s*(.*?)(?=\s+[A-Za-z]{3,20}\s*:|$)/g)) labels.set(m[1].toLowerCase(), m[2].trim());
    }
    const candidates = pageLines.filter((l) => l !== sizeLine && l !== collection
      && !l.text.includes(':')
      && /[A-Za-z]{3}/.test(l.text) && !/\d{3,}/.test(l.text)
      && l.text === l.text.toUpperCase());
    if (candidates.length !== 1) continue;
    const name = tidyName(candidates[0].text);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const row = { name, size: sizeLine.text.replace(/\s+/g, '') };
    const surface = labels.get('surface') || labels.get('finish');
    if (surface) row.finish = surface;
    else if (collection) row.finish = collection.text.replace(COLLECTION_LINE, '').trim();
    if (collection) row.description = collection.text.trim();
    rows.push(row);
  }
  return rows;
}
// ── 3. Entry point ────────────────────────────────────────────────────────────
const usefulCount = (rows) => rows.filter((r) => r.name && Object.keys(r).some((k) => k !== 'name' && k !== 'description' && r[k])).length;

/**
 * @param {string} filePath
 * @param {{ headerToFieldKey: (h: string) => string }} opts  header alias mapper from the import service
 * @returns {Promise<{ rows: string[][], layout: string }>}
 */
export async function pdfToRows(filePath, { headerToFieldKey, extraKeyFor = () => '' }) {
  extraKeyForHeader = extraKeyFor;
  const { pages, numPages } = await readPositionedText(filePath);
  const totalChars = pages.reduce((n, items) => n + items.reduce((m, it) => m + it.s.trim().length, 0), 0);
  if (totalChars < 20) {
    throw new Error('This PDF has no readable text, it is made of scanned images. Ask the supplier for the Excel price list, or type the items into the Excel template.');
  }

  const lines = toLines(pages);
  const boiler = boilerplateSet(lines, numPages);
  const candidates = [
    { layout: 'table', rows: tableStrategy(lines, headerToFieldKey, boiler) },
    { layout: 'codeTable', rows: codeTableStrategy(lines, headerToFieldKey, boiler) },
    { layout: 'cards', rows: cardStrategy(lines, headerToFieldKey, boiler) },
    { layout: 'catalogue', rows: catalogueStrategy(lines) },
    { layout: 'showcase', rows: showcaseStrategy(lines) },
  ].sort((a, b) => usefulCount(b.rows) - usefulCount(a.rows));
  const best = candidates[0];
  if (!usefulCount(best.rows)) {
    throw new Error('No product table was recognised in this PDF. It needs either a header row (Product Name, Size, MRP...), a SIZE / FINISH block per product, or "Cat. No." codes with prices.');
  }

  const keys = [...new Set(best.rows.flatMap((r) => Object.keys(r)))];
  const ordered = ['name', ...keys.filter((k) => k !== 'name')];
  // Text of the first pages, for naming the company the price list belongs to.
  const textSample = lines.filter((l) => l.page < 3).map((l) => l.text).join('\n').slice(0, 20000);
  return { layout: best.layout, rows: [ordered, ...best.rows.map((r) => ordered.map((k) => r[k] ?? ''))], textSample };
}
