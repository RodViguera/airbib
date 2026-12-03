// Minimal, lossless-enough BibTeX reader/writer.
// Reads @type{key, field = {..} | ".." | 123 | macro # "concat"} and @type(...).
// Handles @string, @preamble, @comment. Field values are returned as the LaTeX
// content inside the outer delimiters (braces kept inside).

export interface RawEntry {
  type: string;          // lowercased
  key: string;
  fields: Record<string, string>; // field names lowercased
  /** fields whose value was a bare month macro (jan..dec) */
  monthMacro?: boolean;
  line: number;          // 1-based line where the entry starts (for error reports)
}

export interface ParseResult {
  entries: RawEntry[];
  strings: Record<string, string>;
  preambles: string[];
  comments: string[];
  errors: { line: number; message: string }[];
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

export function parseBibtex(src: string): ParseResult {
  const res: ParseResult = { entries: [], strings: {}, preambles: [], comments: [], errors: [] };
  // predefined month macros
  const macros: Record<string, string> = {};
  MONTHS.forEach((m, i) => { macros[m] = MONTH_NAMES[i][0].toUpperCase() + MONTH_NAMES[i].slice(1); });

  let i = 0;
  const n = src.length;
  // precompute line starts for error lines
  const nl: number[] = [];
  for (let k = 0; k < n; k++) if (src.charCodeAt(k) === 10) nl.push(k);
  const lineAt = (pos: number) => { // binary search: number of newlines before pos, +1
    let lo = 0, hi = nl.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (nl[mid] < pos) lo = mid + 1; else hi = mid; }
    return lo + 1;
  };

