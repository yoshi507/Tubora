import {
  defaultSettings,
  type AppSettings,
  type ChannelSummary,
  type HistoryEntry,
  type Playlist,
  type Profile,
} from '@/core/types';
import type { LibraryStore } from './storage';

export const TABLES = {
  profiles: 'profiles',
  subscriptions: 'subscriptions',
  playlists: 'playlists',
  history: 'history',
  searchHistory: 'searchHistory',
} as const;

const SETTINGS_KEY = 'settings';
const ACTIVE_PROFILE_KEY = 'activeProfileId';

export interface Subscription {
  profileId: string;
  channelId: string;
  name: string;
  avatar: string;
  subscribedAt: number;
}

export type PlaylistKind = 'user' | 'watch-later';

export interface StoredPlaylist extends Playlist {
  profileId: string;
  kind: PlaylistKind;
}

export interface StoredHistoryEntry extends HistoryEntry {
  profileId: string;
}

export interface SearchHistoryEntry {
  id: string;
  profileId: string;
  query: string;
  searchedAt: number;
}

export interface LibraryServiceOptions {
  /** Injectable clock for tests. Defaults to Date.now. */
  now?: () => number;
  /** Injectable id generator for tests. */
  idGen?: () => string;
}

const AVATAR_COLORS = ['#2f7bff', '#ff5c7a', '#ffb02e', '#2ecc71', '#9b59b6', '#00b8c4'];

let fallbackCounter = 0;
function defaultIdGen(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  fallbackCounter += 1;
  return `id-${Date.now().toString(36)}-${fallbackCounter.toString(36)}`;
}

const subId = (profileId: string, channelId: string) => `${profileId}:${channelId}`;
const histId = (profileId: string, videoId: string) => `${profileId}:${videoId}`;
export const watchLaterId = (profileId: string) => `watch-later:${profileId}`;

/**
 * Profiles, subscriptions, playlists, history, search history and settings
 * on top of any LibraryStore. All profile-scoped methods accept an optional
 * profileId and default to the active profile.
 */
export class LibraryService {
  readonly store: LibraryStore;
  private now: () => number;
  private idGen: () => string;

  constructor(store: LibraryStore, options: LibraryServiceOptions = {}) {
    this.store = store;
    this.now = options.now ?? Date.now;
    this.idGen = options.idGen ?? defaultIdGen;
  }

  /** Ensure at least one profile exists and an active profile is set. */
  async init(): Promise<Profile> {
    const profiles = await this.listProfiles();
    const active = profiles.length ? profiles[0] : await this.createProfile('Default');
    const activeId = await this.store.getValue<string>(ACTIVE_PROFILE_KEY);
    if (!activeId || !profiles.some((p) => p.id === activeId)) {
      await this.store.setValue(ACTIVE_PROFILE_KEY, active.id);
      return active;
    }
    return profiles.find((p) => p.id === activeId) ?? active;
  }

  /* ------------------------------ profiles ------------------------------ */

  async createProfile(name: string, avatarColor?: string): Promise<Profile> {
    const existing = await this.listProfiles();
    const profile: Profile = {
      id: this.idGen(),
      name: name.trim() || 'Profile',
      avatarColor: avatarColor ?? AVATAR_COLORS[existing.length % AVATAR_COLORS.length],
    };
    await this.store.putRecord(TABLES.profiles, profile.id, profile);
    if (existing.length === 0) {
      await this.store.setValue(ACTIVE_PROFILE_KEY, profile.id);
    }
    return profile;
  }

  async listProfiles(): Promise<Profile[]> {
    const profiles = await this.store.allRecords<Profile>(TABLES.profiles);
    return profiles.sort((a, b) => a.name.localeCompare(b.name));
  }

  async getProfile(id: string): Promise<Profile | null> {
    return this.store.getRecord<Profile>(TABLES.profiles, id);
  }

  async updateProfile(
    id: string,
    patch: Partial<Pick<Profile, 'name' | 'avatarColor'>>,
  ): Promise<Profile> {
    const profile = await this.getProfile(id);
    if (!profile) throw new Error(`Profile not found: ${id}`);
    const updated: Profile = {
      ...profile,
      ...(patch.name !== undefined ? { name: patch.name.trim() || profile.name } : {}),
      ...(patch.avatarColor !== undefined ? { avatarColor: patch.avatarColor } : {}),
    };
    await this.store.putRecord(TABLES.profiles, id, updated);
    return updated;
  }

