// DOI normalisation and validation.

export const DOI_RE = /^10\.\d{4,9}\/\S+$/;

/**
 * Extract a clean DOI from messy input:
 *  "https://doi.org/10.1/x", "doi:10.1/x", ".org/10.1/x" (broken find/replace), "{10.1/x}".
 * Returns null when nothing DOI-like is present.
 */
export function normalizeDoi(input: string): string | null {
  if (!input) return null;
  let s = input.trim().replace(/^\{+|\}+$/g, '').trim();
  s = s.replace(/\\_/g, '_').replace(/\\%/g, '%');
  try { if (/%2F/i.test(s)) s = decodeURIComponent(s); } catch { /* keep as-is: malformed escape */ }
  const m = /10\.\d{4,9}\/[^\s"<>{}]+/.exec(s);
  if (!m) return null;
  return m[0].replace(/[.,;]+$/, '');
}

/** DOIs that end mid-token look truncated (e.g. "10.1146/annurev-fluid-010518-"). */
export function looksTruncated(doi: string): boolean {
  return /[-/._(]$/.test(doi);
}

export function doiUrl(doi: string): string {
  return 'https://doi.org/' + doi.split('/').map((p, i) => (i === 0 ? p : encodeURIComponent(p).replace(/%2F/gi, '/'))).join('/');
}

/** Find a DOI inside free text (pasted citation, URL, etc.). */
export function findDoiInText(text: string): string | null {
  return normalizeDoi(text);
}
