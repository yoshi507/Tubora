import type { PluginListenerHandle } from '@capacitor/core';

export type NativeCandidateKind = 'hls' | 'dash' | 'progressive' | 'audio' | 'merged';

export interface NativePlaybackCandidate {
  url: string;
  kind: NativeCandidateKind;
  label: string;
  /** Route/client that minted the URL (diagnostics). */
  source?: string;
  /** Per-candidate request headers (e.g. iOS YouTube User-Agent),
   *  applied to this candidate's manifest/segment/media requests. */
  headers?: Record<string, string>;
  /** Audio track URL for kind 'merged'. */
  audioUrl?: string;
}

export interface NativeLoadOptions {
  candidates: NativePlaybackCandidate[];
  startPositionMs?: number;
  autoplay?: boolean;
  audioOnly?: boolean;
  title?: string;
  artist?: string;
  artworkUrl?: string;
  loop?: boolean;
}

export type NativePlayerState =
  | 'idle' | 'buffering' | 'playing' | 'paused' | 'ended' | 'error';

export interface NativePlayerStateEvent {
  state: NativePlayerState;
  positionMs: number;
  durationMs: number;
  candidateIndex: number;
  error?: string;
}

export interface NativePlayerSnapshot extends NativePlayerStateEvent {
  muted: boolean;
  volume: number;
  rate: number;
}

export interface CandidateFailedEvent {
  index: number;
  label: string;
  error: string;
  source?: string;
}

export interface NativeMediaActionEvent {
  action: 'play' | 'pause' | 'next' | 'previous' | 'stop' | 'seek';
  positionMs?: number;
}

export interface NativeBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  /** 'fit' (default) letterboxes; 'zoom' aspect-fills/centre-crops. */
  resizeMode?: 'fit' | 'zoom';
  /** Render behind a transparent WebView (Shorts full-bleed) instead of
   *  above it; web UI then draws/takes touches over the video. */
  behindWebView?: boolean;
}

export interface TuboraNativePlayerPlugin {
  load(options: NativeLoadOptions): Promise<NativePlayerStateEvent>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seekTo(options: { positionMs: number }): Promise<void>;
  setRate(options: { rate: number }): Promise<void>;
  setVolume(options: { volume: number }): Promise<void>;
  setMuted(options: { muted: boolean }): Promise<void>;
  setLoop(options: { loop: boolean }): Promise<void>;
  setBounds(bounds: NativeBounds): Promise<void>;
  /** Show/hide overlay independently of bounds (comments sheet);
   *  bounds updates do not override a hidden overlay. */
  setOverlayVisible(options: { visible: boolean }): Promise<void>;
  stop(): Promise<void>;
  getState(): Promise<NativePlayerSnapshot>;
  requestNotificationPermission(): Promise<{ granted: boolean }>;
  addListener(
    eventName: 'stateChanged',
    listenerFunc: (event: NativePlayerStateEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'candidateFailed',
    listenerFunc: (event: CandidateFailedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'mediaAction',
    listenerFunc: (event: NativeMediaActionEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'tap',
    listenerFunc: () => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'swipe',
    listenerFunc: (event: { direction: 'next' | 'previous' }) => void,
  ): Promise<PluginListenerHandle>;
}

export declare const TuboraNativePlayer: TuboraNativePlayerPlugin;
