import { useEffect, useMemo, useState } from 'preact/hooks';
import { store, useStore } from './store';
import { LibraryView } from './LibraryView';
import { ReviewView } from './ReviewView';
import { EntryEditor } from './EntryEditor';
import { ImportDialog, ExportDialog, SettingsDialog, ChoiceDialog } from './Dialogs';
import { KIND_LABEL, KIND_ORDER } from './util';
import { jobTargets } from '../lib/enrich';
import { brokenness } from '../lib/broken';

export type View = { name: 'library'; tag?: string; flag?: string } | { name: 'review'; kind?: string };

export function App() {
  const s = useStore();
  const [view, setView] = useState<View>({ name: 'library' });
  const [openId, setOpenId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<null | 'import' | 'export' | 'settings'>(null);
  const [exportIds, setExportIds] = useState<string[] | null>(null);

  const lib = s.lib;
  const reviewCounts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const r of lib.review) c[r.kind] = (c[r.kind] ?? 0) + 1;
    return c;
  }, [s.tick]);
  const tags = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of lib.entries) for (const t of e.tags) m.set(t, (m.get(t) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [s.tick]);
  const warnCount = useMemo(() => lib.entries.filter((e) => e.nameWarnings?.length).length, [s.tick]);
  const brokenCount = useMemo(() => brokenness(lib).filter((b) => b.score >= 3).length, [s.tick]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') { setOpenId(null); setDialog(null); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const openExport = (ids: string[] | null) => { setExportIds(ids); setDialog('export'); };

  return (
    <div class="app">
      <header class="top">
        <div class="brand">airbib</div>
        <SyncBadge />
        <div class="spacer" />
        <button onClick={() => setDialog('import')}>Import .bib</button>
        <button onClick={() => openExport(null)} disabled={!lib.entries.length}>Export / cite</button>
        <button class="ghost" onClick={() => setDialog('settings')} title="Settings">Settings</button>
      </header>
      <div class={'body' + (openId ? ' with-drawer' : '')}>
        <nav class="side">
          <a class={view.name === 'library' && !view.tag && !view.flag ? 'on' : ''} onClick={() => setView({ name: 'library' })}>
            Library <span class="count">{lib.entries.length}</span>
          </a>
          {warnCount > 0 && (
            <a class={view.name === 'library' && view.flag === 'names' ? 'on' : ''} onClick={() => setView({ name: 'library', flag: 'names' })}>
              ⚠ Names to double-check <span class="count">{warnCount}</span>
            </a>
          )}
          <a class={view.name === 'review' && !view.kind ? 'on' : ''} onClick={() => setView({ name: 'review' })}>
            Review <span class={'count' + (lib.review.length ? ' hot' : '')}>{lib.review.length}</span>
          </a>
          {brokenCount > 0 && (
            <a class={'sub' + (view.name === 'review' && view.kind === 'broken' ? ' on' : '')} onClick={() => setView({ name: 'review', kind: 'broken' })}>
              Likely broken entries <span class="count">{brokenCount}</span>
            </a>
          )}
          {KIND_ORDER.filter((k) => reviewCounts[k]).map((k) => (
            <a key={k} class={'sub' + (view.name === 'review' && view.kind === k ? ' on' : '')} onClick={() => setView({ name: 'review', kind: k })}>
              {KIND_LABEL[k]} <span class="count">{reviewCounts[k]}</span>
            </a>
          ))}
          <JobsPanel />
          <h4>Tags</h4>
          <div class="taglist">
            {tags.slice(0, 80).map(([tg, n]) => (
              <a key={tg} class={'sub' + (view.name === 'library' && view.tag === tg ? ' on' : '')} onClick={() => setView({ name: 'library', tag: tg })}>
                {tg} <span class="count">{n}</span>
              </a>
            ))}
            {!tags.length && <p class="muted small">Tags appear here once entries have keywords.</p>}
          </div>
          <p class="side-foot small"><a href="./privacy.html" target="_blank" rel="noopener">Privacy policy</a> · <a href="https://github.com/RodViguera/airbib" target="_blank" rel="noopener noreferrer">Source</a></p>
        </nav>
        <main class="main">
          {view.name === 'library'
            ? <LibraryView tag={view.tag} flag={view.flag} openId={openId} onOpen={setOpenId} onExport={openExport} onClearFilter={() => setView({ name: 'library' })} />
            : <ReviewView kind={view.kind} onOpen={setOpenId} />}
        </main>
        {openId && <EntryEditor id={openId} onClose={() => setOpenId(null)} onOpen={setOpenId} />}
      </div>
      {dialog === 'import' && <ImportDialog onClose={() => setDialog(null)} onReview={() => { setDialog(null); setView({ name: 'review' }); }} />}
      {dialog === 'export' && <ExportDialog ids={exportIds} onClose={() => setDialog(null)} />}
      {dialog === 'settings' && <SettingsDialog onClose={() => setDialog(null)} />}
      {s.pendingRemote && <ChoiceDialog />}
      <div class="toasts">
        {s.toasts.map((x) => (
          <div key={x.id} class={'toast ' + x.tone + (x.action ? ' has-action' : '')}>
            {x.text}
            {x.action && <button class="small toast-btn" onClick={() => { x.action!.run(); store.dismissToast(x.id); }}>{x.action.label}</button>}
          </div>
        ))}
      </div>
    </div>
  );
}

function SyncBadge() {
  const s = useStore();
  const [busy, setBusy] = useState(false);
  const connect = async () => {
    setBusy(true);
    try {
      const r = await store.connectDrive();
      store.toast(r === 'loaded' ? 'Library loaded from Google Drive' : r === 'uploaded' ? 'Library saved to Google Drive' : r === 'same' ? 'Connected to Google Drive' : 'Choose which copy to keep', 'ok');
    } catch (e) { store.toast((e as Error).message, 'error'); }
    setBusy(false);
  };
  const sync = s.sync;
  const renew = () => { void store.renew(); };
  if (sync.kind === 'reconnect' || (sync.kind === 'renewing' && !s.drive?.fileId)) {
    return (
      <div class="sync">
        <button class="small" disabled={sync.kind === 'renewing'} onClick={renew} title="Drive reconnects on your first click anywhere in the app">
          {sync.kind === 'renewing' ? 'Reconnecting to Drive…' : 'Reconnect Google Drive'}
        </button>
        <span class="muted small">changes are kept in this browser meanwhile</span>
      </div>
    );
  }
  if (!s.drive?.fileId) {
    return (
      <div class="sync">
        <span class="muted small">Stored in this browser only</span>
        {s.settings.googleClientId
          ? <button class="small" disabled={busy} onClick={connect}>{busy ? 'Connecting…' : 'Connect Google Drive'}</button>
          : <span class="muted small">· add a Google client ID in Settings to sync</span>}
      </div>
    );
  }
  return (
    <div class="sync">
      {sync.kind === 'saving' && <span class="small">Saving to Drive…</span>}
      {sync.kind === 'renewing' && <span class="small">Renewing Google session…</span>}
      {sync.kind === 'saved' && <span class="small ok">✓ Saved to Drive {sync.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
      {sync.kind === 'local' && <span class="small">Drive connected</span>}
      {sync.kind === 'error' && <span class="small err" title={sync.message}>Drive save failed – {sync.message.slice(0, 60)}</span>}
      {sync.kind === 'expired' && <button class="small warn" onClick={renew} title="Your changes are safe in this browser">Session expired – click to sync</button>}
      {sync.kind === 'conflict' && (
        <span class="small err">
          Changed on another device.{' '}
          <button class="small" onClick={() => store.resolveConflict('reload')}>Load Drive copy</button>{' '}
          <button class="small" onClick={() => { if (confirm('Overwrite the Drive copy with this one? Changes made elsewhere will be lost.')) void store.resolveConflict('overwrite'); }}>Keep mine</button>
        </span>
      )}
      {s.drive.folderUrl() && <a class="small" href={s.drive.folderUrl()} target="_blank" rel="noopener noreferrer">Open folder</a>}
    </div>
  );
}

function JobsPanel() {
  const s = useStore();
  const lib = s.lib;
  const refreshN = useMemo(() => jobTargets(lib, 'refresh').length, [s.tick]);
  const searchN = useMemo(() => jobTargets(lib, 'search').length, [s.tick]);
  const p = s.progress;
  const start = (job: 'refresh' | 'search') => {
    if (!s.settings.email) store.toast('Tip: add your e-mail in Settings – Crossref gives faster service to identified users.', 'info');
    void store.runner.run(lib, job, jobTargets(lib, job));
  };
  return (
    <div class="jobs">
      <h4>Online check</h4>
      {p?.running ? (
        <div>
          <div class="small">{p.job === 'refresh' ? 'Checking DOIs & names' : 'Searching DOIs'}: {p.done}/{p.total}</div>
          <progress max={p.total} value={p.done} />
          <div class="small muted">{p.added} new review items{p.errors ? ` · ${p.errors} errors` : ''}</div>
          <button class="small" onClick={() => store.runner.stop()}>Pause</button>
        </div>
      ) : (
        <div class="stack">
          <button class="small" disabled={!refreshN} onClick={() => start('refresh')} title="Fetch Crossref metadata for entries with a DOI; fill missing fields; propose full names for initials">
            Check entries with DOI ({refreshN})
          </button>
          <button class="small" disabled={!searchN} onClick={() => start('search')} title="Search Crossref by title/author/year for entries without a DOI">
            Find missing DOIs ({searchN})
          </button>
          {p && !p.running && p.total > 0 && (
            <div class="small muted">Last run: {p.done}/{p.total}, {p.added} items{p.errors ? `, ${p.errors} errors` : ''}{p.lastError ? ` – ${p.lastError}` : ''}</div>
          )}
        </div>
      )}
    </div>
  );
}
