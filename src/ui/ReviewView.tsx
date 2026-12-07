import { useContext, useEffect, useMemo, useState } from 'preact/hooks';
import { createContext } from 'preact';
import { store, useStore } from './store';
import { BULK_OK, KIND_LABEL, KIND_ORDER, authorsShort, t, venue, yearOf } from './util';
import type { Entry, ReviewItem } from '../lib/model';
import { acceptItem, rejectItem, applyKeyRenames, suggestRenames, mergeEntries, markNotDuplicate, rescanDuplicates, trashEntries, restoreEntries } from '../lib/actions';
import { brokenness } from '../lib/broken';
import { personDisplay, personsToBibtex, type Person } from '../lib/names';
import type { NameChange } from '../lib/enrich';
import { processEntry } from '../lib/enrich';
import { doiUrl } from '../lib/doi';
import { runChecks } from '../lib/checks';

const PAGE = 30;

/** Entries ticked for bulk deletion (shared by all cards in the review list). */
const SelCtx = createContext<{ sel: Set<string>; toggle: (id: string) => void } | null>(null);

function SelBox({ id }: { id: string }) {
  const c = useContext(SelCtx);
  if (!c) return null;
  return <input type="checkbox" class="selbox" title="Select for deletion" checked={c.sel.has(id)} onClick={(ev) => ev.stopPropagation()} onChange={() => c.toggle(id)} />;
}

/** Delete entries (kept in the bin) with an Undo button in the confirmation toast. */
export function deleteWithUndo(ids: string[]) {
  if (!ids.length) return;
  trashEntries(store.lib, ids);
  store.commit();
  store.toast(`Deleted ${ids.length} entr${ids.length === 1 ? 'y' : 'ies'}`, 'ok', {
    label: 'Undo', run: () => { const n = restoreEntries(store.lib, ids); store.commit(); store.toast(`Restored ${n} entr${n === 1 ? 'y' : 'ies'}`, 'ok'); },
  });
}

