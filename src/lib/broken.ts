// "How broken is this entry?" – a simple count of independent problems, used to list
// entries that are probably junk (PDF-metadata leftovers) so they can be deleted in bulk.
import type { Entry, Library } from './model';
import { junkAuthorIndexes } from './checks';
import { usableYear } from './years';
import { normalizeDoi } from './doi';

export interface Brokenness { entry: Entry; problems: string[]; score: number }

/** Missing data is common in legitimate old references, so it weighs half as much as garbage. */
const WEAK = new Set(['no year', 'no journal/publisher', 'no DOI or URL']);

const ITEM_PROBLEM: Record<string, string> = {
  'title-check': 'broken title',
  'author-check': 'author field is not names',
  'author-list': 'malformed author list',
  'doi-broken': 'broken DOI',
};

export function brokenness(lib: Library): Brokenness[] {
  const byEntry = new Map<string, Set<string>>();
  for (const r of lib.review) {
    if (r.entryIds.length !== 1) continue;
    const p = ITEM_PROBLEM[r.kind] ?? (r.kind === 'field-check' && (r.data as { field?: string }).field === 'year' ? 'impossible year' : null);
    if (!p) continue;
    (byEntry.get(r.entryIds[0]) ?? byEntry.set(r.entryIds[0], new Set()).get(r.entryIds[0])!).add(p);
  }
  const out: Brokenness[] = [];
  for (const e of lib.entries) {
    const ps = new Set(byEntry.get(e.id) ?? []);
    const f = e.fields;
    if (!(f.title || '').trim()) ps.add('no title');
    const bad = new Set(junkAuthorIndexes(e));
    const real = e.authors.filter((p, i) => !bad.has(i) && p.family !== 'others');
    if (!real.length && !e.editors.length && !e.rawNames?.authors) {
      if (ps.delete('author field is not names')) ps.add('author field is all junk'); else ps.add('no authors');
    }
    if (!usableYear(e) && !ps.has('impossible year')) ps.add('no year');
    if (!(f.journal || f.booktitle || f.publisher || f.school || f.institution || f.howpublished || f.organization || '').trim()) ps.add('no journal/publisher');
    if (!normalizeDoi(f.doi || '') && !(f.url || '').trim()) ps.add('no DOI or URL');
    if (!ps.size) continue;
    const problems = [...ps].sort((a, b) => Number(WEAK.has(a)) - Number(WEAK.has(b)));
    out.push({ entry: e, problems, score: problems.reduce((n, p) => n + (WEAK.has(p) ? 0.5 : 1), 0) });
  }
  return out.sort((a, b) => b.score - a.score);
}
