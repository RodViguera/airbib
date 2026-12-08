import type { Person } from './names';
import { parseAuthors, personsToBibtex } from './names';
import { writeEntry, type RawEntry } from './bibtex';

export interface Provenance {
  source: string;   // "Crossref", "ORCID", "OpenAlex", "user", "import"
  url?: string;     // where the value can be checked
  at: string;       // ISO time
  note?: string;
}

export interface PdfRef { driveId: string; name: string }

export interface Entry {
  id: string;
  key: string;
  type: string;                     // lowercase bibtex type
  fields: Record<string, string>;   // all bibtex fields except author/editor/keywords/file
  authors: Person[];
  editors: Person[];
  /** original author/editor strings kept verbatim while a malformed list awaits review */
  rawNames?: Partial<Record<'authors' | 'editors', string>>;
  tags: string[];
  pdf?: PdfRef;
  /** per-field provenance for values not typed by the user */
  provenance?: Record<string, Provenance>;
  /** names that were expanded from initials and still deserve a double check */
  nameWarnings?: { index: number; role: 'author' | 'editor'; sources: Provenance[]; previous: string }[];
  /** signatures of review proposals the user rejected, so re-runs don't re-propose them */
  dismissed?: string[];
  /** ids of entries the user marked as "related, not duplicate" */
  related?: string[];
  added: string;
  modified: string;
}

export interface Library {
  version: 1;
  entries: Entry[];
  review: ReviewItem[];
  /** pairs of entry ids the user said are not duplicates */
  notDuplicates: [string, string][];
  /** enrichment progress: entry id -> last processed ISO time per job */
  jobs: Record<string, Record<string, string>>;
  importLog: ImportLogItem[];
  /** deleted entries, newest last, so a deletion can be undone */
  trash?: { entry: Entry; at: string }[];
  meta: { created: string; modified: string; keyPattern: string; checksVersion?: number };
}

export interface ImportLogItem { at: string; file: string; entries: number; autoFixes: number; reviewItems: number; removedFileLinks: number }

export type ReviewKind =
  | 'duplicate' | 'duplicate-key' | 'doi-suggestion' | 'doi-broken' | 'field-conflict'
  | 'name-expansion' | 'author-list' | 'caps-names' | 'caps-title' | 'field-check' | 'title-check' | 'author-check' | 'key-format';

export interface ReviewItem {
  id: string;
  kind: ReviewKind;
  entryIds: string[];
  created: string;
  confidence?: 'high' | 'medium' | 'low';
  /** kind-specific payload */
  data: Record<string, unknown>;
  /** short human summary */
  summary: string;
}

export function review(kind: ReviewItem['kind'], entryIds: string[], summary: string, data: Record<string, unknown>, confidence?: ReviewItem['confidence']): ReviewItem {
  return { id: uid(), kind, entryIds, summary, data, confidence, created: now() };
}

export function uid(): string {
  return (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
}

export function now(): string { return new Date().toISOString(); }

export function emptyLibrary(): Library {
  const t = now();
  return {
    version: 1, entries: [], review: [], notDuplicates: [], jobs: {}, importLog: [],
    meta: { created: t, modified: t, keyPattern: '[auth:lower][year][veryshorttitle:lower]' },
  };
}

const DROP_ON_IMPORT = new Set(['file']);

/** Convert a parsed raw entry into an Entry (no cleanup beyond structure). */
export function entryFromRaw(r: RawEntry): { entry: Entry; authorIssue?: { field: 'author' | 'editor'; raw: string; proposal: Person[] } } {
  const t = now();
  const fields: Record<string, string> = {};
  let authors: Person[] = [], editors: Person[] = [], tags: string[] = [];
  let authorIssue: { field: 'author' | 'editor'; raw: string; proposal: Person[] } | undefined;
  const rawNames: Partial<Record<'authors' | 'editors', string>> = {};
  for (const [k, v] of Object.entries(r.fields)) {
    if (DROP_ON_IMPORT.has(k)) continue;
    if (k === 'author' || k === 'editor') {
      const pa = parseAuthors(v);
      if (k === 'author') authors = pa.persons; else editors = pa.persons;
      if (pa.malformed && pa.proposal) {
        authorIssue = { field: k, raw: v, proposal: pa.proposal };
        rawNames[k === 'author' ? 'authors' : 'editors'] = v; // exported verbatim until the user decides
      }
      continue;
    }
    if (k === 'keywords') { tags = splitTags(v); continue; }
    fields[k] = v;
  }
  const entry: Entry = { id: uid(), key: r.key, type: r.type, fields, authors, editors, tags, added: t, modified: t };
  if (Object.keys(rawNames).length) entry.rawNames = rawNames;
  return { entry, authorIssue };
}

export function splitTags(v: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of v.split(/[;,]/)) {
    const s = t.trim().replace(/\s+/g, ' ');
    if (s && !seen.has(s.toLowerCase())) { seen.add(s.toLowerCase()); out.push(s); }
  }
  return out;
}

/** Serialize an Entry back to BibTeX. Tags become the keywords field. */
export interface BibOptions {
  /** fields left out of the .bib (they stay in the library), e.g. ['abstract'] */
  omitFields?: string[];
}

export function entryToBibtex(e: Entry, opts: BibOptions = {}): string {
  const f: Record<string, string> = { ...e.fields };
  for (const k of opts.omitFields ?? []) delete f[k];
  if (e.rawNames?.authors) f.author = e.rawNames.authors;
  else if (e.authors.length) f.author = personsToBibtex(e.authors);
  if (e.rawNames?.editors) f.editor = e.rawNames.editors;
  else if (e.editors.length) f.editor = personsToBibtex(e.editors);
  if (e.tags.length) f.keywords = e.tags.join(', ');
  return writeEntry(e.type || 'misc', e.key, f);
}

export function libraryToBibtex(entries: Entry[], opts: BibOptions = {}): string {
  const head = `% Exported from airbib on ${now()}\n% ${entries.length} entries\n\n`;
  return head + entries.map((e) => entryToBibtex(e, opts)).join('\n');
}

/** Stable signature of a proposal (used to remember rejections). */
export function reviewSignature(it: ReviewItem): string {
  const d = it.data as Record<string, unknown>;
  switch (it.kind) {
    case 'field-conflict': return `fc:${d.field}:${d.proposed}`;
    case 'doi-suggestion': return `doi:${String(d.doi).toLowerCase()}`;
    case 'name-expansion': {
      const ch = (d.changes as { role: string; index: number; proposed: { given: string; family: string } }[]) ?? [];
      return 'ne:' + ch.map((c) => `${c.role}${c.index}=${c.proposed.given}|${c.proposed.family}`).join(',');
    }
    case 'caps-names': return `cn:${d.role}`;
    case 'caps-title': return 'ct';
    case 'field-check': return `fk:${d.field}:${d.value}`;
    case 'title-check': return `tc:${d.value}`;
    case 'key-format': return `kf:${d.current}>${d.base}`;
    case 'author-check': return `ac:${(d.drop as number[]).join(',')}`;
    case 'doi-broken': return `db:${d.value}`;
    case 'author-list': return `al:${d.role}`;
    default: return `${it.kind}`;
  }
}