export function ReviewView(props: { kind?: string; onOpen: (id: string) => void }) {
  const s = useStore();
  const [conf, setConf] = useState<'all' | 'high' | 'medium' | 'low'>('all');
  const [page, setPage] = useState(0);
  const [focus, setFocus] = useState(0);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const byId = useMemo(() => new Map(s.lib.entries.map((e) => [e.id, e])), [s.tick]);
  const toggle = (id: string) => setSel((old) => { const n = new Set(old); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  // forget selections of entries that no longer exist
  useEffect(() => { setSel((old) => { const n = new Set([...old].filter((id) => byId.has(id))); return n.size === old.size ? old : n; }); }, [byId]);

  const items = useMemo(() => {
    const rank = { high: 0, medium: 1, low: 2 } as const;
    return s.lib.review
      .filter((r) => (!props.kind || r.kind === props.kind) && (conf === 'all' || r.confidence === conf))
      .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || rank[a.confidence ?? 'medium'] - rank[b.confidence ?? 'medium']);
  }, [s.tick, props.kind, conf]);

  useEffect(() => { setPage(0); setFocus(0); setSel(new Set()); }, [props.kind, conf]);
  const pages = Math.max(1, Math.ceil(items.length / PAGE));
  const cur = Math.min(page, pages - 1);
  const shown = items.slice(cur * PAGE, cur * PAGE + PAGE);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const tag = (ev.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (ev.key === 'j') setFocus((f) => Math.min(f + 1, shown.length - 1));
      if (ev.key === 'k') setFocus((f) => Math.max(f - 1, 0));
      const card = document.querySelector(`[data-card="${focus}"]`);
      if (ev.key === 'j' || ev.key === 'k') setTimeout(() => document.querySelector('.card.focus')?.scrollIntoView({ block: 'nearest' }), 0);
      if (ev.key === 'a') (card?.querySelector('[data-act="accept"]') as HTMLButtonElement | null)?.click();
      if (ev.key === 'r') (card?.querySelector('[data-act="reject"]') as HTMLButtonElement | null)?.click();
      if (ev.key === 'x') (card?.querySelector('.selbox') as HTMLInputElement | null)?.click();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focus, shown.length]);

  const bulkCandidates = props.kind && BULK_OK.has(props.kind) ? items.filter((r) => r.confidence === 'high') : [];
  const bulkAccept = async () => {
    if (!confirm(`Accept all ${bulkCandidates.length} high-confidence "${KIND_LABEL[props.kind!]}" suggestions?`)) return;
    const followUp: Entry[] = [];
    let ok = 0, failed = 0;
    for (const it of bulkCandidates) {
      try { const e = acceptItem(s.lib, it); ok++; if (e && it.kind === 'doi-suggestion') followUp.push(e); }
      catch { failed++; /* e.g. a key became taken during this batch: the item stays for manual review */ }
    }
    store.commit();
    store.toast(`Accepted ${ok} suggestions${failed ? ` (${failed} left for manual review)` : ''}`, 'ok');
    if (followUp.length) store.toast(`Run “Check entries with DOI” to fetch metadata for the ${followUp.length} new DOIs`, 'info');
  };

  // (after all hooks, so the hook order never changes between views)
  if (props.kind === 'broken') return <SelCtx.Provider value={{ sel, toggle }}><BrokenView sel={sel} setSel={setSel} onOpen={props.onOpen} /></SelCtx.Provider>;

  const counts = { high: 0, medium: 0, low: 0 } as Record<string, number>;
  s.lib.review.filter((r) => !props.kind || r.kind === props.kind).forEach((r) => { counts[r.confidence ?? 'medium']++; });

  return (
    <div class="review">
      <div class="toolbar">
        <h2>{props.kind ? KIND_LABEL[props.kind] : 'Review queue'}</h2>
        <div class="seg">
          {(['all', 'high', 'medium', 'low'] as const).map((c) => (
            <button key={c} class={'small' + (conf === c ? ' on' : '')} onClick={() => setConf(c)}>{c}{c !== 'all' ? ` (${counts[c]})` : ''}</button>
          ))}
        </div>
        <div class="spacer" />
        {bulkCandidates.length > 0 && <button class="small" onClick={bulkAccept}>Accept all high-confidence ({bulkCandidates.length})</button>}
        {(props.kind === 'duplicate' || !props.kind) && <button class="small ghost" onClick={() => { rescanDuplicates(s.lib); store.commit(); }}>Re-scan duplicates</button>}
        <button class="small ghost" title="Re-run the title, author, year and misplaced-DOI checks on every entry" onClick={() => { const n = runChecks(s.lib); store.commit(); store.toast(`Checks re-run: ${n} items`, 'ok'); }}>Re-run checks</button>
      </div>
      <p class="muted small">Keys: <kbd>j</kbd>/<kbd>k</kbd> move · <kbd>a</kbd> accept · <kbd>r</kbd> reject / keep as is · <kbd>x</kbd> select entry. Nothing is merged or changed without your click.</p>
      <SelectionBar sel={sel} setSel={setSel} pageIds={shown.flatMap((it) => it.entryIds).filter((id) => byId.has(id))} />
      {!items.length && <div class="empty"><h2>Nothing to review here</h2></div>}
      <SelCtx.Provider value={{ sel, toggle }}>
        {shown.map((it, i) => (
          <div key={it.id} data-card={i} class={'card' + (i === focus ? ' focus' : '') + (it.entryIds.length === 1 && sel.has(it.entryIds[0]) ? ' selected' : '')} onClick={() => setFocus(i)}>
            <div class="card-head">
              <span class={'conf ' + (it.confidence ?? 'medium')}>{it.confidence ?? '–'}</span>
              {!props.kind && <span class="kind">{KIND_LABEL[it.kind]}</span>}
              <span class="small">{it.summary}</span>
            </div>
            <Card it={it} byId={byId} onOpen={props.onOpen} />
          </div>
        ))}
      </SelCtx.Provider>
      {pages > 1 && (
        <div class="pager">
          <button class="small" disabled={cur === 0} onClick={() => setPage(cur - 1)}>‹ Prev</button>
          <span class="small">Page {cur + 1} of {pages} · {items.length} items</span>
          <button class="small" disabled={cur >= pages - 1} onClick={() => setPage(cur + 1)}>Next ›</button>
        </div>
      )}
    </div>
  );
}

