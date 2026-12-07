// Per-entry sanity checks that need no network: broken titles, junk author fields,
// implausible years, and DOIs hiding in the wrong field. They run on import, after
// every edit, and once over older libraries (see CHECKS_VERSION).
import type { Entry, Library, ReviewItem } from './model';
import { review, reviewSignature } from './model';
import { latexToUnicode, normalizeForMatch } from './latex';
import { normalizeDoi, DOI_RE, looksTruncated } from './doi';
import { isPlausibleYear, usableYear, yearHints, YEAR_MIN, yearMax } from './years';
import { acceptableBases, baseKey, keyFollowsPattern, uniqueKey } from './keys';
import type { Person } from './names';

/** Bump when checks change, so existing libraries get re-checked once. */
export const CHECKS_VERSION = 3;

/** Kinds owned by this module (replaced wholesale when an entry is re-checked). */
export const CHECK_KINDS = ['field-check', 'title-check', 'author-check', 'key-format'] as const;

// ---------------- titles ----------------

export type TitleProblem = 'journal-name' | 'citation-fragment' | 'file-name' | 'placeholder' | 'too-short' | 'too-long';

export const TITLE_PROBLEM_TEXT: Record<TitleProblem, string> = {
  'journal-name': 'looks like a journal or proceedings name',
  'citation-fragment': 'contains citation text (volume, pages, DOI, URL…)',
  'file-name': 'looks like a file name',
  placeholder: 'is a placeholder ("untitled")',
  'too-short': 'is too short to be a real title',
  'too-long': 'is very long (an abstract pasted in?)',
};

// "Journal of …", "Proceedings of the …" – but not real titles like "Review of particle drag models"
const VENUE_START = /^(the\s+)?(international\s+)?(journal|proceedings|transactions|annals|bulletin)\s+(of|on|in)\b/i;
const FRAGMENT = /\b(vol\.|pp\.|no\.\s*\d|doi\s*:|https?:\/\/|www\.|issn|isbn|©|copyright|published by|view online|citation\s*:|downloaded from|all rights reserved|accepted manuscript)/i;
const VOL_ISSUE = /\b(19|20)\d{2}\s*[,;.]\s*\d+\s*\(\d+\)|\b\d+\s*\(\d+\)\s*[:,]\s*\d+/;
const FILE = /\.(tex|pdf|docx?|dvi|ps|txt|eps)\s*$|^[\w-]+_[\w-]+\.[a-z]{2,4}$|microsoft word\s*-/i;
const PLACEHOLDER = /^(untitled|no title|title|document\d*|draft|article|paper|abstract|introduction|manuscript|template|none|n\/a)\s*$/i;

/**
 * Classify a title. `venues` = normalized journal/booktitle names known in the library.
 * Returns an empty array for normal titles.
 */
export function titleProblems(e: Pick<Entry, 'fields' | 'authors'>, venues: Set<string>): TitleProblem[] {
  const raw = e.fields.title;
  if (!raw) return [];
  const t = latexToUnicode(raw).trim();
  const n = normalizeForMatch(t);
  const words = n.split(' ').filter(Boolean);
  const out: TitleProblem[] = [];
  if (FILE.test(t)) out.push('file-name');
  if (PLACEHOLDER.test(t)) out.push('placeholder');
  // journal names: own journal field, journals used by other entries, or "Journal of …" phrasing
  if (n && (venues.has(n) || normalizeForMatch(e.fields.journal || '') === n || (VENUE_START.test(t) && words.length <= 8))) out.push('journal-name');
  if (FRAGMENT.test(t) || VOL_ISSUE.test(t)) out.push('citation-fragment');
  if (!out.length) {
    if (words.length < 2 && t.length < 12 && !/[぀-鿿]/.test(t)) out.push('too-short');
    if (words.length > 45) out.push('too-long');
  }
  return out;
}

/** Journal names used by at least two entries (booktitles are excluded: chapter titles legitimately repeat them). */
export function venueSet(entries: Entry[]): Set<string> {
  const count = new Map<string, number>();
  for (const e of entries) {
    const v = normalizeForMatch(e.fields.journal || '');
    if (v.split(' ').length >= 2) count.set(v, (count.get(v) ?? 0) + 1);
  }
  return new Set([...count].filter(([, c]) => c >= 2).map(([v]) => v));
}

// ---------------- authors ----------------

const AUTHOR_JUNK = /https?:|www\.|\bdoi\b|citation\s*:|published by|view online|downloaded|copyright|©|table of contents|\bvol\b|\bpp\b|journal of|proceedings|university|universit[àé]|institute|department|laboratory|\bm\.eeri\b|@/i;

