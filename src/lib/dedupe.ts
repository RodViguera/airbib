// Near-duplicate detection. Never merges anything: it only proposes pairs for review.
import { normalizeForMatch } from './latex';
import type { Entry } from './model';
import { normalizeDoi } from './doi';

export interface DupCandidate {
  a: string; b: string;            // entry ids
  score: number;                   // 0..1
  confidence: 'high' | 'medium' | 'low';
  reasons: string[];
}

function trigrams(s: string): Set<string> {
  const t = ` ${s} `;
  const out = new Set<string>();
  for (let k = 0; k < t.length - 2; k++) out.add(t.slice(k, k + 3));
  return out;
}

function dice(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) inter++;
  return (2 * inter) / (a.size + b.size);
}

const STOP = new Set('the and for with from into using study analysis effect effects flow flows on of in a an to by at its their'.split(' '));

function firstAuthorFamily(e: Entry): string {
  const p = e.authors[0] ?? e.editors[0];
  return p ? normalizeForMatch((p.particle ? p.particle + ' ' : '') + p.family).replace(/ /g, '') : '';
}

function yearOf(e: Entry): string { return (e.fields.year || e.fields.date || '').match(/\d{4}/)?.[0] ?? ''; }

export function pairKey(a: string, b: string): string { return a < b ? `${a}|${b}` : `${b}|${a}`; }

/**
 * Find candidate duplicate pairs.
 * @param skip pairs already decided by the user ("not duplicates" / "related versions")
 */
export function findDuplicates(entries: Entry[], skip: Set<string> = new Set()): DupCandidate[] {
  const info = entries.map((e) => {
    const nt = normalizeForMatch(e.fields.title || '');
    return {
      e, nt, tri: trigrams(nt),
      words: new Set(nt.split(' ').filter((w) => w.length >= 4 && !STOP.has(w))),
      doi: normalizeDoi(e.fields.doi || '') ?? '',
      fa: firstAuthorFamily(e), year: yearOf(e),
    };
  });

  // blocking: inverted index on title words, DOI, key
  const byWord = new Map<string, number[]>();
  info.forEach((x, i) => x.words.forEach((w) => { const l = byWord.get(w); if (l) l.push(i); else byWord.set(w, [i]); }));
  const candidates = new Map<string, number>(); // "i|j" -> shared word count
  for (const list of byWord.values()) {
    if (list.length > 300) continue; // too common to be informative
    for (let x = 0; x < list.length; x++) for (let y = x + 1; y < list.length; y++) {
      const k = `${list[x]}|${list[y]}`;
      candidates.set(k, (candidates.get(k) ?? 0) + 1);
    }
  }
  const forced = new Set<string>();
  const group = (f: (x: typeof info[number]) => string) => {
    const m = new Map<string, number[]>();
    info.forEach((x, i) => { const v = f(x); if (v) (m.get(v) ?? m.set(v, []).get(v)!).push(i); });
    for (const l of m.values()) for (let x = 0; x < l.length; x++) for (let y = x + 1; y < l.length; y++) forced.add(`${l[x]}|${l[y]}`);
  };
  group((x) => x.doi);
  group((x) => (x.nt.length >= 12 ? x.nt : '')); // identical normalized titles (covers short-word titles)

  const out: DupCandidate[] = [];
  const consider = new Set<string>([...forced]);
  for (const [k, shared] of candidates) if (shared >= 2) consider.add(k);

  for (const k of consider) {
    const [i, j] = k.split('|').map(Number);
    const A = info[i], B = info[j];
    if (skip.has(pairKey(A.e.id, B.e.id))) continue;
    const reasons: string[] = [];
    const sameDoi = !!A.doi && A.doi === B.doi;
    const doiConflict = !!A.doi && !!B.doi && A.doi !== B.doi;
    const ts = dice(A.tri, B.tri);
    const sameAuthor = !!A.fa && A.fa === B.fa;
    const sameYear = !!A.year && A.year === B.year;
    if (sameDoi) reasons.push('same DOI');
    if (ts >= 0.999) reasons.push('identical title'); else if (ts >= 0.7) reasons.push(`similar title (${Math.round(ts * 100)}%)`);
    if (sameAuthor) reasons.push('same first author');
    if (sameYear) reasons.push('same year'); else if (A.year && B.year) reasons.push(`years differ (${A.year} vs ${B.year})`);
    if (A.e.type !== B.e.type) reasons.push(`types differ (${A.e.type} vs ${B.e.type}) – possibly conference vs journal version`);
    if (doiConflict) reasons.push('different DOIs – possibly distinct versions');

    let confidence: DupCandidate['confidence'] | null = null;
    let score = ts;
    if (sameDoi) { confidence = 'high'; score = Math.max(score, 0.99); }
    else if (ts >= 0.95 && (sameAuthor || sameYear) && !doiConflict) confidence = 'high';
    else if (ts >= 0.95) confidence = 'medium';
    else if (ts >= 0.85 && (sameAuthor || sameYear)) confidence = 'medium';
    else if (ts >= 0.75 && sameAuthor && sameYear) confidence = 'low';
    if (!confidence) continue;
    out.push({ a: A.e.id, b: B.e.id, score, confidence, reasons });
  }
  const rank = { high: 0, medium: 1, low: 2 };
  return out.sort((x, y) => rank[x.confidence] - rank[y.confidence] || y.score - x.score);
}
