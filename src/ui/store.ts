// App state: one mutable library object + a change counter for re-rendering,
// debounced persistence to IndexedDB and (when connected) Google Drive.
import { useEffect, useState } from 'preact/hooks';
import type { Library } from '../lib/model';
import { AuthExpiredError, Drive, DriveConflictError, loadLocalLibrary, loadSettings, localSet, saveSettings, type Settings } from '../lib/storage';
import { setContactEmail } from '../lib/sources/crossref';
import { setOpenAlexKey } from '../lib/sources/scholars';
import { Runner, type Progress } from '../lib/enrich';

type Listener = () => void;

export type SyncState =
  | { kind: 'local' }
  | { kind: 'saving' }
  | { kind: 'saved'; at: Date }
  | { kind: 'error'; message: string }
  | { kind: 'conflict'; message: string }
  | { kind: 'expired' };

export interface Toast { id: number; text: string; tone: 'info' | 'error' | 'ok' }

class Store {
  lib!: Library;
  settings: Settings = loadSettings();
  drive: Drive | null = null;
  sync: SyncState = { kind: 'local' };
  progress: Progress | null = null;
  toasts: Toast[] = [];
  tick = 0;
  private listeners = new Set<Listener>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  runner = new Runner((p) => { this.progress = p; this.emit(); }, () => this.commit());

  async init() {
    this.lib = await loadLocalLibrary();
    this.applySettings();
    window.addEventListener('beforeunload', (ev) => {
      if (this.dirty || this.runner.running) { ev.preventDefault(); }
    });
    this.emit();
  }

  applySettings() {
    setContactEmail(this.settings.email);
    setOpenAlexKey(this.settings.openAlexKey);
  }

  updateSettings(s: Partial<Settings>) {
    this.settings = { ...this.settings, ...s };
    saveSettings(this.settings);
    this.applySettings();
    if (s.googleClientId !== undefined && this.drive) { this.drive.signOut(); this.drive = null; this.sync = { kind: 'local' }; }
    this.emit();
  }

  subscribe(l: Listener) { this.listeners.add(l); return () => { this.listeners.delete(l); }; }
  emit() { this.tick++; this.listeners.forEach((l) => l()); }

  /** Call after mutating `lib`. Re-renders and schedules a save. */
  commit() {
    this.lib.meta.modified = new Date().toISOString();
    this.dirty = true;
    this.emit();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), 1500);
  }

  async save(force = false) {
    this.saveTimer = null;
    try {
      await localSet('library', this.lib);
      if (this.drive?.fileId) {
        this.sync = { kind: 'saving' }; this.emit();
        await this.drive!.saveLibrary(this.lib, force);
        this.sync = { kind: 'saved', at: new Date() };
      } else this.sync = { kind: 'local' };
      this.dirty = false;
    } catch (e) {
      if (e instanceof AuthExpiredError) this.sync = { kind: 'expired' };
      else if (e instanceof DriveConflictError) this.sync = { kind: 'conflict', message: e.message };
      else this.sync = { kind: 'error', message: (e as Error).message };
    }
    this.emit();
  }

  /** Connect Google Drive. Must run from a click (opens Google's popup). */
  async connectDrive(): Promise<'loaded' | 'uploaded' | 'choose'> {
    if (!this.drive) this.drive = new Drive(this.settings.googleClientId);
    await this.drive.signIn(this.settings.driveConnectedOnce ? '' : 'consent');
    this.updateSettings({ driveConnectedOnce: true });
    const remote = await this.drive.loadLibrary();
    if (!remote) {
      await this.drive.saveLibrary(this.lib, true);
      this.sync = { kind: 'saved', at: new Date() }; this.emit();
      return 'uploaded';
    }
    if (!this.lib.entries.length || remote.meta.modified >= this.lib.meta.modified) {
      this.lib = remote; await localSet('library', this.lib);
      this.sync = { kind: 'saved', at: new Date() }; this.emit();
      return 'loaded';
    }
    this.pendingRemote = remote;
    this.emit();
    return 'choose';
  }

  pendingRemote: Library | null = null;

  async resolveChoice(keep: 'local' | 'drive') {
    if (keep === 'drive' && this.pendingRemote) { this.lib = this.pendingRemote; await localSet('library', this.lib); this.sync = { kind: 'saved', at: new Date() }; }
    else await this.save(true);
    this.pendingRemote = null;
    this.emit();
  }

  /** After a conflict: reload Drive's copy (discarding local changes) or overwrite it. */
  async resolveConflict(action: 'reload' | 'overwrite') {
    if (!this.drive) return;
    if (action === 'overwrite') { await this.save(true); return; }
    const remote = await this.drive.loadLibrary();
    if (remote) { this.lib = remote; await localSet('library', this.lib); }
    this.sync = { kind: 'saved', at: new Date() };
    this.dirty = false;
    this.emit();
  }

  /** Renew the Google token after expiry (from a click) and save pending changes. */
  async reconnect() {
    if (!this.drive) return;
    await this.drive.signIn('');
    await this.save();
  }

  disconnectDrive() {
    this.drive?.signOut(); this.drive = null; this.sync = { kind: 'local' }; this.emit();
  }

  toast(text: string, tone: Toast['tone'] = 'info') {
    const id = Date.now() + Math.random();
    this.toasts = [...this.toasts, { id, text, tone }];
    this.emit();
    setTimeout(() => { this.toasts = this.toasts.filter((t) => t.id !== id); this.emit(); }, tone === 'error' ? 9000 : 4500);
  }
}

export const store = new Store();

export function useStore(): Store {
  const [, set] = useState(0);
  useEffect(() => store.subscribe(() => set((x) => x + 1)), []);
  return store;
}
