// Formatted bibliographies via citation-js + citeproc-js (CPAL-1.0, loaded lazily as a separate chunk).
import type { Entry } from './model';
import { latexToUnicode } from './latex';
import { normalizeDoi } from './doi';
import { usableYear } from './years';

const CSL_TYPE: Record<string, string> = {
  article: 'article-journal', inproceedings: 'paper-conference', conference: 'paper-conference',
  incollection: 'chapter', inbook: 'chapter', book: 'book', techreport: 'report', phdthesis: 'thesis',
  mastersthesis: 'thesis', manual: 'report', misc: 'document', patent: 'patent', unpublished: 'manuscript', online: 'webpage',
};

export function entryToCsl(e: Entry): Record<string, unknown> {
  const f = (k: string) => (e.fields[k] ? latexToUnicode(e.fields[k]) : undefined);
  const names = (ps: Entry['authors']) => ps.filter((p) => p.family !== 'others').map((p) => (p.literal
    ? { literal: latexToUnicode(p.family) }
    : { family: latexToUnicode(p.family), given: latexToUnicode(p.given), ...(p.particle ? { 'non-dropping-particle': latexToUnicode(p.particle) } : {}), ...(p.suffix ? { suffix: p.suffix } : {}) }));
  const year = usableYear(e) || undefined;
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const month = months.indexOf((e.fields.month || '').slice(0, 3).toLowerCase()) + 1;
  const csl: Record<string, unknown> = {
    id: e.key, type: CSL_TYPE[e.type] ?? 'document',
    title: f('title'),
    'container-title': f('journal') ?? f('booktitle') ?? f('series'),
    author: names(e.authors), editor: names(e.editors),
    volume: f('volume'), issue: f('number'), page: f('pages')?.replace(/–/g, '-'),
    publisher: f('publisher') ?? f('institution') ?? f('school') ?? f('organization'),
    'publisher-place': f('address'), DOI: normalizeDoi(e.fields.doi || '') ?? undefined,
    URL: e.fields.url, ISBN: f('isbn'), ISSN: f('issn'), number: e.type === 'techreport' ? f('number') : undefined,
    genre: e.type === 'phdthesis' ? 'PhD thesis' : e.type === 'mastersthesis' ? "Master's thesis" : undefined,
  };
  if (year) csl.issued = { 'date-parts': [month ? [+year, month] : [+year]] };
  for (const k of Object.keys(csl)) if (csl[k] === undefined || (Array.isArray(csl[k]) && !(csl[k] as unknown[]).length)) delete csl[k];
  return csl;
}

export interface StyleInfo { id: string; label: string }
// built into @citation-js/plugin-csl: apa, vancouver, harvard1. Others are fetched from the CSL repository.
export const STYLES: StyleInfo[] = [
  { id: 'apa', label: 'APA 7th' },
  { id: 'vancouver', label: 'Vancouver' },
  { id: 'harvard1', label: 'Harvard' },
  { id: 'ieee', label: 'IEEE' },
  { id: 'american-institute-of-aeronautics-and-astronautics', label: 'AIAA' },
  { id: 'chicago-author-date', label: 'Chicago (author-date)' },
  { id: 'elsevier-harvard', label: 'Elsevier Harvard' },
  { id: 'american-physics-society', label: 'APS (Physical Review)' },
  { id: 'american-institute-of-physics', label: 'AIP' },
];

type CiteMod = typeof import('@citation-js/core');
let core: Promise<CiteMod> | null = null;
const loaded = new Set(['apa', 'vancouver', 'harvard1']);

async function load(): Promise<CiteMod> {
  if (!core) core = (async () => {
    const m = await import('@citation-js/core');
    await import('@citation-js/plugin-csl');
    return m;
  })();
  return core;
}

const CSL_REPO = 'https://raw.githubusercontent.com/citation-style-language/styles/master/';

async function ensureStyle(m: CiteMod, id: string) {
  if (loaded.has(id)) return;
  let res = await fetch(CSL_REPO + id + '.csl');
  if (!res.ok) res = await fetch(CSL_REPO + 'dependent/' + id + '.csl');
  if (!res.ok) throw new Error(`Style "${id}" could not be downloaded (${res.status})`);
  let xml = await res.text();
  const parent = /<link[^>]+rel="independent-parent"[^>]+href="[^"]*\/styles\/([^"/]+)"/.exec(xml)?.[1]
    ?? /<link[^>]+href="[^"]*\/styles\/([^"/]+)"[^>]+rel="independent-parent"/.exec(xml)?.[1];
  if (parent) {
    const p = await fetch(CSL_REPO + parent + '.csl');
    if (!p.ok) throw new Error(`Parent style "${parent}" could not be downloaded`);
    xml = await p.text();
  }
  const cfg = m.plugins.config.get('@csl') as { styles: { add: (n: string, x: string) => void } };
  cfg.styles.add(id, xml);
  loaded.add(id);
}

export async function formatBibliography(entries: Entry[], style: string, format: 'html' | 'text'): Promise<string> {
  const m = await load();
  await ensureStyle(m, style);
  const cite = new m.Cite(entries.map(entryToCsl));
  return cite.format('bibliography', { format, template: style, lang: 'en-US' }) as string;
}

export async function formatCitation(entries: Entry[], style: string): Promise<string> {
  const m = await load();
  await ensureStyle(m, style);
  const cite = new m.Cite(entries.map(entryToCsl));
  return cite.format('citation', { format: 'text', template: style, lang: 'en-US' }) as string;
}

/** Put rich HTML + plain text on the clipboard. The HTML is never inserted into the page. */
export async function copyRich(html: string, text: string) {
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    await navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([text], { type: 'text/plain' }),
    })]);
  } else {
    await navigator.clipboard.writeText(text);
  }
}
