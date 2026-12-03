// Citation keys following JabRef's [auth:lower][year][veryshorttitle:lower] pattern,
// which is what the imported library already uses.
import { latexToUnicode } from './latex';
import type { Entry } from './model';

// JabRef skips function words when picking the "very short title"
const SKIP_FIRST = new Set(('a an the above about across against along among around at before behind below beneath beside '
  + 'between beyond by down during except for from in inside into like near of off on onto since to toward through under '
  + 'until up upon with within without and but nor or so yet').split(' '));

function fold(s: string): string {
  return latexToUnicode(s).replace(/[äöüÄÖÜ]/g, (c) => ({ ä: 'ae', ö: 'oe', ü: 'ue', Ä: 'Ae', Ö: 'Oe', Ü: 'Ue' } as Record<string, string>)[c])
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[ßæœøł]/g, (c) => ({ ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l' } as Record<string, string>)[c]);
}

export function keyAuthPart(e: Pick<Entry, 'authors' | 'editors'>): string {
  const p = e.authors[0] ?? e.editors[0];
  if (!p) return 'anon';
  // first word of "particle family", cut at the first hyphen (Bello-Millán -> bello, de Kat -> de)
  const full = fold(((p.particle ? p.particle + ' ' : '') + p.family).trim());
  const first = full.split(/\s+/)[0].split('-')[0];
  return first.toLowerCase().replace(/[^a-z0-9]/g, '') || 'anon';
}

export function keyTitlePart(title: string): string {
  const ws = fold(title).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  return ws.find((x) => !SKIP_FIRST.has(x)) ?? ws[0] ?? '';
}

export function baseKey(e: Pick<Entry, 'authors' | 'editors' | 'fields'>): string {
  const year = (e.fields.year || e.fields.date || '').match(/\d{4}/)?.[0] ?? '';
  return keyAuthPart(e) + year + keyTitlePart(e.fields.title || '');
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
