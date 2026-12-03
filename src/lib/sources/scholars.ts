// ORCID public API and OpenAlex lookups used for expanding initials.
import { getJson, Limiter } from './http';

const orcidLimiter = new Limiter(4, 2);
const openalexLimiter = new Limiter(5, 2);

let openAlexKey = '';
export function setOpenAlexKey(k: string) { openAlexKey = k.trim(); }

export interface OrcidName { given: string; family: string; url: string }

export async function orcidName(orcid: string, signal?: AbortSignal): Promise<OrcidName | null> {
  const r = await getJson<{ name?: { 'given-names'?: { value?: string } | null; 'family-name'?: { value?: string } | null } | null }>(
    orcidLimiter, `https://pub.orcid.org/v3.0/${orcid}/person`, { headers: { Accept: 'application/json' }, signal });
  const given = r?.name?.['given-names']?.value?.trim();
  const family = r?.name?.['family-name']?.value?.trim();
  if (!given || !family) return null; // record private or incomplete
  return { given, family, url: `https://orcid.org/${orcid}` };
}

export interface OpenAlexAuthorship {
  author_position?: string;
  raw_author_name?: string;
  author?: { id?: string; display_name?: string; orcid?: string | null };
}

export async function openAlexAuthorships(doi: string, signal?: AbortSignal): Promise<{ authorships: OpenAlexAuthorship[]; url: string } | null> {
  const key = openAlexKey ? `?api_key=${encodeURIComponent(openAlexKey)}` : '';
  const api = `https://api.openalex.org/works/doi:${encodeURIComponent(doi)}`;
  const r = await getJson<{ id?: string; authorships?: OpenAlexAuthorship[] }>(openalexLimiter, api + key, { signal });
  if (!r) return null;
  return { authorships: r.authorships ?? [], url: r.id ?? api };
}
