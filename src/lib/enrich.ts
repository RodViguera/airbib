// Online enrichment: DOI metadata refresh, DOI search for entries without one,
// and expansion of initials-only author names. Everything that changes existing
// data goes to the review queue; only *missing* fields are filled automatically.
import type { Entry, Library, ReviewItem, Provenance } from './model';
import { now, review, reviewSignature } from './model';
import { familyRelation, initialsConsistent, initialsOf, isInitialsOnly, personDisplay, type Person } from './names';
import { latexToUnicode, normalizeForMatch } from './latex';
import { normalizeDoi, looksTruncated } from './doi';
import { crossrefSearch, crossrefSearchFields, resolveDoi, type CrossrefWork, type Mapped, crossrefPerson } from './sources/crossref';
import { openAlexAuthor, openAlexAuthorships, orcidName, orcidWorkDois, type Area, type OpenAlexAuthor, type OpenAlexWork } from './sources/scholars';
import { HttpError } from './sources/http';
import { usableYear, isPlausibleYear } from './years';
import { authorJunk, junkAuthorIndexes, titleProblems, TITLE_PROBLEM_TEXT, venueSet, type TitleProblem } from './checks';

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

const yearOf = (e: Entry) => usableYear(e); // '' when the year is implausible

// ---------------- metadata refresh ----------------

const FILLABLE = ['journal', 'booktitle', 'year', 'month', 'volume', 'number', 'pages', 'publisher', 'issn', 'isbn', 'abstract', 'title'];
const CONFLICT_FIELDS = ['year', 'volume', 'number', 'pages'];

function normField(f: string, v: string): string {
  const s = normalizeForMatch(v);
  if (f === 'pages') return s.split(' ')[0]; // compare first page only
  return s;
}

/** Fill missing fields from a resolved record; return review items for real conflicts. */
export function applyRefresh(e: Entry, m: Mapped, venues: Set<string> = new Set()): { filled: string[]; items: ReviewItem[] } {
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
      const bogusYear = f === 'year' && !isPlausibleYear(cur);
      items.push(review('field-conflict', [e.id],
        bogusYear ? `year: "${cur}" is not a valid year – ${m.source} says ${v}` : `${f}: "${cur}" in your library vs "${v}" from ${m.source}`,
        { field: f, current: cur, proposed: v, source: m.source, url: m.url }, f === 'year' ? 'high' : 'medium'));
    }
  }
  // authors: fill when missing; propose replacement when the field is junk (citation lines, URLs, affiliations)
  if (m.authors.length && !e.rawNames?.authors) {
    if (!e.authors.length) {
      e.authors = m.authors; (e.provenance ??= {}).author = prov; filled.push('author');
    } else if (junkAuthorIndexes(e).length === e.authors.length) {
      items.push(review('field-conflict', [e.id], `Author field is not a list of names – ${m.source} lists ${m.authors.slice(0, 3).map(personDisplay).join(', ')}${m.authors.length > 3 ? ' et al.' : ''}`,
        { field: 'author', current: e.authors.map((p) => `${p.family} ${p.given}`.trim()).join('; '), proposed: m.authors.map(personDisplay).join('; '), proposedPersons: m.authors, source: m.source, url: m.url }, 'high'));
    }
  }
  if (e.fields.title && m.fields.title && !filled.includes('title')) {
    const sim = titleSimilarity(e.fields.title, m.fields.title);
    const problems = titleProblems(e, venues);
    if (problems.length && sim < 0.9) {
      // our title is broken (journal name, author list, file name...): the record's title is the fix
      items.push(review('field-conflict', [e.id],
        `Your title ${problems.map((p) => TITLE_PROBLEM_TEXT[p]).join('; ')} – the DOI record's title is “${m.fields.title.slice(0, 80)}”`,
        { field: 'title', current: e.fields.title, proposed: m.fields.title, source: m.source, url: m.url, similarity: sim, brokenTitle: problems }, 'high'));
    } else if (sim < 0.8) {
      items.push(review('field-conflict', [e.id],
        `Title differs from the DOI record (${Math.round(sim * 100)}% similar) – the DOI may point to another work`,
        { field: 'title', current: e.fields.title, proposed: m.fields.title, source: m.source, url: m.url, similarity: sim }, 'low'));
    }
  }
  if (filled.length) e.modified = now();
  return { filled, items };
}

// ---------------- names ----------------

