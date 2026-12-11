import { describe, expect, it } from 'vitest';
import {
  DownloadManager, ElectronBridgeDownloadStorage, MemoryDownloadStorage,
  base64ToBytes, bytesToBase64, type FetchResponseLike, type Fetcher,
  type KeyValueStore,
} from '@/core/downloads';

class MemoryStore implements KeyValueStore {
  map = new Map<string, string>();
  async get(k: string): Promise<string | null> { return this.map.get(k) ?? null; }
  async set(k: string, v: string): Promise<void> { this.map.set(k, v); }
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array | null): string =>
  (data ? new TextDecoder().decode(data) : '');

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function response(
  data: Uint8Array, init: { status?: number; headers?: Record<string, string> } = {},
): FetchResponseLike {
  const status = init.status ?? 200;
  const headers = new Map(Object.entries(init.headers ?? {})
    .map(([k, v]) => [k.toLowerCase(), v]));
  if (!headers.has('content-length')) headers.set('content-length', String(data.length));
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: (n) => headers.get(n.toLowerCase()) ?? null },
    body: streamOf([data]),
  };
}

/** Range-aware fake server. */
function server(data: Uint8Array, opts: { ignoreRange?: boolean } = {}): {
  fetcher: Fetcher; ranges: Array<string | undefined>;
} {
  const ranges: Array<string | undefined> = [];
  const fetcher: Fetcher = async (_url, init) => {
    ranges.push(init.headers.Range);
    const match = init.headers.Range?.match(/bytes=(\d+)-/);
    if (match && !opts.ignoreRange) {
      const start = Number(match[1]);
      if (start >= data.length) return response(new Uint8Array(0), { status: 416 });
      return response(data.slice(start), {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${data.length - 1}/${data.length}` },
      });
    }
    return response(data);
  };
  return { fetcher, ranges };
}

function makeManager(fetcher: Fetcher, extra: object = {}) {
  const storage = new MemoryDownloadStorage();
  const store = new MemoryStore();
  const manager = new DownloadManager({
    storage, store, fetcher, sleep: async () => {}, retryBaseDelayMs: 1, ...extra,
  });
  return { manager, storage, store };
}

const input = { videoId: 'vid1', title: 'Song', url: 'https://example.test/v', format: '720p', mimeType: 'video/mp4' };

describe('DownloadManager basics', () => {
  it('downloads, reports progress, persists metadata, resolves offline URL', async () => {
    const data = bytes('hello offline world');
    const { fetcher } = server(data);
    const { manager, storage, store } = makeManager(fetcher);
    await manager.init();
    const events: number[] = [];
    manager.on((e) => { if (e.type === 'progress' && e.fraction !== undefined) events.push(e.fraction); });

    const record = await manager.enqueue(input);
    await manager.whenIdle();
    const done = manager.get(record.id);
    expect(done?.state).toBe('completed');
    expect(done?.bytes).toBe(data.length);
    expect(done?.totalBytes).toBe(data.length);
    expect(text(await storage.read(record.id))).toBe('hello offline world');
    expect(events.at(-1)).toBe(1);

    const url = await manager.resolveOfflineUrl(record.id);
    expect(url.startsWith('blob:')).toBe(true);
    URL.revokeObjectURL(url);

    // metadata persisted: a fresh manager over the same store sees it
    const again = new DownloadManager({ storage, store, fetcher });
    const restored = await again.init();
    expect(restored[0]).toMatchObject({ videoId: 'vid1', state: 'completed', format: '720p' });

    const usage = await manager.usage();
    expect(usage).toMatchObject({ totalBytes: data.length, completedBytes: data.length, count: 1 });
    expect(usage.byState.completed).toBe(1);
  });

  it('dedupes same video+format unless forced', async () => {
    const { fetcher } = server(bytes('x'));
    const { manager } = makeManager(fetcher);
    const first = await manager.enqueue(input);
    const second = await manager.enqueue(input);
    expect(second.id).toBe(first.id);
    await manager.whenIdle();
    const forced = await manager.enqueue(input, { force: true });
    expect(forced.id).not.toBe(first.id);
    await manager.whenIdle();
    expect(manager.list()).toHaveLength(2);
  });

  it('remove deletes metadata and bytes', async () => {
    const { fetcher } = server(bytes('data'));
    const { manager, storage } = makeManager(fetcher);
    const record = await manager.enqueue(input);
    await manager.whenIdle();
    await manager.remove(record.id);
    expect(manager.get(record.id)).toBeNull();
    expect(await storage.read(record.id)).toBeNull();
    await expect(manager.resolveOfflineUrl(record.id)).rejects.toThrow(/Unknown/);
  });
});

describe('pause / resume / cancel', () => {
  /** First fetch yields 4 bytes then hangs until aborted; later fetches
   *  are served by the range-aware server. */
  function hangingThenServer(data: Uint8Array) {
    const srv = server(data);
    let calls = 0;
    const fetcher: Fetcher = async (url, init) => {
      calls += 1;
      if (calls > 1) return srv.fetcher(url, init);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(data.slice(0, 4));
          init.signal.addEventListener('abort', () => {
            controller.error(new DOMException('aborted', 'AbortError'));
          });
        },
      });
      return {
        ok: true, status: 200,
        headers: { get: (n) => (n.toLowerCase() === 'content-length' ? String(data.length) : null) },
        body,
      };
    };
    return { fetcher, ranges: srv.ranges };
  }

  it('pause keeps partial bytes; resume continues with a Range header', async () => {
    const data = bytes('0123456789');
    const { fetcher, ranges } = hangingThenServer(data);
    const { manager, storage } = makeManager(fetcher);
    const record = await manager.enqueue(input);
    await vi_waitFor(() => manager.get(record.id)?.bytes === 4);
    await manager.pause(record.id);
    await manager.whenIdle();
    expect(manager.get(record.id)).toMatchObject({ state: 'paused', bytes: 4 });
    expect(text(await storage.read(record.id))).toBe('0123');
    await expect(manager.resolveOfflineUrl(record.id)).rejects.toThrow(/not completed/);

    await manager.resume(record.id, 'https://example.test/fresh-url');
    await manager.whenIdle();
    expect(ranges).toContain('bytes=4-');
    expect(manager.get(record.id)?.state).toBe('completed');
    expect(text(await storage.read(record.id))).toBe('0123456789');
  });

  it('server ignoring Range (200) restarts cleanly instead of duplicating', async () => {
    const data = bytes('0123456789');
    const srv = server(data, { ignoreRange: true });
    let calls = 0;
    const fetcher: Fetcher = async (url, init) => {
      calls += 1;
      if (calls === 1) {
        // partial then network drop -> retry will hit the range-ignoring server
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(data.slice(0, 4));
            controller.error(new Error('connection reset'));
          },
        });
        return { ok: true, status: 200, headers: { get: () => null }, body };
      }
      return srv.fetcher(url, init);
    };
    const { manager, storage } = makeManager(fetcher);
    const record = await manager.enqueue(input);
    await manager.whenIdle();
    expect(manager.get(record.id)?.state).toBe('completed');
    expect(text(await storage.read(record.id))).toBe('0123456789');
  });

  it('cancel aborts and deletes partial data by default', async () => {
    const data = bytes('0123456789');
    const { fetcher } = hangingThenServer(data);
    const { manager, storage } = makeManager(fetcher);
    const record = await manager.enqueue(input);
    await vi_waitFor(() => manager.get(record.id)?.bytes === 4);
    await manager.cancel(record.id);
    await manager.whenIdle();
    expect(manager.get(record.id)).toMatchObject({ state: 'cancelled', bytes: 0 });
    expect(await storage.read(record.id)).toBeNull();
  });
});

describe('retry + concurrency', () => {
  it('retries transient failures with exponential backoff, resuming bytes', async () => {
    const data = bytes('retry-me-please');
    const srv = server(data);
    let calls = 0;
    const fetcher: Fetcher = async (url, init) => {
      calls += 1;
      if (calls <= 2) throw new Error('network down');
      return srv.fetcher(url, init);
    };
    const delays: number[] = [];
    const { manager, storage } = makeManager(fetcher, {
      sleep: async (ms: number) => { delays.push(ms); },
      retryBaseDelayMs: 100,
    });
    const record = await manager.enqueue(input);
    await manager.whenIdle();
    expect(manager.get(record.id)?.state).toBe('completed');
    expect(text(await storage.read(record.id))).toBe('retry-me-please');
    expect(delays).toEqual([100, 200]);
  });

  it('does not retry 4xx; records the failure', async () => {
    let calls = 0;
    const fetcher: Fetcher = async () => {
      calls += 1;
      return response(new Uint8Array(0), { status: 403 });
    };
    const { manager } = makeManager(fetcher);
    const record = await manager.enqueue(input);
    await manager.whenIdle();
    expect(calls).toBe(1);
    expect(manager.get(record.id)).toMatchObject({ state: 'failed', error: 'HTTP 403' });
  });

  it('gives up after maxRetries on 5xx', async () => {
    let calls = 0;
    const fetcher: Fetcher = async () => {
      calls += 1;
      return response(new Uint8Array(0), { status: 503 });
    };
    const { manager } = makeManager(fetcher, { maxRetries: 2 });
    const record = await manager.enqueue(input);
    await manager.whenIdle();
    expect(calls).toBe(3);
    expect(manager.get(record.id)?.state).toBe('failed');
  });

  it('respects the concurrency limit', async () => {
    let inFlight = 0; let maxInFlight = 0;
    const fetcher: Fetcher = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight -= 1;
      return response(bytes('ok'));
    };
    const { manager } = makeManager(fetcher, { concurrency: 2 });
    for (let i = 0; i < 5; i++) {
      await manager.enqueue({ ...input, videoId: `v${i}` });
    }
    await manager.whenIdle();
    expect(maxInFlight).toBe(2);
    expect(manager.list().every((r) => r.state === 'completed')).toBe(true);
  });

  it('interrupted (downloading) records restore as paused on init', async () => {
    const store = new MemoryStore();
    await store.set('tubora.downloads.records.v1', JSON.stringify([{
      id: 'd1', videoId: 'v', title: 'T', format: '720p', mimeType: 'video/mp4',
      url: 'https://example.test/v', bytes: 5, totalBytes: 10,
      state: 'downloading', createdAt: 1, updatedAt: 1,
    }]));
    const { fetcher } = server(bytes('0123456789'));
    const manager = new DownloadManager({
      storage: new MemoryDownloadStorage(), store, fetcher,
    });
    const restored = await manager.init();
    expect(restored[0]?.state).toBe('paused');
  });
});

describe('storage adapters', () => {
  it('memory storage: sequential writes, overwrite-at-offset, blob URL', async () => {
    const storage = new MemoryDownloadStorage();
    await storage.writeChunk('a', bytes('hello '), 0);
    await storage.writeChunk('a', bytes('world'), 6);
    expect(text(await storage.read('a'))).toBe('hello world');
    await expect(storage.writeChunk('a', bytes('x'), 99)).rejects.toThrow(/Non-sequential/);
    const url = await storage.blobUrl('a', 'text/plain');
    expect(url.startsWith('blob:')).toBe(true);
    URL.revokeObjectURL(url);
    expect(await storage.list()).toEqual(['a']);
    await storage.delete('a');
    expect(await storage.read('a')).toBeNull();
  });

  it('base64 helpers round-trip binary data', () => {
    const data = new Uint8Array([0, 1, 2, 250, 251, 252, 255]);
    expect(base64ToBytes(bytesToBase64(data))).toEqual(data);
  });

  it('electron bridge storage delegates and fails honestly without a bridge', async () => {
    const files = new Map<string, string>();
    const storage = new ElectronBridgeDownloadStorage({
      writeChunk: async (id, chunk, offset) => {
        const existing = files.has(id) ? base64ToBytes(files.get(id) as string) : new Uint8Array(0);
        const next = new Uint8Array(Math.max(existing.length, offset + base64ToBytes(chunk).length));
        next.set(existing); next.set(base64ToBytes(chunk), offset);
        files.set(id, bytesToBase64(next));
      },
      read: async (id) => files.get(id) ?? null,
      delete: async (id) => { files.delete(id); },
      list: async () => [...files.keys()],
      fileUrl: async (id) => `file:///downloads/${id}`,
    });
    await storage.writeChunk('d1', bytes('abc'), 0);
    expect(text(await storage.read('d1'))).toBe('abc');
    expect(await storage.fileUrl('d1')).toBe('file:///downloads/d1');

    const noBridge = new ElectronBridgeDownloadStorage(undefined);
    await expect(noBridge.read('x')).rejects.toThrow(/not available/);
  });

  it('manager prefers native file URL for offline playback', async () => {
    const storage = new MemoryDownloadStorage();
    (storage as { fileUrl?: (id: string) => Promise<string> }).fileUrl = async (id: string) => `file:///data/${id}.mp4`;
    const { fetcher } = server(bytes('vid'));
    const manager = new DownloadManager({ storage, store: new MemoryStore(), fetcher });
    const record = await manager.enqueue(input);
    await manager.whenIdle();
    expect(await manager.resolveOfflineUrl(record.id)).toBe(`file:///data/${record.id}.mp4`);
  });
});

async function vi_waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}
