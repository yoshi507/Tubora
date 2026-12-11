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

  /** Open an http(s)/mailto URL in the OS default handler. Resolves false if rejected. */
  openExternal: (url) => ipcRenderer.invoke('tubora:open-external', url),

  /** Save a remote file via a native dialog; progress via onDownloadProgress. */
  downloadFile: (url, filename) => ipcRenderer.invoke('tubora:download-file', { url, filename }),

  /** { version, platform, arch, electron, packaged } */
  getAppInfo: () => ipcRenderer.invoke('tubora:app-info'),

  /** Subscribe to hardware media keys. Returns an unsubscribe function. */
  onMediaKey: (callback) => {
    const listener = (_event, action) => callback(action);
    ipcRenderer.on('tubora:media-key', listener);
    return () => ipcRenderer.removeListener('tubora:media-key', listener);
  },

  /** Subscribe to download progress { url, received, total }. Returns unsubscribe. */
  onDownloadProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('tubora:download-progress', listener);
    return () => ipcRenderer.removeListener('tubora:download-progress', listener);
  },
});
