import { describe, expect, it } from 'vitest';
import {
  Queue, SleepTimer, chooseFormat, formatTime, nextSleepAction, segmentAt,
} from '../src/core/playback';
import type { StreamFormat, VideoSummary } from '../src/core/types';

const fmt = (patch: Partial<StreamFormat>): StreamFormat =>
  ({ url: 'https://x/s', mimeType: 'video/mp4', hasAudio: true, hasVideo: true, ...patch });
const vid = (id: string): VideoSummary =>
  ({ id, title: id, channelId: 'c', channelName: 'C', thumbnail: '' });

describe('chooseFormat', () => {
  const formats = [
    fmt({ url: 'mux360', qualityLabel: '360p', bitrate: 500_000 }),
    fmt({ url: 'mux720', qualityLabel: '720p', bitrate: 2_000_000 }),
    fmt({ url: 'mux2160', qualityLabel: '2160p', bitrate: 20_000_000 }),
    fmt({ url: 'vid1080', qualityLabel: '1080p', hasAudio: false, bitrate: 8_000_000 }),
    fmt({ url: 'aud128', hasVideo: false, audioOnly: true, bitrate: 128_000 }),
    fmt({ url: 'aud256', hasVideo: false, audioOnly: true, bitrate: 256_000 }),
  ];
  it('prefers best muxed within the height cap', () => {
    expect(chooseFormat(formats)?.url).toBe('mux720');
    expect(chooseFormat(formats, false, 2160)?.url).toBe('mux2160');
  });
  it('audio-only picks the best audio stream, falling back to muxed', () => {
    expect(chooseFormat(formats, true)?.url).toBe('aud256');
    expect(chooseFormat(formats.filter((f) => f.hasVideo), true)?.url).toBe('mux2160');
  });
  it('falls back to video-only, then anything; empty gives undefined', () => {
    expect(chooseFormat([formats[3], formats[4]])?.url).toBe('vid1080');
    expect(chooseFormat([])).toBeUndefined();
    expect(chooseFormat([fmt({ url: '' })])).toBeUndefined();
  });
});

describe('formatTime', () => {
  it('formats m:ss and h:mm:ss, clamps junk', () => {
    expect(formatTime(0)).toBe('0:00');
    expect(formatTime(65)).toBe('1:05');
    expect(formatTime(3723)).toBe('1:02:03');
    expect(formatTime(Number.NaN)).toBe('0:00');
    expect(formatTime(-5)).toBe('0:00');
  });
});

describe('segmentAt', () => {
  const segs = [
    { category: 'sponsor', startSec: 10, endSec: 20 },
    { category: 'intro', startSec: 0, endSec: 5 },
    { category: 'selfpromo', startSec: 30, endSec: 40, actionType: 'mute' },
  ];
  it('only matches enabled skip categories inside the range', () => {
    expect(segmentAt(segs, 15, ['sponsor'])?.category).toBe('sponsor');
    expect(segmentAt(segs, 15, ['intro'])).toBeNull();
    expect(segmentAt(segs, 35, ['selfpromo'])).toBeNull(); // mute, not skip
    expect(segmentAt(segs, 19.9, ['sponsor'])).toBeNull(); // near end, avoid loop
  });
});

describe('Queue', () => {
  it('navigates, repeats and removes', () => {
    const q = new Queue();
    q.setItems([vid('a'), vid('b'), vid('c')]);
    expect(q.current?.id).toBe('a');
    expect(q.next()?.id).toBe('b');
    expect(q.prev()?.id).toBe('a');
    expect(q.next()?.id).toBe('b');
    expect(q.next()?.id).toBe('c');
    expect(q.next()).toBeNull();
    q.repeat = 'all';
    expect(q.next()?.id).toBe('a');
    expect(q.prev()?.id).toBe('c');
    expect(q.remove('c')).toBe(true);
    expect(q.length).toBe(2);
    expect(q.remove('nope')).toBe(false);
  });
  it('repeat-one replays on auto-advance but manual next moves on', () => {
    const q = new Queue();
    q.setItems([vid('a'), vid('b')]);
    q.repeat = 'one';
    expect(q.next(false)?.id).toBe('a');
    expect(q.peekNext()?.id).toBe('a');
    expect(q.next(true)?.id).toBe('b');
  });
  it('add playNext, jumpTo, shuffle keeps current first and restores order', () => {
    const q = new Queue(() => 0); // deterministic rng
    q.setItems([vid('a'), vid('b'), vid('c'), vid('d')]);
    q.add(vid('x'), { playNext: true });
    expect(q.next()?.id).toBe('x');
    expect(q.jumpTo('c')?.id).toBe('c');
    q.setShuffle(true);
    expect(q.current?.id).toBe('c');
    expect(q.list.map((v) => v.id).sort()).toEqual(['a', 'b', 'c', 'd', 'x']);
    q.setShuffle(false);
    expect(q.current?.id).toBe('c');
    expect(q.list.map((v) => v.id)).toEqual(['a', 'b', 'c', 'd', 'x']);
    expect(q.cycleRepeat()).toBe('all');
    expect(q.cycleRepeat()).toBe('one');
    expect(q.cycleRepeat()).toBe('off');
  });
});

describe('sleep timer', () => {
  it('nextSleepAction covers minutes and end-of-video', () => {
    expect(nextSleepAction({ mode: 'off', endsAt: null }, 999)).toBe('none');
    expect(nextSleepAction({ mode: 'minutes', endsAt: 1000 }, 999)).toBe('none');
    expect(nextSleepAction({ mode: 'minutes', endsAt: 1000 }, 1000)).toBe('pause-now');
    expect(nextSleepAction({ mode: 'end-of-video', endsAt: null }, 0)).toBe('none');
    expect(nextSleepAction({ mode: 'end-of-video', endsAt: null }, 0, { ended: true }))
      .toBe('pause-now');
  });
  it('SleepTimer fires once and disarms', () => {
    let now = 0;
    const timer = new SleepTimer(() => now);
    timer.setMinutes(1);
    expect(timer.remainingSec).toBe(60);
    now = 59_000;
    expect(timer.check()).toBe(false);
    now = 60_000;
    expect(timer.check()).toBe(true);
    expect(timer.check()).toBe(false);
    timer.setEndOfVideo();
    expect(timer.check({ ended: true })).toBe(true);
  });
});
