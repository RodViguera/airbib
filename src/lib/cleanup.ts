// Import pipeline: parse a .bib, apply the agreed automatic fixes, and queue
// everything else for review. Nothing here talks to the network.
import { parseBibtex, monthToMacro } from './bibtex';
import { decodeHtmlEntities, latexToUnicode, normalizeForMatch } from './latex';
import { entryFromRaw, now, uid, type Entry, type Library, type ReviewItem } from './model';
import { fixCaps, isAllCaps, personShort, type Person } from './names';
import { normalizeDoi, looksTruncated, DOI_RE } from './doi';
import { findDuplicates, pairKey } from './dedupe';

export interface ImportReport {
  file: string;
  parsed: number;
  parseErrors: { line: number; message: string }[];
  removedFileLinks: number;
  fixes: Record<string, number>;          // fix name -> count
  journalMerges: { from: string; to: string; count: number }[];
  review: Record<string, number>;         // review kind -> count
}

const JUNK_FIELD_VALUES: Record<string, RegExp> = {
  groups: /^\s*(\[:\]|:\d+)\s*$/,
};

function bump(r: ImportReport, k: string, n = 1) { r.fixes[k] = (r.fixes[k] ?? 0) + n; }

/** Apply automatic, low-risk fixes to one entry. Returns review items for risky ones. */
export function autoFixEntry(e: Entry, r: ImportReport): ReviewItem[] {
  const items: ReviewItem[] = [];
  const f = e.fields;
  for (const k of Object.keys(f)) {
    const v = f[k];
    if (!v.trim() || JUNK_FIELD_VALUES[k]?.test(v)) { delete f[k]; bump(r, 'removed empty/junk fields'); continue; }
    if (k !== 'url' && /&(#x?[0-9a-f]+|[a-z]+);/i.test(v)) {
      const d = decodeHtmlEntities(v);
      if (d !== v) { f[k] = d; bump(r, 'decoded HTML entities'); }
    }
  }
  if (f.pages) {
    const p = f.pages.replace(/\s*(?:–|—|‐|-{1,3})\s*/g, '--').replace(/(\d)--(\d)/g, '$1--$2');
    const fixed = /^[^-]+--[^-]+$/.test(p) ? p : f.pages.replace(/(\w)\s*[-–—]\s*(\w)/, '$1--$2');
    if (fixed !== f.pages) { f.pages = fixed; bump(r, 'page ranges to --'); }
  }
  if (f.month) {
    const m = monthToMacro(latexToUnicode(f.month));
    if (m && m !== f.month) { f.month = m; bump(r, 'months normalized'); }
  }
  if (!f.year && f.date) { const y = f.date.match(/\d{4}/)?.[0]; if (y) { f.year = y; bump(r, 'year taken from date'); } }

  // DOI
  if (!f.doi && f.url && /doi\.org\//i.test(f.url)) {
    const d = normalizeDoi(f.url); if (d) { f.doi = d; bump(r, 'DOI taken from URL'); }
  }
  if (f.doi) {
    const raw = f.doi;
    const d = normalizeDoi(raw);
    if (!d) {
      items.push(review('doi-broken', [e.id], `Unreadable DOI "${raw}"`, { value: raw }, 'medium'));
    } else {
      if (d !== raw) { f.doi = d; bump(r, /^\s*\.org\//.test(raw) ? 'repaired ".org/" DOIs' : 'DOI URLs/prefixes stripped'); }
      if (looksTruncated(d) || !DOI_RE.test(d)) items.push(review('doi-broken', [e.id], `DOI looks truncated: ${d}`, { value: d }, 'medium'));
    }
  }

  // names in ALL CAPS -> proposal (review, bulk-acceptable)
  for (const role of ['authors', 'editors'] as const) {
    const ps = e[role];
    if (ps.some((p) => !p.literal && (isAllCaps(p.family) || isAllCaps(p.given)))) {
      const proposal: Person[] = ps.map((p) => (p.literal ? p : {
        ...p,
        family: isAllCaps(p.family) ? fixCaps(p.family) : p.family,
        given: isAllCaps(p.given) ? fixCaps(p.given) : p.given,
      }));
      items.push(review('caps-names', [e.id], `Names in capitals: ${ps.map(personShort).slice(0, 3).join('; ')}`,
        { role, proposal }, 'high'));
    }
  }
  // implausible years (e.g. 8579, 0021)
  const y = f.year?.match(/\d{4}/)?.[0];
  if (f.year && (!y || +y < 1600 || +y > new Date().getFullYear() + 1)) {
    items.push(review('field-check', [e.id], `Implausible year "${f.year}"`, { field: 'year', value: f.year }, 'medium'));
  }
  // title in ALL CAPS
  if (f.title && isAllCaps(f.title) && latexToUnicode(f.title).length > 15) {
    items.push(review('caps-title', [e.id], `Title in capitals: ${latexToUnicode(f.title).slice(0, 60)}`,
      { proposal: titleCase(latexToUnicode(f.title)) }, 'medium'));
  }
  return items;
}

const SMALL = new Set('a an and as at but by for from in into nor of on or over per the to up via vs with'.split(' '));
export function titleCase(s: string): string {
  return s.toLowerCase().split(/(\s+)/).map((w, i, arr) => {
    if (/^\s+$/.test(w)) return w;
    const prev = arr.slice(0, i).reverse().find((x) => !/^\s+$/.test(x));
    if (i > 0 && SMALL.has(w) && !(prev && /[:.?!]$/.test(prev))) return w;
    return w.replace(/(^|[-/(])(\p{L})/gu, (_m, a: string, c: string) => a + c.toUpperCase());
  }).join('');
}

export function review(kind: ReviewItem['kind'], entryIds: string[], summary: string, data: Record<string, unknown>, confidence?: ReviewItem['confidence']): ReviewItem {
  return { id: uid(), kind, entryIds, summary, data, confidence, created: now() };
}

/** Unify journal names that differ only in case/punctuation ("AIAA journal" -> "AIAA Journal"). */
export function unifyJournals(entries: Entry[], field = 'journal'): { from: string; to: string; count: number }[] {
  const groups = new Map<string, Map<string, number>>();
  for (const e of entries) {
    const v = e.fields[field];
    if (!v) continue;
    const k = normalizeForMatch(v);
    if (!k) continue;
    const g = groups.get(k) ?? groups.set(k, new Map()).get(k)!;
    g.set(v, (g.get(v) ?? 0) + 1);
  }
  const caps = (s: string) => (s.match(/\p{Lu}/gu) ?? []).length;
  const changes: { from: string; to: string; count: number }[] = [];
  const canon = new Map<string, string>();
  for (const [k, variants] of groups) {
    if (variants.size < 2) continue;
    // most frequent wins; ties -> more capitals (Title Case), then shorter markup
    const best = [...variants.entries()].sort((a, b) => b[1] - a[1] || caps(b[0]) - caps(a[0]) || a[0].length - b[0].length)[0][0];
    canon.set(k, best);
    for (const [v, c] of variants) if (v !== best) changes.push({ from: v, to: best, count: c });
  }
  for (const e of entries) {
    const v = e.fields[field];
    if (!v) continue;
    const best = canon.get(normalizeForMatch(v));
    if (best && best !== v) e.fields[field] = best;
  }
  return changes;
}

/** Build review items for duplicate citation keys. */
export function duplicateKeyItems(entries: Entry[]): ReviewItem[] {
  const byKey = new Map<string, Entry[]>();
  for (const e of entries) (byKey.get(e.key) ?? byKey.set(e.key, []).get(e.key)!).push(e);
  const items: ReviewItem[] = [];
  for (const [key, list] of byKey) {
    if (list.length < 2) continue;
    items.push(review('duplicate-key', list.map((e) => e.id), `Key "${key}" is used by ${list.length} entries`, { key }, 'high'));
  }
  return items;
}

export function duplicateItems(entries: Entry[], lib?: Pick<Library, 'notDuplicates' | 'entries'>): ReviewItem[] {
  const skip = new Set<string>((lib?.notDuplicates ?? []).map(([a, b]) => pairKey(a, b)));
  for (const e of entries) for (const r of e.related ?? []) skip.add(pairKey(e.id, r));
  return findDuplicates(entries, skip).map((c) =>
    review('duplicate', [c.a, c.b], c.reasons.join(' · '), { score: c.score, reasons: c.reasons }, c.confidence));
}

/**
 * Import a .bib text into a library (mutates and returns it).
 * Review items for duplicates are recomputed across the whole library.
 */
export function importBibtex(text: string, fileName: string, lib: Library): { lib: Library; report: ImportReport } {
  const parsed = parseBibtex(text);
  const report: ImportReport = {
    file: fileName, parsed: parsed.entries.length, parseErrors: parsed.errors,
    removedFileLinks: 0, fixes: {}, journalMerges: [], review: {},
  };
  const newItems: ReviewItem[] = [];
  const imported: Entry[] = [];
  for (const raw of parsed.entries) {
    if ('file' in raw.fields) report.removedFileLinks++;
    const { entry, authorIssue } = entryFromRaw(raw);
    if (authorIssue) {
      newItems.push(review('author-list', [entry.id],
        `Author list not in BibTeX "and" format: ${latexToUnicode(authorIssue.raw).slice(0, 80)}`,
        { role: authorIssue.field === 'author' ? 'authors' : 'editors', raw: authorIssue.raw, proposal: authorIssue.proposal }, 'medium'));
    }
    newItems.push(...autoFixEntry(entry, report));
    imported.push(entry);
  }
  lib.entries.push(...imported);
  report.journalMerges = unifyJournals(lib.entries, 'journal');
  const bt = unifyJournals(lib.entries, 'booktitle');
  report.journalMerges.push(...bt);
  bump(report, 'journal/proceedings names unified', [...report.journalMerges].reduce((s, x) => s + x.count, 0));

  // recompute library-wide duplicate & key items (drop stale ones of those kinds)
  lib.review = lib.review.filter((x) => x.kind !== 'duplicate' && x.kind !== 'duplicate-key');
  lib.review.push(...newItems, ...duplicateKeyItems(lib.entries), ...duplicateItems(lib.entries, lib));
  for (const it of lib.review) report.review[it.kind] = (report.review[it.kind] ?? 0) + 1;
  for (const k of Object.keys(report.fixes)) if (!report.fixes[k]) delete report.fixes[k];
  lib.importLog.push({
    at: now(), file: fileName, entries: imported.length,
    autoFixes: Object.values(report.fixes).reduce((a, b) => a + b, 0),
    reviewItems: lib.review.length, removedFileLinks: report.removedFileLinks,
  });
  lib.meta.modified = now();
  return { lib, report };
}