function EntryLine({ e, onOpen }: { e?: Entry; onOpen: (id: string) => void }) {
  if (!e) return <div class="muted small">(entry deleted)</div>;
  return (
    <div class="eline">
      <SelBox id={e.id} />
      <button class="link" onClick={() => onOpen(e.id)}><code>{e.key}</code></button>{' '}
      <span class="small">{authorsShort(e, 3)} ({yearOf(e)}) <b>{t(e.fields.title)}</b> · <i>{venue(e)}</i></span>
    </div>
  );
}

function Card({ it, byId, onOpen }: { it: ReviewItem; byId: Map<string, Entry>; onOpen: (id: string) => void }) {
  const s = store;
  const e = byId.get(it.entryIds[0]);
  const d = it.data as Record<string, unknown>;
  const accept = (override?: Record<string, unknown>) => { const en = acceptItem(s.lib, it, override); s.commit(); return en; };
  const reject = () => { rejectItem(s.lib, it); s.commit(); };
  const Buttons = ({ acceptLabel = 'Accept', rejectLabel = 'Keep as is', onAccept = () => void accept() }: { acceptLabel?: string; rejectLabel?: string; onAccept?: () => void }) => (
    <div class="row">
      <button class="small primary" data-act="accept" onClick={onAccept}>{acceptLabel}</button>
      <button class="small" data-act="reject" onClick={reject}>{rejectLabel}</button>
    </div>
  );

  switch (it.kind) {
    case 'duplicate': return <DuplicateCard it={it} a={byId.get(it.entryIds[0])} b={byId.get(it.entryIds[1])} onOpen={onOpen} />;
    case 'duplicate-key': return <KeyCard it={it} byId={byId} onOpen={onOpen} />;
    case 'field-conflict':
      return (
        <div>
          <EntryLine e={e} onOpen={onOpen} />
          <table class="diff"><tbody>
            <tr><th>{String(d.field)} – yours</th><td>{t(String(d.current))}</td></tr>
            <tr><th>{String(d.source)}</th><td>{t(String(d.proposed))} <a class="small" href={String(d.url)} target="_blank" rel="noopener noreferrer">source ↗</a></td></tr>
          </tbody></table>
          <Buttons acceptLabel={`Use ${d.source}'s value`} />
        </div>
      );
    case 'doi-suggestion':
      return (
        <div>
          <EntryLine e={e} onOpen={onOpen} />
          <div class="suggest small">
            {d.salvaged
              ? <>This DOI was written in the entry's <b>{String(d.field)}</b> field. Accepting it moves it to the DOI field and then checks the entry against the publisher's record.<br /></>
              : <><b>{String(d.title)}</b><br />{String(d.authors)} · {String(d.year)} · <i>{String(d.container)}</i><br /></>}
            <a href={doiUrl(String(d.doi))} target="_blank" rel="noopener noreferrer">{String(d.doi)} ↗</a>
            {d.titleFree ? <> · found without using the title – matched {(d.matched as string[]).join(', ')}</> : !d.salvaged && <> · {Math.round(Number(d.similarity) * 100)}% title similarity</>}
          </div>
          <Buttons acceptLabel="Use this DOI" rejectLabel="Not this one" onAccept={async () => {
            const en = accept();
            if (en) { try { await processEntry(s.lib, en, 'refresh'); s.commit(); } catch { /* network issue: the metadata check can be re-run from "Online check" */ } }
          }} />
        </div>
      );
    case 'doi-broken': return <DoiBrokenCard it={it} e={e} onOpen={onOpen} accept={accept} reject={reject} />;
    case 'name-expansion': return <NameCard it={it} e={e} onOpen={onOpen} accept={accept} reject={reject} />;
    case 'author-list':
    case 'caps-names': {
      const proposal = d.proposal as Person[];
      const role = d.role as 'authors' | 'editors';
      return (
        <div>
          <EntryLine e={e} onOpen={onOpen} />
          <table class="diff"><tbody>
            <tr><th>Now</th><td>{it.kind === 'author-list' ? t(String(d.raw)) : e ? e[role].map(personDisplay).join('; ') : ''}</td></tr>
            <tr><th>Proposed</th><td>{proposal.map((p, k) => <span key={k} class="pname">{p.family}{p.given ? `, ${p.given}` : ''}</span>)}</td></tr>
            <tr><th>BibTeX</th><td><code class="small">{personsToBibtex(proposal)}</code></td></tr>
          </tbody></table>
          <Buttons acceptLabel="Use proposed names" rejectLabel="Keep as is (edit by hand)" />
        </div>
      );
    }
    case 'caps-title':
      return (
        <div>
          <EntryLine e={e} onOpen={onOpen} />
          <table class="diff"><tbody><tr><th>Proposed</th><td>{String(d.proposal)}</td></tr></tbody></table>
          <Buttons acceptLabel="Use Title Case" />
        </div>
      );
    case 'field-check': return <FieldCheckCard it={it} e={e} onOpen={onOpen} accept={accept} reject={reject} />;
    case 'key-format': return <KeyFormatCard it={it} e={e} onOpen={onOpen} accept={accept} reject={reject} />;
    case 'title-check': return <TitleCheckCard it={it} e={e} onOpen={onOpen} accept={accept} reject={reject} />;
    case 'author-check': {
      const drop = new Set(d.drop as number[]);
      return (
        <div>
          <EntryLine e={e} onOpen={onOpen} />
          <div class="small">
            {e?.authors.map((p, i) => <span key={i} class={'pname' + (drop.has(i) ? ' struck' : '')}>{`${p.family}${p.given ? ', ' + p.given : ''}`}</span>)}
          </div>
          <div class="muted small">{drop.size === (e?.authors.length ?? 0)
            ? (e?.fields.doi ? 'After removing them, “Check entries with DOI” fills the authors from the publisher record.' : 'After removing them, add the real authors by hand or find the DOI first.')
            : 'Struck-out entries will be removed; the rest stay.'}</div>
          <Buttons acceptLabel="Remove the struck-out names" rejectLabel="They are real names" />
        </div>
      );
    }
    default: return <div class="small">{it.summary}</div>;
  }
}

