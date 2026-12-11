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

export type NativeFullscreenOrientation = 'landscape' | 'portrait' | 'sensor';

export interface NativeSetFullscreenOptions {
  enabled: boolean;
  /** Orientation lock while fullscreen (default 'landscape').
   *  'sensor' follows the device. Ignored when disabling. */
  orientation?: NativeFullscreenOrientation;
}

export interface NativeFullscreenChangedEvent {
  enabled: boolean;
  orientation: NativeFullscreenOrientation;
}

/** First real video frame rendered (drop poster/spinner on this,
 *  not on READY, which can precede pixels). */
export interface NativeFirstFrameEvent {
  candidateIndex: number;
  positionMs: number;
  videoWidth?: number;
  videoHeight?: number;
}

export interface NativeTapEvent {
  /** Normalized 0..1 position within the video overlay. */
  x: number;
  y: number;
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
  /** Window-level fullscreen (orientation + immersive bars + cutout);
   *  JS still owns bounds — send full-viewport setBounds. Back press
   *  while fullscreen exits and emits 'fullscreenChanged'. */
  setFullscreen(
    options: NativeSetFullscreenOptions,
  ): Promise<NativeFullscreenChangedEvent>;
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
    eventName: 'firstFrame',
    listenerFunc: (event: NativeFirstFrameEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'fullscreenChanged',
    listenerFunc: (event: NativeFullscreenChangedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'tap',
    listenerFunc: (event: NativeTapEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'swipe',
    listenerFunc: (event: { direction: 'next' | 'previous' }) => void,
  ): Promise<PluginListenerHandle>;
}

export declare const TuboraNativePlayer: TuboraNativePlayerPlugin;
