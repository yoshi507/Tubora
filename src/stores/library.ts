import { defineStore } from 'pinia';
import type { ChannelSummary, HistoryEntry, Playlist, VideoSummary } from '@/core/types';
import { svcDownloadAction, svcDownloadEnqueue, svcParseImport } from './services';

export interface DownloadRecord {
  id: string; videoId: string; title: string; thumbnail: string; channelName: string;
  status: 'queued' | 'downloading' | 'paused' | 'done' | 'error' | 'cancelled';
  progress: number; /* 0..1 */ audioOnly: boolean; addedAt: number; error?: string; managerId?: string;
}
interface LibraryState {
  subscriptions: ChannelSummary[];
  playlists: Playlist[];
  playlistVideos: Record<string, VideoSummary[]>;
  history: HistoryEntry[];
  watchLater: VideoSummary[];
  downloads: DownloadRecord[];
  searchHistory: string[];
  liked: VideoSummary[];
}
const KEY = 'tubora.library.v1';
const empty = (): LibraryState => ({ subscriptions: [], playlists: [], playlistVideos: {}, history: [], watchLater: [], downloads: [], searchHistory: [], liked: [] });
function load(): LibraryState {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...empty(), ...(JSON.parse(raw) as Partial<LibraryState>) };
  } catch { /* defaults */ }
  return empty();
}
const uid = () => Math.random().toString(36).slice(2, 10);