/** Is this "person" really a fragment of other text (URL, affiliation, citation line)? */
export function authorJunk(p: Person): boolean {
  const s = latexToUnicode(`${p.particle ?? ''} ${p.family} ${p.given}`).trim();
  if (!s || p.family === 'others') return false;
  if (p.literal) return AUTHOR_JUNK.test(s) && !/^(nasa|esa|jaxa|onera|dlr|cnes)\b/i.test(s);
  if (AUTHOR_JUNK.test(s)) return true;
  if (/\d/.test(s)) return true;
  return s.split(/\s+/).length > 6;
}

/**
 * Indexes of author "names" that are not names: junk text, or words lifted from the title
 * (PDF metadata often puts title words or keywords in the author field).
 */
export function junkAuthorIndexes(e: Pick<Entry, 'authors' | 'fields'>): number[] {
  const bad = new Set(e.authors.map((p, i) => (authorJunk(p) ? i : -1)).filter((i) => i >= 0));
  const title = ` ${normalizeForMatch(e.fields.title || '')} `;
  if (title.trim()) {
    const fromTitle = e.authors.map((p, i) => {
      if (p.literal) return -1;
      const w = [p.family, p.given].map((x) => normalizeForMatch(x)).filter((x) => x.length >= 3);
      return w.length && w.every((x) => title.includes(` ${x} `)) ? i : -1;
    }).filter((i) => i >= 0);
    // one coincidence (an author called "Flow"?) is not enough; two or more is a pattern
    if (fromTitle.length >= 2) fromTitle.forEach((i) => bad.add(i));
  }
  return [...bad].sort((a, b) => a - b);
}

// ---------------- DOIs in other fields ----------------

const SALVAGE_FIELDS = ['abstract', 'note', 'url', 'howpublished', 'annote', 'comment', 'title'];

