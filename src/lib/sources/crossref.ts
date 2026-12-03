// Crossref REST API (https://api.crossref.org) + doi.org content negotiation fallback.
import { getJson, Limiter } from './http';
import type { Person } from '../names';
import { doiUrl } from '../doi';
import { decodeHtmlEntities } from '../latex';

// Polite-pool limits are 10/s (lookups) and 3/s (queries), concurrency 3; we stay below them.
const lookupLimiter = new Limiter(5, 2);
const queryLimiter = new Limiter(2, 2);
const doiOrgLimiter = new Limiter(3, 2);

export interface CrossrefAuthor { given?: string; family?: string; name?: string; ORCID?: string; sequence?: string }
export interface CrossrefWork {
  DOI: string; type?: string; title?: string[]; 'container-title'?: string[]; 'short-container-title'?: string[];
  author?: CrossrefAuthor[]; editor?: CrossrefAuthor[];
  issued?: { 'date-parts'?: (number | null)[][] }; published?: { 'date-parts'?: (number | null)[][] };
  volume?: string; issue?: string; page?: string; 'article-number'?: string; publisher?: string;
  ISSN?: string[]; ISBN?: string[]; abstract?: string; URL?: string; score?: number;
}

export interface Mapped {
  type: string;
  fields: Record<string, string>;
  authors: Person[];
  editors: Person[];
  source: 'Crossref' | 'DOI registry (CSL)';
  url: string;
}

let contactEmail = '';
export function setContactEmail(email: string) { contactEmail = email.trim(); }
const mailto = () => (contactEmail ? `mailto=${encodeURIComponent(contactEmail)}` : '');

export async function crossrefWork(doi: string, signal?: AbortSignal): Promise<CrossrefWork | null> {
  const url = `https://api.crossref.org/works/${encodeURIComponent(doi)}${mailto() ? '?' + mailto() : ''}`;
  const res = await getJson<{ message: CrossrefWork }>(lookupLimiter, url, { signal });
  return res?.message ?? null;
}

export async function crossrefSearch(query: string, rows = 3, signal?: AbortSignal): Promise<CrossrefWork[]> {
  const sel = 'DOI,title,author,issued,container-title,type,score,page,volume,issue,publisher';
  const url = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(query)}&rows=${rows}&select=${sel}${mailto() ? '&' + mailto() : ''}`;
  const res = await getJson<{ message: { items: CrossrefWork[] } }>(queryLimiter, url, { signal });
  return res?.message?.items ?? [];
}

/** Field-specific search, used when the title is unusable. Year filter allows ±1. */
export async function crossrefSearchFields(p: { author?: string; container?: string; bibliographic?: string; year?: string }, rows = 5, signal?: AbortSignal): Promise<CrossrefWork[]> {
  const sel = 'DOI,title,author,issued,container-title,type,score,page,volume,issue,publisher';
  const qs: string[] = [];
  if (p.bibliographic) qs.push(`query.bibliographic=${encodeURIComponent(p.bibliographic)}`);
  if (p.author) qs.push(`query.author=${encodeURIComponent(p.author)}`);
  if (p.container) qs.push(`query.container-title=${encodeURIComponent(p.container)}`);
  if (p.year) qs.push(`filter=from-pub-date:${+p.year - 1},until-pub-date:${+p.year + 1}`);
  if (!qs.length) return [];
  const url = `https://api.crossref.org/works?${qs.join('&')}&rows=${rows}&select=${sel}${mailto() ? '&' + mailto() : ''}`;
  const res = await getJson<{ message: { items: CrossrefWork[] } }>(queryLimiter, url, { signal });
  return res?.message?.items ?? [];
}

/** doi.org content negotiation: works for DataCite, mEDRA, JaLC... (not just Crossref). */
export async function cslFromDoiOrg(doi: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  return getJson<Record<string, unknown>>(doiOrgLimiter, doiUrl(doi), {
    headers: { Accept: 'application/vnd.citationstyles.csl+json' }, signal,
  });
}

const TYPE_MAP: Record<string, string> = {
  'journal-article': 'article', 'proceedings-article': 'inproceedings', 'paper-conference': 'inproceedings',
  'book-chapter': 'incollection', chapter: 'incollection', 'reference-entry': 'incollection', 'book-section': 'incollection',
  book: 'book', monograph: 'book', 'edited-book': 'book', 'reference-book': 'book',
  report: 'techreport', 'report-component': 'techreport', dissertation: 'phdthesis', thesis: 'phdthesis',
  'posted-content': 'misc', dataset: 'misc', component: 'misc', standard: 'misc', 'article-journal': 'article',
};

