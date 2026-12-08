import { useEffect, useMemo, useState } from 'preact/hooks';
import { store, useStore } from './store';
import { ENTRY_TYPES, bibOptions, t } from './util';
import type { Entry } from '../lib/model';
import { entryToBibtex, splitTags } from '../lib/model';
import type { Person } from '../lib/names';
import { parseAuthors, personDisplay } from '../lib/names';
import { baseKey, uniqueKey } from '../lib/keys';
import { verifyNames } from '../lib/actions';
import { deleteWithUndo } from './ReviewView';
import { processEntry } from '../lib/enrich';
import { normalizeDoi, doiUrl } from '../lib/doi';
import { pdfUrl } from '../lib/storage';
import { runChecks } from '../lib/checks';
import { formatBibliography, copyRich } from '../lib/csl';

const MAIN_FIELDS: Record<string, string[]> = {
  article: ['title', 'journal', 'year', 'month', 'volume', 'number', 'pages', 'publisher', 'doi', 'url'],
  inproceedings: ['title', 'booktitle', 'year', 'month', 'pages', 'organization', 'publisher', 'address', 'doi', 'url'],
  book: ['title', 'publisher', 'year', 'edition', 'address', 'isbn', 'doi', 'url'],
  incollection: ['title', 'booktitle', 'publisher', 'year', 'pages', 'chapter', 'address', 'doi', 'url'],
  techreport: ['title', 'institution', 'year', 'number', 'type', 'address', 'doi', 'url'],
  phdthesis: ['title', 'school', 'year', 'address', 'doi', 'url'],
  default: ['title', 'howpublished', 'year', 'publisher', 'note', 'doi', 'url'],
};

const clone = (e: Entry): Entry => JSON.parse(JSON.stringify(e));