/** DOIs mentioned in other fields (or the author field), in order of appearance. */
export function doisElsewhere(e: Entry): { doi: string; field: string }[] {
  const out: { doi: string; field: string }[] = [];
  const seen = new Set<string>();
  const scan = (text: string, field: string) => {
    for (const m of text.matchAll(/10\.\d{4,9}\/[^\s"<>{},;]+/g)) {
      const d = normalizeDoi(m[0]);
      if (d && DOI_RE.test(d) && !looksTruncated(d) && !seen.has(d.toLowerCase())) { seen.add(d.toLowerCase()); out.push({ doi: d, field }); }
    }
  };
  for (const f of SALVAGE_FIELDS) if (e.fields[f]) scan(e.fields[f], f);
  const authorText = e.rawNames?.authors ?? e.authors.map((p) => `${p.family} ${p.given}`).join(' ');
  scan(authorText, 'author');
  return out;
}

// ---------------- citation key format ----------------

/**
 * Key should be surname + year + first significant title word, lowercase.
 * Skipped when the entry lacks a usable first author, year or title (a key can't be built);
 * low confidence when the title or first author is itself suspect (the key would inherit the junk).
 * `taken` = all keys in the library.
 */
export function keyCheck(e: Entry, venues: Set<string>, taken: Set<string>): ReviewItem | null {
  if (e.rawNames?.authors) return null;                // malformed author list pending
  const first = e.authors[0] ?? e.editors[0];
  if (!first || !first.family.trim() || first.family === 'others') return null;
  if (e.authors.length && junkAuthorIndexes(e).includes(0)) return null;
  if (!usableYear(e) || !(e.fields.title || '').trim()) return null;
  const base = baseKey(e);
  if (acceptableBases(e).some((b) => keyFollowsPattern(e.key, b))) return null;
  // compare case-insensitively: keys are being lowercased, so "fooA" and "fooa" would collide
  const others = new Set([...taken].map((k) => k.toLowerCase())); others.delete(e.key.toLowerCase());
  const proposed = uniqueKey(base, others);
  const reasons: string[] = [];
  const tp = titleProblems(e, venues);
  if (tp.length) reasons.push(`the title ${tp.map((p) => TITLE_PROBLEM_TEXT[p]).join('; ')}`);
  if (first.literal) reasons.push('the first author is an organisation');
  const caseOnly = e.key.toLowerCase() === proposed;
  return review('key-format', [e.id], `Key ${e.key} → ${proposed}${caseOnly ? ' (lowercase)' : ''}`,
    { current: e.key, base, proposed, reasons }, reasons.length ? 'low' : 'high');
}

// ---------------- running the checks ----------------

export function entryChecks(e: Entry, venues: Set<string>, taken: Set<string> = new Set()): ReviewItem[] {
  const items: ReviewItem[] = [];

  // year
  const y = (e.fields.year || '').trim();
  const hints = yearHints(e);
  const strongHint = hints.find((h) => h.strength === 'strong') ?? hints[0];
  if (y && !isPlausibleYear(y)) {
    items.push(review('field-check', [e.id],
      `Implausible year "${y}"${strongHint ? ` – ${strongHint.source} suggests ${strongHint.year}` : ''}`,
      { field: 'year', value: y, message: `Years must be ${YEAR_MIN}–${yearMax()}; this one is probably a volume or page number. It is ignored for searching and matching until fixed.`,
        suggestion: strongHint?.year, suggestionSource: strongHint?.source }, 'high'));
  } else if (y && strongHint && strongHint.strength === 'strong' && Math.abs(+strongHint.year - +y) > 1) {
    items.push(review('field-check', [e.id], `Year ${y} disagrees with the ${strongHint.source} (${strongHint.year})`,
      { field: 'year', value: y, message: 'The identifier embeds a different year.', suggestion: strongHint.year, suggestionSource: strongHint.source }, 'medium'));
  } else if (!y && strongHint) {
    items.push(review('field-check', [e.id], `Missing year – ${strongHint.source} suggests ${strongHint.year}`,
      { field: 'year', value: '', message: 'No year in this entry.', suggestion: strongHint.year, suggestionSource: strongHint.source }, 'medium'));
  }

  // title
  const tp = titleProblems(e, venues);
  if (tp.length) {
    items.push(review('title-check', [e.id], `Title ${tp.map((p) => TITLE_PROBLEM_TEXT[p]).join('; ')}: “${latexToUnicode(e.fields.title || '').slice(0, 70)}”`,
      { problems: tp, value: e.fields.title }, tp.some((p) => p === 'file-name' || p === 'placeholder' || p === 'journal-name') ? 'high' : 'medium'));
  }

  // author field junk
  if (!e.rawNames?.authors) {
    const bad = junkAuthorIndexes(e);
    if (bad.length) {
      const all = bad.length === e.authors.length;
      const shown = bad.slice(0, 3).map((i) => `${e.authors[i].family} ${e.authors[i].given}`.trim());
      items.push(review('author-check', [e.id],
        `${all ? 'The author field is' : `${bad.length} of ${e.authors.length} author “names” are`} not names (title words, URLs, citation text…): “${latexToUnicode(shown.join('; ')).slice(0, 90)}”`,
        { drop: bad, role: 'authors' }, all ? 'high' : 'medium'));
    }
  }

  // DOI hiding elsewhere
  const own = (normalizeDoi(e.fields.doi || '') ?? '').toLowerCase();
  // ignore fragments of our own DOI (e.g. "10.1017/jfm" or "…1944.vidThis" glued to it)
  const found = doisElsewhere(e).filter((x) => { const d = x.doi.toLowerCase(); return !own || (!d.startsWith(own) && !own.startsWith(d)); });
  if (found.length && (!own || looksTruncated(own))) {
    const f = found[0];
    items.push(review('doi-suggestion', [e.id], `DOI ${f.doi} found in the ${f.field} field`,
      { doi: f.doi, salvaged: true, field: f.field, title: '', authors: '', year: '', container: '', similarity: 1 }, f.field === 'abstract' || f.field === 'note' || f.field === 'url' ? 'high' : 'medium'));
  } else if (found.length && own) {
    // a different DOI elsewhere may mean the doi field belongs to a cited paper
    items.push(review('field-check', [e.id], `Another DOI (${found[0].doi}) appears in the ${found[0].field} field – check that ${own} is the right one`,
      { field: 'doi', value: e.fields.doi, message: 'Two different DOIs: one in the doi field, one elsewhere.', suggestion: found[0].doi, suggestionSource: `${found[0].field} field` }, 'low'));
  }

  const k = keyCheck(e, venues, taken);
  if (k) items.push(k);
  return items;
}

/** Re-run the checks for some entries (all if ids omitted), replacing their previous check items. */
export function runChecks(lib: Library, ids?: string[]): number {
  const venues = venueSet(lib.entries);
  const taken = new Set(lib.entries.map((e) => e.key));
  const targets = ids ? lib.entries.filter((e) => ids.includes(e.id)) : lib.entries;
  const set = new Set(targets.map((e) => e.id));
  const isCheckItem = (r: ReviewItem) => r.entryIds.length === 1 && set.has(r.entryIds[0])
    && ((CHECK_KINDS as readonly string[]).includes(r.kind) || (r.kind === 'doi-suggestion' && (r.data as { salvaged?: boolean }).salvaged));
  lib.review = lib.review.filter((r) => !isCheckItem(r));
  let added = 0;
  for (const e of targets) {
    for (const it of entryChecks(e, venues, taken)) {
      const sig = reviewSignature(it);
      if (e.dismissed?.includes(sig)) continue;
      if (lib.review.some((r) => r.entryIds[0] === e.id && r.kind === it.kind && reviewSignature(r) === sig)) continue;
      lib.review.push(it); added++;
    }
  }
  return added;
}

/** Run checks once on libraries created with older rules. Returns true if anything ran. */
export function upgradeChecks(lib: Library): boolean {
  if ((lib.meta.checksVersion ?? 1) >= CHECKS_VERSION) return false;
  runChecks(lib);
  lib.meta.checksVersion = CHECKS_VERSION;
  return true;
}
