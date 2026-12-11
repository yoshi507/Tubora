// Original MIT-licensed code for Tubora. Download manager.
//
// Fetch-based with an injected fetcher (tests never touch the network),
// Range-header resume, pause/cancel via AbortController, bounded
// concurrency, exponential-backoff retry, and metadata persisted through
// an injected key-value store. Byte storage is pluggable (see storage.ts).
//
// Honest limits: stream URLs from extraction expire, so a long-paused
// download may need a fresh URL (resume(id, freshUrl)); background
// downloading while the app is closed needs native code this module
// cannot provide — interrupted downloads restore as 'paused'.

import { blobUrlFor, type DownloadStorage } from './storage';
import { boundGlobalFetch } from '../httpFetch';

/** Minimal persistence contract injected by the host app. */
export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

export type DownloadState =
  | 'queued' | 'downloading' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface DownloadRecord {
  id: string;
  videoId: string;
  title: string;
  /** Human format label, e.g. "720p" or "audio 128k". */
  format: string;
  mimeType: string;
  url: string;
  /** Bytes downloaded so far. */
  bytes: number;
  totalBytes?: number;
  state: DownloadState;
  createdAt: number;
  updatedAt: number;
  error?: string;
}

export interface EnqueueInput {
  videoId: string;
  title: string;
  url: string;
  format: string;
  mimeType?: string;
}

export interface DownloadEvent {
  type: 'progress' | 'state';
  record: DownloadRecord;
  /** 0..1 when totalBytes is known. */
  fraction?: number;
}

/** Structural subset of Response so tests can mock without a server. */
export interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
  arrayBuffer?: () => Promise<ArrayBuffer>;
}

export type Fetcher = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<FetchResponseLike>;

export interface DownloadManagerOptions {
  storage: DownloadStorage;
  store: KeyValueStore;
  fetcher?: Fetcher;
  concurrency?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onEvent?: (event: DownloadEvent) => void;
}

const RECORDS_KEY = 'tubora.downloads.records.v1';
const PERSIST_EVERY_BYTES = 256 * 1024;

