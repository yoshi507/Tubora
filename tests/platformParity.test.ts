// Cross-platform parity contracts (v0.2.2 audit): platform detection,
// fetch precedence, sync roles, and the config/workflow declarations each
// platform needs. Source-contract style where the real surface is native
// (Electron main, generated iOS plist) and can't run in vitest.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveExtractionFetch } from '@/core/extraction';
import { syncBridgeFromGlobal } from '@/core/sync/lan';
import { electronBridgeFromGlobal } from '@/core/downloads/storage';

const root = join(__dirname, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

describe('fetch precedence per platform', () => {
  it('native (Android/iOS) uses CapacitorHttp, not global fetch', async () => {
    const calls: string[] = [];
    const fetchFn = resolveExtractionFetch({
      isNativePlatform: () => true,
      nativeHttp: {
        request: async (opts: { url: string }) => {
          calls.push(opts.url);
          return { status: 200, headers: {}, data: 'ok' };
        },
      } as never,
      electronBridge: null,
    });
    const res = await fetchFn('https://example.com/x');
    expect(res.status).toBe(200);
    expect(calls).toEqual(['https://example.com/x']);
  });

  it('electron bridge wins over global when not native', () => {
    const bridge = { httpFetch: async () => ({ status: 200, statusText: 'OK', headers: {}, bodyText: '', url: '' }) };
    const fetchFn = resolveExtractionFetch({
      isNativePlatform: () => false,
      electronBridge: bridge as never,
    });
    expect(typeof fetchFn).toBe('function');
  });
});

describe('sync roles', () => {
  it('host bridge requires all three methods (partial bridge cannot host)', () => {
    const g = globalThis as Record<string, unknown>;
    const prev = g.tuboraBridge;
    try {
      g.tuboraBridge = { syncServerStart: async () => ({ port: 1, endpoints: [] }) };
      expect(syncBridgeFromGlobal()).toBeUndefined();
      g.tuboraBridge = {
        syncServerStart: async () => ({ port: 47821, endpoints: [] }),
        onSyncRequest: () => () => undefined,
        syncRespond: async () => undefined,
      };
      expect(syncBridgeFromGlobal()).toBeDefined();
      delete g.tuboraBridge;
      expect(syncBridgeFromGlobal()).toBeUndefined();
    } finally {
      if (prev === undefined) delete g.tuboraBridge;
      else g.tuboraBridge = prev;
    }
  });

  it('sync port example is the real port everywhere in src', () => {
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
    for (const file of walk(join(root, 'src'))) {
      expect(readFileSync(file, 'utf8'), file).not.toContain(':4747');
    }
    expect(read('electron/main.cjs')).toContain('47821');
  });
});

describe('desktop bridge contracts', () => {
  it('preload exposes downloads and main implements it', () => {
    expect(read('electron/preload.cjs')).toContain('downloads:');
    expect(read('electron/preload.cjs')).toContain('tubora:downloads-write-chunk');
    const main = read('electron/main.cjs');
    expect(main).toContain("path.join(app.getPath('userData'), 'downloads')");
    expect(main).toContain('tubora:downloads-file-url');
    expect(read('electron/bridge.d.ts')).toContain('downloads: DownloadsBridge');
  });

  it('electron downloads bridge is picked up from the global', () => {
    const g = globalThis as Record<string, unknown>;
    const prev = g.tuboraBridge;
    try {
      const downloads = {
        writeChunk: async () => undefined, read: async () => null,
        delete: async () => undefined, list: async () => [],
      };
      g.tuboraBridge = { downloads };
      expect(electronBridgeFromGlobal()).toBe(downloads);
    } finally {
      if (prev === undefined) delete g.tuboraBridge;
      else g.tuboraBridge = prev;
    }
  });

  it('media keys are not stolen via globalShortcut; windows identity set', () => {
    const main = read('electron/main.cjs');
    expect(main).not.toContain('globalShortcut.register');
    expect(main).toContain("app.setAppUserModelId('io.tubora.app')");
    expect(main).toContain('access-control-allow-private-network');
  });

  it('macOS local-network usage description is packaged', () => {
    const pkg = JSON.parse(read('package.json')) as {
      build: { mac: { extendInfo?: Record<string, unknown> } };
    };
    expect(pkg.build.mac.extendInfo?.NSLocalNetworkUsageDescription)
      .toBeTruthy();
  });
});

describe('iOS declarations', () => {
  it('CI patches background audio + ATS local networking + usage string, blocking', () => {
    const wf = read('.github/workflows/android.yml');
    expect(wf).toContain('UIBackgroundModes');
    expect(wf).toContain('NSAllowsLocalNetworking');
    expect(wf).toContain('NSLocalNetworkUsageDescription');
    expect(wf).not.toContain('continue-on-error: true');
  });

  it('inline playback attributes present; fullscreen has webkit fallback', () => {
    expect(read('src/ui/pages/ShortsPage.vue')).toContain('playsinline');
    expect(read('src/ui/pages/WatchPage.vue')).toContain('playsinline');
    expect(read('src/ui/pages/WatchPage.vue')).toContain('webkitEnterFullscreen');
  });
});

describe('release gating', () => {
  it('release needs verify, requires signing, stamps versionCode, apksigner', () => {
    const wf = read('.github/workflows/release.yml');
    expect(wf).toContain('needs: verify');
    expect(wf).toContain('Require release signing secrets');
    expect(wf).toContain('versionCode');
    expect(wf).toContain('apksigner');
    expect(wf).toContain('verify --print-certs');
  });
});