let syncListenerRegistered = false;
export const useLibraryStore = defineStore('library', {
  state: (): LibraryState => {
    // LAN sync projects merged records into localStorage and fires this
    // event; reload so the UI reflects the other device's library.
    if (!syncListenerRegistered && typeof window !== 'undefined') {
      syncListenerRegistered = true;
      window.addEventListener('tubora:sync-applied', () => {
        try { useLibraryStore().reloadFromStorage(); } catch { /* no pinia yet */ }
      });
    }
    return load();
  },
  getters: {
    isSubscribed: (s) => (channelId: string) => s.subscriptions.some((c) => c.id === channelId),
    continueWatching: (s) => s.history.filter((h) => h.durationSec && h.positionSec > 15 && h.positionSec < h.durationSec * 0.92).slice(0, 12),
    inWatchLater: (s) => (id: string) => s.watchLater.some((v) => v.id === id),
  },
  actions: {
    persist() { try { localStorage.setItem(KEY, JSON.stringify(this.$state)); } catch { /* ignore */ } },
    reloadFromStorage() { Object.assign(this.$state, load()); },
    toggleSubscribe(channel: ChannelSummary): boolean {
      const i = this.subscriptions.findIndex((c) => c.id === channel.id);
      if (i >= 0) this.subscriptions.splice(i, 1); else this.subscriptions.unshift(channel);
      this.persist();
      return i < 0;
    },
    recordHistory(entry: HistoryEntry) {
      this.history = [entry, ...this.history.filter((h) => h.videoId !== entry.videoId)].slice(0, 300);
      this.persist();
    },
    clearHistory() { this.history = []; this.persist(); },
    removeHistory(videoId: string) { this.history = this.history.filter((h) => h.videoId !== videoId); this.persist(); },
    toggleWatchLater(video: VideoSummary): boolean {
      const i = this.watchLater.findIndex((v) => v.id === video.id);
      if (i >= 0) this.watchLater.splice(i, 1); else this.watchLater.unshift(video);
      this.persist();
      return i < 0;
    },
    createPlaylist(title: string): Playlist {
      const p: Playlist = { id: uid(), title: title.trim() || 'Untitled playlist', videoIds: [], createdAt: Date.now(), updatedAt: Date.now() };
      this.playlists.unshift(p); this.playlistVideos[p.id] = []; this.persist();
      return p;
    },
    deletePlaylist(id: string) {
      this.playlists = this.playlists.filter((p) => p.id !== id);
      delete this.playlistVideos[id]; this.persist();
    },
    addToPlaylist(playlistId: string, video: VideoSummary) {
      const p = this.playlists.find((x) => x.id === playlistId);
      if (!p || p.videoIds.includes(video.id)) return;
      p.videoIds.push(video.id); p.updatedAt = Date.now();
      (this.playlistVideos[playlistId] ??= []).push(video);
      this.persist();
    },
    removeFromPlaylist(playlistId: string, videoId: string) {
      const p = this.playlists.find((x) => x.id === playlistId);
      if (p) { p.videoIds = p.videoIds.filter((v) => v !== videoId); p.updatedAt = Date.now(); }
      this.playlistVideos[playlistId] = (this.playlistVideos[playlistId] ?? []).filter((v) => v.id !== videoId);
      this.persist();
    },
    rememberSearch(q: string) {
      const t = q.trim(); if (!t) return;
      this.searchHistory = [t, ...this.searchHistory.filter((x) => x !== t)].slice(0, 20);
      this.persist();
    },
    clearSearchHistory() { this.searchHistory = []; this.persist(); },
    /* Downloads: records live here; transfer is delegated to core DownloadManager when present. */
    async enqueueDownload(video: VideoSummary, audioOnly = false): Promise<DownloadRecord> {
      const rec: DownloadRecord = { id: uid(), videoId: video.id, title: video.title, thumbnail: video.thumbnail,
        channelName: video.channelName, status: 'queued', progress: 0, audioOnly, addedAt: Date.now() };
      this.downloads.unshift(rec); this.persist();
      const managerId = await svcDownloadEnqueue({ videoId: video.id, title: video.title, audioOnly,
        onProgress: (p, state) => { rec.progress = Math.min(1, Math.max(0, p));
          rec.status = state === 'completed' || p >= 1 ? 'done' : state === 'paused' ? 'paused' : state === 'failed' ? 'error' : 'downloading';
          this.persist(); } });
      if (!managerId) { rec.status = 'error'; rec.error = 'Download could not start — no stream route available.'; this.persist(); }
      else { rec.managerId = managerId; if (rec.status === 'queued') rec.status = 'downloading'; this.persist(); }
      return rec;
    },
    async downloadAction(id: string, action: 'pause' | 'resume' | 'cancel') {
      const rec = this.downloads.find((d) => d.id === id);
      if (!rec) return;
      if (rec.managerId) await svcDownloadAction(action, rec.managerId);
      rec.status = action === 'pause' ? 'paused' : action === 'resume' ? 'downloading' : 'cancelled';
      this.persist();
    },
    removeDownload(id: string) { this.downloads = this.downloads.filter((d) => d.id !== id); this.persist(); },
    exportJson(): string { return JSON.stringify(this.$state, null, 2); },
    /** Import: core parsers first (Takeout/FreeTube/etc.), then Tubora's own JSON shape. */
    async importText(text: string, filename: string): Promise<string> {
      const parsed = await svcParseImport(text, filename);
      const data = (parsed && typeof parsed === 'object' ? parsed : safeJson(text)) as Partial<LibraryState> & Record<string, unknown> | null;
      if (!data) throw new Error('That file could not be read as a Tubora / Takeout / subscriptions export.');
      let added = 0;
      const subs = (data.subscriptions as ChannelSummary[] | undefined) ?? [];
      for (const c of subs) if (c?.id && !this.isSubscribed(c.id)) { this.subscriptions.push(c); added++; }
      for (const p of (data.playlists as Playlist[] | undefined) ?? []) {
        if (p?.id && !this.playlists.some((x) => x.id === p.id)) { this.playlists.push(p); added++; }
      }
      if (Array.isArray(data.history)) this.history = [...(data.history as HistoryEntry[]), ...this.history].slice(0, 300);
      if (Array.isArray(data.watchLater)) this.watchLater = data.watchLater as VideoSummary[];
      this.persist();
      return added ? `Imported ${added} item${added === 1 ? '' : 's'}.` : 'Import read OK — nothing new to add.';
    },
    storageBytes(): number {
      try { return (localStorage.getItem(KEY)?.length ?? 0) * 2; } catch { return 0; }
    },
    wipe() { Object.assign(this.$state, empty()); this.persist(); },
  },
});
function safeJson(text: string): unknown { try { return JSON.parse(text); } catch { return null; } }
