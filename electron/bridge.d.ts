// Typings for the Electron bridge (window.tuboraBridge), for use by the
// renderer. Importing this file anywhere in src/ makes the global available.
export interface PoTokenResult {
  poToken: string;
  /** Epoch ms after which the renderer should mint a fresh token. */
  expiresAt: number;
  /** 'session' = full BotGuard mint; 'cold-start' = degraded fallback token. */
  kind: 'session' | 'cold-start';
}

export interface AppInfo {
  version: string;
  platform: string;
  arch: string;
  electron: string;
  packaged: boolean;
}

export interface DownloadsBridge {
  writeChunk(id: string, base64Chunk: string, offset: number): Promise<void>;
  read(id: string): Promise<string | null>;
  delete(id: string): Promise<void>;
  list(): Promise<string[]>;
  fileUrl(id: string): Promise<string | null>;
}

export interface DownloadResult {
  canceled: boolean;
  path?: string;
  bytes?: number;
}

export interface DownloadProgress {
  url: string;
  received: number;
  /** 0 when the server sent no Content-Length. */
  total: number;
}

export interface HttpFetchRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /** Text body (JSON / form / plain). Mutually exclusive with bodyBase64. */
  body?: string;
  /** Binary body, base64-encoded. */
  bodyBase64?: string;
  timeoutMs?: number;
}

export interface HttpFetchResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  /** Present for text-like content types. */
  bodyText?: string;
  /** Present instead of bodyText for binary content types. */
  bodyBase64?: string;
  /** Final URL after redirects. */
  url: string;
}

export interface SyncRequest {
  id: string;
  body: string;
}

export interface SyncServerInfo {
  port: number;
  endpoints: string[];
}

export interface TuboraBridge {
  readonly isElectron: true;
  readonly platform: string;
  generatePoToken(identifier: string, requestKey?: string): Promise<PoTokenResult>;
  /** Main-process HTTP fetch (net.fetch, CORS-free, 32MB body cap). */
  httpFetch(request: HttpFetchRequest): Promise<HttpFetchResponse>;
  /** Start (idempotently) the LAN sync relay server. */
  syncServerStart(): Promise<{ port: number; endpoints: string[] }>;
  /** Subscribe to relayed sync exchanges. Returns an unsubscribe function. */
  onSyncRequest(callback: (req: { id: string; body: string }) => void): () => void;
  /** Answer a relayed sync exchange; becomes the HTTP response. */
  syncRespond(id: string, status: number, body: string): Promise<void>;
  openExternal(url: string): Promise<boolean>;
  downloadFile(url: string, filename?: string): Promise<DownloadResult>;
  getAppInfo(): Promise<AppInfo>;
  downloads: DownloadsBridge;
  onDownloadProgress(callback: (progress: DownloadProgress) => void): () => void;
}

declare global {
  interface Window {
    tuboraBridge?: TuboraBridge;
  }
}

export {};