export type SourceName = 'Crossref' | 'DOI registry' | 'ORCID' | 'OpenAlex' | 'OpenAlex (as printed)' | 'your library';
export interface NameSource { source: SourceName; url: string; given: string; family: string }
/** One reason for or against a proposed name. weight >= 1 counts; smaller weights are informational. */
export interface Evidence { sign: '+' | '-'; weight: number; text: string; url?: string }
export interface NameChange {
  role: 'authors' | 'editors';
  index: number;
  kind: 'expand' | 'swap';
  current: Person;
  proposed: Person;
  sources: NameSource[];
  confidence: 'high' | 'medium' | 'low';
  notes: string[];
  evidence?: Evidence[];
}

export interface NameFetchers {
  orcid: (id: string) => Promise<{ given: string; family: string; url: string } | null>;
  openalex: (doi: string) => Promise<OpenAlexWork | null>;
  openalexAuthor?: (id: string) => Promise<OpenAlexAuthor | null>;
  orcidWorks?: (orcid: string) => Promise<Set<string> | null>;
}

/** Full names already in the library, by "family|first initial", with each occurrence's coauthors. */
export type NameIndex = Map<string, { given: string; family: string; entryId: string; coauthors: Set<string> }[]>;

const famKey = (family: string) => normalizeForMatch(family).replace(/ /g, '');
const firstToken = (given: string) => normalizeForMatch(given).split(' ')[0] ?? '';

