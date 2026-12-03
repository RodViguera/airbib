// Author name handling: BibTeX-compatible splitting/parsing, initials logic,
// recovery of malformed comma-separated author lists, and BibTeX output.
import { latexToUnicode, normalizeForMatch } from './latex';

export interface Person {
  family: string;      // e.g. "Viguera Pérez" (LaTeX or Unicode)
  given: string;       // e.g. "R." or "Rodrigo"
  particle?: string;   // leading lowercase particle: "van", "de la"
  suffix?: string;     // "Jr."
  literal?: boolean;   // institutional / brace-protected name, or "others"
  orcid?: string;
}

/** Split an author field on " and " at brace depth 0. */
export function splitAndList(raw: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let k = 0; k < raw.length; k++) {
    const c = raw[k];
    if (c === '\\') { k++; continue; }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (depth === 0 && /\s/.test(c)) {
      const m = /^\s+and\s+/i.exec(raw.slice(k));
      if (m) { out.push(raw.slice(start, k)); k += m[0].length - 1; start = k + 1; }
    }
  }
  out.push(raw.slice(start));
  return out.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** Split on a delimiter character at brace depth 0. */
function splitTop(s: string, delim: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === '\\') { k++; continue; }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (depth === 0 && c === delim) { out.push(s.slice(start, k)); start = k + 1; }
  }
  out.push(s.slice(start));
  return out.map((x) => x.trim());
}

function words(s: string): string[] {
  return splitTop(s.replace(/(?<!\\)~/g, ' '), ' ').filter(Boolean);
}

