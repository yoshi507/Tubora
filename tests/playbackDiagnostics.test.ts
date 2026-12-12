import { describe, expect, it, vi } from 'vitest';
import {
  concisePlaybackError, copyTextToClipboard, dedupeErrorText,
  formatPlaybackDiagnostics, sanitiseAttemptError, statusOfError,
} from '../src/core/playback/diagnostics';

const WALL = 'Every stream failed. AAC 131kbps (iOS): '
  + 'ERROR_CODE_IO_BAD_HTTP_STATUS: Response code: 403; '
  + 'AAC 50kbps (iOS): ERROR_CODE_IO_BAD_HTTP_STATUS: Response code: 403';

describe('error dedupe / concise presentation', () => {
  it('drops the duplicated "Tried:" wall', () => {
    const doubled = `Couldn't play this track — ${WALL}. Tried: `
      + 'AAC 131kbps (iOS): ERROR_CODE_IO_BAD_HTTP_STATUS: Response code: 403; '
      + 'AAC 50kbps (iOS): ERROR_CODE_IO_BAD_HTTP_STATUS: Response code: 403';
    const deduped = dedupeErrorText(doubled);
    expect(deduped.match(/ERROR_CODE/g)).toHaveLength(2);
    expect(deduped).not.toContain('Tried:');
  });

  it('concise error names routes tried, not the failure wall', () => {
    const concise = concisePlaybackError(
      `Couldn't play this track — ${WALL}`,
      [
        { label: 'AAC 131kbps (iOS)', source: 'ios' },
        { label: 'Opus 160kbps (Invidious)', source: 'invidious' },
        { label: 'HLS (Invidious)', source: 'invidious' },
      ],
    );
    expect(concise).toContain("Couldn't play this track");
    expect(concise).toContain('HTTP 403');
    expect(concise).toContain('AAC 131kbps (iOS)');
    expect(concise).toContain('HLS (Invidious)');
    expect(concise).not.toContain('ERROR_CODE');
    expect(concise.length).toBeLessThan(220);
  });

  it('keeps already-concise errors intact', () => {
    expect(concisePlaybackError('No playable stream was returned for this short.'))
      .toBe('No playable stream was returned for this short.');
  });

  it('extracts HTTP status / error codes', () => {
    expect(statusOfError('ERROR_CODE_IO_BAD_HTTP_STATUS: Response code: 403'))
      .toBe('HTTP 403');
    expect(statusOfError('HTTP 429 from host')).toBe('HTTP 429');
    expect(statusOfError('ERROR_CODE_IO_NETWORK_CONNECTION_FAILED'))
      .toBe('ERROR_CODE_IO_NETWORK_CONNECTION_FAILED');
    expect(statusOfError(undefined)).toBeUndefined();
  });
});

describe('formatPlaybackDiagnostics', () => {
  it('lists route/label/status per attempt without signed URLs', () => {
    const text = formatPlaybackDiagnostics({
      videoId: 'abc', title: 'Song', message: WALL,
      attempts: [
        {
          label: 'AAC 131kbps (iOS)', source: 'ios', kind: 'audio',
          origin: 'googlevideo',
          url: 'https://rr.googlevideo.com/videoplayback?itag=140&sig=secret',
          error: 'ERROR_CODE_IO_BAD_HTTP_STATUS: Response code: 403',
        },
        {
          label: 'HLS (Invidious)', source: 'invidious', kind: 'hls',
          origin: 'proxied',
          url: 'https://yt.chocolatemoo53.com/api/manifest/hls_variant/id/abc',
        },
      ],
    });
    expect(text).toContain('video: abc');
    expect(text).toContain('AAC 131kbps (iOS)');
    expect(text).toContain('route=ios');
    expect(text).toContain('route=invidious');
    expect(text).toContain('status=HTTP 403');
    expect(text).toContain('host=rr.googlevideo.com');
    expect(text).not.toContain('sig=secret');
    expect(text).not.toContain('itag=140');
  });

  it('reports no candidates honestly', () => {
    const text = formatPlaybackDiagnostics({
      videoId: 'xyz', attempts: [], notes: ['formats: 2 (sources: ios)'],
    });
    expect(text).toContain('attempts: none');
    expect(text).toContain('formats: 2');
  });
});

