// Original MIT-licensed code for Tubora. Download byte-storage adapters.
//
// One interface, three backends: in-memory (tests/web fallback),
// Capacitor Filesystem (Android/iOS, dynamically imported so web builds
// never hard-depend on it), and an Electron bridge contract
// (`window.tuboraBridge.downloads`) the desktop shell may implement.

export interface DownloadStorage {
  /** Write `chunk` at `offset`. Adapters may require sequential offsets
   *  (offset === current size) and throw otherwise. */
  writeChunk(id: string, chunk: Uint8Array, offset: number): Promise<void>;
  read(id: string): Promise<Uint8Array | null>;
  delete(id: string): Promise<void>;
  list(): Promise<string[]>;
  /** Optional native file URL for offline playback (Electron/Capacitor). */
  fileUrl?(id: string): Promise<string | null>;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

export function base64ToBytes(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Blob URL for stored bytes; caller must URL.revokeObjectURL when done. */
export function blobUrlFor(bytes: Uint8Array, mimeType = 'application/octet-stream'): string {
  if (typeof URL.createObjectURL !== 'function') {
    throw new Error('Blob URLs are not available in this environment');
  }
  // Copy into a plain ArrayBuffer-backed view for BlobPart compatibility.
  return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mimeType }));
}

// --- In-memory --------------------------------------------------------------

export class MemoryDownloadStorage implements DownloadStorage {
  private readonly files = new Map<string, Uint8Array>();

  async writeChunk(id: string, chunk: Uint8Array, offset: number): Promise<void> {
    const existing = this.files.get(id) ?? new Uint8Array(0);
    if (offset > existing.length) {
      throw new Error(`Non-sequential write for ${id}: offset ${offset} > size ${existing.length}`);
    }
    const next = new Uint8Array(Math.max(existing.length, offset + chunk.length));
    next.set(existing);
    next.set(chunk, offset);
    this.files.set(id, next);
  }

  async read(id: string): Promise<Uint8Array | null> {
    const data = this.files.get(id);
    return data ? new Uint8Array(data) : null;
  }

  async delete(id: string): Promise<void> { this.files.delete(id); }

  async list(): Promise<string[]> { return [...this.files.keys()]; }

  /** Offline playback URL straight from the stored bytes. */
  async blobUrl(id: string, mimeType?: string): Promise<string> {
    const data = await this.read(id);
    if (!data) throw new Error(`No stored data for download ${id}`);
    return blobUrlFor(data, mimeType);
  }
}

// --- Capacitor Filesystem ---------------------------------------------------

function safeFileName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_');
}

export class CapacitorDownloadStorage implements DownloadStorage {
  constructor(private readonly directoryPath = 'tubora-downloads') {}

  private async fs(): Promise<typeof import('@capacitor/filesystem')> {
    try {
      return await import('@capacitor/filesystem');
    } catch {
      throw new Error('@capacitor/filesystem is not available in this build');
    }
  }

  private path(id: string): string {
    return `${this.directoryPath}/${safeFileName(id)}`;
  }

  async writeChunk(id: string, chunk: Uint8Array, offset: number): Promise<void> {
    const { Filesystem, Directory } = await this.fs();
    const data = bytesToBase64(chunk);
    if (offset === 0) {
      await Filesystem.writeFile({
        path: this.path(id), data, directory: Directory.Data, recursive: true,
      });
      return;
    }
    // appendFile cannot seek, so resume must be exactly at EOF.
    let size = 0;
    try {
      size = (await Filesystem.stat({ path: this.path(id), directory: Directory.Data })).size;
    } catch { size = 0; }
    if (size !== offset) {
      throw new Error(`Non-sequential write for ${id}: offset ${offset} != size ${size}`);
    }
    await Filesystem.appendFile({ path: this.path(id), data, directory: Directory.Data });
  }

