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

export type MediaKeyAction = 'play-pause' | 'next' | 'previous' | 'stop';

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

export interface TuboraBridge {
  readonly isElectron: true;
  readonly platform: string;
  generatePoToken(identifier: string, requestKey?: string): Promise<PoTokenResult>;
  openExternal(url: string): Promise<boolean>;
  downloadFile(url: string, filename?: string): Promise<DownloadResult>;
  getAppInfo(): Promise<AppInfo>;
  onMediaKey(callback: (action: MediaKeyAction) => void): () => void;
  onDownloadProgress(callback: (progress: DownloadProgress) => void): () => void;
}

declare global {
  interface Window {
    tuboraBridge?: TuboraBridge;
  }
}

export {};
