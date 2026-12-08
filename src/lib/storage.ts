// Storage: an IndexedDB copy in this browser (always) + Google Drive (when connected).
// Drive access uses the narrow drive.file scope: the app only sees files it created.
import type { Library } from './model';
import { emptyLibrary } from './model';

// ---------------- IndexedDB (local cache / local-only mode) ----------------

const DB = 'airbib', STORE = 'kv';

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export async function localGet<T>(key: string): Promise<T | undefined> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const r = db.transaction(STORE).objectStore(STORE).get(key);
    r.onsuccess = () => resolve(r.result as T | undefined);
    r.onerror = () => reject(r.error);
  });
}

export async function localSet(key: string, value: unknown): Promise<void> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadLocalLibrary(): Promise<Library> {
  const lib = await localGet<Library>('library');
  return lib && lib.version === 1 ? migrate(lib) : emptyLibrary();
}

export function migrate(lib: Library): Library {
  lib.review ??= []; lib.notDuplicates ??= []; lib.jobs ??= {}; lib.importLog ??= []; lib.trash ??= [];
  return lib;
}

// ---------------- per-device settings (never synced: may hold API keys) ----------------

export interface Settings {
  email: string;            // Crossref polite pool contact
  openAlexKey: string;
  googleClientId: string;
  style: string;
  driveConnectedOnce: boolean;
  /** library meta.modified value last known to be identical on Drive (to tell who changed what after a reload) */
  lastSyncedModified: string;
  /** write abstracts into exported .bib files (they always stay in the library) */
  bibIncludeAbstract: boolean;
  /** Overleaf download link of the published .bib (same link after every update) */
  bibUrl: string;
  bibPublishedAt: string;
}

export const DEFAULT_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '';

export function loadSettings(): Settings {
  let s: Partial<Settings> = {};
  try { s = JSON.parse(localStorage.getItem('airbib-settings') || '{}'); } catch { /* corrupt or blocked storage: start from defaults */ }
  return {
    email: s.email ?? '', openAlexKey: s.openAlexKey ?? '', googleClientId: s.googleClientId || DEFAULT_CLIENT_ID,
    style: s.style ?? 'apa', driveConnectedOnce: s.driveConnectedOnce ?? false,
    lastSyncedModified: s.lastSyncedModified ?? '',
    bibIncludeAbstract: s.bibIncludeAbstract ?? false,
    bibUrl: s.bibUrl ?? '', bibPublishedAt: s.bibPublishedAt ?? '',
  };
}

export function saveSettings(s: Settings) {
  try { localStorage.setItem('airbib-settings', JSON.stringify(s)); } catch { /* storage unavailable (private mode): settings last for this session only */ }
}

// ---------------- Google Drive ----------------

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER = 'airbib';
const LIB_FILE = 'airbib-library.json';

interface TokenResponse { access_token?: string; expires_in?: number; error?: string; error_description?: string }
interface TokenClient { requestAccessToken: (o?: { prompt?: string }) => void; callback: (r: TokenResponse) => void }
declare global {
  interface Window { google?: { accounts: { oauth2: { initTokenClient: (o: Record<string, unknown>) => TokenClient; revoke: (t: string, cb: () => void) => void } } } }
}

export class DriveConflictError extends Error {}
/** The 1-hour Google token ran out; the user must click to reconnect (popups need a click). */
export class AuthExpiredError extends Error { constructor() { super('Google session expired – it renews on your next click.'); } }

export class Drive {
  private token = '';          // kept in memory only, never written to storage
  private expires = 0;
  private client: TokenClient | null = null;
  private pending: { resolve: (t: string) => void; reject: (e: Error) => void } | null = null;
  folderId = '';
  fileId = '';
  version = '';                // Drive file version we last loaded/saved

  constructor(private clientId: string) {}

  get connected() { return !!this.token && Date.now() < this.expires; }

  private lifetime = 0;         // how long the last token was valid for (ms)

  /** Milliseconds until the access token expires (<= 0 when there is none). */
  msLeft(): number { return this.token ? this.expires - Date.now() : 0; }

