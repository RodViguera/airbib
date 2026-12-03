// Online enrichment: DOI metadata refresh, DOI search for entries without one,
// and expansion of initials-only author names. Everything that changes existing
// data goes to the review queue; only *missing* fields are filled automatically.
import type { Entry, Library, ReviewItem, Provenance } from './model';
import { now, reviewSignature } from './model';
import { review } from './cleanup';
import { familyRelation, initialsConsistent, isInitialsOnly, personDisplay, type Person } from './names';
import { normalizeForMatch } from './latex';
import { normalizeDoi, looksTruncated } from './doi';
import { crossrefSearch, resolveDoi, type CrossrefWork, type Mapped, crossrefPerson } from './sources/crossref';
import { openAlexAuthorships, orcidName, type OpenAlexAuthorship } from './sources/scholars';
import { HttpError } from './sources/http';

// ---------------- similarity helpers ----------------

function trigrams(s: string): Set<string> {
  const t = ` ${s} `; const o = new Set<string>();
  for (let k = 0; k < t.length - 2; k++) o.add(t.slice(k, k + 3));
  return o;
}
export function titleSimilarity(a: string, b: string): number {
  const A = trigrams(normalizeForMatch(a)), B = trigrams(normalizeForMatch(b));
  if (!A.size || !B.size) return 0;
  let i = 0; for (const x of A) if (B.has(x)) i++;
  return (2 * i) / (A.size + B.size);
}

const yearOf = (e: Entry) => (e.fields.year || '').match(/\d{4}/)?.[0] ?? '';

// ---------------- metadata refresh ----------------

const FILLABLE = ['journal', 'booktitle', 'year', 'month', 'volume', 'number', 'pages', 'publisher', 'issn', 'isbn', 'abstract', 'title'];
const CONFLICT_FIELDS = ['year', 'volume', 'number', 'pages'];

function normField(f: string, v: string): string {
  const s = normalizeForMatch(v);
  if (f === 'pages') return s.split(' ')[0]; // compare first page only
  return s;
}

/** Fill missing fields from a resolved record; return review items for real conflicts. */
export function applyRefresh(e: Entry, m: Mapped): { filled: string[]; items: ReviewItem[] } {
  const filled: string[] = [];
  const items: ReviewItem[] = [];
  const prov: Provenance = { source: m.source, url: m.url, at: now() };
  for (const f of FILLABLE) {
    const v = m.fields[f];
    if (!v) continue;
    // journal vs booktitle: only fill the container field that fits the entry's type
    if ((f === 'journal' || f === 'booktitle') && (e.fields.journal || e.fields.booktitle)) continue;
    if (!e.fields[f]?.trim()) {
      e.fields[f] = v;
      (e.provenance ??= {})[f] = prov;
      filled.push(f);
    }
  }
  for (const f of CONFLICT_FIELDS) {
    const cur = e.fields[f], v = m.fields[f];
    if (!cur || !v || filled.includes(f)) continue;
    if (normField(f, cur) !== normField(f, v)) {
      items.push(review('field-conflict', [e.id], `${f}: "${cur}" in your library vs "${v}" from ${m.source}`,
        { field: f, current: cur, proposed: v, source: m.source, url: m.url }, f === 'year' ? 'high' : 'medium'));
    }
  }
  if (e.fields.title && m.fields.title && !filled.includes('title')) {
    const sim = titleSimilarity(e.fields.title, m.fields.title);
    if (sim < 0.8) {
      items.push(review('field-conflict', [e.id],
        `Title differs from the DOI record (${Math.round(sim * 100)}% similar) – the DOI may point to another work`,
        { field: 'title', current: e.fields.title, proposed: m.fields.title, source: m.source, url: m.url, similarity: sim }, 'low'));
    }
  }
  if (filled.length) e.modified = now();
  return { filled, items };
}

// ---------------- names ----------------