  /**
   * Delete a profile and everything scoped to it (subscriptions, playlists
   * including watch-later, history, search history). Refuses to delete the
   * last remaining profile so the app always has one.
   */
  async deleteProfile(id: string): Promise<void> {
    const profiles = await this.listProfiles();
    if (!profiles.some((p) => p.id === id)) throw new Error(`Profile not found: ${id}`);
    if (profiles.length <= 1) throw new Error('Cannot delete the last profile');

    const [subs, playlists, history, searches] = await Promise.all([
      this.store.allRecords<Subscription>(TABLES.subscriptions),
      this.store.allRecords<StoredPlaylist>(TABLES.playlists),
      this.store.allRecords<StoredHistoryEntry>(TABLES.history),
      this.store.allRecords<SearchHistoryEntry>(TABLES.searchHistory),
    ]);
    await Promise.all([
      ...subs.filter((s) => s.profileId === id)
        .map((s) => this.store.deleteRecord(TABLES.subscriptions, subId(id, s.channelId))),
      ...playlists.filter((p) => p.profileId === id)
        .map((p) => this.store.deleteRecord(TABLES.playlists, p.id)),
      ...history.filter((h) => h.profileId === id)
        .map((h) => this.store.deleteRecord(TABLES.history, histId(id, h.videoId))),
      ...searches.filter((s) => s.profileId === id)
        .map((s) => this.store.deleteRecord(TABLES.searchHistory, s.id)),
    ]);
    await this.store.deleteRecord(TABLES.profiles, id);
    if ((await this.store.getValue<string>(ACTIVE_PROFILE_KEY)) === id) {
      const remaining = profiles.filter((p) => p.id !== id);
      await this.store.setValue(ACTIVE_PROFILE_KEY, remaining[0].id);
    }
  }

  async getActiveProfile(): Promise<Profile> {
    const id = await this.store.getValue<string>(ACTIVE_PROFILE_KEY);
    const profile = id ? await this.getProfile(id) : null;
    return profile ?? this.init();
  }

  async setActiveProfile(id: string): Promise<Profile> {
    const profile = await this.getProfile(id);
    if (!profile) throw new Error(`Profile not found: ${id}`);
    await this.store.setValue(ACTIVE_PROFILE_KEY, id);
    return profile;
  }

  private async resolveProfileId(profileId?: string): Promise<string> {
    if (profileId) return profileId;
    return (await this.getActiveProfile()).id;
  }

  /* --------------------------- subscriptions ---------------------------- */

  async subscribe(
    channel: Pick<ChannelSummary, 'id' | 'name'> & { avatar?: string },
    profileId?: string,
    at?: number,
  ): Promise<Subscription> {
    const pid = await this.resolveProfileId(profileId);
    const existing = await this.store.getRecord<Subscription>(
      TABLES.subscriptions, subId(pid, channel.id));
    const sub: Subscription = {
      profileId: pid,
      channelId: channel.id,
      name: channel.name || existing?.name || channel.id,
      avatar: channel.avatar ?? existing?.avatar ?? '',
      subscribedAt: existing?.subscribedAt ?? at ?? this.now(),
    };
    await this.store.putRecord(TABLES.subscriptions, subId(pid, channel.id), sub);
    return sub;
  }

  async unsubscribe(channelId: string, profileId?: string): Promise<void> {
    const pid = await this.resolveProfileId(profileId);
    await this.store.deleteRecord(TABLES.subscriptions, subId(pid, channelId));
  }

  async isSubscribed(channelId: string, profileId?: string): Promise<boolean> {
    const pid = await this.resolveProfileId(profileId);
    return (await this.store.getRecord(TABLES.subscriptions, subId(pid, channelId))) !== null;
  }

