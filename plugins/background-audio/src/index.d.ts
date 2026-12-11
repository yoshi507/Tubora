import type { PluginListenerHandle } from '@capacitor/core';

export interface NowPlayingInfo {
  title: string;
  artist?: string;
  artworkUrl?: string;
  durationSec?: number;
  positionSec?: number;
  playing: boolean;
}

export interface PlaybackStateInfo {
  playing: boolean;
  positionSec?: number;
  durationSec?: number;
}

export interface MediaActionEvent {
  action: 'play' | 'pause' | 'next' | 'previous' | 'seek' | 'stop';
  positionSec?: number;
}

export interface TuboraBackgroundAudioPlugin {
  setNowPlaying(info: NowPlayingInfo): Promise<void>;
  setPlaybackState(state: PlaybackStateInfo): Promise<void>;
  stop(): Promise<void>;
  requestNotificationPermission(): Promise<{ granted: boolean }>;
  addListener(
    eventName: 'mediaAction',
    listenerFunc: (event: MediaActionEvent) => void,
  ): Promise<PluginListenerHandle>;
}

export declare const TuboraBackgroundAudio: TuboraBackgroundAudioPlugin;
