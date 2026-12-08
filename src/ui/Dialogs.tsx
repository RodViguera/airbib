import { useEffect, useMemo, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { store, useStore } from './store';
import { bibOptions, download, KIND_LABEL } from './util';
import { importBibtex, type ImportReport } from '../lib/cleanup';
import { libraryToBibtex, emptyLibrary, type Library } from '../lib/model';
import { STYLES, formatBibliography, formatCitation, copyRich, entryToCsl } from '../lib/csl';
import { migrate, AuthExpiredError } from '../lib/storage';
import { restoreEntries } from '../lib/actions';

function Modal(props: { title: string; onClose: () => void; children: ComponentChildren; wide?: boolean }) {
  return (
    <div class="modal-bg" onClick={props.onClose}>
      <div class={'modal' + (props.wide ? ' wide' : '')} onClick={(e) => e.stopPropagation()} role="dialog" aria-label={props.title}>
        <div class="modal-head"><h3>{props.title}</h3><button class="ghost small" onClick={props.onClose}>✕</button></div>
        <div class="modal-body">{props.children}</div>
      </div>
    </div>
  );
}

export function ImportDialog(props: { onClose: () => void; onReview: () => void }) {
  const s = useStore();
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<ImportReport | null>(null);
  const [paste, setPaste] = useState('');

  const run = async (text: string, name: string) => {
    if (s.lib.entries.length && !confirm(`Add the entries from ${name} to your existing ${s.lib.entries.length} entries? Duplicates will be detected for review, not merged.`)) return;
    setBusy(true);
    await new Promise((r) => setTimeout(r, 30)); // let the spinner render
    try {
      const { report } = importBibtex(text, name, s.lib);
      setReport(report);
      store.commit();
      if (s.drive?.fileId) {
        try {
          const folder = await s.drive.ensureSubfolder('original-imports');
          await s.drive.createFile(`${new Date().toISOString().slice(0, 10)} ${name}`, 'text/plain', new Blob([text], { type: 'text/plain' }), folder);
          store.toast('Original file saved untouched in Drive › airbib › original-imports', 'ok');
        } catch (e) { store.toast(`Could not save the original file to Drive: ${(e as Error).message}`, 'error'); }
      } else {
        store.toast('Keep your original .bib file – it is not copied to Drive until Drive is connected.', 'info');
      }
    } catch (e) { store.toast((e as Error).message, 'error'); }
    setBusy(false);
  };

  return (
    <Modal title="Import a BibTeX library" onClose={props.onClose} wide>
      {!report ? (
        <div class="stack">
          <p class="small">Your file is read in this browser. Automatic fixes: formatting (page dashes, months, entity codes, DOI prefixes), journal-name variants, removal of PDF file links. Everything else – duplicates, names, suspicious values – goes to Review for you to decide.</p>
          <input type="file" accept=".bib,.bibtex,.txt" disabled={busy} onChange={async (ev) => {
            const f = (ev.target as HTMLInputElement).files?.[0];
            if (f) await run(await f.text(), f.name);
          }} />
          <details><summary class="small">…or paste BibTeX</summary>
            <textarea rows={6} value={paste} onInput={(ev) => setPaste((ev.target as HTMLTextAreaElement).value)} />
            <button class="small" disabled={!paste.trim() || busy} onClick={() => run(paste, 'pasted.bib')}>Import pasted text</button>
          </details>
          {busy && <div class="busy">Importing…</div>}
        </div>
      ) : (
        <div class="stack">
          <p><b>{report.parsed}</b> entries imported from {report.file}.{report.parseErrors.length ? ` ${report.parseErrors.length} parts of the file could not be read (listed below).` : ''}</p>
          <table class="diff"><tbody>
            {report.removedFileLinks > 0 && <tr><th>PDF links removed</th><td>{report.removedFileLinks}</td></tr>}
            {Object.entries(report.fixes).map(([k, v]) => <tr key={k}><th>{k}</th><td>{v}</td></tr>)}
          </tbody></table>
          {report.journalMerges.length > 0 && (
            <details><summary class="small">Journal names unified ({report.journalMerges.length})</summary>
              <ul class="small">{report.journalMerges.map((m, k) => <li key={k}>{m.from} → <b>{m.to}</b> ({m.count})</li>)}</ul>
            </details>
          )}
          <h4>For you to review</h4>
          <ul class="small">{Object.entries(report.review).map(([k, v]) => <li key={k}>{KIND_LABEL[k] ?? k}: {v}</li>)}</ul>
          {report.parseErrors.length > 0 && <details><summary class="small err">Unreadable parts</summary><ul class="small">{report.parseErrors.map((e, k) => <li key={k}>line {e.line}: {e.message}</li>)}</ul></details>}
          <p class="small">Next: use <b>Online check</b> in the sidebar – “Check entries with DOI” refreshes metadata and proposes full names; “Find missing DOIs” searches Crossref. Both only create suggestions.</p>
          <div class="row"><button class="primary" onClick={props.onReview}>Go to Review</button><button onClick={props.onClose}>Close</button></div>
        </div>
      )}
    </Modal>
  );
}

export function ExportDialog(props: { ids: string[] | null; onClose: () => void }) {
  const s = useStore();
  const entries = useMemo(() => (props.ids ? s.lib.entries.filter((e) => props.ids!.includes(e.id)) : s.lib.entries), [props.ids, s.tick]);
  const [style, setStyle] = useState(s.settings.style);
  const [preview, setPreview] = useState('');
  const [busy, setBusy] = useState(false);
  const dupKeys = useMemo(() => {
    const seen = new Map<string, number>();
    entries.forEach((e) => seen.set(e.key, (seen.get(e.key) ?? 0) + 1));
    return [...seen].filter(([, n]) => n > 1).map(([k]) => k);
  }, [entries]);
  const rawPending = entries.filter((e) => e.rawNames).length;
  const big = entries.length > 300;

  useEffect(() => {
    if (big) { setPreview(''); return; }
    let live = true;
    setBusy(true);
    formatBibliography(entries.slice(0, 50), style, 'text')
      .then((x) => { if (live) setPreview(x); })
      .catch((e) => { if (live) setPreview(`Could not format: ${(e as Error).message}`); })
      .finally(() => live && setBusy(false));
    return () => { live = false; };
  }, [entries, style]);

  const stamp = new Date().toISOString().slice(0, 10);
  const copyBib = async () => {
    setBusy(true);
    try {
      const [html, text] = await Promise.all([formatBibliography(entries, style, 'html'), formatBibliography(entries, style, 'text')]);
      await copyRich(html, text.trim());
      store.toast('Bibliography copied – paste it into Word or Google Docs', 'ok');
    } catch (e) { store.toast((e as Error).message, 'error'); }
    setBusy(false);
  };
  const copyCite = async () => {
    try { const c = await formatCitation(entries, style); await navigator.clipboard.writeText(c); store.toast(`Copied ${c}`, 'ok'); } catch (e) { store.toast((e as Error).message, 'error'); }
  };
  const copyKeys = async () => { await navigator.clipboard.writeText(`\\cite{${entries.map((e) => e.key).join(',')}}`); store.toast('\\cite{…} copied', 'ok'); };

  return (
    <Modal title={`Export / cite – ${entries.length} entries`} onClose={props.onClose} wide>
      <div class="stack">
        {dupKeys.length > 0 && <div class="warnbox small">⚠ {dupKeys.length} duplicate keys in this set ({dupKeys.slice(0, 5).join(', ')}{dupKeys.length > 5 ? '…' : ''}). LaTeX will use only one of each – resolve them in Review › Duplicate keys.</div>}
        {rawPending > 0 && <div class="warnbox small">⚠ {rawPending} entries still have malformed author lists (exported as-is).</div>}
        <h4>For LaTeX / Overleaf</h4>
        <label class="row small" title="Abstracts stay in your library either way; LaTeX and Overleaf don't use them">
          <input type="checkbox" checked={s.settings.bibIncludeAbstract} onChange={(ev) => store.updateSettings({ bibIncludeAbstract: (ev.target as HTMLInputElement).checked })} />
          Include abstracts in the .bib (makes the file much larger; LaTeX doesn't use them)
        </label>
        <div class="row wrap">
          <button class="primary" onClick={() => download(`airbib-${stamp}.bib`, libraryToBibtex(entries, bibOptions(s.settings)), 'application/x-bibtex')}>Download .bib</button>
          <button onClick={async () => { await navigator.clipboard.writeText(libraryToBibtex(entries, bibOptions(s.settings))); store.toast('BibTeX copied', 'ok'); }}>Copy BibTeX</button>
          <button onClick={copyKeys}>Copy \cite{'{…}'}</button>
        </div>
        <p class="muted small">In Overleaf: upload the .bib (or replace the existing one). Keys are unchanged from your library.</p>
        <PublishBib />
        <h4>For Word / Google Docs</h4>
        <div class="row wrap">
          <select value={style} onChange={(ev) => { const v = (ev.target as HTMLSelectElement).value; setStyle(v); store.updateSettings({ style: v }); }}>
            {STYLES.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
          </select>
          <button class="primary" disabled={busy} onClick={copyBib}>Copy formatted bibliography</button>
          <button onClick={copyCite}>Copy in-text citation</button>
        </div>
        {big ? <p class="muted small">Preview hidden for large sets.</p> : <pre class="preview">{busy && !preview ? 'Formatting…' : preview}{entries.length > 50 ? '\n…' : ''}</pre>}
        <h4>Other formats</h4>
        <div class="row wrap">
          <button class="small" onClick={() => download(`airbib-${stamp}.json`, JSON.stringify(entries.map(entryToCsl), null, 1), 'application/json')}>CSL-JSON (Zotero, Pandoc)</button>
        </div>
      </div>
    </Modal>
  );
}

/** Overwrites airbib/airbib-library.bib on Drive with the whole library; the link stays the same. */
function PublishBib() {
  const s = useStore();
  const [busy, setBusy] = useState(false);
  const total = s.lib.entries.length;
  const url = s.settings.bibUrl;
  const at = s.settings.bibPublishedAt ? new Date(s.settings.bibPublishedAt) : null;

  const publish = async () => {
    if (!s.drive?.fileId) return;
    if (!url && !confirm('This saves airbib-library.bib in your Drive airbib folder and makes it readable (not editable) by anyone who has the link, so Overleaf can fetch it. Continue?')) return;
    setBusy(true);
    try {
      const r = await s.drive.publishBib(libraryToBibtex(s.lib.entries, bibOptions(s.settings)));
      store.updateSettings({ bibUrl: r.url, bibPublishedAt: new Date().toISOString() });
      store.toast(r.created ? 'airbib-library.bib created on Drive – copy the link into Overleaf once' : 'airbib-library.bib updated on Drive – click Refresh on the file in Overleaf', 'ok');
    } catch (e) {
      // Expired token: the click already started a renewal, so asking for one more click is the recovery.
      store.toast(e instanceof AuthExpiredError ? 'Google session renewed – click Publish again' : `Could not publish the .bib: ${(e as Error).message}`, 'error');
    }
    setBusy(false);
  };
  const copy = async () => { await navigator.clipboard.writeText(url); store.toast('Link copied – in Overleaf: New file › From external URL', 'ok'); };

  if (!s.drive?.fileId) return <p class="muted small">Connect Google Drive to publish a .bib that Overleaf can link to.</p>;
  return (
    <div class="stack">
      <div class="row wrap">
        <button disabled={busy} onClick={publish}>{busy ? 'Publishing…' : `Publish .bib to Drive (all ${total})`}</button>
        {url && <button class="small" onClick={copy}>Copy Overleaf link</button>}
        {at && <span class="muted small">Last published {at.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</span>}
      </div>
      <p class="muted small">Always the whole library, whatever is selected here. The file is overwritten in place, so the link never changes; in Overleaf add it once (New file › From external URL, name it <code>bib.bib</code>) and click Refresh after each publish.</p>
    </div>
  );
}

export function SettingsDialog(props: { onClose: () => void }) {
  const s = useStore();
  const [email, setEmail] = useState(s.settings.email);
  const [oa, setOa] = useState(s.settings.openAlexKey);
  const [cid, setCid] = useState(s.settings.googleClientId);
  const save = () => {
    store.updateSettings({ email: email.trim(), openAlexKey: oa.trim(), googleClientId: cid.trim() });
    store.toast('Settings saved (this browser only)', 'ok');
    props.onClose();
  };
  const restore = async (f: File) => {
    try {
      const lib = migrate(JSON.parse(await f.text()) as Library);
      if (!Array.isArray(lib.entries)) throw new Error('Not an airbib backup');
      if (!confirm(`Replace the current library (${s.lib.entries.length} entries) with the backup (${lib.entries.length} entries)?`)) return;
      store.lib = lib; store.commit(); store.toast('Backup restored', 'ok');
    } catch (e) { store.toast(`Restore failed: ${(e as Error).message}`, 'error'); }
  };
  return (
    <Modal title="Settings" onClose={props.onClose}>
      <div class="stack">
        <p class="muted small">Settings stay in this browser and are never written to your Drive library.</p>
        <label class="field"><span>Your e-mail (sent to Crossref/OpenAlex as a contact – gives faster, politer access)</span>
          <input type="email" value={email} onInput={(e) => setEmail((e.target as HTMLInputElement).value)} /></label>
        <label class="field"><span>OpenAlex API key (optional, free at <a href="https://openalex.org/settings/api" target="_blank" rel="noopener noreferrer">openalex.org</a>; used only to look up author names)</span>
          <input value={oa} onInput={(e) => setOa((e.target as HTMLInputElement).value)} /></label>
        <label class="field"><span>Google OAuth client ID</span>
          <input value={cid} placeholder="…apps.googleusercontent.com" onInput={(e) => setCid((e.target as HTMLInputElement).value)} /></label>
        <div class="row"><button class="primary" onClick={save}>Save settings</button></div>
        <h4>Google Drive</h4>
        {s.drive?.fileId ? (
          <div class="row"><span class="small">Connected – library file <code>airbib/airbib-library.json</code></span><button class="small" onClick={() => store.disconnectDrive()}>Disconnect</button></div>
        ) : <p class="small muted">Not connected. Use “Connect Google Drive” in the top bar.</p>}
        <h4>Deleted entries</h4>
        {(s.lib.trash?.length ?? 0) > 0 ? (
          <div class="row wrap">
            <span class="small">{s.lib.trash!.length} deleted entries are kept in the bin (latest {new Date(s.lib.trash![s.lib.trash!.length - 1].at).toLocaleString()}).</span>
            <button class="small" onClick={() => { const n = restoreEntries(s.lib); store.commit(); store.toast(`Restored ${n} entries`, 'ok'); }}>Restore all</button>
            <button class="small danger" onClick={() => { if (confirm('Empty the bin? Those entries will be gone for good.')) { s.lib.trash = []; store.commit(); } }}>Empty bin</button>
          </div>
        ) : <p class="small muted">The bin is empty.</p>}
        <h4>Backups</h4>
        <div class="row wrap">
          <button class="small" onClick={() => download(`airbib-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(s.lib), 'application/json')}>Download full backup (JSON)</button>
          <label class="small filebtn">Restore backup… <input type="file" accept=".json" onChange={(e) => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) void restore(f); }} /></label>
          <button class="small danger" onClick={() => { if (confirm('Erase the library stored in this browser? (Drive copy is not touched.)')) { store.lib = emptyLibrary(); store.commit(); } }}>Clear local library</button>
        </div>
        <p class="muted small">airbib is MIT-licensed. Citation formatting uses citeproc-js (CPAL-1.0) and CSL styles (CC BY-SA 3.0) from the Citation Style Language project. Metadata from Crossref, doi.org, ORCID and OpenAlex. <a href="./privacy.html" target="_blank" rel="noopener">Privacy policy</a> · <a href="https://github.com/RodViguera/airbib" target="_blank" rel="noopener noreferrer">Source code</a></p>
      </div>
    </Modal>
  );
}

export function ChoiceDialog() {
  const s = useStore();
  const r = s.pendingRemote!;
  return (
    <Modal title="Two different libraries" onClose={() => undefined}>
      <p>This browser has a library ({s.lib.entries.length} entries, changed {new Date(s.lib.meta.modified).toLocaleString()}) that is newer than the one on Google Drive ({r.entries.length} entries, changed {new Date(r.meta.modified).toLocaleString()}).</p>
      <div class="row">
        <button class="primary" onClick={() => store.resolveChoice('local')}>Keep this browser's (upload to Drive)</button>
        <button onClick={() => store.resolveChoice('drive')}>Use Drive's</button>
      </div>
      <p class="muted small">Tip: download a backup from Settings first if unsure.</p>
    </Modal>
  );
}