function NameCard({ it, e, onOpen, accept, reject }: { it: ReviewItem; e?: Entry; onOpen: (id: string) => void; accept: (o?: Record<string, unknown>) => void; reject: () => void }) {
  const changes = (it.data as { changes: NameChange[] }).changes;
  const [skip, setSkip] = useState<number[]>([]);
  return (
    <div>
      <EntryLine e={e} onOpen={onOpen} />
      <table class="diff names"><tbody>
        {changes.map((c, k) => (
          <tr key={k} class={skip.includes(k) ? 'skipped' : ''}>
            <td><input type="checkbox" checked={!skip.includes(k)} onChange={() => setSkip(skip.includes(k) ? skip.filter((x) => x !== k) : [...skip, k])} /></td>
            <td>{personDisplay(c.current)} → <b>{personDisplay(c.proposed)}</b>{c.kind === 'swap' && ' (order fixed)'}</td>
            <td class="small">
              <span class={'conf ' + c.confidence}>{c.confidence}</span>{' '}
              {c.sources.map((src, j) => <span key={j}>{j > 0 && ' · '}{src.url ? <a href={src.url} target="_blank" rel="noopener noreferrer">{src.source}</a> : src.source}: {src.given} {src.family}</span>)}
              {c.evidence?.map((x, j) => (
                <div key={'e' + j} class={x.sign === '+' ? 'ev pos' : x.weight >= 1 ? 'ev neg' : 'ev muted'}>
                  {x.sign === '+' ? '＋' : '－'} {x.url ? <a href={x.url} target="_blank" rel="noopener noreferrer">{x.text}</a> : x.text}
                </div>
              ))}
              {c.notes.map((n, j) => <div key={j} class="warn">⚠ {n}</div>)}
            </td>
          </tr>
        ))}
      </tbody></table>
      <div class="muted small">Accepted names keep a ⚠ marker with their sources until you mark them verified.</div>
      <div class="row">
        <button class="small primary" data-act="accept" disabled={skip.length === changes.length} onClick={() => accept({ skip })}>Accept ticked</button>
        <button class="small" data-act="reject" onClick={reject}>Keep initials</button>
      </div>
    </div>
  );
}