  async read(id: string): Promise<Uint8Array | null> {
    const { Filesystem, Directory } = await this.fs();
    try {
      const result = await Filesystem.readFile({ path: this.path(id), directory: Directory.Data });
      // Without an encoding, Capacitor returns base64 (string on native).
      return typeof result.data === 'string'
        ? base64ToBytes(result.data)
        : new Uint8Array(await result.data.arrayBuffer());
    } catch {
      return null;
    }
  }

  async delete(id: string): Promise<void> {
    const { Filesystem, Directory } = await this.fs();
    try {
      await Filesystem.deleteFile({ path: this.path(id), directory: Directory.Data });
    } catch { /* already gone */ }
  }

  async list(): Promise<string[]> {
    const { Filesystem, Directory } = await this.fs();
    try {
      const result = await Filesystem.readdir({ path: this.directoryPath, directory: Directory.Data });
      return result.files.map((f) => (typeof f === 'string' ? f : f.name));
    } catch {
      return [];
    }
  }

  async fileUrl(id: string): Promise<string | null> {
    const { Filesystem, Directory } = await this.fs();
    try {
      const result = await Filesystem.getUri({ path: this.path(id), directory: Directory.Data });
      // Raw file:// URIs aren't loadable from the WebView origin;
      // convertFileSrc rewrites to the Capacitor local-server URL.
      const { Capacitor } = await import('@capacitor/core');
      return Capacitor.convertFileSrc(result.uri);
    } catch {
      return null;
    }
  }
}

// --- Electron bridge --------------------------------------------------------

/** Contract the Electron main/preload shell may expose. Chunks cross the
 *  bridge as base64 because IPC structured-clone of large Uint8Arrays is
 *  not guaranteed across all Electron versions. */
export interface ElectronDownloadsBridge {
  writeChunk(id: string, base64Chunk: string, offset: number): Promise<void>;
  read(id: string): Promise<string | null>;
  delete(id: string): Promise<void>;
  list(): Promise<string[]>;
  fileUrl?(id: string): Promise<string | null>;
}

export function electronBridgeFromGlobal(): ElectronDownloadsBridge | undefined {
  const g = globalThis as {
    tuboraBridge?: { downloads?: ElectronDownloadsBridge };
    window?: { tuboraBridge?: { downloads?: ElectronDownloadsBridge } };
  };
  return g.tuboraBridge?.downloads ?? g.window?.tuboraBridge?.downloads;
}

export class ElectronBridgeDownloadStorage implements DownloadStorage {
  constructor(
    private readonly bridge: ElectronDownloadsBridge | undefined = electronBridgeFromGlobal(),
  ) {}

  private requireBridge(): ElectronDownloadsBridge {
    if (!this.bridge) {
      throw new Error('Electron downloads bridge (window.tuboraBridge.downloads) is not available');
    }
    return this.bridge;
  }

  async writeChunk(id: string, chunk: Uint8Array, offset: number): Promise<void> {
    await this.requireBridge().writeChunk(id, bytesToBase64(chunk), offset);
  }

  async read(id: string): Promise<Uint8Array | null> {
    const data = await this.requireBridge().read(id);
    return data === null ? null : base64ToBytes(data);
  }

  async delete(id: string): Promise<void> { await this.requireBridge().delete(id); }
  async list(): Promise<string[]> { return this.requireBridge().list(); }

  async fileUrl(id: string): Promise<string | null> {
    return this.bridge?.fileUrl ? this.bridge.fileUrl(id) : null;
  }
}

/**
 * Pick the best available backend: Electron bridge if present, else
 * Capacitor Filesystem when running natively, else in-memory (data lost
 * on reload — the UI should warn in that case).
 */
export async function createDefaultDownloadStorage(): Promise<DownloadStorage> {
  if (electronBridgeFromGlobal()) return new ElectronBridgeDownloadStorage();
  try {
    const { Capacitor } = await import('@capacitor/core');
    if (Capacitor.isNativePlatform()) return new CapacitorDownloadStorage();
  } catch { /* not a Capacitor build */ }
  return new MemoryDownloadStorage();
}