class HttpError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`); }
}

interface Runtime {
  controller: AbortController | null;
  pauseRequested: boolean;
  cancelRequested: boolean;
  deleteOnCancel: boolean;
}

export class DownloadManager {
  private readonly storage: DownloadStorage;
  private readonly store: KeyValueStore;
  private readonly fetcher: Fetcher;
  private readonly concurrency: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly listeners = new Set<(event: DownloadEvent) => void>();
  private records = new Map<string, DownloadRecord>();
  private runtime = new Map<string, Runtime>();
  private active = 0;
  private idleWaiters: Array<() => void> = [];
  private lastPersistedBytes = new Map<string, number>();

  constructor(opts: DownloadManagerOptions) {
    this.storage = opts.storage;
    this.store = opts.store;
    // Bound global fetch, deliberately NOT the Electron bridge: downloads
    // stream (Range resume, progress) and can exceed the bridge's
    // buffered-body cap. On desktop the main process injects CORS
    // headers for googlevideo/LBRY hosts so this fetch can read them;
    // proxied URLs already send CORS headers.
    this.fetcher = opts.fetcher ?? ((url, init) => boundGlobalFetch()(url, init));
    this.concurrency = Math.max(1, opts.concurrency ?? 2);
    this.maxRetries = opts.maxRetries ?? 3;
    this.retryBaseDelayMs = opts.retryBaseDelayMs ?? 1_000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
    if (opts.onEvent) this.listeners.add(opts.onEvent);
  }

  on(listener: (event: DownloadEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Load persisted metadata. Downloads interrupted by app exit come back
   *  as 'paused' (resumable), never silently 'downloading'. */
  async init(): Promise<DownloadRecord[]> {
    try {
      const raw = await this.store.get(RECORDS_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) {
        for (const r of parsed as DownloadRecord[]) {
          if (r.state === 'downloading') r.state = 'paused';
          this.records.set(r.id, r);
        }
      }
    } catch { /* corrupted metadata: start empty rather than crash */ }
    await this.persist();
    this.pump();
    return this.list();
  }

  list(): DownloadRecord[] {
    return [...this.records.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((r) => ({ ...r }));
  }

  get(id: string): DownloadRecord | null {
    const r = this.records.get(id);
    return r ? { ...r } : null;
  }

  /**
   * Queue a download. Re-enqueueing the same video+format while one is
   * queued/downloading/paused/completed returns the existing record
   * (pass force to download a second copy).
   */
  async enqueue(input: EnqueueInput, opts: { force?: boolean } = {}): Promise<DownloadRecord> {
    if (!opts.force) {
      const existing = [...this.records.values()].find(
        (r) => r.videoId === input.videoId && r.format === input.format
          && r.state !== 'failed' && r.state !== 'cancelled');
      if (existing) return { ...existing };
    }
    const record: DownloadRecord = {
      id: typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${this.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      videoId: input.videoId, title: input.title, format: input.format,
      mimeType: input.mimeType ?? 'application/octet-stream', url: input.url,
      bytes: 0, state: 'queued', createdAt: this.now(), updatedAt: this.now(),
    };
    this.records.set(record.id, record);
    await this.persist();
    this.emit('state', record);
    this.pump();
    return { ...record };
  }

  async pause(id: string): Promise<void> {
    const record = this.mustGet(id);
    if (record.state === 'queued') {
      record.state = 'paused';
      await this.touch(record);
      this.emit('state', record);
      this.checkIdle();
      return;
    }
    if (record.state !== 'downloading') return;
    const rt = this.runtimeFor(id);
    rt.pauseRequested = true;
    rt.controller?.abort();
  }

  /** Resume a paused/failed download, optionally with a fresh stream URL
   *  (extraction URLs expire). Continues from `bytes` via Range. */
  async resume(id: string, freshUrl?: string): Promise<void> {
    const record = this.mustGet(id);
    if (freshUrl) record.url = freshUrl;
    if (record.state === 'completed' || record.state === 'downloading') return;
    record.state = 'queued';
    record.error = undefined;
    const rt = this.runtimeFor(id);
    rt.pauseRequested = false;
    rt.cancelRequested = false;
    await this.touch(record);
    this.emit('state', record);
    this.pump();
  }

  async cancel(id: string, opts: { deleteData?: boolean } = {}): Promise<void> {
    const record = this.mustGet(id);
    const rt = this.runtimeFor(id);
    rt.cancelRequested = true;
    rt.deleteOnCancel = opts.deleteData ?? true;
    if (record.state === 'downloading') {
      rt.controller?.abort();
      return; // run() finalises state + deletion
    }
    record.state = 'cancelled';
    if (rt.deleteOnCancel) {
      await this.storage.delete(id);
      record.bytes = 0;
      record.totalBytes = undefined;
    }
    await this.touch(record);
    this.emit('state', record);
    this.checkIdle();
  }

  /** Remove a download entirely (metadata + stored bytes). */
  async remove(id: string): Promise<void> {
    const record = this.records.get(id);
    if (!record) return;
    if (record.state === 'downloading') await this.cancel(id);
    this.records.delete(id);
    this.runtime.delete(id);
    await this.storage.delete(id);
    await this.persist();
    this.checkIdle();
  }

  async usage(): Promise<{
    totalBytes: number; completedBytes: number; count: number;
    byState: Record<DownloadState, number>;
  }> {
    const byState: Record<DownloadState, number> = {
      queued: 0, downloading: 0, paused: 0, completed: 0, failed: 0, cancelled: 0,
    };
    let totalBytes = 0; let completedBytes = 0;
    for (const r of this.records.values()) {
      byState[r.state] += 1;
      totalBytes += r.bytes;
      if (r.state === 'completed') completedBytes += r.bytes;
    }
    return { totalBytes, completedBytes, count: this.records.size, byState };
  }

  /**
   * URL the player can open offline: a native file URL when the storage
   * backend provides one, otherwise a blob URL built from stored bytes
   * (caller revokes blob URLs when playback ends).
   */
  async resolveOfflineUrl(id: string): Promise<string> {
    const record = this.mustGet(id);
    if (record.state !== 'completed') {
      throw new Error(`Download "${record.title}" is not completed (state: ${record.state})`);
    }
    const native = await this.storage.fileUrl?.(id).catch(() => null);
    if (native) return native;
    const bytes = await this.storage.read(id);
    if (!bytes) throw new Error(`Stored data for "${record.title}" is missing`);
    return blobUrlFor(bytes, record.mimeType);
  }

  /** Resolves when nothing is queued or downloading. */
  whenIdle(): Promise<void> {
    if (this.active === 0
        && ![...this.records.values()].some((r) => r.state === 'queued')) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  // --- internals ------------------------------------------------------------

  private mustGet(id: string): DownloadRecord {
    const record = this.records.get(id);
    if (!record) throw new Error(`Unknown download ${id}`);
    return record;
  }

  private runtimeFor(id: string): Runtime {
    let rt = this.runtime.get(id);
    if (!rt) {
      rt = { controller: null, pauseRequested: false, cancelRequested: false, deleteOnCancel: true };
      this.runtime.set(id, rt);
    }
    return rt;
  }

  private emit(type: DownloadEvent['type'], record: DownloadRecord): void {
    const event: DownloadEvent = {
      type, record: { ...record },
      fraction: record.totalBytes ? Math.min(1, record.bytes / record.totalBytes) : undefined,
    };
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* listener errors must not kill downloads */ }
    }
  }

  private async touch(record: DownloadRecord): Promise<void> {
    record.updatedAt = this.now();
    await this.persist();
  }

  private async persist(): Promise<void> {
    await this.store.set(RECORDS_KEY, JSON.stringify([...this.records.values()]));
  }

  private checkIdle(): void {
    if (this.active === 0
        && ![...this.records.values()].some((r) => r.state === 'queued')) {
      for (const resolve of this.idleWaiters.splice(0)) resolve();
    }
  }

  private pump(): void {
    while (this.active < this.concurrency) {
      const next = [...this.records.values()]
        .filter((r) => r.state === 'queued')
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!next) break;
      this.active += 1;
      void this.run(next).finally(() => {
        this.active -= 1;
        this.pump();
        this.checkIdle();
      });
    }
    this.checkIdle();
  }

  private async run(record: DownloadRecord): Promise<void> {
    const rt = this.runtimeFor(record.id);
    record.state = 'downloading';
    record.error = undefined;
    await this.touch(record);
    this.emit('state', record);

    let attempt = 0;
    for (;;) {
      try {
        await this.downloadOnce(record, rt);
        if (rt.cancelRequested) return this.finaliseCancel(record, rt);
        if (rt.pauseRequested) return this.finalisePause(record);
        record.state = 'completed';
        record.totalBytes = record.bytes;
        await this.touch(record);
        this.emit('state', record);
        return;
      } catch (err) {
        if (rt.cancelRequested) return this.finaliseCancel(record, rt);
        if (rt.pauseRequested) return this.finalisePause(record);
        const retryable = !(err instanceof HttpError)
          || err.status === 408 || err.status === 429 || err.status >= 500;
        if (!retryable || attempt >= this.maxRetries) {
          record.state = 'failed';
          record.error = err instanceof Error ? err.message : String(err);
          await this.touch(record);
          this.emit('state', record);
          return;
        }
        attempt += 1;
        await this.sleep(this.retryBaseDelayMs * 2 ** (attempt - 1));
        if (rt.cancelRequested) return this.finaliseCancel(record, rt);
        if (rt.pauseRequested) return this.finalisePause(record);
        // loop: downloadOnce resumes from record.bytes via Range
      }
    }
  }

  private async finalisePause(record: DownloadRecord): Promise<void> {
    record.state = 'paused';
    await this.touch(record);
    this.emit('state', record);
  }

  private async finaliseCancel(record: DownloadRecord, rt: Runtime): Promise<void> {
    record.state = 'cancelled';
    if (rt.deleteOnCancel) {
      await this.storage.delete(record.id);
      record.bytes = 0;
      record.totalBytes = undefined;
    }
    await this.touch(record);
    this.emit('state', record);
  }

  private async downloadOnce(record: DownloadRecord, rt: Runtime): Promise<void> {
    const controller = new AbortController();
    rt.controller = controller;
    const headers: Record<string, string> = {};
    if (record.bytes > 0) headers.Range = `bytes=${record.bytes}-`;
    const response = await this.fetcher(record.url, { headers, signal: controller.signal });

    if (response.status === 416 && record.bytes > 0) {
      // Range not satisfiable: we already hold the whole file (or the
      // server changed it). Trust a known total; otherwise restart.
      if (record.totalBytes !== undefined && record.bytes >= record.totalBytes) return;
      await this.storage.delete(record.id);
      record.bytes = 0;
      return this.downloadOnce(record, rt);
    }
    if (!response.ok) throw new HttpError(response.status);

    if (record.bytes > 0 && response.status === 200) {
      // Server ignored Range: restart from zero rather than append a
      // second copy of the head onto the partial file.
      await this.storage.delete(record.id);
      record.bytes = 0;
    }
    const contentRange = response.headers.get('content-range');
    const rangeTotal = contentRange?.match(/\/(\d+)\s*$/)?.[1];
    const contentLength = Number(response.headers.get('content-length'));
    if (rangeTotal) record.totalBytes = Number(rangeTotal);
    else if (Number.isFinite(contentLength) && contentLength > 0) {
      record.totalBytes = record.bytes + contentLength;
    }

    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        await this.storage.writeChunk(record.id, value, record.bytes);
        record.bytes += value.length;
        record.updatedAt = this.now();
        this.emit('progress', record);
        const last = this.lastPersistedBytes.get(record.id) ?? 0;
        if (record.bytes - last >= PERSIST_EVERY_BYTES) {
          this.lastPersistedBytes.set(record.id, record.bytes);
          await this.persist();
        }
      }
    } else if (response.arrayBuffer) {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.length) {
        await this.storage.writeChunk(record.id, buf, record.bytes);
        record.bytes += buf.length;
        this.emit('progress', record);
      }
    } else {
      throw new Error('Response has no readable body');
    }
    await this.persist();
  }
}