export interface NameSource { source: 'Crossref' | 'DOI registry' | 'ORCID' | 'OpenAlex'; url: string; given: string; family: string }
export interface NameChange {
  role: 'authors' | 'editors';
  index: number;
  kind: 'expand' | 'swap';
  current: Person;
  proposed: Person;
  sources: NameSource[];
  confidence: 'high' | 'medium' | 'low';
  notes: string[];
}

export interface NameFetchers {
  orcid: (id: string) => Promise<{ given: string; family: string; url: string } | null>;
  openalex: (doi: string) => Promise<{ authorships: OpenAlexAuthorship[]; url: string } | null>;
}

/** Split an OpenAlex display name using the family name we already know. */
export function splitDisplayName(display: string, knownFamily: string): { given: string; family: string } | null {
  const toks = display.trim().split(/\s+/);
  const nt = toks.map((t) => normalizeForMatch(t));
  const fam = normalizeForMatch(knownFamily).split(' ').filter(Boolean);
  if (!fam.length) return null;
  for (let k = 0; k + fam.length <= toks.length; k++) {
    if (fam.every((w, j) => nt[k + j] === w)) {
      if (k === 0) return null; // family first – ambiguous ordering, skip
      return { given: toks.slice(0, k).join(' '), family: toks.slice(k).join(' ') };
    }
  }
  return null;
}

/** Find the source person best matching bib person i (by family name, nearest position). */
function matchIndex(p: Person, i: number, src: Person[]): { j: number; rel: 'exact' | 'extends' } | null {
  let best: { j: number; rel: 'exact' | 'extends' } | null = null;
  src.forEach((s, j) => {
    if (s.literal) return;
    const rel = familyRelation((p.particle ? p.particle + ' ' : '') + p.family, s.family);
    const rel2 = rel === 'none' ? familyRelation(p.family, s.family) : rel;
    if (rel2 === 'none') return;
    if (!best || Math.abs(j - i) < Math.abs(best.j - i) || (rel2 === 'exact' && best.rel !== 'exact')) best = { j, rel: rel2 };
  });
  return best;
}

function swapped(p: Person, s: Person): boolean {
  if (!p.given || !s.given || p.literal || s.literal) return false;
  const a = (x: string) => normalizeForMatch(x).replace(/ /g, '');
  return a(p.family) === a(s.given) && a(p.given) === a(s.family) && a(p.family) !== a(p.given);
}

/**
 * Propose expansions of initials-only names (and fixes for swapped given/family order).
 * Uses, in order: the publisher record (Crossref), ORCID records it links to, then OpenAlex.
 */
