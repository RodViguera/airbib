// Year plausibility and hints derived from identifiers.
// An implausible year is treated as *missing* by every matching/search/key routine,
// so a volume number that ended up in the year field can't poison those results.
import type { Entry } from './model';
import { normalizeDoi } from './doi';

/** Earliest year accepted without question. Older values in this kind of library were always junk (volumes, pages). */
export const YEAR_MIN = 1800;
export const yearMax = () => new Date().getFullYear() + 1;

export function isPlausibleYear(y: string | undefined): boolean {
  if (!y || !/^\s*\d{4}\s*$/.test(y)) return false;
  const n = +y;
  return n >= YEAR_MIN && n <= yearMax();
}

/** The entry's year if plausible, else '' (also accepts the year part of a `date` field). */
export function usableYear(e: Pick<Entry, 'fields'>): string {
  const y = (e.fields.year || '').trim();
  if (isPlausibleYear(y)) return y;
  const d = (e.fields.date || '').match(/^\s*(\d{4})/)?.[1];
  return isPlausibleYear(d) ? d! : '';
}

export interface YearHint { year: string; source: string; strength: 'strong' | 'weak' }

/** Years implied by a DOI's structure (publisher conventions that embed the publication year). */
export function yearFromDoi(doi: string): YearHint | null {
  const d = doi.toLowerCase();
  const ok = (y: string, source: string, strength: YearHint['strength'] = 'strong') => (isPlausibleYear(y) ? { year: y, source, strength } : null);
  let m: RegExpExecArray | null;
  // Elsevier: 10.1016/j.ijheatmasstransfer.2020.119684
  if ((m = /^10\.1016\/j\.[a-z0-9]+\.((?:19|20)\d{2})\./.exec(d))) return ok(m[1], 'Elsevier DOI pattern');
  // older Elsevier: 10.1016/0045-7930(85)90003-6
  if ((m = /^10\.1016\/\d{4}-\d{3}[\dx]\((\d{2})\)/.exec(d))) return ok('19' + m[1], 'Elsevier DOI pattern', 'weak');
  // AIAA meeting papers: 10.2514/6.2019-1234
  if ((m = /^10\.2514\/6\.((?:19|20)\d{2})-/.exec(d))) return ok(m[1], 'AIAA paper number');
  // SAE: 10.4271/2019-01-1234
  if ((m = /^10\.4271\/((?:19|20)\d{2})-/.exec(d))) return ok(m[1], 'SAE paper number');
  // Springer journals: 10.1007/s00348-020-03002-2 (year of DOI registration, usually = publication year)
  if ((m = /^10\.1007\/s\d{5}-0(\d{2})-/.exec(d))) return ok('20' + m[1], 'Springer DOI pattern', 'weak');
  // arXiv DOIs: 10.48550/arxiv.2101.01234
  if ((m = /^10\.48550\/arxiv\.(\d{2})(\d{2})\./.exec(d))) return ok('20' + m[1], 'arXiv identifier');
  return null;
}

export function yearHints(e: Entry): YearHint[] {
  const out: YearHint[] = [];
  const doi = normalizeDoi(e.fields.doi || '');
  if (doi) { const h = yearFromDoi(doi); if (h) out.push(h); }
  const arx = /(?:^|[^\d])(\d{2})(\d{2})\.\d{4,5}(?:v\d+)?$/.exec((e.fields.eprint || '').trim());
  if (arx && +arx[2] >= 1 && +arx[2] <= 12) { const y = '20' + arx[1]; if (isPlausibleYear(y)) out.push({ year: y, source: 'arXiv identifier', strength: 'strong' }); }
  const date = (e.fields.date || '').match(/^\s*(\d{4})/)?.[1];
  if (date && isPlausibleYear(date) && date !== e.fields.year) out.push({ year: date, source: 'date field', strength: 'strong' });
  return out;
}
