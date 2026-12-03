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

/** Research area of a work or author (OpenAlex topic hierarchy: domain > field > subfield). */
export interface Area { domain: string; field: string; subfield: string; count?: number }

interface OATopic { display_name?: string; count?: number; subfield?: { display_name?: string }; field?: { display_name?: string }; domain?: { display_name?: string } }
const area = (t: OATopic): Area => ({ domain: t.domain?.display_name ?? '', field: t.field?.display_name ?? '', subfield: t.subfield?.display_name ?? '', count: t.count });

const withKey = (url: string) => (openAlexKey ? `${url}${url.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(openAlexKey)}` : url);

export interface OpenAlexWork { authorships: OpenAlexAuthorship[]; url: string; areas: Area[] }

export async function openAlexAuthorships(doi: string, signal?: AbortSignal): Promise<OpenAlexWork | null> {
  const api = `https://api.openalex.org/works/doi:${encodeURIComponent(doi)}`;
  const r = await getJson<{ id?: string; authorships?: OpenAlexAuthorship[]; primary_topic?: OATopic | null; topics?: OATopic[] }>(openalexLimiter, withKey(api), { signal });
  if (!r) return null;
  const topics = [r.primary_topic, ...(r.topics ?? [])].filter((t): t is OATopic => !!t?.field?.display_name);
  return { authorships: r.authorships ?? [], url: r.id ?? api, areas: topics.map(area) };
}

export interface OpenAlexAuthor { id: string; url: string; displayName: string; worksCount: number; areas: Area[] }

/** An OpenAlex author profile with the research areas of its works (to spot a different person with the same name). */
export async function openAlexAuthor(id: string, signal?: AbortSignal): Promise<OpenAlexAuthor | null> {
  const short = id.replace(/^https?:\/\/openalex\.org\//, '');
  if (!/^A\d+$/.test(short)) return null;
  const r = await getJson<{ id?: string; display_name?: string; works_count?: number; topics?: OATopic[] }>(
    openalexLimiter, withKey(`https://api.openalex.org/authors/${short}`), { signal });
  if (!r) return null;
  return { id: short, url: r.id ?? `https://openalex.org/${short}`, displayName: r.display_name ?? '', worksCount: r.works_count ?? 0, areas: (r.topics ?? []).map(area) };
}

/** DOIs listed in a public ORCID record (null when the record can't be read). */
export async function orcidWorkDois(orcid: string, signal?: AbortSignal): Promise<Set<string> | null> {
  type Ext = { 'external-id-type'?: string; 'external-id-value'?: string };
  const r = await getJson<{ group?: { 'external-ids'?: { 'external-id'?: Ext[] } }[] }>(
    orcidLimiter, `https://pub.orcid.org/v3.0/${orcid}/works`, { headers: { Accept: 'application/json' }, signal });
  if (!r) return null;
  const out = new Set<string>();
  for (const g of r.group ?? []) for (const x of g['external-ids']?.['external-id'] ?? []) {
    if (x['external-id-type']?.toLowerCase() === 'doi' && x['external-id-value']) {
      const d = /10\.\d{4,9}\/\S+/.exec(x['external-id-value'])?.[0];
      if (d) out.add(d.toLowerCase());
    }
  }
  return out;
}
