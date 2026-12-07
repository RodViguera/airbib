import { useMemo, useState } from 'preact/hooks';
import { store, useStore } from './store';
import { authorsShort, matches, t, venue, yearOf } from './util';
import { normalizeForMatch } from '../lib/latex';
import { normalizeDoi } from '../lib/doi';
import { resolveDoi, crossrefSearch, mapCrossref, type CrossrefWork } from '../lib/sources/crossref';
import { newEntryFrom, findByDoi } from '../lib/actions';
import { deleteWithUndo } from './ReviewView';
import { proposeNameChanges, nameReviewItem, defaultFetchers, nameIndexFor } from '../lib/enrich';
import { findDuplicates } from '../lib/dedupe';
import { review } from '../lib/cleanup';
import type { Entry } from '../lib/model';

const PAGE = 100;
type SortKey = 'added' | 'year' | 'author' | 'title' | 'key';

export function LibraryView(props: { tag?: string; flag?: string; openId: string | null; onOpen: (id: string) => void; onExport: (ids: string[]) => void; onClearFilter: () => void }) {
  const s = useStore();
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<{ k: SortKey; dir: 1 | -1 }>({ k: 'added', dir: -1 });

  const words = useMemo(() => normalizeForMatch(q).split(' ').filter(Boolean), [q]);
  const rows = useMemo(() => {
    let es = s.lib.entries.filter((e) => matches(e, words));
    if (props.tag) es = es.filter((e) => e.tags.includes(props.tag!));
    if (props.flag === 'names') es = es.filter((e) => e.nameWarnings?.length);
    const key = (e: Entry): string => {
      switch (sort.k) {
        case 'year': return yearOf(e);
        case 'author': return normalizeForMatch(authorsShort(e, 1));
        case 'title': return normalizeForMatch(e.fields.title || '');
        case 'key': return e.key.toLowerCase();
        default: return e.added;
      }
    };
    return [...es].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) * sort.dir);
  }, [s.tick, words, props.tag, props.flag, sort]);

  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const cur = Math.min(page, pages - 1);
  const shown = rows.slice(cur * PAGE, cur * PAGE + PAGE);
  const flagged = useMemo(() => new Set(s.lib.review.flatMap((r) => r.entryIds)), [s.tick]);

  const toggle = (id: string) => { const n = new Set(sel); if (n.has(id)) n.delete(id); else n.add(id); setSel(n); };
  const allShown = shown.length > 0 && shown.every((e) => sel.has(e.id));
  const header = (k: SortKey, label: string, cls = '') => (
    <th class={'sortable ' + cls} onClick={() => setSort((x) => ({ k, dir: x.k === k ? (x.dir === 1 ? -1 : 1) : k === 'added' || k === 'year' ? -1 : 1 }))}>
      {label}{sort.k === k ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}
    </th>
  );

  const addTagToSel = () => {
    const tg = prompt('Tag to add to the selected entries:')?.trim();
    if (!tg) return;
    for (const e of s.lib.entries) if (sel.has(e.id) && !e.tags.includes(tg)) { e.tags.push(tg); e.modified = new Date().toISOString(); }
    store.commit();
  };
  const deleteSel = () => {
    if (!confirm(`Delete ${sel.size} entries? You can undo right after, or restore them later from Settings › Deleted entries.`)) return;
    deleteWithUndo([...sel]); setSel(new Set());
  };

  return (
    <div class="library">
      <AddBar onOpen={props.onOpen} />
      <div class="toolbar">
        <input class="search" type="search" placeholder="Search title, author, key, venue, year, tag…" value={q} onInput={(ev) => { setQ((ev.target as HTMLInputElement).value); setPage(0); }} />
        {(props.tag || props.flag) && <button class="chip on" onClick={props.onClearFilter}>{props.tag ?? 'names to double-check'} ✕</button>}
        <span class="muted small">{rows.length} entries</span>
        <div class="spacer" />
        {sel.size > 0 && (
          <>
            <span class="small">{sel.size} selected</span>
            <button class="small" onClick={() => props.onExport([...sel])}>Cite / export…</button>
            <button class="small" onClick={addTagToSel}>Add tag</button>
            <button class="small danger" onClick={deleteSel}>Delete</button>
            <button class="small ghost" onClick={() => setSel(new Set())}>Clear</button>
          </>
        )}
        {sel.size === 0 && rows.length > 0 && rows.length < s.lib.entries.length && (
          <button class="small" onClick={() => props.onExport(rows.map((e) => e.id))}>Cite / export these {rows.length}</button>
        )}
      </div>
      {s.lib.entries.length === 0 ? (
        <div class="empty">
          <h2>Your library is empty</h2>
          <p>Paste a DOI above, or use <b>Import .bib</b> to bring in an existing library.</p>
        </div>
      ) : (
        <table class="entries">
          <thead>
            <tr>
              <th class="cb"><input type="checkbox" checked={allShown} onChange={() => { const n = new Set(sel); shown.forEach((e) => (allShown ? n.delete(e.id) : n.add(e.id))); setSel(n); }} /></th>
              {header('author', 'Authors', 'au')}{header('year', 'Year', 'yr')}{header('title', 'Title', 'ti')}<th class="ve">Venue</th>{header('key', 'Key', 'ky')}<th class="fl" />
            </tr>
          </thead>
          <tbody>
            {shown.map((e) => (
              <tr key={e.id} class={props.openId === e.id ? 'open' : ''} onClick={() => props.onOpen(e.id)}>
                <td class="cb" onClick={(ev) => ev.stopPropagation()}><input type="checkbox" checked={sel.has(e.id)} onChange={() => toggle(e.id)} /></td>
                <td class="au">{authorsShort(e, 2)}</td>
                <td class="yr">{yearOf(e)}</td>
                <td class="ti">
                  {t(e.fields.title) || <i class="muted">untitled</i>}
                  {e.tags.length > 0 && <span class="tags">{e.tags.slice(0, 3).map((x) => <span key={x} class="tag">{x}</span>)}</span>}
                </td>
                <td class="ve">{venue(e)}</td>
                <td class="ky"><code>{e.key}</code></td>
                <td class="fl">
                  {e.nameWarnings?.length ? <span title="Names expanded from initials – double-check the sources">⚠</span> : null}
                  {flagged.has(e.id) ? <span class="dot" title="Has items in the review queue">●</span> : null}
                  {e.pdf ? <span title="PDF attached">📄</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {pages > 1 && (
        <div class="pager">
          <button class="small" disabled={cur === 0} onClick={() => setPage(cur - 1)}>‹ Prev</button>
          <span class="small">Page {cur + 1} of {pages}</span>
          <button class="small" disabled={cur >= pages - 1} onClick={() => setPage(cur + 1)}>Next ›</button>
        </div>
      )}
    </div>
  );
}

function AddBar(props: { onOpen: (id: string) => void }) {
  const s = useStore();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [hits, setHits] = useState<CrossrefWork[] | null>(null);

  const addDoi = async (doi: string) => {
    const existing = findByDoi(s.lib, doi);
    if (existing.length) { store.toast(`Already in your library as ${existing[0].key}`, 'info'); props.onOpen(existing[0].id); return; }
    const res = await resolveDoi(doi);
    if (!res) { store.toast(`DOI ${doi} was not found at Crossref or doi.org`, 'error'); return; }
    const e = newEntryFrom(s.lib, res.mapped);
    s.lib.entries.push(e);
    (s.lib.jobs[e.id] ??= {}).refresh = new Date().toISOString();
    // possible duplicates of the new entry (different DOI or none)
    for (const c of findDuplicates(s.lib.entries).filter((c) => c.a === e.id || c.b === e.id)) {
      s.lib.review.push(review('duplicate', [c.a, c.b], c.reasons.join(' · '), { score: c.score, reasons: c.reasons }, c.confidence));
      store.toast('This looks similar to an entry you already have – see Review › Possible duplicates', 'info');
    }
    store.commit();
    props.onOpen(e.id);
    store.toast(`Added ${e.key}`, 'ok');
    // initials in the publisher record -> look elsewhere, queue for review
    const changes = await proposeNameChanges(e, res.mapped, defaultFetchers, nameIndexFor(s.lib)).catch(() => []);
    const it = nameReviewItem(e, changes);
    if (it) { s.lib.review.push(it); store.commit(); store.toast('Some author names are initials only – suggestions are in Review › Name expansions', 'info'); }
  };

  const submit = async (ev: Event) => {
    ev.preventDefault();
    const v = text.trim();
    if (!v) return;
    setBusy(true); setHits(null);
    try {
      const doi = normalizeDoi(v);
      if (doi) { await addDoi(doi); setText(''); }
      else if (v.length >= 15) {
        const items = await crossrefSearch(v, 5);
        if (!items.length) store.toast('No match found at Crossref for that text', 'error');
        setHits(items);
      } else store.toast('Paste a DOI, a doi.org link, or a full reference text', 'error');
    } catch (e) { store.toast((e as Error).message, 'error'); }
    setBusy(false);
  };

  return (
    <div class="addbar">
      <form onSubmit={submit}>
        <input value={text} placeholder="Add: paste a DOI, a doi.org link, or a reference (e.g. a line from a bibliography)…" onInput={(ev) => setText((ev.target as HTMLInputElement).value)} />
        <button type="submit" class="primary" disabled={busy}>{busy ? 'Looking up…' : 'Add'}</button>
      </form>
      {hits && hits.length > 0 && (
        <div class="hits">
          <div class="small muted">Crossref matches – pick the right one:</div>
          {hits.map((w) => {
            const m = mapCrossref(w);
            return (
              <div key={w.DOI} class="hit">
                <div>
                  <b>{m.fields.title}</b>
                  <div class="small">{m.authors.slice(0, 4).map((a) => a.family).join(', ')}{m.authors.length > 4 ? ' et al.' : ''} · {m.fields.year} · {m.fields.journal || m.fields.booktitle}</div>
                  <div class="small muted">{w.DOI}</div>
                </div>
                <button class="small" onClick={async () => { setBusy(true); try { await addDoi(w.DOI); setHits(null); setText(''); } catch (e) { store.toast((e as Error).message, 'error'); } setBusy(false); }}>Add this</button>
              </div>
            );
          })}
          <button class="small ghost" onClick={() => setHits(null)}>None of these</button>
        </div>
      )}
    </div>
  );
}
