import type { BibOptions, Entry } from '../lib/model';
import type { Settings } from '../lib/storage';

/** .bib export options from the user's settings (abstracts are left out unless asked for). */
export const bibOptions = (s: Settings): BibOptions => ({ omitFields: s.bibIncludeAbstract ? [] : ['abstract'] });
import { latexToUnicode, normalizeForMatch } from '../lib/latex';
import { personShort } from '../lib/names';

export const t = (s?: string) => latexToUnicode(s ?? '');

export function authorsShort(e: Entry, max = 3): string {
  if (e.rawNames?.authors) return t(e.rawNames.authors);
  const ps = e.authors.length ? e.authors : e.editors;
  const names = ps.filter((p) => p.family !== 'others').map(personShort);
  if (!names.length) return '';
  return names.length > max ? `${names.slice(0, max).join('; ')} et al.` : names.join('; ');
}

export const venue = (e: Entry) => t(e.fields.journal || e.fields.booktitle || e.fields.publisher || e.fields.institution || e.fields.school || e.fields.howpublished);
export const yearOf = (e: Entry) => (e.fields.year || '').match(/\d{4}/)?.[0] ?? e.fields.year ?? '';

const hayCache = new WeakMap<Entry, { mod: string; hay: string }>();
export function haystack(e: Entry): string {
  const c = hayCache.get(e);
  if (c && c.mod === e.modified) return c.hay;
  const hay = normalizeForMatch([e.key, e.fields.title, authorsShort(e, 99), venue(e), e.fields.year, e.tags.join(' '), e.fields.doi].join(' '));
  hayCache.set(e, { mod: e.modified, hay });
  return hay;
}

export function matches(e: Entry, q: string[]): boolean {
  if (!q.length) return true;
  const h = haystack(e);
  return q.every((w) => h.includes(w));
}

export function download(name: string, text: string, mime = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type: mime + ';charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export const KIND_LABEL: Record<string, string> = {
  duplicate: 'Possible duplicates',
  'duplicate-key': 'Duplicate keys',
  'doi-suggestion': 'DOI suggestions',
  'doi-broken': 'Broken DOIs',
  'field-conflict': 'Metadata differences',
  'name-expansion': 'Name expansions',
  'author-list': 'Malformed author lists',
  'caps-names': 'Names in capitals',
  'caps-title': 'Titles in capitals',
  'field-check': 'Suspicious values',
  'title-check': 'Broken titles',
  'author-check': 'Author fields that aren’t names',
  'key-format': 'Key format',
};

export const KIND_ORDER = ['duplicate-key', 'duplicate', 'author-check', 'author-list', 'title-check', 'name-expansion', 'doi-suggestion', 'doi-broken', 'field-conflict', 'field-check', 'caps-names', 'caps-title', 'key-format'];

/** Kinds whose high-confidence items can be accepted in bulk (never duplicates or keys). */
export const BULK_OK = new Set(['caps-names', 'caps-title', 'name-expansion', 'doi-suggestion', 'field-conflict', 'author-list', 'author-check', 'key-format']);

export const ENTRY_TYPES = ['article', 'inproceedings', 'book', 'incollection', 'inbook', 'techreport', 'phdthesis', 'mastersthesis', 'misc', 'manual', 'unpublished', 'patent', 'online'];