export async function proposeNameChanges(e: Entry, mapped: Mapped | null, fx: NameFetchers): Promise<NameChange[]> {
  const changes: NameChange[] = [];
  const doi = normalizeDoi(e.fields.doi || '');
  for (const role of ['authors', 'editors'] as const) {
    const bib = e[role];
    if (!bib.length || e.rawNames?.[role]) continue;
    const pub = mapped ? (role === 'authors' ? mapped.authors : mapped.editors) : [];
    const pubSource: NameSource['source'] = mapped?.source === 'Crossref' ? 'Crossref' : 'DOI registry';

    // 1) swapped order (any author), judged against the publisher record
    bib.forEach((p, i) => {
      const s = pub[i];
      if (s && swapped(p, s)) {
        changes.push({ role, index: i, kind: 'swap', current: p, proposed: { ...p, family: s.family, given: s.given },
          sources: [{ source: pubSource, url: mapped!.url, given: s.given, family: s.family }], confidence: 'medium',
          notes: ['Given and family names appear reversed compared with the publisher record'] });
      }
    });

    const pending = bib.map((p, i) => ({ p, i })).filter(({ p, i }) => !p.literal && isInitialsOnly(p.given)
      && !changes.some((c) => c.role === role && c.index === i));
    if (!pending.length) continue;

    const found = new Map<number, { sources: NameSource[]; given: string; family: string; rel: 'exact' | 'extends'; orcid?: string }>();
    const addSource = (i: number, src: NameSource, rel: 'exact' | 'extends', orcid?: string) => {
      const cur = found.get(i);
      if (!cur) { found.set(i, { sources: [src], given: src.given, family: src.family, rel, orcid }); return; }
      cur.sources.push(src);
      if (orcid && !cur.orcid) cur.orcid = orcid;
    };

    // 2) publisher record
    for (const { p, i } of pending) {
      const m = matchIndex(p, i, pub);
      if (!m) continue;
      const s = pub[m.j];
      if (s.orcid && !found.get(i)?.orcid) found.set(i, { ...(found.get(i) ?? { sources: [], given: '', family: '', rel: m.rel }), orcid: s.orcid });
      if (initialsConsistent(p.given, s.given)) addSource(i, { source: pubSource, url: mapped!.url, given: s.given, family: s.family }, m.rel, s.orcid);
    }

    // 3) OpenAlex for anything unresolved (also gives ORCID iDs)
    const unresolved = () => pending.filter(({ i }) => !found.get(i)?.sources.length);
    if (unresolved().length && doi) {
      const oa = await fx.openalex(doi).catch(() => null);
      if (oa) {
        const oaPersons: (Person & { display: string })[] = oa.authorships.map((a) => ({
          family: '', given: '', display: a.author?.display_name || a.raw_author_name || '',
          orcid: a.author?.orcid?.match(/\d{4}-\d{4}-\d{4}-\d{3}[\dX]/)?.[0],
        }));
        for (const { p, i } of unresolved()) {
          // match by family name contained in the display name, nearest position
          let bestJ = -1, split: { given: string; family: string } | null = null;
          oaPersons.forEach((o, j) => {
            const sp = splitDisplayName(o.display, p.family);
            if (sp && (bestJ < 0 || Math.abs(j - i) < Math.abs(bestJ - i))) { bestJ = j; split = sp; }
          });
          if (bestJ < 0 || !split) continue;
          const sp = split as { given: string; family: string };
          const o = oaPersons[bestJ];
          if (o.orcid && !found.get(i)?.orcid) found.set(i, { ...(found.get(i) ?? { sources: [], given: '', family: '', rel: 'exact' }), orcid: o.orcid });
          if (initialsConsistent(p.given, sp.given)) {
            addSource(i, { source: 'OpenAlex', url: oa.url, given: sp.given, family: sp.family }, familyRelation(p.family, sp.family) === 'extends' ? 'extends' : 'exact', o.orcid);
          }
        }
      }
    }

    // 4) ORCID records (authoritative, self-maintained by the researcher)
    for (const { p, i } of pending) {
      const f = found.get(i);
      if (!f?.orcid) continue;
      const r = await fx.orcid(f.orcid).catch(() => null);
      if (!r) continue;
      const rel = familyRelation(p.family, r.family);
      if (rel !== 'none' && initialsConsistent(p.given, r.given)) addSource(i, { source: 'ORCID', url: r.url, given: r.given, family: r.family }, rel, f.orcid);
    }

    for (const { p, i } of pending) {
      const f = found.get(i);
      if (!f?.sources.length) continue;
      // prefer ORCID's spelling, then publisher, then OpenAlex
      const order = ['ORCID', 'Crossref', 'DOI registry', 'OpenAlex'];
      const primary = [...f.sources].sort((a, b) => order.indexOf(a.source) - order.indexOf(b.source))[0];
      const notes: string[] = [];
      const disagree = f.sources.filter((s) => normalizeForMatch(s.given) !== normalizeForMatch(primary.given));
      if (disagree.length) notes.push(`Sources disagree: ${f.sources.map((s) => `${s.source} says "${s.given} ${s.family}"`).join('; ')}`);
      const famRel = familyRelation(p.family, primary.family);
      const proposed: Person = { ...p, given: primary.given };
      if (famRel === 'extends') { proposed.family = primary.family; notes.push(`Surname extended from "${p.family}" to "${primary.family}"`); }
      if (f.orcid) proposed.orcid = f.orcid;
      const onlyOpenAlex = f.sources.every((s) => s.source === 'OpenAlex');
      let confidence: NameChange['confidence'] = onlyOpenAlex ? 'medium' : 'high';
      if (famRel === 'extends' && confidence === 'high') confidence = 'medium';
      if (disagree.length) confidence = 'low';
      if (!f.sources.some((s) => s.source === 'Crossref' || s.source === 'DOI registry')) {
        notes.push('The publisher record only gives initials; the full name comes from other sources – please double-check');
      }
      changes.push({ role, index: i, kind: 'expand', current: p, proposed, sources: f.sources, confidence, notes });
    }
  }
  return changes;
}