const MONTH = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Strip JATS/HTML tags from Crossref abstracts. Text only — never rendered as HTML. */
export function stripMarkup(s: string): string {
  return decodeHtmlEntities(s.replace(/<jats:title>[^<]*<\/jats:title>/gi, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function orcidId(v?: string): string | undefined {
  const m = v?.match(/\d{4}-\d{4}-\d{4}-\d{3}[\dX]/);
  return m?.[0];
}

export function crossrefPerson(a: CrossrefAuthor): Person {
  if (!a.family && a.name) return { family: a.name, given: '', literal: true };
  const p: Person = { family: a.family?.trim() ?? '', given: a.given?.trim() ?? '' };
  const o = orcidId(a.ORCID);
  if (o) p.orcid = o;
  return p;
}

export function mapCrossref(w: CrossrefWork): Mapped {
  const type = TYPE_MAP[w.type ?? ''] ?? 'misc';
  const f: Record<string, string> = {};
  if (w.title?.[0]) f.title = stripMarkup(w.title[0]);
  const container = w['container-title']?.[0];
  if (container) f[type === 'article' ? 'journal' : type === 'misc' ? 'howpublished' : 'booktitle'] = stripMarkup(container);
  const dp = (w.issued ?? w.published)?.['date-parts']?.[0];
  if (dp?.[0]) f.year = String(dp[0]);
  if (dp?.[1]) f.month = MONTH[(dp[1] as number) - 1] ?? '';
  if (w.volume) f.volume = w.volume;
  if (w.issue) f.number = w.issue;
  const pages = w.page ?? w['article-number'];
  if (pages) f.pages = pages.replace(/\s*[-–]\s*/, '--');
  if (w.publisher) f.publisher = w.publisher;
  if (w.ISSN?.[0]) f.issn = w.ISSN[0];
  if (w.ISBN?.[0]) f.isbn = w.ISBN[0];
  if (w.abstract) f.abstract = stripMarkup(w.abstract);
  f.doi = w.DOI;
  for (const k of Object.keys(f)) if (!f[k]) delete f[k];
  return {
    type, fields: f,
    authors: (w.author ?? []).map(crossrefPerson),
    editors: (w.editor ?? []).map(crossrefPerson),
    source: 'Crossref', url: `https://api.crossref.org/works/${encodeURIComponent(w.DOI)}`,
  };
}

interface CslName { family?: string; given?: string; literal?: string; ORCID?: string }

export function mapCsl(c: Record<string, unknown>, doi: string): Mapped {
  const s = (k: string) => (typeof c[k] === 'string' ? (c[k] as string) : Array.isArray(c[k]) && typeof (c[k] as unknown[])[0] === 'string' ? (c[k] as string[])[0] : '');
  const type = TYPE_MAP[s('type')] ?? 'misc';
  const f: Record<string, string> = {};
  if (s('title')) f.title = stripMarkup(s('title'));
  if (s('container-title')) f[type === 'article' ? 'journal' : type === 'misc' ? 'howpublished' : 'booktitle'] = stripMarkup(s('container-title'));
  const issued = c.issued as { 'date-parts'?: number[][] } | undefined;
  const dp = issued?.['date-parts']?.[0];
  if (dp?.[0]) f.year = String(dp[0]);
  if (dp?.[1]) f.month = MONTH[dp[1] - 1] ?? '';
  if (s('volume')) f.volume = s('volume');
  if (s('issue')) f.number = s('issue');
  if (s('page')) f.pages = s('page').replace(/\s*[-–]\s*/, '--');
  if (s('publisher')) f.publisher = s('publisher');
  if (s('ISSN')) f.issn = s('ISSN');
  if (s('ISBN')) f.isbn = s('ISBN');
  if (s('abstract')) f.abstract = stripMarkup(s('abstract'));
  f.doi = doi;
  for (const k of Object.keys(f)) if (!f[k]) delete f[k];
  const names = (k: string): Person[] => ((c[k] as CslName[] | undefined) ?? []).map((a) =>
    a.literal || !a.family ? { family: a.literal ?? a.given ?? '', given: '', literal: true }
      : { family: a.family, given: a.given ?? '', ...(orcidId(a.ORCID) ? { orcid: orcidId(a.ORCID) } : {}) });
  return { type, fields: f, authors: names('author'), editors: names('editor'), source: 'DOI registry (CSL)', url: doiUrl(doi) };
}

/** Resolve a DOI via Crossref, falling back to doi.org content negotiation. null = DOI not found anywhere. */
export async function resolveDoi(doi: string, signal?: AbortSignal): Promise<{ mapped: Mapped; work?: CrossrefWork } | null> {
  const w = await crossrefWork(doi, signal);
  if (w) return { mapped: mapCrossref(w), work: w };
  const c = await cslFromDoiOrg(doi, signal);
  if (c) return { mapped: mapCsl(c, doi) };
  return null;
}