export function buildNameIndex(entries: Entry[]): NameIndex {
  const idx: NameIndex = new Map();
  for (const e of entries) {
    const fams = e.authors.filter((p) => !p.literal).map((p) => famKey(p.family));
    e.authors.forEach((p) => {
      if (p.literal || !p.given || isInitialsOnly(p.given)) return;
      const ini = initialsOf(p.given)[0];
      if (!ini) return;
      const k = `${famKey(p.family)}|${normalizeForMatch(ini)}`;
      const co = new Set(fams.filter((f) => f !== famKey(p.family)));
      (idx.get(k) ?? idx.set(k, []).get(k)!).push({ given: p.given, family: p.family, entryId: e.id, coauthors: co });
    });
  }
  return idx;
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
 * Does an OpenAlex author profile work in the same research area as this paper?
 * Returns evidence: a profile that never publishes in the paper's field is probably a
 * different person who shares the name (e.g. a urologist vs an aerospace engineer).
 */
export function areaEvidence(author: OpenAlexAuthor, work: Area[]): Evidence | null {
  const w = work[0];
  if (!w?.field || !author.areas.length) return null;
  const byField = new Map<string, number>();
  let total = 0;
  for (const a of author.areas) { const c = a.count ?? 1; total += c; byField.set(a.field, (byField.get(a.field) ?? 0) + c); }
  const top = [...author.areas].sort((x, y) => (y.count ?? 1) - (x.count ?? 1))[0];
  const share = (byField.get(w.field) ?? 0) / (total || 1);
  const sameDomain = author.areas.some((a) => a.domain === w.domain);
  const topText = `${top.field}${top.subfield ? ` (${top.subfield})` : ''}`;
  if (share === 0 && !sameDomain) return { sign: '-', weight: 2, url: author.url, text: `The OpenAlex profile for this name publishes in ${topText}, not ${w.field} – probably a different person with the same name` };
  if (share === 0) return { sign: '-', weight: 1.5, url: author.url, text: `The OpenAlex profile publishes in ${topText}, never in ${w.field} – may be a different person` };
  if (share < 0.2) return { sign: '-', weight: 1, url: author.url, text: `The OpenAlex profile mixes research areas (mostly ${topText}; ${Math.round(share * 100)}% ${w.field}) – it may merge several people` };
  return { sign: '+', weight: 0.5, url: author.url, text: `The OpenAlex profile works in ${w.field} (${Math.round(share * 100)}% of its topics)` };
}

/**
 * Propose expansions of initials-only names (and fixes for swapped given/family order).
 * Sources: the publisher record (Crossref), OpenAlex (name as printed, then profile name),
 * ORCID, and names already in your library. Each proposal carries evidence for and
 * against; contradicting evidence (wrong research field, a different first name used
 * with the same coauthors in your library, disagreeing sources) forces low confidence.
 */
export async function proposeNameChanges(e: Entry, mapped: Mapped | null, fx: NameFetchers, libIndex?: NameIndex): Promise<NameChange[]> {
  const changes: NameChange[] = [];
  const doi = normalizeDoi(e.fields.doi || '');
  let oaWork: OpenAlexWork | null | undefined; // fetched once, lazily
  const getOa = async () => (oaWork === undefined ? (oaWork = doi ? await fx.openalex(doi).catch(() => null) : null) : oaWork);

  for (const role of ['authors', 'editors'] as const) {
    const bib = e[role];
    if (!bib.length || e.rawNames?.[role]) continue;
    const pub = mapped ? (role === 'authors' ? mapped.authors : mapped.editors) : [];
    const pubSource: SourceName = mapped?.source === 'Crossref' ? 'Crossref' : 'DOI registry';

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

    interface Found { sources: NameSource[]; orcid?: string; orcidFromOa?: boolean; oaAuthorId?: string; evidence: Evidence[] }
    const found = new Map<number, Found>();
    const get = (i: number): Found => found.get(i) ?? found.set(i, { sources: [], evidence: [] }).get(i)!;

    // 2) publisher record
    for (const { p, i } of pending) {
      const m = matchIndex(p, i, pub);
      if (!m) continue;
      const s = pub[m.j];
      const f = get(i);
      if (s.orcid) f.orcid = s.orcid;
      if (initialsConsistent(p.given, s.given)) {
        f.sources.push({ source: pubSource, url: mapped!.url, given: s.given, family: s.family });
        f.evidence.push({ sign: '+', weight: 2, text: 'The publisher record of this paper gives the full name', url: mapped!.url });
      }
    }

    // 3) OpenAlex: name as printed on the paper (strong) or the profile's name (weak); ORCID iDs; author ids
    if (role === 'authors' && pending.some(({ i }) => !found.get(i)?.sources.length || !found.get(i)?.orcid)) {
      const oa = await getOa();
      if (oa) {
        for (const { p, i } of pending) {
          let bestJ = -1;
          oa.authorships.forEach((a, j) => {
            const names = [a.raw_author_name, a.author?.display_name].filter(Boolean) as string[];
            if (names.some((n) => splitDisplayName(n, p.family)) && (bestJ < 0 || Math.abs(j - i) < Math.abs(bestJ - i))) bestJ = j;
          });
          if (bestJ < 0) continue;
          const a = oa.authorships[bestJ];
          const f = get(i);
          f.oaAuthorId = a.author?.id;
          const oid = a.author?.orcid?.match(/\d{4}-\d{4}-\d{4}-\d{3}[\dX]/)?.[0];
          if (oid && !f.orcid) { f.orcid = oid; f.orcidFromOa = true; }
          if (f.sources.some((x) => x.source === pubSource)) continue; // publisher already settled it
          const printed = a.raw_author_name ? splitDisplayName(a.raw_author_name, p.family) : null;
          if (printed && initialsConsistent(p.given, printed.given)) {
            f.sources.push({ source: 'OpenAlex (as printed)', url: oa.url, ...printed });
            f.evidence.push({ sign: '+', weight: 1, text: 'The name as printed on the paper (OpenAlex) is the full name', url: oa.url });
            continue;
          }
          const prof = a.author?.display_name ? splitDisplayName(a.author.display_name, p.family) : null;
          if (prof && initialsConsistent(p.given, prof.given)) {
            f.sources.push({ source: 'OpenAlex', url: a.author?.id || oa.url, ...prof });
            f.evidence.push({ sign: '+', weight: 0.5, text: 'OpenAlex links this paper to an author profile with this name (profiles can merge different people)', url: a.author?.id });
          }
        }
      }
    }

    // 4) ORCID: the researcher's own record (name, and whether it lists this paper)
    for (const { p, i } of pending) {
      const f = found.get(i);
      if (!f?.orcid) continue;
      const r = await fx.orcid(f.orcid).catch(() => null);
      if (r) {
        const rel = familyRelation(p.family, r.family);
        if (rel !== 'none' && initialsConsistent(p.given, r.given)) {
          f.sources.push({ source: 'ORCID', url: r.url, given: r.given, family: r.family });
          f.evidence.push({ sign: '+', weight: 1, text: 'ORCID record name matches', url: r.url });
        } else if (rel === 'none' || !initialsConsistent(p.given, r.given)) {
          f.evidence.push({ sign: '-', weight: 1.5, text: `The linked ORCID record belongs to “${r.given} ${r.family}”, whose name doesn't fit`, url: r.url });
        }
      }
      if (fx.orcidWorks && doi) {
        const works = await fx.orcidWorks(f.orcid).catch(() => null);
        if (works?.has(doi.toLowerCase())) f.evidence.push({ sign: '+', weight: 2, text: 'The ORCID record lists this paper', url: `https://orcid.org/${f.orcid}` });
        else if (works && works.size) f.evidence.push({ sign: '-', weight: 0.5, text: 'The ORCID record does not list this paper (records are often incomplete)', url: `https://orcid.org/${f.orcid}` });
      }
    }

    // 5) research-area check of the OpenAlex profile, when the name relies on OpenAlex
    for (const { i } of pending) {
      const f = found.get(i);
      if (!f?.oaAuthorId || !fx.openalexAuthor) continue;
      const reliesOnOa = f.sources.some((x) => x.source.startsWith('OpenAlex')) || (f.orcidFromOa && f.sources.some((x) => x.source === 'ORCID'));
      if (!reliesOnOa || f.sources.some((x) => x.source === pubSource)) continue;
      const oa = await getOa();
      const prof = await fx.openalexAuthor(f.oaAuthorId).catch(() => null);
      const ev = prof && oa ? areaEvidence(prof, oa.areas) : null;
      if (ev) f.evidence.push(ev);
    }

    // 6) your library: the same person with a full name elsewhere (ideally with shared coauthors)
    if (libIndex) {
      const myCo = new Set(bib.filter((x) => !x.literal).map((x) => famKey(x.family)));
      for (const { p, i } of pending) {
        const ini = initialsOf(p.given)[0];
        if (!ini) continue;
        const occ = (libIndex.get(`${famKey(p.family)}|${normalizeForMatch(ini)}`) ?? [])
          .filter((o) => o.entryId !== e.id && initialsConsistent(p.given, o.given));
        if (!occ.length) continue;
        myCo.delete(famKey(p.family));
        const shares = (o: typeof occ[number]) => [...o.coauthors].some((c) => myCo.has(c));
        const f = get(i);
        const candidate = f.sources[0];
        if (candidate) {
          const same = occ.filter((o) => firstToken(o.given) === firstToken(candidate.given));
          const other = occ.filter((o) => firstToken(o.given) !== firstToken(candidate.given));
          if (same.length) {
            const co = same.some(shares);
            f.evidence.push({ sign: '+', weight: co ? 1.5 : 0.5, text: `Your library has “${same[0].given} ${same[0].family}” in ${same.length} other entr${same.length === 1 ? 'y' : 'ies'}${co ? ', with shared coauthors' : ''}` });
          } else if (other.length) {
            const co = other.some(shares);
            f.evidence.push({ sign: '-', weight: co ? 2 : 1, text: `Your library has “${other[0].given} ${other[0].family}” instead (${other.length} entr${other.length === 1 ? 'y' : 'ies'}${co ? ', with shared coauthors' : ''})` });
          }
        } else {
          // no outside source: propose the library's name only if it is unambiguous and shares coauthors
          const names = new Set(occ.map((o) => firstToken(o.given)));
          const withCo = occ.filter(shares);
          if (names.size === 1 && withCo.length) {
            f.sources.push({ source: 'your library', url: '', given: withCo[0].given, family: withCo[0].family });
            f.evidence.push({ sign: '+', weight: 1, text: `Your library has “${withCo[0].given} ${withCo[0].family}” in ${occ.length} other entr${occ.length === 1 ? 'y' : 'ies'} with shared coauthors` });
          }
        }
      }
    }

    // 7) decide
    for (const { p, i } of pending) {
      const f = found.get(i);
      if (!f?.sources.length) continue;
      const order: SourceName[] = ['ORCID', 'Crossref', 'DOI registry', 'OpenAlex (as printed)', 'OpenAlex', 'your library'];
      const primary = [...f.sources].sort((a, b) => order.indexOf(a.source) - order.indexOf(b.source))[0];
      const notes: string[] = [];
      const disagree = f.sources.filter((s) => firstToken(s.given) !== firstToken(primary.given));
      if (disagree.length) notes.push(`Sources disagree: ${f.sources.map((s) => `${s.source} says "${s.given} ${s.family}"`).join('; ')}`);
      const famRel = familyRelation(p.family, primary.family);
      const proposed: Person = { ...p, given: primary.given };
      if (famRel === 'extends') { proposed.family = primary.family; notes.push(`Surname extended from "${p.family}" to "${primary.family}"`); }
      if (f.orcid && f.sources.some((x) => x.source === 'ORCID')) proposed.orcid = f.orcid;
      if (!f.sources.some((s) => s.source === 'Crossref' || s.source === 'DOI registry')) {
        notes.push('The publisher record only gives initials; the full name comes from other sources – please double-check');
      }
      const pos = f.evidence.filter((x) => x.sign === '+').reduce((a, x) => a + x.weight, 0);
      const neg = f.evidence.filter((x) => x.sign === '-' && x.weight >= 1).reduce((a, x) => a + x.weight, 0);
      let confidence: NameChange['confidence'] = neg >= 1 || disagree.length ? 'low' : pos >= 2 ? 'high' : pos >= 1 ? 'medium' : 'low';
      const orcidListsPaper = f.evidence.some((x) => x.sign === '+' && x.text.startsWith('The ORCID record lists'));
      if (famRel === 'extends' && confidence === 'high' && !orcidListsPaper) confidence = 'medium';
      changes.push({ role, index: i, kind: 'expand', current: p, proposed, sources: f.sources, confidence, notes, evidence: f.evidence });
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

/**
 * Score a hit without using the title (for entries whose title is broken).
 * Requires the first author; then counts year, venue, volume, first page and second author.
 */
export function scoreHitNoTitle(e: Entry, w: CrossrefWork): { hit: SearchHit; confidence: 'high' | 'medium' | null; matched: string[] } {
  const authors = (w.author ?? []).map(crossrefPerson);
  const mine = realAuthors(e);
  const matched: string[] = [];
  const has = (p?: Person) => !!p && authors.some((a) => familyRelation(p.family, a.family) !== 'none');
  const firstOk = has(mine[0]);
  if (firstOk) matched.push('first author');
  if (mine.length > 1 && has(mine[1])) matched.push('second author');
  const wy = String(w.issued?.['date-parts']?.[0]?.[0] ?? '');
  const ey = yearOf(e);
  if (ey && wy && Math.abs(+ey - +wy) <= 1) matched.push('year');
  const venue = e.fields.journal || e.fields.booktitle || '';
  const wc = w['container-title']?.[0] ?? '';
  if (venue && wc && titleSimilarity(venue, wc) >= 0.8) matched.push('journal');
  if (e.fields.volume && w.volume && normalizeForMatch(e.fields.volume) === normalizeForMatch(w.volume)) matched.push('volume');
  const fp = (s?: string) => normalizeForMatch(s ?? '').split(' ')[0];
  if (e.fields.pages && w.page && fp(e.fields.pages) && fp(e.fields.pages) === fp(w.page)) matched.push('first page');
  const extra = matched.length - (firstOk ? 1 : 0);
  const confidence = !firstOk ? null : extra >= 3 ? 'high' : extra >= 2 ? 'medium' : null;
  const hit: SearchHit = {
    doi: w.DOI, title: w.title?.[0] ?? '', year: wy, container: wc, similarity: 0, crossrefScore: w.score,
    authors: authors.slice(0, 4).map((a) => personDisplay(a)).join(', ') + (authors.length > 4 ? ' et al.' : ''),
  };
  return { hit, confidence, matched };
}

/** Title problems that make the title useless for searching. */
const UNSEARCHABLE: TitleProblem[] = ['journal-name', 'file-name', 'placeholder', 'too-short', 'citation-fragment'];

/** Authors usable for matching (junk and title-word "authors" removed). */
function realAuthors(e: Entry): Person[] {
  const bad = new Set(junkAuthorIndexes(e));
  return e.authors.filter((p, i) => !p.literal && !bad.has(i));
}

export async function searchDoiFor(e: Entry, signal?: AbortSignal, venues: Set<string> = new Set()): Promise<ReviewItem | null> {
  const title = e.fields.title || '';
  const problems = titleProblems(e, venues);
  const titleUsable = title.length >= 10 && !problems.some((p) => UNSEARCHABLE.includes(p));
  if (titleUsable) {
    const fa = realAuthors(e)[0];
    const q = [title, fa?.family ?? '', yearOf(e)].filter(Boolean).join(' ');
    const items = await crossrefSearch(normalizeForMatch(q), 3, signal);
    let best: { hit: SearchHit; confidence: 'high' | 'medium' } | null = null;
    for (const w of items) {
      const s = scoreHit(e, w);
      if (s.confidence && (!best || s.hit.similarity > best.hit.similarity)) best = { hit: s.hit, confidence: s.confidence };
    }
    if (best) {
      return review('doi-suggestion', [e.id], `Possible DOI ${best.hit.doi} (${Math.round(best.hit.similarity * 100)}% title match)`,
        { ...best.hit }, best.confidence);
    }
    if (!problems.length) return null;
  }
  // title-free search: authors + venue + year, judged on everything except the title
  const mine = realAuthors(e);
  const year = yearOf(e);
  const venue = latexToUnicode(e.fields.journal || e.fields.booktitle || '');
  if (!mine.length || (!year && !venue)) return null;
  const items = await crossrefSearchFields({
    author: mine.slice(0, 2).map((p) => latexToUnicode(p.family)).join(' '),
    container: venue || undefined,
    bibliographic: [e.fields.volume, e.fields.pages?.split(/[-–]/)[0]].filter(Boolean).join(' ') || undefined,
    year: year || undefined,
  }, 5, signal);
  let best: ReturnType<typeof scoreHitNoTitle> | null = null;
  for (const w of items) {
    const s = scoreHitNoTitle(e, w);
    if (s.confidence && (!best || s.matched.length > best.matched.length)) best = s;
  }
  if (!best || !best.confidence) return null;
  return review('doi-suggestion', [e.id],
    `Possible DOI ${best.hit.doi} – found without the title (matched ${best.matched.join(', ')}); its title is “${best.hit.title.slice(0, 70)}”`,
    { ...best.hit, matched: best.matched, titleFree: true }, best.confidence);
}

// ---------------- runner ----------------

export type JobKind = 'refresh' | 'search';
export interface Progress { job: JobKind; done: number; total: number; errors: number; lastError?: string; running: boolean; added: number }

export const defaultFetchers: NameFetchers = {
  orcid: (id) => orcidName(id),
  openalex: (doi) => openAlexAuthorships(doi),
  openalexAuthor: (id) => openAlexAuthor(id),
  orcidWorks: (id) => orcidWorkDois(id),
};

// names already in the library, rebuilt when the library changes size or after edits (cheap: one pass)
let nameCache: { lib: Library; key: string; idx: NameIndex } | null = null;
export function nameIndexFor(lib: Library): NameIndex {
  const key = `${lib.entries.length}|${lib.meta.modified}`;
  if (!nameCache || nameCache.lib !== lib || nameCache.key !== key) nameCache = { lib, key, idx: buildNameIndex(lib.entries) };
  return nameCache.idx;
}

// journal names known in the library, recomputed only when the library size changes
let venueCache: { lib: Library; n: number; set: Set<string> } | null = null;
function venuesFor(lib: Library): Set<string> {
  if (!venueCache || venueCache.lib !== lib || venueCache.n !== lib.entries.length) venueCache = { lib, n: lib.entries.length, set: venueSet(lib.entries) };
  return venueCache.set;
}

/** Entries that a job would process (not yet done, or all if force). */
export function jobTargets(lib: Library, job: JobKind, force = false): Entry[] {
  return lib.entries.filter((e) => {
    if (!force && lib.jobs[e.id]?.[job]) return false;
    const doi = normalizeDoi(e.fields.doi || '');
    if (job === 'refresh') return !!doi && !looksTruncated(doi);
    return !doi && (!!e.fields.title || (e.authors.length > 0 && !!usableYear(e)));
  });
}

/** Process one entry for a job. Mutates the entry and returns new review items. */
export async function processEntry(lib: Library, e: Entry, job: JobKind, fx: NameFetchers = defaultFetchers, signal?: AbortSignal): Promise<ReviewItem[]> {
  const out: ReviewItem[] = [];
  if (job === 'search') {
    const it = await searchDoiFor(e, signal, venuesFor(lib));
    if (it) out.push(it);
  } else {
    const doi = normalizeDoi(e.fields.doi || '')!;
    const res = await resolveDoi(doi, signal);
    if (!res) {
      out.push(review('doi-broken', [e.id], `DOI ${doi} was not found at Crossref or doi.org`, { value: doi, notFound: true }, 'high'));
    } else {
      const { items } = applyRefresh(e, res.mapped, venuesFor(lib));
      out.push(...items);
      attachOrcids(e, res.mapped);
      const changes = await proposeNameChanges(e, res.mapped, fx, nameIndexFor(lib));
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