export function EntryEditor(props: { id: string; onClose: () => void; onOpen: (id: string) => void }) {
  const s = useStore();
  const entry = s.lib.entries.find((e) => e.id === props.id);
  const [d, setD] = useState<Entry | null>(entry ? clone(entry) : null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  const [newField, setNewField] = useState('');
  const [tagText, setTagText] = useState('');

  useEffect(() => { setD(entry ? clone(entry) : null); setDirty(false); }, [props.id, entry?.modified]);
  const allTags = useMemo(() => [...new Set(s.lib.entries.flatMap((e) => e.tags))].sort(), [s.tick]);
  const reviewItems = s.lib.review.filter((r) => r.entryIds.includes(props.id));

  if (!entry || !d) return null;
  const upd = (fn: (x: Entry) => void) => { const n = clone(d); fn(n); setD(n); setDirty(true); };
  const keyTaken = s.lib.entries.some((e) => e.id !== d.id && e.key === d.key);
  const main = MAIN_FIELDS[d.type] ?? MAIN_FIELDS.default;
  const extra = Object.keys(d.fields).filter((f) => !main.includes(f) && f !== 'abstract');

  const save = () => {
    if (!d.key.trim()) { store.toast('The citation key cannot be empty', 'error'); return; }
    if (/[\s,{}"#%'()=\\]/.test(d.key)) { store.toast('Keys cannot contain spaces or , { } " # % \' ( ) = \\', 'error'); return; }
    const tagsFromText = splitTags(tagText);
    d.tags = [...new Set([...d.tags, ...tagsFromText])];
    for (const f of Object.keys(d.fields)) if (!d.fields[f].trim()) delete d.fields[f];
    if (d.fields.doi) d.fields.doi = normalizeDoi(d.fields.doi) ?? d.fields.doi;
    d.modified = new Date().toISOString();
    const idx = s.lib.entries.findIndex((e) => e.id === d.id);
    s.lib.entries[idx] = d;
    runChecks(s.lib, [d.id]); // edits can fix (or introduce) title/year/author problems
    setTagText(''); setDirty(false);
    store.commit();
  };
  const close = () => { if (dirty && !confirm('Discard unsaved changes?')) return; props.onClose(); };

  const refresh = async () => {
    if (dirty) save();
    setBusy('Checking DOI…');
    try {
      const e = s.lib.entries.find((x) => x.id === props.id)!;
      const items = await processEntry(s.lib, e, 'refresh');
      store.commit();
      store.toast(items.length ? `${items.length} suggestion(s) added to Review` : 'Up to date with the DOI record', 'ok');
    } catch (e) { store.toast((e as Error).message, 'error'); }
    setBusy('');
  };

  const attachPdf = async (file: File) => {
    if (!s.drive?.fileId) { store.toast('Connect Google Drive first – PDFs are stored in your Drive folder.', 'error'); return; }
    setBusy('Uploading PDF…');
    try {
      const folder = await s.drive.ensureSubfolder('pdfs');
      const name = `${d.key}.pdf`;
      const id = await s.drive.createFile(name, 'application/pdf', file, folder);
      const e = s.lib.entries.find((x) => x.id === props.id)!;
      e.pdf = { driveId: id, name }; e.modified = new Date().toISOString();
      store.commit(); store.toast('PDF uploaded to Drive', 'ok');
    } catch (e) { store.toast((e as Error).message, 'error'); }
    setBusy('');
  };

  const copyBib = async () => { await navigator.clipboard.writeText(entryToBibtex(d, bibOptions(s.settings))); store.toast('BibTeX copied', 'ok'); };
  const copyRef = async () => {
    try {
      const [html, text] = await Promise.all([formatBibliography([d], s.settings.style, 'html'), formatBibliography([d], s.settings.style, 'text')]);
      await copyRich(html, text.trim()); store.toast('Reference copied', 'ok');
    } catch (e) { store.toast((e as Error).message, 'error'); }
  };

  const doi = normalizeDoi(d.fields.doi || '');

  return (
    <aside class="drawer">
      <div class="drawer-head">
        <select value={d.type} onChange={(ev) => upd((x) => { x.type = (ev.target as HTMLSelectElement).value; })}>
          {[...new Set([d.type, ...ENTRY_TYPES])].map((ty) => <option key={ty} value={ty}>{ty}</option>)}
        </select>
        <div class="spacer" />
        {dirty && <button class="primary small" onClick={save}>Save</button>}
        <button class="ghost small" onClick={close} title="Close (Esc)">✕</button>
      </div>
      <div class="drawer-body">
        {busy && <div class="busy small">{busy}</div>}
        {reviewItems.length > 0 && <div class="note small">● {reviewItems.length} item(s) for this entry in Review: {reviewItems.map((r) => r.summary).join(' | ').slice(0, 200)}</div>}

        <label class="field">
          <span>Key</span>
          <div class="row">
            <input class={keyTaken ? 'bad' : ''} value={d.key} onInput={(ev) => upd((x) => { x.key = (ev.target as HTMLInputElement).value.trim(); })} />
            <button class="small" title="Generate from author/year/title" onClick={() => upd((x) => { x.key = uniqueKey(baseKey(x), new Set(s.lib.entries.filter((e) => e.id !== x.id).map((e) => e.key))); })}>↻</button>
          </div>
          {keyTaken && <em class="err small">Another entry already uses this key</em>}
          {d.fields.ids && <em class="muted small">Old keys kept as aliases (biblatex <code>ids</code>): {d.fields.ids}</em>}
        </label>

        <PersonsEditor label="Authors" raw={d.rawNames?.authors} persons={d.authors} onChange={(ps) => upd((x) => { x.authors = ps; if (x.rawNames) delete x.rawNames.authors; })} warnings={d.nameWarnings?.filter((w) => w.role === 'author')} />
        {(d.editors.length > 0 || d.type === 'book' || d.type === 'incollection') && (
          <PersonsEditor label="Editors" raw={d.rawNames?.editors} persons={d.editors} onChange={(ps) => upd((x) => { x.editors = ps; if (x.rawNames) delete x.rawNames.editors; })} />
        )}
        {d.nameWarnings?.length ? (
          <div class="warnbox small">
            <b>⚠ Names expanded from initials – please double-check:</b>
            <ul>
              {d.nameWarnings.map((w, k) => (
                <li key={k}>
                  {w.previous} → {personDisplay((w.role === 'author' ? d.authors : d.editors)[w.index] ?? { family: '?', given: '' })}{' '}
                  (sources: {w.sources.map((src, j) => <span key={j}>{j > 0 && ', '}<a href={src.url} target="_blank" rel="noopener noreferrer">{src.source}</a></span>)})
                </li>
              ))}
            </ul>
            <button class="small" onClick={() => { verifyNames(s.lib, entry); store.commit(); }}>I checked these – mark as verified</button>
          </div>
        ) : null}

        {main.map((f) => (
          <FieldInput key={f} name={f} value={d.fields[f] ?? ''} prov={d.provenance?.[f]?.source} onInput={(v) => upd((x) => { x.fields[f] = v; })} multiline={f === 'title'} />
        ))}
        {doi && <div class="small"><a href={doiUrl(doi)} target="_blank" rel="noopener noreferrer">Open DOI page ↗</a> · <button class="link small" onClick={refresh} disabled={!!busy}>Check against DOI record</button></div>}
        {extra.map((f) => (
          <FieldInput key={f} name={f} value={d.fields[f]} prov={d.provenance?.[f]?.source} onInput={(v) => upd((x) => { x.fields[f] = v; })} onRemove={() => upd((x) => { delete x.fields[f]; })} />
        ))}
        <div class="row">
          <input placeholder="add field (e.g. note)" value={newField} onInput={(ev) => setNewField((ev.target as HTMLInputElement).value.toLowerCase().replace(/[^a-z0-9_-]/g, ''))} />
          <button class="small" disabled={!newField || newField in d.fields} onClick={() => { upd((x) => { x.fields[newField] = ' '; }); setNewField(''); }}>Add field</button>
        </div>

        <label class="field">
          <span>Tags</span>
          <div class="tags edit">
            {d.tags.map((tg) => <span key={tg} class="tag">{tg} <button class="link" onClick={() => upd((x) => { x.tags = x.tags.filter((y) => y !== tg); })}>×</button></span>)}
          </div>
          <input list="all-tags" placeholder="add tags, comma separated" value={tagText}
            onInput={(ev) => { setTagText((ev.target as HTMLInputElement).value); setDirty(true); }}
            onKeyDown={(ev) => { if (ev.key === 'Enter') { ev.preventDefault(); const nt = splitTags(tagText); upd((x) => { x.tags = [...new Set([...x.tags, ...nt])]; }); setTagText(''); } }} />
          <datalist id="all-tags">{allTags.map((tg) => <option key={tg} value={tg} />)}</datalist>
        </label>

        <FieldInput name="abstract" value={d.fields.abstract ?? ''} prov={d.provenance?.abstract?.source} onInput={(v) => upd((x) => { x.fields.abstract = v; })} multiline />

        <div class="field">
          <span>PDF</span>
          {d.pdf ? (
            <div class="row small">
              <a href={pdfUrl(d.pdf.driveId)} target="_blank" rel="noopener noreferrer">📄 {d.pdf.name}</a>
              <button class="link small" onClick={() => upd((x) => { delete x.pdf; })}>unlink</button>
            </div>
          ) : (
            <input type="file" accept="application/pdf" disabled={!s.drive?.fileId} title={s.drive?.fileId ? '' : 'Connect Google Drive to attach PDFs'}
              onChange={(ev) => { const f = (ev.target as HTMLInputElement).files?.[0]; if (f) void attachPdf(f); }} />
          )}
          {!s.drive?.fileId && !d.pdf && <em class="muted small">Connect Google Drive to attach PDFs.</em>}
        </div>

        <div class="row wrap actions">
          <button class="small" onClick={copyBib}>Copy BibTeX</button>
          <button class="small" onClick={copyRef}>Copy reference</button>
          <div class="spacer" />
          <button class="small danger" onClick={() => { if (confirm(`Delete ${d.key}?`)) { deleteWithUndo([d.id]); props.onClose(); } }}>Delete</button>
        </div>
        <details class="small">
          <summary>BibTeX preview</summary>
          <pre class="bib">{entryToBibtex(d, bibOptions(s.settings))}</pre>
        </details>
        {d.related?.length ? (
          <div class="small">Related versions: {d.related.map((r) => { const e = s.lib.entries.find((x) => x.id === r); return e ? <button key={r} class="link small" onClick={() => props.onOpen(r)}>{e.key}</button> : null; })}</div>
        ) : null}
        <div class="muted small">Added {new Date(d.added).toLocaleDateString()} · modified {new Date(d.modified).toLocaleString()}</div>
      </div>
    </aside>
  );
}

function FieldInput(props: { name: string; value: string; prov?: string; multiline?: boolean; onInput: (v: string) => void; onRemove?: () => void }) {
  const preview = t(props.value);
  return (
    <label class="field">
      <span>{props.name}{props.prov && <em class="prov" title={`Filled from ${props.prov}`}> · {props.prov}</em>}
        {props.onRemove && <button class="link small" onClick={(ev) => { ev.preventDefault(); props.onRemove!(); }}>remove</button>}</span>
      {props.multiline
        ? <textarea rows={props.name === 'abstract' ? 5 : 2} value={props.value} onInput={(ev) => props.onInput((ev.target as HTMLTextAreaElement).value)} />
        : <input value={props.value} onInput={(ev) => props.onInput((ev.target as HTMLInputElement).value)} />}
      {preview !== props.value.trim() && /[\\{$]/.test(props.value) && <em class="muted small">→ {preview}</em>}
    </label>
  );
}

function PersonsEditor(props: { label: string; persons: Person[]; raw?: string; onChange: (p: Person[]) => void; warnings?: Entry['nameWarnings'] }) {
  const [bulk, setBulk] = useState<string | null>(null);
  const ps = props.persons;
  const set = (i: number, p: Partial<Person>) => props.onChange(ps.map((x, k) => (k === i ? { ...x, ...p } : x)));
  const move = (i: number, dir: -1 | 1) => { const n = [...ps]; const j = i + dir; if (j < 0 || j >= n.length) return; [n[i], n[j]] = [n[j], n[i]]; props.onChange(n); };
  return (
    <div class="field persons">
      <span>{props.label} <button class="link small" onClick={() => setBulk(bulk === null ? ps.map((p) => `${p.particle ? p.particle + ' ' : ''}${p.family}${p.given ? ', ' + p.given : ''}`).join(' and ') : null)}>{bulk === null ? 'edit as text' : 'cancel'}</button></span>
      {props.raw && <div class="warnbox small">This list was not in BibTeX format and is kept verbatim until fixed: <code>{props.raw}</code><br />Resolve it in Review › Malformed author lists, or edit the names below.</div>}
      {bulk !== null ? (
        <div>
          <textarea rows={3} value={bulk} onInput={(ev) => setBulk((ev.target as HTMLTextAreaElement).value)} />
          <div class="muted small">BibTeX syntax: <code>Family, Given and Family, Given</code></div>
          <button class="small" onClick={() => { props.onChange(parseAuthors(bulk).persons); setBulk(null); }}>Apply</button>
        </div>
      ) : (
        <>
          {ps.map((p, i) => (
            <div key={i} class={'person' + (props.warnings?.some((w) => w.index === i) ? ' warned' : '')}>
              <input placeholder="family" value={(p.particle ? p.particle + ' ' : '') + p.family} onInput={(ev) => set(i, { family: (ev.target as HTMLInputElement).value, particle: undefined })} />
              <input placeholder="given" value={p.given} onInput={(ev) => set(i, { given: (ev.target as HTMLInputElement).value })} />
              {p.orcid && <a class="small" href={`https://orcid.org/${p.orcid}`} target="_blank" rel="noopener noreferrer" title={`ORCID ${p.orcid}`}>iD</a>}
              <button class="link small" onClick={() => move(i, -1)} title="Move up">↑</button>
              <button class="link small" onClick={() => props.onChange(ps.filter((_, k) => k !== i))} title="Remove">×</button>
            </div>
          ))}
          <button class="link small" onClick={() => props.onChange([...ps, { family: '', given: '' }])}>+ add</button>
        </>
      )}
    </div>
  );
}
