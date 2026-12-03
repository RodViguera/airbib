// LaTeX <-> Unicode helpers used for display and matching.
// Stored values keep whatever the source had (LaTeX from .bib, Unicode from Crossref);
// these helpers never mutate stored data.

const ACCENTS: Record<string, string> = {
  "'": '́', '`': '̀', '^': '̂', '"': '̈', '~': '̃',
  '=': '̄', '.': '̇', u: '̆', v: '̌', H: '̋',
  c: '̧', k: '̨', r: '̊', d: '̣', b: '̱',
};

const SYMBOLS: Record<string, string> = {
  ss: 'ß', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', o: 'ø', O: 'Ø', aa: 'å', AA: 'Å',
  l: 'ł', L: 'Ł', i: 'ı', j: 'ȷ', dh: 'ð', DH: 'Ð', th: 'þ', TH: 'Þ',
  textendash: '–', textemdash: '—', textquoteright: '’', textquoteleft: '‘',
  textdegree: '°', textregistered: '®', texttrademark: '™', copyright: '©',
  '&': '&', '%': '%', $: '$', '#': '#', _: '_', '{': '{', '}': '}',
};

const GREEK = 'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi rho sigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega'.split(' ');
const GREEK_U = 'αβγδεεζηθϑικλμνξπρστυφφχψωΓΔΘΛΞΠΣΥΦΨΩ';
GREEK.forEach((g, i) => { SYMBOLS[g] = GREEK_U[i]; });

/** Convert common LaTeX markup to plain Unicode text (best effort, for display/matching). */
export function latexToUnicode(s: string): string {
  if (!s) return '';
  let out = s;
  // accent commands: \'{e}, \'e, {\'e}, \"{\i}, \c{c}, \v c
  out = out.replace(/\\([`'^"~=.uvHckrdb])(?:\{\s*\\?([a-zA-Z])\s*\}|\s*\\?([a-zA-Z])(?![a-zA-Z])|([a-zA-Z]))/g,
    (m, acc: string, a?: string, b?: string, c?: string) => {
      const ch = a || b || c;
      if (!ch) return m;
      // letter-named accents (u,v,H,c,k,r,d,b) require a brace or space form to avoid eating words
      if (/[a-zA-Z]/.test(acc) && !a && !b) return m;
      const base = ch === 'i' ? 'i' : ch === 'j' ? 'j' : ch;
      return (base + ACCENTS[acc]).normalize('NFC');
    });
  // named symbols \ss, \o, {\o}, \textendash, \alpha
  out = out.replace(/\\([a-zA-Z]+)\b\s?(\{\})?/g, (m, name: string) => (name in SYMBOLS ? SYMBOLS[name] : m));
  out = out.replace(/\\([&%$#_{}])/g, '$1');
  // formatting commands: keep their argument
  out = out.replace(/\\(?:emph|textit|textbf|textsc|textrm|textsf|texttt|mathrm|mathit|mathbf|text|textup|textnormal|url)\s*\{([^{}]*)\}/g, '$1');
  out = out.replace(/---/g, '—').replace(/--/g, '–');
  out = out.replace(/``|''/g, '"');
  out = out.replace(/~/g, ' ');
  // math mode markers and remaining braces
  out = out.replace(/\$([^$]*)\$/g, '$1');
  out = out.replace(/[{}]/g, '');
  out = out.replace(/\\\\/g, ' ');
  return out.replace(/\s+/g, ' ').trim();
}

const HTML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…', deg: '°', micro: 'µ', times: '×',
  minus: '−', plusmn: '±', alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', mu: 'μ', pi: 'π',
};

/** Decode HTML entities (&ndash; &#8211; &#x2013;). Returns the input unchanged if none. */
export function decodeHtmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return HTML_ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Lowercase, strip diacritics/markup/punctuation; collapse whitespace. For fuzzy matching only. */
export function normalizeForMatch(s: string): string {
  return latexToUnicode(decodeHtmlEntities(s || ''))
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[ßæœøłð]/g, (c) => ({ ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', ð: 'd' } as Record<string, string>)[c])
    .toLowerCase()
    .replace(/<[^>]+>/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** ASCII-fold a string (used for citation keys). */
export function asciiFold(s: string): string {
  return normalizeForMatch(s).replace(/ /g, '');
}
