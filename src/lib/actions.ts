// Library operations triggered by the user: resolving review items, merging,
// adding entries by DOI, editing. All mutate the library in place.
import type { Entry, Library, ReviewItem } from './model';
import { now, uid, reviewSignature } from './model';
import type { Person } from './names';
import { personDisplay } from './names';
import { baseKey, uniqueKey } from './keys';
import { normalizeDoi } from './doi';
import { duplicateItems, duplicateKeyItems } from './cleanup';
import type { NameChange } from './enrich';
import { pairKey } from './dedupe';
import { runChecks } from './checks';

export function byId(lib: Library): Map<string, Entry> {
  return new Map(lib.entries.map((e) => [e.id, e]));
}

function touch(lib: Library, e?: Entry) {
  const t = now();
  if (e) e.modified = t;
  lib.meta.modified = t;
}

export function removeItem(lib: Library, itemId: string) {
  lib.review = lib.review.filter((r) => r.id !== itemId);
}

/** Reject a proposal and remember it so later checks don't propose it again. */
export function rejectItem(lib: Library, it: ReviewItem) {
  const sig = reviewSignature(it);
  if (it.entryIds.length === 1) {
    const e = byId(lib).get(it.entryIds[0]);
    if (e && !(e.dismissed ??= []).includes(sig)) e.dismissed.push(sig);
  }
  removeItem(lib, it.id);
  touch(lib);
}

/** Accept the proposal carried by a single-entry review item. Returns the entry (if any) for follow-up work. */
export function acceptItem(lib: Library, it: ReviewItem, override?: Record<string, unknown>): Entry | undefined {
  const e = byId(lib).get(it.entryIds[0]);
  const d = { ...(it.data as Record<string, unknown>), ...(override ?? {}) };
  if (!e) { removeItem(lib, it.id); return undefined; }
  switch (it.kind) {
    case 'field-conflict':
      if (d.field === 'author' && Array.isArray(d.proposedPersons)) {
        e.authors = d.proposedPersons as Person[];
        delete e.nameWarnings;
      } else e.fields[d.field as string] = d.proposed as string;
      (e.provenance ??= {})[d.field as string] = { source: d.source as string, url: d.url as string, at: now() };
      break;
    case 'title-check':
      if (typeof d.newValue === 'string' && d.newValue.trim()) e.fields.title = d.newValue.trim();
      break;
    case 'key-format': {
      // recompute at accept time: other renames (e.g. in a bulk accept) may have taken the key meanwhile
      const taken = new Set(lib.entries.filter((x) => x.id !== e.id).map((x) => x.key.toLowerCase()));
      const wanted = typeof d.newValue === 'string' && d.newValue.trim() ? d.newValue.trim() : uniqueKey(baseKey(e), taken);
      if (taken.has(wanted.toLowerCase())) throw new Error(`The key ${wanted} is already used`);
      renameKey(e, wanted);
      lib.review = lib.review.filter((r) => r.kind !== 'duplicate-key');
      lib.review.push(...duplicateKeyItems(lib.entries));
      break;
    }
    case 'author-check': {
      const drop = new Set(d.drop as number[]);
      e.authors = e.authors.filter((_, i) => !drop.has(i));
      if (e.nameWarnings) e.nameWarnings = e.nameWarnings.filter((w) => w.role !== 'author');
      // with no authors left, the next DOI check fills them from the publisher record
      if (!e.authors.length && lib.jobs[e.id]) delete lib.jobs[e.id].refresh;
      break;
    }
    case 'doi-suggestion':
      e.fields.doi = d.doi as string;
      (e.provenance ??= {}).doi = { source: 'Crossref search', url: `https://doi.org/${d.doi}`, at: now(), note: `${Math.round((d.similarity as number) * 100)}% title match` };
      if (lib.jobs[e.id]) delete lib.jobs[e.id].refresh; // so the metadata check runs for it
      break;
    case 'caps-names':
    case 'author-list': {
      const role = d.role as 'authors' | 'editors';
      e[role] = d.proposal as Person[];
      if (e.rawNames) { delete e.rawNames[role]; if (!Object.keys(e.rawNames).length) delete e.rawNames; }
      break;
    }
    case 'caps-title':
      e.fields.title = d.proposal as string;
      break;
    case 'name-expansion': {
      const changes = (d.changes as NameChange[]).filter((c, k) => !(d.skip as number[] | undefined)?.includes(k));
      for (const c of changes) {
        const prev = e[c.role][c.index];
        e[c.role][c.index] = c.proposed;
        if (c.kind === 'expand') {
          // keep a visible warning with the sources until the user marks the name as verified
          (e.nameWarnings ??= []).push({
            index: c.index, role: c.role === 'authors' ? 'author' : 'editor', previous: personDisplay(prev),
            sources: c.sources.map((s) => ({ source: s.source, url: s.url, at: now(), note: `${s.given} ${s.family}` })),
          });
        }
      }
      break;
    }
    case 'doi-broken':
      if (typeof d.newDoi === 'string') {
        const nd = normalizeDoi(d.newDoi);
        if (nd) { e.fields.doi = nd; if (lib.jobs[e.id]) delete lib.jobs[e.id].refresh; } else delete e.fields.doi;
      } else delete e.fields.doi;
      break;
    case 'field-check':
      if (typeof d.newValue === 'string') { if (d.newValue.trim()) e.fields[d.field as string] = d.newValue.trim(); else delete e.fields[d.field as string]; }
      if (d.field === 'doi' && lib.jobs[e.id]) delete lib.jobs[e.id].refresh;
      break;
    default:
      break;
  }
  removeItem(lib, it.id);
  touch(lib, e);
  runChecks(lib, [e.id]); // the change may fix (or reveal) other problems in this entry
  return e;
}