function DoiBrokenCard({ it, e, onOpen, accept, reject }: { it: ReviewItem; e?: Entry; onOpen: (id: string) => void; accept: (o?: Record<string, unknown>) => Entry | undefined; reject: () => void }) {
  const [v, setV] = useState(String((it.data as { value: string }).value ?? ''));
  return (
    <div>
      <EntryLine e={e} onOpen={onOpen} />
      <div class="row">
        <input value={v} onInput={(ev) => setV((ev.target as HTMLInputElement).value)} />
        <button class="small primary" data-act="accept" onClick={async () => {
          const en = accept({ newDoi: v });
          if (en?.fields.doi) { try { await processEntry(store.lib, en, 'refresh'); store.commit(); } catch { /* offline: re-run later */ } }
        }}>Save DOI</button>
        <button class="small" onClick={() => accept({ newDoi: null })}>Remove DOI</button>
        <button class="small" data-act="reject" onClick={reject}>Ignore</button>
      </div>
      <div class="muted small">Tip: “Find missing DOIs” can search for it once the DOI is removed.</div>
    </div>
  );
}

function FieldCheckCard({ it, e, onOpen, accept, reject }: { it: ReviewItem; e?: Entry; onOpen: (id: string) => void; accept: (o?: Record<string, unknown>) => void; reject: () => void }) {
  const d = it.data as { field: string; value: string; message?: string; suggestion?: string; suggestionSource?: string };
  const [v, setV] = useState(d.value ?? '');
  return (
    <div>
      <EntryLine e={e} onOpen={onOpen} />
      {d.message && <div class="muted small">{d.message}</div>}
      <div class="row wrap">
        <span class="small">{d.field}:</span>
        <input style="max-width: 320px" value={v} onInput={(ev) => setV((ev.target as HTMLInputElement).value)} />
        {d.suggestion && <button class="small primary" data-act="accept" onClick={() => accept({ newValue: d.suggestion })}>Use {d.suggestion} ({d.suggestionSource})</button>}
        <button class={'small' + (d.suggestion ? '' : ' primary')} data-act={d.suggestion ? undefined : 'accept'} onClick={() => accept({ newValue: v })}>{v.trim() ? 'Save' : 'Clear field'}</button>
        <button class="small" data-act="reject" onClick={reject}>It's fine</button>
      </div>
      {e?.fields.doi && d.field === 'year' && <div class="muted small">This entry has a DOI – “Check entries with DOI” will also propose the publisher's year.</div>}
    </div>
  );
}

function KeyFormatCard({ it, e, onOpen, accept, reject }: { it: ReviewItem; e?: Entry; onOpen: (id: string) => void; accept: (o?: Record<string, unknown>) => void; reject: () => void }) {
  const d = it.data as { current: string; proposed: string; reasons: string[] };
  const [v, setV] = useState(d.proposed);
  const taken = store.lib.entries.some((x) => x.id !== e?.id && x.key.toLowerCase() === v.trim().toLowerCase());
  const bad = !v.trim() || /[\s,{}"#%'()=\\]/.test(v) || taken;
  return (
    <div>
      <EntryLine e={e} onOpen={onOpen} />
      <div class="row wrap">
        <code>{d.current}</code> →
        <input class={taken ? 'bad' : ''} style="max-width: 280px" value={v} onInput={(ev) => setV((ev.target as HTMLInputElement).value)} />
        <button class="small primary" data-act="accept" disabled={bad} onClick={() => { try { accept(v.trim() === d.proposed ? undefined : { newValue: v.trim() }); } catch (err) { store.toast((err as Error).message, 'error'); } }}>Rename key</button>
        <button class="small" data-act="reject" onClick={reject}>Keep {d.current}</button>
      </div>
      {d.reasons.length > 0 && <div class="warn small">⚠ Low confidence: {d.reasons.join('; ')} – the new key would inherit that.</div>}
      <div class="muted small">The old key is kept as a biblatex alias (<code>ids</code>), so <code>\cite{'{'}{d.current}{'}'}</code> keeps working with biblatex; with plain BibTeX, update the <code>\cite</code> in your papers.</div>
    </div>
  );
}

function TitleCheckCard({ it, e, onOpen, accept, reject }: { it: ReviewItem; e?: Entry; onOpen: (id: string) => void; accept: (o?: Record<string, unknown>) => void; reject: () => void }) {
  const d = it.data as { value: string; problems: string[] };
  const [v, setV] = useState(t(d.value ?? ''));
  const [busy, setBusy] = useState(false);
  const hasDoi = !!e?.fields.doi;
  const search = async () => {
    if (!e) return;
    setBusy(true);
    try {
      const items = await processEntry(store.lib, e, hasDoi ? 'refresh' : 'search');
      store.commit();
      store.toast(items.length ? 'Suggestion added – see the DOI suggestions / metadata differences' : 'Nothing confident found; please type the title', items.length ? 'ok' : 'info');
    } catch (err) { store.toast((err as Error).message, 'error'); }
    setBusy(false);
  };
  return (
    <div>
      <EntryLine e={e} onOpen={onOpen} />
      <div class="row wrap">
        <input value={v} onInput={(ev) => setV((ev.target as HTMLInputElement).value)} placeholder="correct title" />
        <button class="small primary" data-act="accept" disabled={!v.trim() || v === t(d.value)} onClick={() => accept({ newValue: v })}>Save title</button>
        <button class="small" disabled={busy} onClick={search}>{busy ? 'Looking…' : hasDoi ? 'Get title from DOI record' : 'Find DOI without the title'}</button>
        <button class="small" data-act="reject" onClick={reject}>Title is fine</button>
      </div>
    </div>
  );
}

function KeyCard({ it, byId, onOpen }: { it: ReviewItem; byId: Map<string, Entry>; onOpen: (id: string) => void }) {
  const [ren, setRen] = useState<Record<string, string>>(() => suggestRenames(store.lib, it));
  const taken = new Set(store.lib.entries.map((e) => e.key));
  return (
    <div>
      <p class="small muted">Only one entry can keep <code>{String((it.data as { key: string }).key)}</code>. Renamed entries keep the old key as a biblatex alias (<code>ids</code>); with plain BibTeX, update your <code>\cite</code> commands.</p>
      {it.entryIds.map((id, k) => {
        const e = byId.get(id);
        return (
          <div key={id} class="row keyrow">
            {k === 0 ? <span class="small keep">keeps key</span>
              : <input class={ren[id] && taken.has(ren[id]) && ren[id] !== e?.key ? 'bad' : ''} value={ren[id] ?? ''} onInput={(ev) => setRen({ ...ren, [id]: (ev.target as HTMLInputElement).value.trim() })} />}
            <EntryLine e={e} onOpen={onOpen} />
          </div>
        );
      })}
      <div class="row">
        <button class="small primary" data-act="accept" onClick={() => {
          if (Object.values(ren).some((k) => !k || (taken.has(k)))) { store.toast('Each new key must be non-empty and unused', 'error'); return; }
          applyKeyRenames(store.lib, it, ren); store.commit();
        }}>Rename</button>
        <span class="muted small">Tip: if these are the same paper, resolve them under “Possible duplicates” instead.</span>
      </div>
    </div>
  );
}

const COMPARE = ['type', 'authors', 'title', 'journal', 'booktitle', 'year', 'month', 'volume', 'number', 'pages', 'publisher', 'doi', 'url', 'note', 'abstract'];

function DuplicateCard({ it, a, b, onOpen }: { it: ReviewItem; a?: Entry; b?: Entry; onOpen: (id: string) => void }) {
  const [choice, setChoice] = useState<Record<string, 'keep' | 'drop'>>({});
  const [keepLeft, setKeepLeft] = useState(true);
  if (!a || !b) return <div class="muted small">One of these entries no longer exists. <button class="small" onClick={() => { store.lib.review = store.lib.review.filter((r) => r.id !== it.id); store.commit(); }}>Dismiss</button></div>;
  const val = (e: Entry, f: string) => (f === 'type' ? e.type : f === 'authors' ? (e.rawNames?.authors ? t(e.rawNames.authors) : e.authors.map(personDisplay).join('; ')) : t(e.fields[f] ?? ''));
  const fields = [...new Set([...COMPARE, ...Object.keys(a.fields), ...Object.keys(b.fields)])].filter((f) => f !== 'ids' && (val(a, f) || val(b, f)));
  const keep = keepLeft ? a : b, drop = keepLeft ? b : a;
  const pick = (f: string, side: 'L' | 'R') => {
    const fromKeep = (side === 'L') === keepLeft;
    setChoice({ ...choice, [f]: fromKeep ? 'keep' : 'drop' });
  };
  const chosenSide = (f: string): 'L' | 'R' | null => {
    const va = val(a, f), vb = val(b, f);
    if (va === vb) return null;
    const c = choice[f] ?? (val(keep, f) ? 'keep' : 'drop');
    return (c === 'keep') === keepLeft ? 'L' : 'R';
  };
  return (
    <div>
      <table class="dup">
        <thead><tr><th /><th class={keepLeft ? 'keeping' : ''}><SelBox id={a.id} /> <label><input type="radio" checked={keepLeft} onChange={() => { setKeepLeft(true); setChoice({}); }} /> keep <button class="link" onClick={() => onOpen(a.id)}><code>{a.key}</code></button></label></th>
          <th class={!keepLeft ? 'keeping' : ''}><SelBox id={b.id} /> <label><input type="radio" checked={!keepLeft} onChange={() => { setKeepLeft(false); setChoice({}); }} /> keep <button class="link" onClick={() => onOpen(b.id)}><code>{b.key}</code></button></label></th></tr></thead>
        <tbody>
          {fields.map((f) => {
            const va = val(a, f), vb = val(b, f), same = va === vb, side = chosenSide(f);
            return (
              <tr key={f} class={same ? 'same' : 'differs'}>
                <th>{f}</th>
                <td class={side === 'L' ? 'chosen' : ''} onClick={() => !same && va && pick(f, 'L')}>{f === 'abstract' ? va.slice(0, 160) + (va.length > 160 ? '…' : '') : va}</td>
                <td class={side === 'R' ? 'chosen' : ''} onClick={() => !same && vb && pick(f, 'R')}>{f === 'abstract' ? vb.slice(0, 160) + (vb.length > 160 ? '…' : '') : vb}</td>
              </tr>
            );
          })}
          <tr><th>tags</th><td>{a.tags.join(', ')}</td><td>{b.tags.join(', ')}</td></tr>
        </tbody>
      </table>
      <div class="muted small">Click a cell to take that value. Tags are combined; the removed key is kept as an alias.</div>
      <div class="row">
        <button class="small primary" data-act="accept" onClick={() => { mergeEntries(store.lib, keep.id, drop.id, choice, it.id); store.commit(); store.toast(`Merged into ${keep.key}`, 'ok'); }}>Merge</button>
        <button class="small" data-act="reject" onClick={() => { markNotDuplicate(store.lib, a.id, b.id, false, it.id); store.commit(); }}>Not duplicates</button>
        <button class="small" onClick={() => { markNotDuplicate(store.lib, a.id, b.id, true, it.id); store.commit(); }}>Related versions (keep both)</button>
      </div>
    </div>
  );
}

function SelectionBar({ sel, setSel, pageIds, allIds }: { sel: Set<string>; setSel: (s: Set<string>) => void; pageIds: string[]; allIds?: string[] }) {
  const s = store;
  const keys = [...sel].map((id) => s.lib.entries.find((e) => e.id === id)?.key).filter(Boolean) as string[];
  const del = () => {
    const sample = keys.slice(0, 8).join(', ') + (keys.length > 8 ? `, … (+${keys.length - 8})` : '');
    if (!confirm(`Delete ${sel.size} entries?\n\n${sample}\n\nYou can undo right after, or restore them later from Settings › Deleted entries.`)) return;
    deleteWithUndo([...sel]);
    setSel(new Set());
  };
  const pageAll = pageIds.length > 0 && pageIds.every((id) => sel.has(id));
  return (
    <div class={'selbar' + (sel.size ? ' active' : '')}>
      <button class="small ghost" disabled={!pageIds.length} onClick={() => { const n = new Set(sel); pageIds.forEach((id) => (pageAll ? n.delete(id) : n.add(id))); setSel(n); }}>
        {pageAll ? 'Unselect this page' : 'Select all on this page'}
      </button>
      {allIds && allIds.length > pageIds.length && <button class="small ghost" onClick={() => setSel(new Set([...sel, ...allIds]))}>Select all {allIds.length}</button>}
      {sel.size > 0 && (
        <>
          <span class="small"><b>{sel.size}</b> selected</span>
          <button class="small danger" onClick={del}>Delete selected…</button>
          <button class="small ghost" onClick={() => setSel(new Set())}>Clear</button>
        </>
      )}
    </div>
  );
}

const BROKEN_PAGE = 50;

/** Entries with several independent problems: likely PDF-metadata junk. */
function BrokenView({ sel, setSel, onOpen }: { sel: Set<string>; setSel: (s: Set<string>) => void; onOpen: (id: string) => void }) {
  const s = useStore();
  const [min, setMin] = useState(3);
  const [page, setPage] = useState(0);
  const all = useMemo(() => brokenness(s.lib), [s.tick]);
  const list = all.filter((b) => b.score >= min);
  useEffect(() => setPage(0), [min]);
  const pages = Math.max(1, Math.ceil(list.length / BROKEN_PAGE));
  const cur = Math.min(page, pages - 1);
  const shown = list.slice(cur * BROKEN_PAGE, cur * BROKEN_PAGE + BROKEN_PAGE);
  return (
    <div class="review">
      <div class="toolbar">
        <h2>Likely broken entries</h2>
        <div class="seg">
          {[2, 3, 4].map((m) => <button key={m} class={'small' + (min === m ? ' on' : '')} onClick={() => setMin(m)}>score ≥ {m} ({all.filter((b) => b.score >= m).length})</button>)}
        </div>
      </div>
      <p class="muted small">Score = number of problems (garbage counts 1; missing year, journal or DOI counts ½). Tick the entries that are beyond repair and delete them; deletions can be undone.</p>
      <SelectionBar sel={sel} setSel={setSel} pageIds={shown.map((b) => b.entry.id)} allIds={list.map((b) => b.entry.id)} />
      {!list.length && <div class="empty"><h2>No entries at this level</h2></div>}
      {shown.map((b) => (
        <div key={b.entry.id} class={'card' + (sel.has(b.entry.id) ? ' selected' : '')}>
          <div class="card-head">
            <span class={'conf ' + (b.score >= 4 ? 'low' : b.score >= 3 ? 'medium' : 'high')}>{b.score}</span>
            <span class="small">{b.problems.join(' · ')}</span>
          </div>
          <EntryLine e={b.entry} onOpen={onOpen} />
        </div>
      ))}
      {pages > 1 && (
        <div class="pager">
          <button class="small" disabled={cur === 0} onClick={() => setPage(cur - 1)}>‹ Prev</button>
          <span class="small">Page {cur + 1} of {pages} · {list.length} entries</span>
          <button class="small" disabled={cur >= pages - 1} onClick={() => setPage(cur + 1)}>Next ›</button>
        </div>
      )}
    </div>
  );
}