export function nameReviewItem(e: Entry, changes: NameChange[]): ReviewItem | null {
  if (!changes.length) return null;
  const rank = { low: 0, medium: 1, high: 2 } as const;
  const conf = changes.reduce<NameChange['confidence']>((m, c) => (rank[c.confidence] < rank[m] ? c.confidence : m), 'high');
  const summary = changes.map((c) => `${personDisplay(c.current)} → ${personDisplay(c.proposed)}`).join('; ');
  return review('name-expansion', [e.id], summary, { changes }, conf);
}

/** Silently attach ORCID iDs to names that match the publisher record exactly (no visible change). */
export function attachOrcids(e: Entry, mapped: Mapped) {
  (['authors', 'editors'] as const).forEach((role) => {
    const pub = role === 'authors' ? mapped.authors : mapped.editors;
    e[role].forEach((p, i) => {
      if (p.orcid || p.literal) return;
      const s = pub[i];
      if (s?.orcid && familyRelation(p.family, s.family) === 'exact' && normalizeForMatch(p.given) === normalizeForMatch(s.given)) p.orcid = s.orcid;
    });
  });
}

// ---------------- DOI search ----------------

export interface SearchHit { doi: string; title: string; year: string; authors: string; container: string; similarity: number; crossrefScore?: number }

export function scoreHit(e: Entry, w: CrossrefWork): { hit: SearchHit; confidence: 'high' | 'medium' | null } {
  const title = w.title?.[0] ?? '';
  const sim = titleSimilarity(e.fields.title || '', title);
  const wy = String(w.issued?.['date-parts']?.[0]?.[0] ?? '');
  const ey = yearOf(e);
  const authors = (w.author ?? []).map(crossrefPerson);
  const fa = e.authors[0];
  const authorMatch = !!fa && authors.some((a) => familyRelation(fa.family, a.family) !== 'none');
  const yearMatch = !!ey && !!wy && Math.abs(+ey - +wy) <= 1;
  let confidence: 'high' | 'medium' | null = null;
  if (sim >= 0.9 && authorMatch && yearMatch) confidence = 'high';
  else if (sim >= 0.9 && (authorMatch || yearMatch)) confidence = 'medium';
  else if (sim >= 0.85 && authorMatch && yearMatch) confidence = 'medium';
  const hit: SearchHit = {
    doi: w.DOI, title, year: wy, container: w['container-title']?.[0] ?? '', similarity: sim, crossrefScore: w.score,
    authors: authors.slice(0, 4).map((a) => personDisplay(a)).join(', ') + (authors.length > 4 ? ' et al.' : ''),
  };
  return { hit, confidence };
}

export async function searchDoiFor(e: Entry, signal?: AbortSignal): Promise<ReviewItem | null> {
  const title = e.fields.title;
  if (!title || title.length < 10) return null;
  const q = [title, e.authors[0]?.family ?? '', yearOf(e)].filter(Boolean).join(' ');
  const items = await crossrefSearch(normalizeForMatch(q), 3, signal);
  let best: { hit: SearchHit; confidence: 'high' | 'medium' } | null = null;
  for (const w of items) {
    const s = scoreHit(e, w);
    if (s.confidence && (!best || s.hit.similarity > best.hit.similarity)) best = { hit: s.hit, confidence: s.confidence };
  }
  if (!best) return null;
  return review('doi-suggestion', [e.id], `Possible DOI ${best.hit.doi} (${Math.round(best.hit.similarity * 100)}% title match)`,
    { ...best.hit }, best.confidence);
}

// ---------------- runner ----------------

