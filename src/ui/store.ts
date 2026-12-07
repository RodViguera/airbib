// App state: one mutable library object + a change counter for re-rendering,
// debounced persistence to IndexedDB and (when connected) Google Drive.
import { useEffect, useState } from 'preact/hooks';
import type { Library } from '../lib/model';
import { AuthExpiredError, Drive, DriveConflictError, loadLocalLibrary, loadSettings, localSet, saveSettings, type Settings } from '../lib/storage';
import { setContactEmail } from '../lib/sources/crossref';
import { setOpenAlexKey } from '../lib/sources/scholars';
import { Runner, type Progress } from '../lib/enrich';
import { upgradeChecks } from '../lib/checks';

type Listener = () => void;

export type SyncState =
  | { kind: 'local' }
  | { kind: 'reconnect' }            // Drive was used before; reconnects on the next click
  | { kind: 'renewing' }
  | { kind: 'saving' }
  | { kind: 'saved'; at: Date }
  | { kind: 'error'; message: string }
  | { kind: 'conflict'; message: string }
  | { kind: 'expired' };

export interface Toast { id: number; text: string; tone: 'info' | 'error' | 'ok'; action?: { label: string; run: () => void } }

/** Renew the token when less than this much time is left (Google tokens last ~1 hour). */
const RENEW_MARGIN_MS = 10 * 60 * 1000;

class Store {
  lib!: Library;
  settings: Settings = loadSettings();
  drive: Drive | null = null;
  sync: SyncState = { kind: 'local' };
  progress: Progress | null = null;
  toasts: Toast[] = [];
  tick = 0;
  pendingRemote: Library | null = null;
  private listeners = new Set<Listener>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private renewing: Promise<void> | null = null;
  runner = new Runner((p) => { this.progress = p; this.emit(); }, () => this.commit());