  /** Should the token be renewed now? (within `margin` of expiry, but never more often than every 3/4 of its life) */
  shouldRenew(margin: number): boolean {
    return !this.token || this.msLeft() < Math.min(margin, this.lifetime / 4);
  }

  /** Load Google's sign-in script ahead of time, so a later click can open the popup immediately. */
  preload(): Promise<void> { return this.loadGis(); }

  private async loadGis(): Promise<void> {
    if (window.google?.accounts?.oauth2) return;
    await new Promise<void>((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('Could not load Google sign-in (blocked by an extension or offline?)'));
      document.head.appendChild(s);
    });
  }

  /** Ask Google for an access token. Must be called from a user gesture the first time (popup). */
  async signIn(prompt: '' | 'consent' = ''): Promise<void> {
    if (!this.clientId) throw new Error('No Google client ID configured (Settings).');
    await this.loadGis();
    if (!this.client) {
      this.client = window.google!.accounts.oauth2.initTokenClient({
        client_id: this.clientId, scope: SCOPE,
        callback: (r: TokenResponse) => {
          if (r.error || !r.access_token) this.pending?.reject(new Error(r.error_description || r.error || 'Sign-in failed'));
          else {
            const life = Math.max(60, (r.expires_in ?? 3600) - 60) * 1000; // renew a minute early
            this.token = r.access_token; this.lifetime = life; this.expires = Date.now() + life;
            this.pending?.resolve(r.access_token);
          }
          this.pending = null;
        },
        error_callback: (e: { type?: string; message?: string }) => { this.pending?.reject(new Error(e.message || e.type || 'Sign-in window closed')); this.pending = null; },
      });
    }
    await new Promise<string>((resolve, reject) => { this.pending = { resolve, reject }; this.client!.requestAccessToken({ prompt }); });
  }

  signOut() {
    if (this.token) window.google?.accounts.oauth2.revoke(this.token, () => undefined);
    this.token = ''; this.expires = 0; this.fileId = ''; this.folderId = ''; this.version = '';
  }

  private async api(url: string, init: RequestInit = {}): Promise<Response> {
    if (!this.connected) throw new AuthExpiredError();
    const res = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${this.token}` } });
    if (res.status === 401) { this.token = ''; throw new AuthExpiredError(); }
    if (!res.ok) throw new Error(`Google Drive error ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res;
  }

  private async findOne(q: string): Promise<{ id: string; version?: string } | null> {
    const res = await this.api(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q + ' and trashed=false')}&fields=files(id,version,modifiedTime)&orderBy=modifiedTime desc&pageSize=5`);
    const j = (await res.json()) as { files: { id: string; version?: string }[] };
    return j.files[0] ?? null;
  }

  async ensureFolder(): Promise<string> {
    if (this.folderId) return this.folderId;
    const f = await this.findOne(`name='${FOLDER}' and mimeType='application/vnd.google-apps.folder' and 'root' in parents`)
      ?? await this.findOne(`name='${FOLDER}' and mimeType='application/vnd.google-apps.folder'`);
    if (f) return (this.folderId = f.id);
    const res = await this.api('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER, mimeType: 'application/vnd.google-apps.folder' }),
    });
    return (this.folderId = ((await res.json()) as { id: string }).id);
  }

  /** Load the library file; null if it doesn't exist yet. */
  async loadLibrary(): Promise<Library | null> {
    const folder = await this.ensureFolder();
    const f = await this.findOne(`name='${LIB_FILE}' and '${folder}' in parents`);
    if (!f) return null;
    this.fileId = f.id;
    const res = await this.api(`https://www.googleapis.com/drive/v3/files/${f.id}?alt=media`);
    const lib = migrate((await res.json()) as Library);
    this.version = await this.currentVersion();
    return lib;
  }

  private async currentVersion(): Promise<string> {
    const res = await this.api(`https://www.googleapis.com/drive/v3/files/${this.fileId}?fields=version`);
    return ((await res.json()) as { version: string }).version;
  }

  /**
   * Save the library. Throws DriveConflictError if the file changed on Drive since we loaded it
   * (another device or person saved in between) unless `force` is set.
   */
  async saveLibrary(lib: Library, force = false): Promise<void> {
    const body = JSON.stringify(lib);
    if (!this.fileId) {
      const folder = await this.ensureFolder();
      const existing = await this.findOne(`name='${LIB_FILE}' and '${folder}' in parents`);
      if (existing && !force) { this.fileId = existing.id; throw new DriveConflictError('A library file already exists on Drive.'); }
      if (existing) this.fileId = existing.id;
      else {
        this.fileId = await this.createFile(LIB_FILE, 'application/json', new Blob([body], { type: 'application/json' }), folder);
        this.version = await this.currentVersion();
        return;
      }
    }
    if (!force && this.version) {
      const v = await this.currentVersion();
      if (v !== this.version) throw new DriveConflictError('The library on Drive was changed elsewhere since it was loaded.');
    }
    const res = await this.api(`https://www.googleapis.com/upload/drive/v3/files/${this.fileId}?uploadType=media&fields=version`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body,
    });
    this.version = ((await res.json()) as { version: string }).version;
  }

  /** Multipart upload of a new file into the app folder. Returns the file id. */
  async createFile(name: string, mime: string, data: Blob, folder?: string): Promise<string> {
    const parent = folder ?? await this.ensureFolder();
    const meta = { name, mimeType: mime, parents: [parent] };
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }));
    form.append('file', data);
    const res = await this.api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', { method: 'POST', body: form });
    return ((await res.json()) as { id: string }).id;
  }

  async ensureSubfolder(name: string): Promise<string> {
    const parent = await this.ensureFolder();
    const f = await this.findOne(`name='${name}' and mimeType='application/vnd.google-apps.folder' and '${parent}' in parents`);
    if (f) return f.id;
    const res = await this.api('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parent] }),
    });
    return ((await res.json()) as { id: string }).id;
  }

  folderUrl() { return this.folderId ? `https://drive.google.com/drive/folders/${this.folderId}` : ''; }

  /**
   * Write the BibTeX export to a fixed file next to the library JSON, overwriting it in place so
   * its file id, and so its download link, never changes. The file is made readable by anyone
   * with the link (read-only) so Overleaf can fetch it; edit access stays with the owner.
   * Errors propagate to the caller, which shows them; nothing is retried silently.
   */
  async publishBib(text: string): Promise<{ id: string; url: string; created: boolean }> {
    const folder = await this.ensureFolder();
    const blob = new Blob([text], { type: 'text/plain' });
    const existing = await this.findOne(`name='${BIB_FILE}' and '${folder}' in parents`);
    let id: string, created = false;
    if (existing) {
      id = existing.id;
      await this.api(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media&fields=id`, {
        method: 'PATCH', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: blob,
      });
    } else {
      id = await this.createFile(BIB_FILE, 'text/plain', blob, folder);
      created = true;
    }
    await this.ensureLinkReadable(id);
    return { id, url: bibDownloadUrl(id), created };
  }

  /** Add an "anyone with the link: reader" permission unless one exists already. */
  private async ensureLinkReadable(id: string): Promise<void> {
    const res = await this.api(`https://www.googleapis.com/drive/v3/files/${id}?fields=permissions(type,role)`);
    const perms = ((await res.json()) as { permissions?: { type: string; role: string }[] }).permissions ?? [];
    if (perms.some((p) => p.type === 'anyone')) return;
    await this.api(`https://www.googleapis.com/drive/v3/files/${id}/permissions?fields=id`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'reader', type: 'anyone', allowFileDiscovery: false }),
    });
  }
}

const BIB_FILE = 'airbib-library.bib';
/** Direct-download form of a Drive link (the normal share link opens a viewer page instead). */
export const bibDownloadUrl = (id: string) => `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`;

export const pdfUrl = (driveId: string) => `https://drive.google.com/file/d/${encodeURIComponent(driveId)}/view`;
