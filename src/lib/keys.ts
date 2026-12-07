// Citation keys: first author's surname + year + first significant title word, all lowercase
// (JabRef's [auth:lower][year][veryshorttitle:lower], which the imported library mostly uses).
import { latexToUnicode } from './latex';
import type { Entry } from './model';
import { usableYear } from './years';

// JabRef skips function words when picking the "very short title"
const SKIP_FIRST = new Set(('a an the above about across against along among around at before behind below beneath beside '
  + 'between beyond by down during except for from in inside into like near of off on onto since to toward through under '
  + 'until up upon with within without and but nor or so yet').split(' '));

/** ASCII-fold for keys. Umlauts become plain vowels (Björck -> bjorck); `umlautE` gives the German ae/oe/ue form. */
function fold(s: string, umlautE = false): string {
  const u = latexToUnicode(s);
  return (umlautE ? u.replace(/[äöüÄÖÜ]/g, (c) => ({ ä: 'ae', ö: 'oe', ü: 'ue', Ä: 'Ae', Ö: 'Oe', Ü: 'Ue' } as Record<string, string>)[c]) : u)
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[ßæœøł]/g, (c) => ({ ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l' } as Record<string, string>)[c]);
}

// some tools only skip articles ("Toward accurate…" -> toward)
const ARTICLES = new Set(['a', 'an', 'the']);

// lowercase particles that precede the surname proper ("van Oudheusden" -> oudheusden)
const PARTICLES = new Set(['van', 'von', 'de', 'del', 'della', 'der', 'den', 'des', 'di', 'da', 'dos', 'das', 'du', 'la', 'le', 'ter', 'ten', 'zu', 'y']);

/**
 * Surname part of a key: the first author's surname without particles, first word only,
 * cut at a hyphen (Bello-Millán -> bello, Bernal Orozco -> bernal, van Oudheusden -> oudheusden).
 */
export function keyAuthPart(e: Pick<Entry, 'authors' | 'editors'>, umlautE = false, hyphen: 'first' | 'full' | 'joined' = 'first'): string {
  const p = e.authors[0] ?? e.editors[0];
  if (!p) return 'anon';
  const words = fold(p.family, umlautE).trim().split(/\s+/).filter(Boolean);
  // only lowercase particles are dropped: "de Kat" -> kat, but "Le Clainche" -> le
  while (words.length > 1 && PARTICLES.has(words[0]) ) words.shift();
  const w = words[0] ?? '';
  const part = hyphen === 'first' ? w.split('-')[0] : hyphen === 'joined' ? w.replace(/-/g, '') : w;
  return part.toLowerCase().replace(/[^a-z0-9-]/g, '') || 'anon';
}

/** Does a key follow the pattern for this base (allowing the a, b, c… uniqueness suffix)? */
export function keyFollowsPattern(key: string, base: string): boolean {
  return key === base || (key.startsWith(base) && /^[a-z]{1,2}$/.test(key.slice(base.length)));
}

/**
 * First significant title word. Hyphenated words count as one word ("In-flight" is not skipped as "in");
 * by default only the part before the hyphen is used (In-flight -> in, gas-heating -> gas).
 * hyphen: 'first' (default) | 'full' (gas-heating) | 'joined' (gasheating).
 */
export function keyTitlePart(title: string, hyphen: 'first' | 'full' | 'joined' = 'first', umlautE = false, skip: Set<string> = SKIP_FIRST): string {
  // dashes of any kind and slashes join words like a hyphen (Eckert–Weise, Drag/thrust)
  const ws = fold(title.replace(/\\?-{2,3}/g, '-'), umlautE).toLowerCase()
    .replace(/[‐‑‒–—/]/g, '-')            // any dash or slash joins words like a hyphen
    .replace(/['’]/g, '')                 // don't -> dont
    .replace(/[^a-z0-9\s-]/g, ' ')        // other punctuation separates words ("Aeroacoustics.[analysis")
    .split(/\s+/)
    .map((w) => w.replace(/-+/g, '-').replace(/^-+|-+$/g, '')).filter((w) => /[a-z0-9]/.test(w));
  const w = ws.find((x) => !skip.has(x)) ?? ws[0] ?? '';
  return hyphen === 'full' ? w : hyphen === 'joined' ? w.replace(/-/g, '') : w.split('-')[0];
}

export function baseKey(e: Pick<Entry, 'authors' | 'editors' | 'fields'>): string {
  const year = usableYear(e);
  return keyAuthPart(e) + year + keyTitlePart(e.fields.title || '');
}

/** Equivalent spellings of the base key that are also accepted (umlaut as ae/oe/ue, full hyphenated word). */
export function acceptableBases(e: Pick<Entry, 'authors' | 'editors' | 'fields'>): string[] {
  const year = usableYear(e);
  const out = new Set<string>();
  const HY = ['first', 'full', 'joined'] as const;
  for (const ue of [false, true]) for (const ah of HY) for (const h of HY) for (const skip of [SKIP_FIRST, ARTICLES]) {
    const a = keyAuthPart(e, ue, ah);
    const w = keyTitlePart(e.fields.title || '', h, ue, skip);
    out.add(a + year + w);
    out.add(a + year + w.replace(/[0-9]/g, '')); // older tools dropped digits (H2 -> h)
  }
  return [...out];
}

/** Generate a key not in `taken` (adds a, b, c... like JabRef). */
export function uniqueKey(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let k = 0; k < 26 * 27; k++) {
    const suffix = k < 26 ? String.fromCharCode(97 + k) : String.fromCharCode(97 + Math.floor(k / 26) - 1) + String.fromCharCode(97 + (k % 26));
    if (!taken.has(base + suffix)) return base + suffix;
  }
  return base + '-' + Math.random().toString(36).slice(2, 6);
}