/** Resolve a duplicate-key item by applying new keys (entry id -> key). */
export function applyKeyRenames(lib: Library, it: ReviewItem, renames: Record<string, string>) {
  const m = byId(lib);
  for (const [id, key] of Object.entries(renames)) {
    const e = m.get(id);
    if (e && key && key !== e.key) { renameKey(e, key); touch(lib, e); }
  }
  removeItem(lib, it.id);
  lib.review = lib.review.filter((r) => r.kind !== 'duplicate-key');
  lib.review.push(...duplicateKeyItems(lib.entries));
}

/** Suggested renames for a duplicate key: first entry keeps it, others get b, c... */
export function suggestRenames(lib: Library, it: ReviewItem): Record<string, string> {
  const taken = new Set(lib.entries.map((e) => e.key));
  const out: Record<string, string> = {};
  const m = byId(lib);
  it.entryIds.slice(1).forEach((id) => {
    const e = m.get(id); if (!e) return;
    const k = uniqueKey(e.key.replace(/[a-z]$/, '') || baseKey(e), taken);
    taken.add(k); out[id] = k;
  });
  return out;
}

/** Rename an entry's key, keeping the old one as a biblatex alias (ids) so existing \cite commands still work there. */
export function renameKey(e: Entry, key: string) {
  if (!key || key === e.key) return;
  e.fields.ids = mergeIds(e.fields.ids, [e.key]);
  // an alias equal to the new key would be circular
  e.fields.ids = e.fields.ids.split(',').map((x) => x.trim()).filter((x) => x && x !== key).join(', ');
  if (!e.fields.ids) delete e.fields.ids;
  e.key = key;
}