  while (i < n) {
    const at = src.indexOf('@', i);
    if (at < 0) break;
    i = at + 1;
    const typeMatch = /^[ \t]*([A-Za-z][\w-]*)\s*([{(])/.exec(src.slice(i, i + 64));
    if (!typeMatch) continue; // stray @ (e.g. in an email in junk text)
    const type = typeMatch[1].toLowerCase();
    const open = typeMatch[2];
    const close = open === '{' ? '}' : ')';
    i += typeMatch[0].length;
    const startLine = () => lineAt(at);

    if (type === 'comment') {
      // @comment{...} with balanced braces
      const end = findBalancedEnd(src, i, open, close);
      if (end < 0) { res.errors.push({ line: startLine(), message: 'Unterminated @comment' }); break; }
      res.comments.push(src.slice(i, end));
      i = end + 1;
      continue;
    }
    if (type === 'preamble') {
      const end = findBalancedEnd(src, i, open, close);
      if (end < 0) { res.errors.push({ line: startLine(), message: 'Unterminated @preamble' }); break; }
      res.preambles.push(src.slice(i, end).trim());
      i = end + 1;
      continue;
    }

    try {
      if (type === 'string') {
        const p = { pos: i };
        skipWs(src, p);
        const name = readIdent(src, p).toLowerCase();
        skipWs(src, p);
        if (src[p.pos] !== '=') throw new Error('Expected = in @string');
        p.pos++;
        const v = readValue(src, p, macros, close);
        macros[name] = v.value;
        res.strings[name] = v.value;
        skipWs(src, p);
        if (src[p.pos] === close) p.pos++;
        i = p.pos;
        continue;
      }

      const p = { pos: i };
      skipWs(src, p);
      // key: up to comma (keys may contain : / . - _ etc.)
      const keyStart = p.pos;
      while (p.pos < n && src[p.pos] !== ',' && src[p.pos] !== close && src[p.pos] !== '\n') p.pos++;
      const key = src.slice(keyStart, p.pos).trim();
      const entry: RawEntry = { type, key, fields: {}, line: startLine() };
      if (src[p.pos] === '\n') { skipWs(src, p); }
      if (src[p.pos] === ',') p.pos++;
      for (;;) {
        skipWs(src, p);
        if (p.pos >= n) throw new Error('Unexpected end of file inside entry');
        if (src[p.pos] === close) { p.pos++; break; }
        if (src[p.pos] === ',') { p.pos++; continue; }
        if (src[p.pos] === '@') throw new Error('Entry not closed before next @');
        const fname = readIdent(src, p).toLowerCase();
        if (!fname) throw new Error(`Unexpected character "${src[p.pos]}"`);
        skipWs(src, p);
        if (src[p.pos] !== '=') throw new Error(`Expected = after field "${fname}"`);
        p.pos++;
        const v = readValue(src, p, macros, close);
        if (fname === 'month' && v.monthMacro) entry.monthMacro = true;
        if (fname in entry.fields) {
          // duplicate field inside one entry: keep the first non-empty value
          if (!entry.fields[fname].trim()) entry.fields[fname] = v.value;
        } else entry.fields[fname] = v.value;
      }
      res.entries.push(entry);
      i = p.pos;
    } catch (e) {
      res.errors.push({ line: startLine(), message: (e as Error).message });
      // resync: continue scanning after this @
    }
  }
  return res;
}

function findBalancedEnd(src: string, from: number, open: string, close: string): number {
  let depth = 1;
  for (let k = from; k < src.length; k++) {
    const c = src[k];
    if (c === '\\') { k++; continue; }
    if (c === '{' || (open === '(' && c === '(')) depth++;
    else if (c === '}' || (open === '(' && c === ')')) { depth--; if (depth === 0) return k; }
    // for {..} delimiters a ')' never closes; for (..) both kinds nest
    void close;
  }
  return -1;
}

function skipWs(src: string, p: { pos: number }) {
  while (p.pos < src.length && /\s/.test(src[p.pos])) p.pos++;
}

function readIdent(src: string, p: { pos: number }): string {
  const m = /^[A-Za-z0-9_\-:.+/]+/.exec(src.slice(p.pos, p.pos + 200));
  if (!m) return '';
  p.pos += m[0].length;
  return m[0];
}

function readValue(src: string, p: { pos: number }, macros: Record<string, string>, close: string): { value: string; monthMacro: boolean } {
  const parts: string[] = [];
  let monthMacro = false;
  let pieces = 0;
  for (;;) {
    skipWs(src, p);
    const c = src[p.pos];
    if (c === '{') {
      const end = findBraceEnd(src, p.pos + 1);
      if (end < 0) throw new Error('Unbalanced braces in field value');
      parts.push(src.slice(p.pos + 1, end));
      p.pos = end + 1;
    } else if (c === '"') {
      // quoted: ends at a " at brace depth 0
      let depth = 0; let k = p.pos + 1;
      for (; k < src.length; k++) {
        const ch = src[k];
        if (ch === '\\') { k++; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        else if (ch === '"' && depth === 0) break;
      }
      if (k >= src.length) throw new Error('Unterminated quoted value');
      parts.push(src.slice(p.pos + 1, k));
      p.pos = k + 1;
    } else if (c !== undefined && /[0-9]/.test(c)) {
      const m = /^[0-9]+/.exec(src.slice(p.pos))!;
      parts.push(m[0]);
      p.pos += m[0].length;
    } else if (c !== undefined && /[A-Za-z_]/.test(c)) {
      const id = readIdent(src, p).toLowerCase();
      if (MONTHS.includes(id)) monthMacro = true;
      parts.push(macros[id] ?? id);
    } else if (c === close || c === ',') {
      break; // empty value
    } else {
      throw new Error(`Unexpected "${c ?? 'EOF'}" in field value`);
    }
    pieces++;
    skipWs(src, p);
    if (src[p.pos] === '#') { p.pos++; continue; }
    break;
  }
  return { value: parts.join(''), monthMacro: monthMacro && pieces === 1 };
}

function findBraceEnd(src: string, from: number): number {
  let depth = 1;
  for (let k = from; k < src.length; k++) {
    const c = src[k];
    if (c === '\\') { k++; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return k; }
  }
  return -1;
}

/** Month value -> bibtex macro (jan..dec) or null if not recognisable. */
export function monthToMacro(v: string): string | null {
  const s = v.trim().toLowerCase().replace(/\.$/, '');
  if (!s) return null;
  if (/^\d{1,2}$/.test(s)) { const k = parseInt(s, 10); return k >= 1 && k <= 12 ? MONTHS[k - 1] : null; }
  const idx = MONTH_NAMES.findIndex((m) => m === s || (s.length >= 3 && m.startsWith(s)));
  return idx >= 0 ? MONTHS[idx] : null;
}

const FIELD_ORDER = ['author', 'editor', 'title', 'journal', 'booktitle', 'year', 'month', 'volume', 'number', 'pages',
  'publisher', 'organization', 'institution', 'school', 'address', 'edition', 'series', 'chapter', 'howpublished', 'type',
  'issn', 'isbn', 'doi', 'url', 'eprint', 'archiveprefix', 'primaryclass', 'note', 'keywords', 'abstract'];

/** Serialize one entry. Values are written inside braces; month as a macro when possible. */
export function writeEntry(type: string, key: string, fields: Record<string, string>): string {
  const names = Object.keys(fields).filter((k) => fields[k] !== undefined && String(fields[k]).trim() !== '');
  names.sort((a, b) => {
    const ia = FIELD_ORDER.indexOf(a), ib = FIELD_ORDER.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a.localeCompare(b);
  });
  const width = Math.max(0, ...names.map((x) => x.length));
  const lines = names.map((f) => {
    const v = String(fields[f]);
    const mac = f === 'month' ? monthToMacro(v) : null;
    const val = mac ?? `{${balanceBraces(VERBATIM.has(f) ? v : escapeSpecials(v))}}`;
    return `  ${f.padEnd(width)} = ${val},`;
  });
  return `@${type}{${key},\n${lines.join('\n')}\n}\n`;
}

const VERBATIM = new Set(['url', 'doi', 'file', 'eprint', 'pdf']);

/** Escape characters that break LaTeX when they come from Unicode sources (Crossref): & and %. */
export function escapeSpecials(v: string): string {
  return v.replace(/(?<!\\)([&%])/g, '\\$1');
}

/** Make sure a value can be wrapped in braces safely (escape unbalanced braces). */
export function balanceBraces(v: string): string {
  let depth = 0;
  let out = '';
  for (let k = 0; k < v.length; k++) {
    const c = v[k];
    if (c === '\\' && k + 1 < v.length) { out += c + v[k + 1]; k++; continue; }
    if (c === '{') depth++;
    if (c === '}') { if (depth === 0) { out += '\\}'; continue; } depth--; }
    out += c;
  }
  return out + '}'.repeat(depth);
}