  async init() {
    this.lib = await loadLocalLibrary();
    this.applySettings();
    if (upgradeChecks(this.lib)) await localSet('library', this.lib); // libraries imported before the newer checks
    window.addEventListener('beforeunload', (ev) => {
      if (this.dirty || this.runner.running) { ev.preventDefault(); }
    });
    if (this.settings.driveConnectedOnce && this.settings.googleClientId) {
      // Used Drive before: get ready to reconnect on the first click (popups need a user gesture).
      this.drive = new Drive(this.settings.googleClientId);
      this.sync = { kind: 'reconnect' };
      this.drive.preload().catch(() => { /* reported when the user actually tries to connect */ });
    }
    // Every click is a chance to renew the Google token before it runs out.
    document.addEventListener('click', () => this.maybeRenew(), true);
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

  private markSynced() {
    this.sync = { kind: 'saved', at: new Date() };
    this.updateSettings({ lastSyncedModified: this.lib.meta.modified });
  }

  async save(force = false) {
    this.saveTimer = null;
    try {
      await localSet('library', this.lib);
      if (this.drive?.fileId && this.drive.connected) {
        this.sync = { kind: 'saving' }; this.emit();
        await this.drive.saveLibrary(this.lib, force);
        this.markSynced();
        this.dirty = false;
      } else if (this.drive?.fileId) {
        // token ran out: the change is safe in this browser and goes to Drive after the next click
        this.sync = { kind: 'expired' };
      } else {
        this.sync = this.drive ? this.sync : { kind: 'local' };
        if (!this.drive) this.dirty = false;
      }
    } catch (e) {
      if (e instanceof AuthExpiredError) this.sync = { kind: 'expired' };
      else if (e instanceof DriveConflictError) this.sync = { kind: 'conflict', message: e.message };
      else this.sync = { kind: 'error', message: (e as Error).message };
    }
    this.emit();
  }

  /**
   * Called on every click (capture phase). If Drive is in use and the token is missing or
   * about to expire, renew it now: the click counts as the user gesture Google's popup needs,
   * and after the first consent the popup closes by itself.
   */
  maybeRenew() {
    const d = this.drive;
    if (!d || this.renewing || this.pendingRemote) return;
    const needsConnect = this.sync.kind === 'reconnect';
    if (!needsConnect && !d.shouldRenew(RENEW_MARGIN_MS)) return;
    if (!needsConnect && !d.fileId) return; // never finished connecting: the Connect button handles it
    void this.renew();
  }

  /** Renew (or, after a reload, re-establish) the Drive session; safe to call repeatedly. */
  renew(): Promise<void> {
    if (this.renewing) return this.renewing;
    const wasReconnect = this.sync.kind === 'reconnect';
    this.sync = { kind: 'renewing' }; this.emit();
    this.renewing = (async () => {
      try {
        if (wasReconnect || !this.drive?.fileId) await this.connectDrive();
        else {
          await this.drive.signIn('');
          if (this.dirty) await this.save(); else { this.sync = { kind: 'saved', at: new Date() }; this.emit(); }
        }
      } catch (e) {
        this.sync = wasReconnect ? { kind: 'reconnect' } : { kind: 'expired' };
        this.toast(`Google Drive: ${(e as Error).message}`, 'error');
      } finally {
        this.renewing = null;
        this.emit();
      }
    })();
    return this.renewing;
  }

  /**
   * Connect Google Drive. Must run from a click (opens Google's popup).
   * Reconciles this browser's copy with Drive's using the last-synced marker:
   * only-local changes are uploaded, only-remote changes are loaded, both -> ask.
   */
  async connectDrive(): Promise<'loaded' | 'uploaded' | 'choose' | 'same'> {
    if (!this.drive) this.drive = new Drive(this.settings.googleClientId);
    await this.drive.signIn(this.settings.driveConnectedOnce ? '' : 'consent');
    this.updateSettings({ driveConnectedOnce: true });
    const remote = await this.drive.loadLibrary();
    if (!remote) {
      await this.drive.saveLibrary(this.lib, true);
      this.markSynced(); this.dirty = false; this.emit();
      return 'uploaded';
    }
    const base = this.settings.lastSyncedModified;
    const localChanged = !!this.lib.entries.length && this.lib.meta.modified !== base;
    const remoteChanged = remote.meta.modified !== base;
    if (this.lib.meta.modified === remote.meta.modified) {
      this.markSynced(); this.dirty = false; this.emit();
      return 'same';
    }
    if (!localChanged || (!base && remote.meta.modified >= this.lib.meta.modified)) {
      this.lib = remote;
      const upgraded = upgradeChecks(this.lib);
      await localSet('library', this.lib);
      this.markSynced(); this.dirty = false; this.emit();
      if (upgraded) this.commit(); // new checks added review items: save them back to Drive
      return 'loaded';
    }
    if (localChanged && !remoteChanged) {
      await this.drive.saveLibrary(this.lib, true);
      this.markSynced(); this.dirty = false; this.emit();
      return 'uploaded';
    }
    this.pendingRemote = remote;
    this.emit();
    return 'choose';
  }

  async resolveChoice(keep: 'local' | 'drive') {
    if (keep === 'drive' && this.pendingRemote) { this.lib = this.pendingRemote; await localSet('library', this.lib); this.markSynced(); this.dirty = false; }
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
    this.markSynced();
    this.dirty = false;
    this.emit();
  }

  /** Renew the Google token after expiry (from a click) and save pending changes. */
  async reconnect() { await this.renew(); }

  disconnectDrive() {
    this.drive?.signOut(); this.drive = null; this.sync = { kind: 'local' };
    this.updateSettings({ driveConnectedOnce: false });
  }

  toast(text: string, tone: Toast['tone'] = 'info', action?: Toast['action']) {
    const id = Date.now() + Math.random();
    this.toasts = [...this.toasts, { id, text, tone, action }];
    this.emit();
    setTimeout(() => this.dismissToast(id), action ? 15000 : tone === 'error' ? 9000 : 4500);
  }

  dismissToast(id: number) { this.toasts = this.toasts.filter((t) => t.id !== id); this.emit(); }
}

export const store = new Store();

export function useStore(): Store {
  const [, set] = useState(0);
  useEffect(() => store.subscribe(() => set((x) => x + 1)), []);
  return store;
}