describe('copyTextToClipboard', () => {
  it('uses the async clipboard when available', async () => {
    const writeText = vi.fn(async () => undefined);
    await expect(copyTextToClipboard('diag', {
      clipboard: { writeText }, doc: null,
    })).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('diag');
  });

  it('falls back to textarea execCommand', async () => {
    const textarea = {
      value: '', style: {} as Record<string, string>,
      setAttribute: vi.fn(), select: vi.fn(), remove: vi.fn(),
    };
    const doc = {
      createElement: () => textarea,
      body: { appendChild: vi.fn() },
      execCommand: vi.fn(() => true),
    } as unknown as Document;
    await expect(copyTextToClipboard('diag', {
      clipboard: { writeText: async () => { throw new Error('denied'); } },
      doc,
    })).resolves.toBe(true);
    expect(textarea.value).toBe('diag');
    expect(textarea.remove).toHaveBeenCalled();
  });

  it('returns false when no route works', async () => {
    await expect(copyTextToClipboard('diag', {
      clipboard: null, doc: null,
    })).resolves.toBe(false);
  });
});

describe('pot in diagnostics', () => {
  it('prints pot=yes/no per attempt when known', async () => {
    const { formatPlaybackDiagnostics } =
      await import('../src/core/playback/diagnostics');
    const text = formatPlaybackDiagnostics({
      videoId: 'abc',
      attempts: [
        {
          label: 'Opus 160kbps (Invidious, pot)', source: 'invidious',
          kind: 'audio', origin: 'googlevideo', hasPotToken: true,
          url: 'https://rr.googlevideo.com/v?pot=SECRET', error: 'HTTP 403',
        },
        {
          label: 'AAC 131kbps (iOS)', source: 'ios', kind: 'audio',
          origin: 'googlevideo', hasPotToken: false,
          url: 'https://rr.googlevideo.com/v', error: 'HTTP 403',
        },
      ],
    });
    expect(text).toContain('pot=yes');
    expect(text).toContain('pot=no');
    expect(text).not.toContain('SECRET'); // signed URL never printed
  });
});

describe('sanitiseAttemptError', () => {
  it('collapses a stringified Shaka error + stack to code and name', () => {
    const raw = 'shaka.util.Error { "severity": 2, "category": 4, '
      + '"code": 4002, "data": [], "message": "Shaka Error 4002", '
      + '"stack": "Error: Shaka Error 4002\\n at new k (file:///opt/Tubora/'
      + 'resources/app.asar/dist/assets/shaka.js:10:6630)" }';
    expect(sanitiseAttemptError(raw))
      .toBe('Shaka error 4002 (DASH_NO_SEGMENT_INFO)');
    const text = formatPlaybackDiagnostics({
      videoId: 'DxgDeW-gIcU',
      notes: ['live: yes · candidates tried: 1'],
      attempts: [{
        label: 'HLS (Mobile web)', source: 'mweb', kind: 'hls',
        url: 'https://manifest.googlevideo.com/api/manifest/hls_variant/id/x',
        error: raw,
      }],
    });
    expect(text).toContain('live: yes');
    expect(text).toContain('error=Shaka error 4002 (DASH_NO_SEGMENT_INFO)');
    expect(text).not.toContain('app.asar');
  });

  it('caps long non-Shaka errors', () => {
    expect(sanitiseAttemptError('x'.repeat(500)).length).toBeLessThanOrEqual(240);
    expect(sanitiseAttemptError(undefined))
      .toBe('not tried / no error recorded');
  });
});
