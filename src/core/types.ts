export interface VideoSummary { id: string; title: string; channelId: string; channelName: string; thumbnail: string; durationSec?: number; viewCount?: number; publishedText?: string; isLive?: boolean; }
export interface ChannelSummary { id: string; name: string; avatar: string; subscriberText?: string; description?: string; }
export interface StreamFormat { url: string; mimeType: string; qualityLabel?: string; bitrate?: number; hasAudio: boolean; hasVideo: boolean; audioOnly?: boolean; }
export interface VideoDetails extends VideoSummary { description: string; likeCount?: number; formats: StreamFormat[]; dashManifestUrl?: string; hlsManifestUrl?: string; captions: CaptionTrack[]; related: VideoSummary[]; }
export interface CaptionTrack { languageCode: string; name: string; baseUrl: string; }
export interface CommentItem { id: string; author: string; avatar: string; text: string; likeText?: string; publishedText?: string; }
export interface Playlist { id: string; title: string; videoIds: string[]; createdAt: number; updatedAt: number; }
export interface HistoryEntry { videoId: string; title: string; channelName: string; thumbnail: string; positionSec: number; durationSec?: number; watchedAt: number; }
export interface Profile { id: string; name: string; avatarColor: string; }
export type GlassMode = 'full' | 'reduced' | 'off';
export interface AppSettings { glassMode: GlassMode; theme: 'dark' | 'light' | 'system'; accent: string; proxyUrl: string; invidiousInstances: string[]; pipedInstances: string[]; sponsorBlock: boolean; deArrow: boolean; audioOnlyDefault: boolean; largerText: boolean; reduceMotion: boolean; syncCategories: Record<string, boolean>; stunUrl: string; turnUrl: string; turnUsername: string; turnCredential: string; }
export const defaultSettings: AppSettings = { glassMode: 'full', theme: 'dark', accent: '#2f7bff', proxyUrl: '', invidiousInstances: ['https://inv.nadeko.net','https://invidious.nerdvpn.de'], pipedInstances: ['https://pipedapi.kavin.rocks'], sponsorBlock: true, deArrow: true, audioOnlyDefault: false, largerText: false, reduceMotion: false, syncCategories: { subscriptions: true, playlists: true, history: true, settings: false }, stunUrl: '', turnUrl: '', turnUsername: '', turnCredential: '' };
