import { defineStore } from 'pinia';
import type { Profile } from '@/core/types';

export interface Toast { id: number; text: string; kind: 'info' | 'ok' | 'error'; actionLabel?: string; onAction?: () => void; }
export interface LogEntry { at: number; level: 'info' | 'warn' | 'error'; message: string; }

const PROFILE_KEY = 'tubora.profile.v1';
function loadProfile(): Profile {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (raw) return JSON.parse(raw) as Profile;
  } catch { /* fall through */ }
  return { id: 'local', name: 'You', avatarColor: '#2f7bff' };
}

let toastSeq = 0;
export const useSessionStore = defineStore('session', {
  state: () => ({
    profile: loadProfile() as Profile,
    toasts: [] as Toast[],
    logs: [] as LogEntry[],
    moreSheetOpen: false,
  }),
  actions: {
    toast(text: string, kind: Toast['kind'] = 'info', actionLabel?: string, onAction?: () => void) {
      const id = ++toastSeq;
      this.toasts.push({ id, text, kind, actionLabel, onAction });
      setTimeout(() => this.dismiss(id), kind === 'error' ? 7000 : 4200);
      this.log(kind === 'error' ? 'error' : 'info', text);
    },
    dismiss(id: number) { this.toasts = this.toasts.filter((t) => t.id !== id); },
    log(level: LogEntry['level'], message: string) {
      this.logs.push({ at: Date.now(), level, message });
      if (this.logs.length > 300) this.logs.splice(0, this.logs.length - 300);
    },
    exportLogs(): string {
      return this.logs.map((l) => `${new Date(l.at).toISOString()} [${l.level}] ${l.message}`).join('\n') || '(no log entries)';
    },
    setProfile(p: Profile) {
      this.profile = p;
      try { localStorage.setItem(PROFILE_KEY, JSON.stringify(p)); } catch { /* ignore */ }
    },
  },
});

export function downloadText(filename: string, text: string, type = 'text/plain'): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