export type JobKind = 'refresh' | 'search';
export interface Progress { job: JobKind; done: number; total: number; errors: number; lastError?: string; running: boolean; added: number }

export const defaultFetchers: NameFetchers = {
  orcid: (id) => orcidName(id),
  openalex: (doi) => openAlexAuthorships(doi),
};

/** Entries that a job would process (not yet done, or all if force). */
export function jobTargets(lib: Library, job: JobKind, force = false): Entry[] {
  return lib.entries.filter((e) => {
    if (!force && lib.jobs[e.id]?.[job]) return false;
    const doi = normalizeDoi(e.fields.doi || '');
    if (job === 'refresh') return !!doi && !looksTruncated(doi);
    return !doi && !!e.fields.title;
  });
}

/** Process one entry for a job. Mutates the entry and returns new review items. */
export async function processEntry(lib: Library, e: Entry, job: JobKind, fx: NameFetchers = defaultFetchers, signal?: AbortSignal): Promise<ReviewItem[]> {
  const out: ReviewItem[] = [];
  if (job === 'search') {
    const it = await searchDoiFor(e, signal);
    if (it) out.push(it);
  } else {
    const doi = normalizeDoi(e.fields.doi || '')!;
    const res = await resolveDoi(doi, signal);
    if (!res) {
      out.push(review('doi-broken', [e.id], `DOI ${doi} was not found at Crossref or doi.org`, { value: doi, notFound: true }, 'high'));
    } else {
      const { items } = applyRefresh(e, res.mapped);
      out.push(...items);
      attachOrcids(e, res.mapped);
      const changes = await proposeNameChanges(e, res.mapped, fx);
      const ni = nameReviewItem(e, changes);
      if (ni) out.push(ni);
    }
  }
  (lib.jobs[e.id] ??= {})[job] = now();
  // replace stale items of the same kinds for this entry
  const kinds = job === 'search' ? ['doi-suggestion'] : ['field-conflict', 'name-expansion'];
  lib.review = lib.review.filter((r) => !(r.entryIds.length === 1 && r.entryIds[0] === e.id && kinds.includes(r.kind)));
  const fresh = out.filter((it) => !e.dismissed?.includes(reviewSignature(it))
    && !lib.review.some((r) => r.entryIds[0] === e.id && r.kind === it.kind && reviewSignature(r) === reviewSignature(it)));
  lib.review.push(...fresh);
  return fresh;
}

export class Runner {
  private ctrl: AbortController | null = null;
  progress: Progress | null = null;
  constructor(private onProgress: (p: Progress) => void, private onChange: () => void) {}

  get running() { return !!this.ctrl; }

  stop() { this.ctrl?.abort(); }

  async run(lib: Library, job: JobKind, targets: Entry[], fx: NameFetchers = defaultFetchers) {
    if (this.ctrl) return;
    const ctrl = (this.ctrl = new AbortController());
    const p: Progress = (this.progress = { job, done: 0, total: targets.length, errors: 0, running: true, added: 0 });
    this.onProgress({ ...p });
    let consecutiveNetErrors = 0;
    let sinceSave = 0;
    // a small worker pool; the limiters inside the sources enforce the real rate limits
    const queue = [...targets];
    const worker = async () => {
      while (queue.length && !ctrl.signal.aborted) {
        const e = queue.shift()!;
        try {
          const items = await processEntry(lib, e, job, fx, ctrl.signal);
          p.added += items.length;
          consecutiveNetErrors = 0;
        } catch (err) {
          if (ctrl.signal.aborted) break;
          p.errors++;
          p.lastError = (err as Error).message;
          if (err instanceof HttpError && err.status === 0 && ++consecutiveNetErrors >= 6) {
            p.lastError = `Stopped: ${p.lastError}. The service may be down or blocked by the browser.`;
            ctrl.abort();
          }
        }
        p.done++;
        this.onProgress({ ...p });
        if (++sinceSave >= 20) { sinceSave = 0; this.onChange(); }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    p.running = false;
    this.ctrl = null;
    this.onProgress({ ...p });
    this.onChange();
  }
}