  async listSubscriptions(profileId?: string): Promise<Subscription[]> {
    const pid = await this.resolveProfileId(profileId);
    const all = await this.store.allRecords<Subscription>(TABLES.subscriptions);
    return all
      .filter((s) => s.profileId === pid)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /* ------------------------------ playlists ----------------------------- */

  async createPlaylist(title: string, profileId?: string, at?: number): Promise<StoredPlaylist> {
    const pid = await this.resolveProfileId(profileId);
    const ts = at ?? this.now();
    const playlist: StoredPlaylist = {
      id: this.idGen(),
      profileId: pid,
      kind: 'user',
      title: title.trim() || 'Untitled playlist',
      videoIds: [],
      createdAt: ts,
      updatedAt: ts,
    };
    await this.store.putRecord(TABLES.playlists, playlist.id, playlist);
    return playlist;
  }

  async getPlaylist(id: string): Promise<StoredPlaylist | null> {
    return this.store.getRecord<StoredPlaylist>(TABLES.playlists, id);
  }

  async listPlaylists(
    profileId?: string,
    options: { includeWatchLater?: boolean } = {},
  ): Promise<StoredPlaylist[]> {
    const pid = await this.resolveProfileId(profileId);
    const all = await this.store.allRecords<StoredPlaylist>(TABLES.playlists);
    return all
      .filter((p) => p.profileId === pid)
      .filter((p) => options.includeWatchLater || p.kind !== 'watch-later')
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  private async requirePlaylist(id: string): Promise<StoredPlaylist> {
    const playlist = await this.getPlaylist(id);
    if (!playlist) throw new Error(`Playlist not found: ${id}`);
    return playlist;
  }

  private async savePlaylist(playlist: StoredPlaylist): Promise<StoredPlaylist> {
    const updated = { ...playlist, updatedAt: this.now() };
    await this.store.putRecord(TABLES.playlists, updated.id, updated);
    return updated;
  }

  async renamePlaylist(id: string, title: string): Promise<StoredPlaylist> {
    const playlist = await this.requirePlaylist(id);
    return this.savePlaylist({ ...playlist, title: title.trim() || playlist.title });
  }

  async deletePlaylist(id: string): Promise<void> {
    await this.store.deleteRecord(TABLES.playlists, id);
  }

  /** Add a video (no-op if already present). Returns the updated playlist. */
  async addToPlaylist(id: string, videoId: string): Promise<StoredPlaylist> {
    const playlist = await this.requirePlaylist(id);
    if (playlist.videoIds.includes(videoId)) return playlist;
    return this.savePlaylist({ ...playlist, videoIds: [...playlist.videoIds, videoId] });
  }

  async removeFromPlaylist(id: string, videoId: string): Promise<StoredPlaylist> {
    const playlist = await this.requirePlaylist(id);
    return this.savePlaylist({
      ...playlist,
      videoIds: playlist.videoIds.filter((v) => v !== videoId),
    });
  }

  /** Replace the order; `videoIds` must be a permutation of the current ids. */
  async reorderPlaylist(id: string, videoIds: string[]): Promise<StoredPlaylist> {
    const playlist = await this.requirePlaylist(id);
    const sameSet =
      videoIds.length === playlist.videoIds.length &&
      [...videoIds].sort().join('\0') === [...playlist.videoIds].sort().join('\0');
    if (!sameSet) throw new Error('reorderPlaylist requires the same set of video ids');
    return this.savePlaylist({ ...playlist, videoIds: [...videoIds] });
  }

  async moveInPlaylist(id: string, fromIndex: number, toIndex: number): Promise<StoredPlaylist> {
    const playlist = await this.requirePlaylist(id);
    const ids = [...playlist.videoIds];
    if (fromIndex < 0 || fromIndex >= ids.length || toIndex < 0 || toIndex >= ids.length) {
      throw new Error(`moveInPlaylist index out of range: ${fromIndex} -> ${toIndex}`);
    }
    const [moved] = ids.splice(fromIndex, 1);
    ids.splice(toIndex, 0, moved);
    return this.savePlaylist({ ...playlist, videoIds: ids });
  }

  /* ----------------------------- watch later ---------------------------- */

  /** The per-profile special playlist, created lazily on first access. */
  async getWatchLater(profileId?: string): Promise<StoredPlaylist> {
    const pid = await this.resolveProfileId(profileId);
    const id = watchLaterId(pid);
    const existing = await this.getPlaylist(id);
    if (existing) return existing;
    const ts = this.now();
    const playlist: StoredPlaylist = {
      id, profileId: pid, kind: 'watch-later', title: 'Watch Later',
      videoIds: [], createdAt: ts, updatedAt: ts,
    };
    await this.store.putRecord(TABLES.playlists, id, playlist);
    return playlist;
  }

  async addToWatchLater(videoId: string, profileId?: string): Promise<StoredPlaylist> {
    const playlist = await this.getWatchLater(profileId);
    return this.addToPlaylist(playlist.id, videoId);
  }

  async removeFromWatchLater(videoId: string, profileId?: string): Promise<StoredPlaylist> {
    const playlist = await this.getWatchLater(profileId);
    return this.removeFromPlaylist(playlist.id, videoId);
  }

  async isInWatchLater(videoId: string, profileId?: string): Promise<boolean> {
    const playlist = await this.getWatchLater(profileId);
    return playlist.videoIds.includes(videoId);
  }

  /* ------------------------------- history ------------------------------ */

  /**
   * Record (or update) a watch. Re-watching a video updates its position
   * and timestamp in place rather than creating a duplicate entry.
   */
  async recordHistory(
    entry: Omit<HistoryEntry, 'watchedAt'> & { watchedAt?: number },
    profileId?: string,
  ): Promise<StoredHistoryEntry> {
    const pid = await this.resolveProfileId(profileId);
    const stored: StoredHistoryEntry = {
      ...entry,
      profileId: pid,
      positionSec: Math.max(0, entry.positionSec),
      watchedAt: entry.watchedAt ?? this.now(),
    };
    await this.store.putRecord(TABLES.history, histId(pid, entry.videoId), stored);
    return stored;
  }

  async getHistoryEntry(videoId: string, profileId?: string): Promise<StoredHistoryEntry | null> {
    const pid = await this.resolveProfileId(profileId);
    return this.store.getRecord<StoredHistoryEntry>(TABLES.history, histId(pid, videoId));
  }

  async listHistory(profileId?: string, limit?: number): Promise<StoredHistoryEntry[]> {
    const pid = await this.resolveProfileId(profileId);
    const all = await this.store.allRecords<StoredHistoryEntry>(TABLES.history);
    const sorted = all
      .filter((h) => h.profileId === pid)
      .sort((a, b) => b.watchedAt - a.watchedAt);
    return limit === undefined ? sorted : sorted.slice(0, Math.max(0, limit));
  }

  /**
   * Continue watching: started properly (>10s in) but not effectively
   * finished (<90% of a known duration), most recent first.
   */
  async continueWatching(profileId?: string, limit?: number): Promise<StoredHistoryEntry[]> {
    const history = await this.listHistory(profileId);
    const resumable = history.filter(
      (h) =>
        h.positionSec > 10 &&
        h.durationSec !== undefined &&
        h.durationSec > 0 &&
        h.positionSec < 0.9 * h.durationSec,
    );
    return limit === undefined ? resumable : resumable.slice(0, Math.max(0, limit));
  }

  async removeHistory(videoId: string, profileId?: string): Promise<void> {
    const pid = await this.resolveProfileId(profileId);
    await this.store.deleteRecord(TABLES.history, histId(pid, videoId));
  }

  async clearHistory(profileId?: string): Promise<void> {
    const pid = await this.resolveProfileId(profileId);
    const all = await this.store.allRecords<StoredHistoryEntry>(TABLES.history);
    await Promise.all(
      all.filter((h) => h.profileId === pid)
        .map((h) => this.store.deleteRecord(TABLES.history, histId(pid, h.videoId))),
    );
  }

  /* ---------------------------- search history -------------------------- */

  /** Add a query; repeats (case-insensitive) move to the front. */
  async addSearch(query: string, profileId?: string, at?: number): Promise<SearchHistoryEntry | null> {
    const trimmed = query.trim();
    if (!trimmed) return null;
    const pid = await this.resolveProfileId(profileId);
    const existing = (await this.listSearchHistory(pid))
      .find((s) => s.query.toLowerCase() === trimmed.toLowerCase());
    if (existing) await this.store.deleteRecord(TABLES.searchHistory, existing.id);
    const entry: SearchHistoryEntry = {
      id: this.idGen(), profileId: pid, query: trimmed, searchedAt: at ?? this.now(),
    };
    await this.store.putRecord(TABLES.searchHistory, entry.id, entry);
    return entry;
  }

  async listSearchHistory(profileId?: string, limit = 50): Promise<SearchHistoryEntry[]> {
    const pid = await this.resolveProfileId(profileId);
    const all = await this.store.allRecords<SearchHistoryEntry>(TABLES.searchHistory);
    return all
      .filter((s) => s.profileId === pid)
      .sort((a, b) => b.searchedAt - a.searchedAt)
      .slice(0, Math.max(0, limit));
  }

  async removeSearch(id: string): Promise<void> {
    await this.store.deleteRecord(TABLES.searchHistory, id);
  }

  async clearSearchHistory(profileId?: string): Promise<void> {
    const pid = await this.resolveProfileId(profileId);
    const all = await this.store.allRecords<SearchHistoryEntry>(TABLES.searchHistory);
    await Promise.all(
      all.filter((s) => s.profileId === pid)
        .map((s) => this.store.deleteRecord(TABLES.searchHistory, s.id)),
    );
  }

  /* ------------------------------- settings ----------------------------- */

  /** Stored settings merged over `defaultSettings` (syncCategories deep-merged). */
  async getSettings(): Promise<AppSettings> {
    const stored = await this.store.getValue<Partial<AppSettings>>(SETTINGS_KEY);
    return mergeSettings(stored ?? {});
  }

  async setSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    const current = await this.getSettings();
    const merged = mergeSettings({ ...current, ...patch }, current);
    await this.store.setValue(SETTINGS_KEY, merged);
    return merged;
  }

  async resetSettings(): Promise<AppSettings> {
    await this.store.deleteValue(SETTINGS_KEY);
    return mergeSettings({});
  }
}

export function mergeSettings(
  stored: Partial<AppSettings>,
  base: AppSettings = defaultSettings,
): AppSettings {
  return {
    ...base,
    ...stored,
    invidiousInstances: stored.invidiousInstances ?? [...base.invidiousInstances],
    pipedInstances: stored.pipedInstances ?? [...base.pipedInstances],
    syncCategories: { ...base.syncCategories, ...(stored.syncCategories ?? {}) },
  };
}
