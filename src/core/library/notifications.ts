import type { VideoSummary } from '@/core/types';
import type { LibraryStore } from './storage';
import type { Subscription } from './library';

export interface NewVideoEvent {
  channelId: string;
  channelName: string;
  video: VideoSummary;
  detectedAt: number;
}

export type LatestVideoFetcher = (channelId: string) => Promise<VideoSummary | null>;
export type ChannelSource = () => Promise<Pick<Subscription, 'channelId' | 'name'>[]>;

export interface NotificationPollerOptions {
  store: LibraryStore;
  /** Injected so this module stays decoupled from the extraction layer. */
  fetchLatest: LatestVideoFetcher;
  /** Channels to watch, re-read on every poll (so new subs are picked up). */
  getChannels: ChannelSource;
  /** Poll interval for start(). Default 15 minutes. */
  intervalMs?: number;
  onNewVideo?: (event: NewVideoEvent) => void;
  onError?: (channelId: string, error: unknown) => void;
  /**
   * Also fire an OS/browser Notification when the Notification API is
   * available and permission is already granted. Default true; guarded,
   * never prompts on its own (call requestNotificationPermission from a
   * user gesture).
   */
  systemNotifications?: boolean;
  /**
   * Emit for the latest video the first time a channel is seen. Default
   * false: first sight only seeds the dedupe marker, so subscribing (or
   * first run) doesn't spam a notification per channel.
   */
  emitOnFirstSeen?: boolean;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Injectable timers for tests. */
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

const lastSeenKey = (channelId: string) => `notif:lastSeen:${channelId}`;

/**
 * Local new-video notifications: periodically asks the injected fetcher for
 * each subscribed channel's latest video and emits when it changes. The
 * last-seen video id per channel is persisted in the store, so restarts
 * don't re-notify. No push service / account involved.
 */
export class NotificationPoller {
  private options: Required<Omit<NotificationPollerOptions,
    'onNewVideo' | 'onError' | 'setIntervalFn' | 'clearIntervalFn'>> &
    Pick<NotificationPollerOptions, 'onNewVideo' | 'onError'>;
  private setIntervalFn: (fn: () => void, ms: number) => unknown;
  private clearIntervalFn: (handle: unknown) => void;
  private timer: unknown = null;
  private polling = false;

  constructor(options: NotificationPollerOptions) {
    this.options = {
      intervalMs: 15 * 60 * 1000,
      systemNotifications: true,
      emitOnFirstSeen: false,
      now: Date.now,
      ...options,
    };
    this.setIntervalFn = options.setIntervalFn ??
      ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = options.clearIntervalFn ??
      ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
  }

  get isRunning(): boolean {
    return this.timer !== null;
  }

  /** Start polling. Does not poll immediately; call pollOnce() for that. */
  start(): void {
    if (this.timer !== null) return;
    this.timer = this.setIntervalFn(() => {
      void this.pollOnce().catch(() => { /* per-channel errors handled inside */ });
    }, this.options.intervalMs);
    // Don't keep a Node process alive just for polling (Electron main/tests).
    const t = this.timer as { unref?: () => void } | null;
    if (t && typeof t.unref === 'function') t.unref();
  }

  stop(): void {
    if (this.timer === null) return;
    this.clearIntervalFn(this.timer);
    this.timer = null;
  }

  /**
   * Check every channel once. Returns the new-video events found (also
   * delivered to onNewVideo). A failing channel is reported via onError
   * and does not stop the others. Overlapping calls are coalesced: a call
   * made while a poll is in flight returns [] immediately.
   */
  async pollOnce(): Promise<NewVideoEvent[]> {
    if (this.polling) return [];
    this.polling = true;
    try {
      const channels = await this.options.getChannels();
      const events: NewVideoEvent[] = [];
      for (const channel of channels) {
        try {
          const event = await this.checkChannel(channel.channelId, channel.name);
          if (event) events.push(event);
        } catch (error) {
          this.options.onError?.(channel.channelId, error);
        }
      }
      return events;
    } finally {
      this.polling = false;
    }
  }

  private async checkChannel(
    channelId: string,
    channelName: string,
  ): Promise<NewVideoEvent | null> {
    const latest = await this.options.fetchLatest(channelId);
    if (!latest) return null;
    const lastSeen = await this.options.store.getValue<string>(lastSeenKey(channelId));
    if (lastSeen === latest.id) return null;
    await this.options.store.setValue(lastSeenKey(channelId), latest.id);
    if (lastSeen === null && !this.options.emitOnFirstSeen) return null;
    const event: NewVideoEvent = {
      channelId,
      channelName: channelName || latest.channelName || channelId,
      video: latest,
      detectedAt: this.options.now(),
    };
    this.options.onNewVideo?.(event);
    if (this.options.systemNotifications) showSystemNotification(event);
    return event;
  }

  /** Forget dedupe markers (e.g. after unsubscribing). */
  async forgetChannel(channelId: string): Promise<void> {
    await this.options.store.deleteValue(lastSeenKey(channelId));
  }
}

/** Fire a system notification if the API exists and permission is granted. */
export function showSystemNotification(event: NewVideoEvent): boolean {
  try {
    const N = (globalThis as { Notification?: typeof Notification }).Notification;
    if (!N || N.permission !== 'granted') return false;
    new N(event.channelName, {
      body: event.video.title,
      icon: event.video.thumbnail || undefined,
      tag: `tubora-${event.channelId}-${event.video.id}`,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Ask for notification permission. Must be called from a user gesture in
 * browsers. Returns the resulting permission, or 'unsupported'.
 */
export async function requestNotificationPermission(): Promise<string> {
  try {
    const N = (globalThis as { Notification?: typeof Notification }).Notification;
    if (!N) return 'unsupported';
    if (N.permission !== 'default') return N.permission;
    return await N.requestPermission();
  } catch {
    return 'unsupported';
  }
}
