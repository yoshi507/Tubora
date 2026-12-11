// Tubora preload: exposes a narrow bridge as window.tuboraBridge.
// Keep this surface small and typed (see bridge.d.ts); never expose ipcRenderer.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tuboraBridge', {
  isElectron: true,
  platform: process.platform,

  /** Mint a PO token bound to `identifier` (visitor ID / data sync ID / video ID). */
  generatePoToken: (identifier, requestKey) =>
    ipcRenderer.invoke('tubora:generate-po-token', identifier, requestKey),

  /**
   * Main-process HTTP fetch (net.fetch, CORS-free). Request
   * { url, method?, headers?, body?, bodyBase64?, timeoutMs? } resolves
   * { status, statusText, headers, bodyText? | bodyBase64?, url }.
   */
  httpFetch: (request) => ipcRenderer.invoke('tubora:http-fetch', request),

  /** Start (idempotently) the LAN sync relay. Resolves { port, endpoints }. */
  syncServerStart: () => ipcRenderer.invoke('tubora:sync-server-start'),

  /**
   * Subscribe to inbound sync exchanges { id, body } relayed from the LAN
   * server. Answer each with syncRespond. Returns an unsubscribe function.
   */
  onSyncRequest: (callback) => {
    const listener = (_event, request) => callback(request);
    ipcRenderer.on('tubora:sync-request', listener);
    return () => ipcRenderer.removeListener('tubora:sync-request', listener);
  },

  /** Answer a relayed sync exchange; becomes the HTTP response. */
  syncRespond: async (id, status, body) => {
    await ipcRenderer.invoke('tubora:sync-respond', id, status, body);
  },

  /** Open an http(s)/mailto URL in the OS default handler. Resolves false if rejected. */
  openExternal: (url) => ipcRenderer.invoke('tubora:open-external', url),

  /** Save a remote file via a native dialog; progress via onDownloadProgress. */
  downloadFile: (url, filename) => ipcRenderer.invoke('tubora:download-file', { url, filename }),

  /** { version, platform, arch, electron, packaged } */
  getAppInfo: () => ipcRenderer.invoke('tubora:app-info'),

  /** In-app download byte storage (userData/downloads in main). */
  downloads: {
    writeChunk: (id, base64Chunk, offset) =>
      ipcRenderer.invoke('tubora:downloads-write-chunk', id, base64Chunk, offset),
    read: (id) => ipcRenderer.invoke('tubora:downloads-read', id),
    delete: (id) => ipcRenderer.invoke('tubora:downloads-delete', id),
    list: () => ipcRenderer.invoke('tubora:downloads-list'),
    fileUrl: (id) => ipcRenderer.invoke('tubora:downloads-file-url', id),
  },

  /** Subscribe to download progress { url, received, total }. Returns unsubscribe. */
  onDownloadProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('tubora:download-progress', listener);
    return () => ipcRenderer.removeListener('tubora:download-progress', listener);
  },
});
