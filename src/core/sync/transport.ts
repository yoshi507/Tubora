// Original MIT-licensed code for Tubora. WebRTC data-channel transport.
//
// Signalling is manual/QR: createOffer() returns a compact string, the
// other device acceptOffer()s it and returns an answer string, the first
// acceptAnswer()s that. ICE is gathered fully before returning (no trickle)
// so a single string carries everything — that is what makes QR exchange
// possible at all.
//
// There is NO default hosted relay/STUN: iceServers come only from the
// user's own settings. With nothing configured, only host candidates are
// used, which works on the same LAN (the primary sync scenario) and fails
// honestly across NATs rather than silently depending on a third party.

import type { AppSettings } from '@/core/types';
import {
  base64UrlToBytes, bytesToBase64Url, decryptFromWire, encryptToWire,
} from './crypto';

export type IceSettings = Pick<AppSettings, 'stunUrl' | 'turnUrl' | 'turnUsername' | 'turnCredential'>;

export function buildIceConfig(settings: IceSettings): RTCConfiguration {
  const iceServers: RTCIceServer[] = [];
  const stun = settings.stunUrl.trim();
  const turn = settings.turnUrl.trim();
  if (stun) iceServers.push({ urls: stun });
  if (turn) {
    iceServers.push({
      urls: turn,
      ...(settings.turnUsername ? { username: settings.turnUsername } : {}),
      ...(settings.turnCredential ? { credential: settings.turnCredential } : {}),
    });
  }
  return { iceServers };
}

export interface SignalPayload {
  type: 'offer' | 'answer';
  sdp: string;
}

export function encodeSignal(payload: SignalPayload): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
}

export function decodeSignal(text: string): SignalPayload {
  let parsed: Partial<SignalPayload>;
  try {
    parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(text.trim()))) as Partial<SignalPayload>;
  } catch {
    throw new Error('Not a valid Tubora connection code');
  }
  if ((parsed.type !== 'offer' && parsed.type !== 'answer') || typeof parsed.sdp !== 'string') {
    throw new Error('Connection code is missing its session description');
  }
  return { type: parsed.type, sdp: parsed.sdp };
}

export interface SyncPeerOptions {
  iceConfig?: RTCConfiguration;
  /** AES-GCM session key (see deriveSessionKey). When set, send()/onMessage
   *  are encrypted; without it messages go in clear and are named as such. */
  sessionKey?: CryptoKey;
  onMessage?: (text: string) => void;
  onStateChange?: (state: RTCPeerConnectionState) => void;
  onChannelOpen?: () => void;
  onChannelClose?: () => void;
  /** Injectable for tests / non-browser hosts. */
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  iceGatheringTimeoutMs?: number;
}

export class SyncPeer {
  private pc: RTCPeerConnection;
  private channel: RTCDataChannel | null = null;
  private readonly opts: SyncPeerOptions;
  private sendQueue: string[] = [];

  constructor(opts: SyncPeerOptions = {}) {
    this.opts = opts;
    const factory = opts.createPeerConnection
      ?? ((config: RTCConfiguration) => new RTCPeerConnection(config));
    this.pc = factory(opts.iceConfig ?? { iceServers: [] });
    this.pc.onconnectionstatechange = () => this.opts.onStateChange?.(this.pc.connectionState);
    this.pc.ondatachannel = (event) => this.attach(event.channel);
  }

  get connectionState(): RTCPeerConnectionState { return this.pc.connectionState; }
  get channelOpen(): boolean { return this.channel?.readyState === 'open'; }

  private attach(channel: RTCDataChannel): void {
    this.channel = channel;
    channel.onopen = () => {
      for (const queued of this.sendQueue.splice(0)) channel.send(queued);
      this.opts.onChannelOpen?.();
    };
    channel.onclose = () => this.opts.onChannelClose?.();
    channel.onmessage = (event: MessageEvent) => {
      if (typeof event.data !== 'string') return;
      const wire = event.data;
      if (this.opts.sessionKey) {
        void decryptFromWire(this.opts.sessionKey, wire)
          .then((plain) => this.opts.onMessage?.(plain))
          .catch(() => { /* undecryptable frame: drop, never surface garbage */ });
      } else {
        this.opts.onMessage?.(wire);
      }
    };
  }

  private waitForIceGathering(): Promise<void> {
    if (this.pc.iceGatheringState === 'complete') return Promise.resolve();
    const timeout = this.opts.iceGatheringTimeoutMs ?? 5_000;
    return new Promise((resolve) => {
      const timer = setTimeout(done, timeout);
      const handler = (): void => {
        if (this.pc.iceGatheringState === 'complete') done();
      };
      function done(): void { clearTimeout(timer); resolve(); }
      this.pc.onicegatheringstatechange = handler;
    });
  }

  /** Initiator side: returns the offer string for QR/manual exchange. */
  async createOffer(): Promise<string> {
    this.attach(this.pc.createDataChannel('tubora-sync'));
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    await this.waitForIceGathering();
    const local = this.pc.localDescription;
    if (!local?.sdp) throw new Error('Failed to create connection offer');
    return encodeSignal({ type: 'offer', sdp: local.sdp });
  }

  /** Responder side: consumes an offer string, returns the answer string. */
  async acceptOffer(offerText: string): Promise<string> {
    const signal = decodeSignal(offerText);
    if (signal.type !== 'offer') throw new Error('Expected an offer code, got an answer');
    await this.pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    await this.waitForIceGathering();
    const local = this.pc.localDescription;
    if (!local?.sdp) throw new Error('Failed to create connection answer');
    return encodeSignal({ type: 'answer', sdp: local.sdp });
  }

  async acceptAnswer(answerText: string): Promise<void> {
    const signal = decodeSignal(answerText);
    if (signal.type !== 'answer') throw new Error('Expected an answer code, got an offer');
    await this.pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
  }

  /** Send text; encrypted with the session key when one is configured.
   *  Queued until the channel opens. */
  async send(text: string): Promise<void> {
    const wire = this.opts.sessionKey
      ? await encryptToWire(this.opts.sessionKey, text) : text;
    if (this.channel?.readyState === 'open') this.channel.send(wire);
    else this.sendQueue.push(wire);
  }

  close(): void {
    this.sendQueue = [];
    try { this.channel?.close(); } catch { /* already closed */ }
    try { this.pc.close(); } catch { /* already closed */ }
  }
}