/** Does a BibTeX word start with a lowercase letter (ignoring leading braces/accents commands)? */
function isLowerWord(w: string): boolean {
  if (/^\{/.test(w) && !/^\{\\/.test(w)) return false; // {Brace} words count as uppercase/protected
  const plain = latexToUnicode(w);
  const first = plain.match(/\p{L}/u)?.[0];
  return !!first && first === first.toLowerCase() && first !== first.toUpperCase();
}

const SUFFIX = /^(jr\.?|sr\.?|ii|iii|iv|v)$/i;

function stripOuterBraces(s: string): string {
  const t = s.trim();
  if (t.startsWith('{') && t.endsWith('}')) {
    // only if the braces enclose the whole string
    let depth = 0;
    for (let k = 0; k < t.length; k++) {
      if (t[k] === '\\') { k++; continue; }
      if (t[k] === '{') depth++;
      else if (t[k] === '}') { depth--; if (depth === 0 && k < t.length - 1) return t; }
    }
    return t.slice(1, -1).trim();
  }
  return t;
}

/** Parse one BibTeX name. Returns null for empty input. */
export function parseName(raw: string): Person | null {
  const s = raw.trim().replace(/,$/, '').trim();
  if (!s) return null;
  if (/^others$/i.test(s) || /^et\.? al\.?$/i.test(s)) return { family: 'others', given: '', literal: true };
  const parts = splitTop(s, ',');
  if (parts.length === 1) {
    const ws = words(s);
    if (ws.length === 1) {
      const fam = stripOuterBraces(ws[0]);
      return { family: fam, given: '', literal: ws[0].startsWith('{') && !ws[0].startsWith('{\\') };
    }
    // First von Last
    let vonStart = -1, vonEnd = -1;
    for (let k = 0; k < ws.length - 1; k++) if (isLowerWord(ws[k])) { if (vonStart < 0) vonStart = k; vonEnd = k; }
    if (vonStart >= 0) {
      return {
        given: ws.slice(0, vonStart).join(' '),
        particle: ws.slice(vonStart, vonEnd + 1).join(' '),
        family: stripOuterBraces(ws.slice(vonEnd + 1).join(' ')),
      };
    }
    return { given: ws.slice(0, -1).join(' '), family: stripOuterBraces(ws[ws.length - 1]) };
  }
  // von Last, [Jr,] First
  const first = parts.length >= 3 ? parts.slice(2).join(', ') : parts[1];
  const suffix = parts.length >= 3 ? parts[1] : undefined;
  const ws = words(parts[0]);
  let vonEnd = -1;
  for (let k = 0; k < ws.length - 1; k++) if (isLowerWord(ws[k])) vonEnd = k; else if (vonEnd < 0) break;
  const p: Person = {
    family: stripOuterBraces(ws.slice(vonEnd + 1).join(' ')),
    given: first.trim(),
  };
  if (vonEnd >= 0) p.particle = ws.slice(0, vonEnd + 1).join(' ');
  if (suffix) p.suffix = suffix;
  return p;
}

export interface AuthorParse {
  persons: Person[];
  /** true when the field looks like a comma/& separated list rather than BibTeX " and " syntax */
  malformed: boolean;
  /** best-effort recovery for malformed lists (to be confirmed by the user) */
  proposal?: Person[];
}

/** Parse a whole author/editor field, detecting malformed comma-separated lists. */
export function parseAuthors(raw: string): AuthorParse {
  const chunks = splitAndList(raw);
  const persons = chunks.map(parseName).filter((x): x is Person => !!x);
  const malformed = /\\&|\s&\s/.test(raw) || chunks.some((c) => {
    const parts = splitTop(c, ',');
    return parts.length > 3 || (parts.length === 3 && !SUFFIX.test(parts[1]));
  });
  if (!malformed) return { persons, malformed: false };
  return { persons, malformed: true, proposal: recoverCommaList(raw) };
}

// "J.", "J. A.", "J.-L.", "JA" (max 2 undotted capitals, so "RYAN" is not initials)
const INITIALS_SEG = /^(?:(?:\p{Lu}\.[\s-]*){1,4}|\p{Lu}{1,2})$/u;

/** Recover persons from "Smith, J., Doe, A. \& Roe, B." or "John Smith, Jane Doe" style lists. */
export function recoverCommaList(raw: string): Person[] {
  const flat = raw.replace(/\s*\\&\s*|\s+&\s+|\s+and\s+|;/gi, ', ');
  const segs = splitTop(flat, ',').filter((x) => x && !/^and$/i.test(x));
  const isIni = (x: string) => INITIALS_SEG.test(latexToUnicode(x).trim());
  const single = (x: string) => words(x).length === 1;
  // pattern A: every segment is one word -> "Family, Given, Family, Given" pairs
  if (segs.length % 2 === 0 && segs.every((x) => single(x) || isIni(x))) {
    const out: Person[] = [];
    for (let k = 0; k < segs.length; k += 2) out.push(parseName(`${segs[k]}, ${segs[k + 1]}`)!);
    return out;
  }
  // pattern B (greedy): "Family, I." pairs mixed with self-contained names
  const out: Person[] = [];
  for (let k = 0; k < segs.length; k++) {
    const seg = segs[k];
    if (k + 1 < segs.length && !isIni(seg) && isIni(segs[k + 1])) {
      out.push(parseName(`${seg}, ${segs[k + 1]}`)!);
      k++;
      continue;
    }
    const ws = words(seg);
    // trailing initials => family first ("{Bernal Orozco} R.", "Haiying Q.")
    let j = ws.length;
    while (j > 1 && isIni(ws[j - 1])) j--;
    if (j < ws.length) { out.push({ family: stripOuterBraces(ws.slice(0, j).join(' ')), given: ws.slice(j).join(' ') }); continue; }
    const p = parseName(seg);
    if (p) out.push(p);
  }
  return out;
}

// ---------- initials ----------

/** Extract initial letters from a given-name string ("J.-L." -> J,L ; "OC" -> O,C ; "Jean Luc" -> J,L). */
export function initialsOf(given: string): string[] {
  const g = latexToUnicode(given).trim();
  if (!g) return [];
  if (/^\p{Lu}{2,3}$/u.test(g)) return [...g]; // Web-of-Science style "OC"
  return g.split(/[\s.\-‐]+/).filter(Boolean).map((t) => t.match(/\p{L}/u)?.[0]?.toUpperCase() ?? '').filter(Boolean);
}

/** True when the given name consists only of initials ("R.", "J. A.", "OC", "J.-L."). */
export function isInitialsOnly(given: string): boolean {
  const g = latexToUnicode(given).trim();
  if (!g) return false;
  if (/^\p{Lu}{1,3}$/u.test(g)) return true;
  return g.split(/[\s\-‐]+/).filter(Boolean).every((t) => /^\p{Lu}\.?$/u.test(t) || /^(\p{Lu}\.){2,}$/u.test(t));
}

/** Is the full given name consistent with the initials? (initials must be a prefix of the full name's initials) */
export function initialsConsistent(initialsGiven: string, fullGiven: string): boolean {
  if (isInitialsOnly(fullGiven)) return false;
  const a = initialsOf(initialsGiven), b = initialsOf(fullGiven);
  if (!a.length || a.length > b.length) return false;
  return a.every((x, k) => normalizeForMatch(x) === normalizeForMatch(b[k]));
}

/** Compare family names. 'exact' | 'extends' (source has extra surname, e.g. Viguera -> Viguera Pérez) | 'none' */
export function familyRelation(bibFamily: string, srcFamily: string): 'exact' | 'extends' | 'none' {
  const a = normalizeForMatch(bibFamily), b = normalizeForMatch(srcFamily);
  if (!a || !b) return 'none';
  if (a === b || a.replace(/ /g, '') === b.replace(/ /g, '')) return 'exact';
  const bw = b.split(' ');
  const aw = a.split(' ');
  // a's words appear contiguously in b (e.g. "viguera" within "viguera perez")
  for (let k = 0; k + aw.length <= bw.length; k++) if (aw.every((w, j) => bw[k + j] === w)) return 'extends';
  return 'none';
}

// ---------- capitalisation ----------

const PARTICLES = new Set(['de', 'del', 'della', 'der', 'den', 'des', 'di', 'da', 'dos', 'das', 'du', 'la', 'le', 'van', 'von', 'y', 'e', 'ter', 'ten', 'zu', 'al', 'el', 'bin']);

export function isAllCaps(s: string): boolean {
  const letters = latexToUnicode(s).replace(/[^\p{L}]/gu, '');
  return letters.length >= 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
}

/** "BOYDEN" -> "Boyden", "MCDONALD" -> "McDonald", "O'BRIEN" -> "O'Brien", "GARCIA-LOPEZ" -> "Garcia-Lopez". */
export function fixCaps(s: string): string {
  return s.replace(/\p{L}[\p{L}']*/gu, (w, offset: number) => {
    const lw = w.toLowerCase();
    if (offset > 0 && PARTICLES.has(lw)) return lw;
    let out = lw.charAt(0).toUpperCase() + lw.slice(1);
    out = out.replace(/^Mc(\p{L})/u, (_m, c: string) => 'Mc' + c.toUpperCase());
    out = out.replace(/^O'(\p{L})/u, (_m, c: string) => "O'" + c.toUpperCase());
    return out;
  });
}

// ---------- output ----------

/** Does a family name need brace protection in "Family, Given" BibTeX form? */
function needsBraces(family: string): boolean {
  // lowercase word after the first word would be mis-read as a particle split ("García de la Fuente")
  const ws = words(family);
  return ws.length > 1 && ws.slice(1).some(isLowerWord);
}

export function personToBibtex(p: Person): string {
  if (p.literal) return p.family === 'others' ? 'others' : `{${p.family}}`;
  const fam = needsBraces(p.family) ? `{${p.family}}` : p.family;
  const last = (p.particle ? p.particle + ' ' : '') + fam;
  if (!p.given) return last;
  return p.suffix ? `${last}, ${p.suffix}, ${p.given}` : `${last}, ${p.given}`;
}

export function personsToBibtex(ps: Person[]): string {
  return ps.map(personToBibtex).join(' and ');
}

/** Display form "Given Family" in Unicode. */
export function personDisplay(p: Person): string {
  if (p.literal) return latexToUnicode(p.family);
  const fam = latexToUnicode((p.particle ? p.particle + ' ' : '') + p.family);
  return p.given ? `${latexToUnicode(p.given)} ${fam}` : fam;
}

/** Display form "Family, G." in Unicode. */
export function personShort(p: Person): string {
  if (p.literal) return latexToUnicode(p.family);
  const fam = latexToUnicode((p.particle ? p.particle + ' ' : '') + p.family);
  const ini = initialsOf(p.given).map((x) => x + '.').join(' ');
  return ini ? `${fam}, ${ini}` : fam;
}