function mergeIds(existing: string | undefined, add: string[]): string {
  const set = new Set((existing ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  add.forEach((a) => set.add(a));
  return [...set].join(', ');
}

/**
 * Merge entry `drop` into `keep`. `choices` maps field name -> 'keep' | 'drop' for differing fields;
 * fields missing on `keep` are taken from `drop`. Tags are unioned. The dropped key becomes an alias.
 */
export function mergeEntries(lib: Library, keepId: string, dropId: string, choices: Record<string, 'keep' | 'drop'>, itemId?: string) {
  const m = byId(lib);
  const keep = m.get(keepId), drop = m.get(dropId);
  if (!keep || !drop) return;
  for (const [f, v] of Object.entries(drop.fields)) {
    if (f === 'ids') continue;
    if (!keep.fields[f] || choices[f] === 'drop') keep.fields[f] = v;
  }
  if (choices.authors === 'drop' || !keep.authors.length) { keep.authors = drop.authors; if (drop.rawNames?.authors) (keep.rawNames ??= {}).authors = drop.rawNames.authors; }
  if (choices.editors === 'drop' || !keep.editors.length) keep.editors = drop.editors;
  if (choices.type === 'drop') keep.type = drop.type;
  const tags = new Map(keep.tags.map((t) => [t.toLowerCase(), t]));
  drop.tags.forEach((t) => { if (!tags.has(t.toLowerCase())) tags.set(t.toLowerCase(), t); });
  keep.tags = [...tags.values()];
  if (!keep.pdf && drop.pdf) keep.pdf = drop.pdf;
  if (drop.key !== keep.key) keep.fields.ids = mergeIds(keep.fields.ids, [drop.key, ...(drop.fields.ids ? drop.fields.ids.split(',').map((s) => s.trim()) : [])]);
  keep.nameWarnings = [...(keep.nameWarnings ?? []), ...(choices.authors === 'drop' ? drop.nameWarnings ?? [] : [])];
  if (!keep.nameWarnings.length) delete keep.nameWarnings;
  keep.provenance = { ...(drop.provenance ?? {}), ...(keep.provenance ?? {}) };
  deleteEntries(lib, [dropId]);
  if (itemId) removeItem(lib, itemId);
  // other review items pointing at the dropped entry now refer to the kept one or vanish
  lib.review = lib.review.filter((r) => !r.entryIds.includes(dropId));
  touch(lib, keep);
}

export function markNotDuplicate(lib: Library, a: string, b: string, related: boolean, itemId?: string) {
  if (related) {
    const m = byId(lib);
    const A = m.get(a), B = m.get(b);
    if (A && !(A.related ??= []).includes(b)) A.related.push(b);
    if (B && !(B.related ??= []).includes(a)) B.related.push(a);
  } else if (!lib.notDuplicates.some(([x, y]) => pairKey(x, y) === pairKey(a, b))) {
    lib.notDuplicates.push([a, b]);
  }
  if (itemId) removeItem(lib, itemId);
  touch(lib);
}

export function deleteEntries(lib: Library, ids: string[]) {
  const set = new Set(ids);
  lib.entries = lib.entries.filter((e) => !set.has(e.id));
  lib.review = lib.review.filter((r) => !r.entryIds.some((x) => set.has(x)));
  for (const id of ids) delete lib.jobs[id];
  for (const e of lib.entries) if (e.related) e.related = e.related.filter((x) => !set.has(x));
  // key clashes may have disappeared (or a 3-way clash become 2-way): rebuild those items
  lib.review = lib.review.filter((r) => r.kind !== 'duplicate-key');
  lib.review.push(...duplicateKeyItems(lib.entries));
  touch(lib);
}

const TRASH_LIMIT = 3000;

/** Delete entries but keep them in the library's bin so the deletion can be undone. */
export function trashEntries(lib: Library, ids: string[]) {
  const set = new Set(ids);
  const at = now();
  const gone = lib.entries.filter((e) => set.has(e.id));
  lib.trash = [...(lib.trash ?? []), ...gone.map((entry) => ({ entry, at }))].slice(-TRASH_LIMIT);
  deleteEntries(lib, ids);
}

/** Put entries back from the bin (all if ids omitted). Returns how many were restored. */
export function restoreEntries(lib: Library, ids?: string[]): number {
  const want = ids ? new Set(ids) : null;
  const back = (lib.trash ?? []).filter((t) => !want || want.has(t.entry.id));
  if (!back.length) return 0;
  const present = new Set(lib.entries.map((e) => e.id));
  lib.entries.push(...back.map((t) => t.entry).filter((e) => !present.has(e.id)));
  lib.trash = (lib.trash ?? []).filter((t) => want && !want.has(t.entry.id));
  // their review items were dropped on deletion: rebuild checks, keys and duplicates
  runChecks(lib, back.map((t) => t.entry.id));
  rescanDuplicates(lib);
  touch(lib);
  return back.length;
}

/** Re-scan the whole library for duplicates (keeps user decisions). */
export function rescanDuplicates(lib: Library) {
  lib.review = lib.review.filter((r) => r.kind !== 'duplicate' && r.kind !== 'duplicate-key');
  lib.review.push(...duplicateKeyItems(lib.entries), ...duplicateItems(lib.entries, lib));
}

/** Create a new entry from resolved metadata (does not insert it). */
export function newEntryFrom(lib: Library, m: { type: string; fields: Record<string, string>; authors: Person[]; editors: Person[]; source: string; url: string }): Entry {
  const t = now();
  const e: Entry = {
    id: uid(), key: '', type: m.type, fields: { ...m.fields }, authors: m.authors, editors: m.editors, tags: [],
    added: t, modified: t, provenance: {},
  };
  for (const f of Object.keys(e.fields)) e.provenance![f] = { source: m.source, url: m.url, at: t };
  e.key = uniqueKey(baseKey(e), new Set(lib.entries.map((x) => x.key)));
  return e;
}

/** Entries that already carry this DOI. */
export function findByDoi(lib: Library, doi: string): Entry[] {
  const d = doi.toLowerCase();
  return lib.entries.filter((e) => (normalizeDoi(e.fields.doi || '') ?? '').toLowerCase() === d);
}

export function verifyNames(lib: Library, e: Entry) {
  delete e.nameWarnings;
  touch(lib, e);
}
