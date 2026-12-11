import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  commentKey, commentsButtonLabel, commentsPreviewText, dedupeComments,
  mergeCommentPage, shouldLoadMoreComments,
} from '../src/core/comments';
import {
  ExtractionService, parseInvidiousComments, parseLocalComment,
  parsePipedComments,
} from '../src/core/extraction';
import { toComment, toCommentPage } from '../src/stores/services';
import { formatCount } from '../src/ui/format';
import { defaultSettings, type AppSettings, type CommentItem } from '../src/core/types';

const settings = (patch: Partial<AppSettings> = {}): AppSettings =>
  ({ ...defaultSettings, deArrow: false, ...patch });
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
const noToken = { name: 'null', getToken: async () => null };
const c = (id: string, text = `text ${id}`): CommentItem =>
  ({ id, author: `@${id}`, avatar: '', text });

describe('dedupe / mergeCommentPage', () => {
  it('dedupes by id, first wins, order preserved', () => {
    expect(dedupeComments([c('1'), c('2'), c('1', 'dupe'), c('3')])
      .map((x) => x.id)).toEqual(['1', '2', '3']);
  });

  it('dedupes id-less comments by author+time+text', () => {
    const a: CommentItem = { id: '', author: '@x', avatar: '', text: 'hi', publishedText: '1d' };
    const b: CommentItem = { ...a };
    const d: CommentItem = { ...a, text: 'different' };
    expect(dedupeComments([a, b, d])).toHaveLength(2);
    expect(commentKey(a)).toBe(commentKey(b));
    expect(commentKey(c('9'))).toBe('id:9');
  });

  it('merges a continuation page, dropping overlap', () => {
    const merged = mergeCommentPage([c('1'), c('2')], {
      comments: [c('2'), c('3'), c('3'), c('4')],
      continuation: 'tok2', hasMore: true,
    }, 'tok1');
    expect(merged.comments.map((x) => x.id)).toEqual(['1', '2', '3', '4']);
    expect(merged.added).toBe(2);
    expect(merged.continuation).toBe('tok2');
    expect(merged.hasMore).toBe(true);
  });

  it('terminates on missing token and on a repeated token', () => {
    expect(mergeCommentPage([c('1')], { comments: [c('2')], hasMore: false })
      .hasMore).toBe(false);
    const loop = mergeCommentPage([c('1')], {
      comments: [c('1')], continuation: 'same', hasMore: true,
    }, 'same');
    expect(loop.added).toBe(0);
    expect(loop.hasMore).toBe(false);
    expect(loop.continuation).toBeUndefined();
  });

  it('keeps hasMore for an all-duplicate page with a fresh token', () => {
    const merged = mergeCommentPage([c('1')], {
      comments: [c('1')], continuation: 'fresh', hasMore: true,
    }, 'old');
    expect(merged.added).toBe(0);
    expect(merged.hasMore).toBe(true);
    expect(merged.continuation).toBe('fresh');
  });
});

describe('comments button label / preview', () => {
  const label = (patch: Partial<Parameters<typeof commentsButtonLabel>[0]>) =>
    commentsButtonLabel({ state: 'done', loadedCount: 0, formatCount, ...patch });

  it('prefers the route total, compact-formatted', () => {
    expect(label({ totalCount: 8432, loadedCount: 20 })).toBe('Comments · 8.4K');
    expect(label({ totalCount: 0 })).toBe('Comments · 0');
  });

  it('uses pre-formatted total text without re-parsing it', () => {
    expect(label({ totalCountText: '8,432 comments' })).toBe('Comments · 8,432');
    expect(label({ totalCountText: '1.2K comments' })).toBe('Comments · 1.2K');
  });

  it('falls back to loaded count, + while more pages exist', () => {
    expect(label({ loadedCount: 20, hasMore: true })).toBe('Comments · 20+');
    expect(label({ loadedCount: 37, hasMore: false })).toBe('Comments · 37');
    expect(label({ state: 'loading' })).toBe('Comments');
    expect(label({ state: 'error' })).toBe('Comments');
  });

  it('preview text covers loading / error / off / empty / top comment', () => {
    expect(commentsPreviewText({ state: 'loading' })).toContain('Loading');
    expect(commentsPreviewText({ state: 'error' })).toContain('retry');
    expect(commentsPreviewText({ state: 'done', disabled: true }))
      .toContain('turned off');
    expect(commentsPreviewText({ state: 'done' })).toBe('No comments yet');
    expect(commentsPreviewText({ state: 'done', top: c('1', '  great\n video ') }))
      .toBe('great video');
  });
});

describe('shouldLoadMoreComments', () => {
  const base = { scrollTop: 0, clientHeight: 800, scrollHeight: 4000, hasMore: true, loading: false };
  it('fires near the bottom only', () => {
    expect(shouldLoadMoreComments(base)).toBe(false);
    expect(shouldLoadMoreComments({ ...base, scrollTop: 2700 })).toBe(true);
    expect(shouldLoadMoreComments({ ...base, scrollTop: 3200 })).toBe(true);
  });
  it('never fires while loading, exhausted, or unlaid-out', () => {
    expect(shouldLoadMoreComments({ ...base, scrollTop: 3200, loading: true })).toBe(false);
    expect(shouldLoadMoreComments({ ...base, scrollTop: 3200, hasMore: false })).toBe(false);
    expect(shouldLoadMoreComments({ ...base, clientHeight: 0, scrollHeight: 0 })).toBe(false);
  });
});

describe('route comment parsers', () => {
  it('parses Invidious page: count, continuation, replies, pinned/heart', () => {
    const page = parseInvidiousComments({
      commentCount: 8432, continuation: 'next-tok',
      comments: [{
        commentId: 'c1', author: '@a', content: 'hi', likeCount: 42,
        publishedText: '2 days ago', isPinned: true,
        authorIsChannelOwner: true, creatorHeart: { creatorName: 'Chan' },
        authorThumbnails: [{ url: '/thumb.jpg' }],
        replies: { replyCount: 7, continuation: 'replies-tok' },
      }, {
        commentId: 'c2', author: '@b', content: '', contentHtml: 'html<br>text',
        likeCount: 0, publishedText: '1 hour ago',
      }],
    }, 'https://inv.example');
    expect(page.totalCount).toBe(8432);
    expect(page.continuation).toBe('next-tok');
    expect(page.comments[0]).toMatchObject({
      id: 'c1', replyCount: 7, repliesContinuation: 'replies-tok',
      isPinned: true, isHearted: true, authorIsChannelOwner: true,
      avatar: 'https://inv.example/thumb.jpg',
    });
    expect(page.comments[1].text).toBe('html\ntext');
  });

  it('parses Piped page: nextpage, repliesPage, disabled, markup stripped', () => {
    const page = parsePipedComments({
      nextpage: 'np-tok', disabled: false,
      comments: [{
        commentId: 'p1', author: '@p', commentText: 'a <b>bold</b> take',
        likeCount: 5, commentedTime: '3 days ago', thumbnail: 'https://x/t.jpg',
        replyCount: 2, repliesPage: 'rp-tok', pinned: true, hearted: true,
      }],
    });
    expect(page.continuation).toBe('np-tok');
    expect(page.comments[0]).toMatchObject({
      text: 'a bold take', replyCount: 2, repliesContinuation: 'rp-tok',
      isPinned: true, isHearted: true,
    });
    expect(parsePipedComments({ disabled: true, comments: [] }).disabled).toBe(true);
  });

  it('parses a local CommentView without inventing exact counts', () => {
    const item = parseLocalComment({
      comment_id: 'l1', content: { text: 'local hi' },
      author: { name: '@l', best_thumbnail: { url: 'https://x/a.jpg' } },
      like_count: '8.4K', reply_count: '123', published_time: '1 day ago',
      is_pinned: true,
    });
    expect(item).toMatchObject({
      id: 'l1', text: 'local hi', likeText: '8.4K', replyCount: 123,
      isPinned: true,
    });
    expect(item?.likeCount).toBeUndefined();
    expect(parseLocalComment(null)).toBeNull();
    expect(parseLocalComment({})).toBeNull();
  });
});

describe('services normalisers', () => {
  it('toComment preserves pagination/reply fields, drops junk', () => {
    expect(toComment({
      id: 'c1', author: '@a', text: 'hi', replyCount: 3,
      repliesContinuation: 'tok', isPinned: true, publishedText: '1970-01-01',
    })).toMatchObject({
      id: 'c1', replyCount: 3, replyCountText: '3',
      repliesContinuation: 'tok', isPinned: true,
    });
    expect(toComment({ id: 'c1', publishedText: '1970-01-01' }).publishedText)
      .toBeUndefined();
    expect(toComment({}).id).toBe('');
  });

  it('toCommentPage derives hasMore/sortFallback honestly', () => {
    const page = toCommentPage(
      { comments: [c('1')], continuation: 't', sort: 'top' }, 'newest');
    expect(page.hasMore).toBe(true);
    expect(page.sort).toBe('top');
    expect(page.sortFallback).toBe(true);
    expect(toCommentPage({ comments: [], hasMore: true }).hasMore).toBe(false);
    expect(toCommentPage([c('1')]).comments).toHaveLength(1);
  });
});

/* ------------------------------------------------------- service pagination */

function localThread(id: string, opts: { replies?: boolean } = {}) {
  const thread: Record<string, unknown> = {
    comment: {
      comment_id: id, content: { text: `local ${id}` },
      author: { name: `@${id}` }, like_count: '10',
      reply_count: opts.replies ? '2' : '0', published_time: '1 day ago',
    },
    has_replies: Boolean(opts.replies),
  };
  if (opts.replies) {
    let batch = 0;
    thread.getReplies = async () => {
      batch = 1;
      thread.replies = [{
        comment_id: `${id}-r1`, content: { text: 'reply one' },
        author: { name: '@r1' },
      }];
      thread.has_continuation = true;
      return thread;
    };
    thread.getContinuation = async () => {
      batch += 1;
      thread.replies = [{
        comment_id: `${id}-r${batch}`, content: { text: `reply ${batch}` },
        author: { name: '@r2' },
      }];
      thread.has_continuation = false;
      return thread;
    };
  }
  return thread;
}

describe('ExtractionService comment pagination', () => {
  it('local route: sort, total, continuation pages and replies', async () => {
    const sorts: string[] = [];
    const page2 = {
      header: { comments_count: { text: '8,432 comments' } },
      contents: [localThread('c3')],
      has_continuation: false,
    };
    const page1 = {
      header: { comments_count: { text: '8,432 comments' } },
      contents: [localThread('c1', { replies: true }), localThread('c2')],
      has_continuation: true,
      getContinuation: async () => page2,
    };
    const service = new ExtractionService({
      getSettings: () => settings({ invidiousInstances: [], pipedInstances: [] }),
      fetchFn: (async () => { throw new Error('no network'); }) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false, discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        getComments: async (_id: string, sort: string) => {
          sorts.push(sort);
          return page1;
        },
      })) as never,
    });

    const first = await service.getCommentsPage('abc', { sort: 'newest' });
    expect(sorts).toEqual(['NEWEST_FIRST']);
    expect(first.route).toBe('local');
    expect(first.totalCount).toBe(8432);
    expect(first.comments.map((x) => x.id)).toEqual(['c1', 'c2']);
    expect(first.hasMore).toBe(true);
    expect(first.continuation).toBeTruthy();
    // UI never sees route tokens / objects.
    expect(first.continuation).not.toContain('c3');

    const repliesToken = first.comments[0].repliesContinuation;
    expect(repliesToken).toBeTruthy();
    const replies1 = await service.getCommentReplies('abc', repliesToken!);
    expect(replies1.comments.map((x) => x.id)).toEqual(['c1-r1']);
    expect(replies1.hasMore).toBe(true);
    const replies2 = await service.getCommentReplies('abc', replies1.continuation!);
    expect(replies2.comments.map((x) => x.id)).toEqual(['c1-r2']);
    expect(replies2.hasMore).toBe(false);

    const second = await service.getCommentsPage('abc', {
      continuation: first.continuation,
    });
    expect(second.comments.map((x) => x.id)).toEqual(['c3']);
    expect(second.hasMore).toBe(false);
    expect(second.continuation).toBeUndefined();

    // Consumed / unknown / wrong-video cursors error honestly.
    await expect(service.getCommentsPage('abc', {
      continuation: first.continuation,
    })).rejects.toThrow(/expired/);
    await expect(service.getCommentsPage('abc', { continuation: 'nope' }))
      .rejects.toThrow(/expired/);
  });

  it('invidious route: sort_by, continuation and replies stay on-instance', async () => {
    const urls: string[] = [];
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (async (url: string) => {
        urls.push(url);
        const u = new URL(url);
        const cont = u.searchParams.get('continuation');
        if (cont === 'replies-tok') {
          return jsonRes({
            comments: [{ commentId: 'r1', author: '@r', content: 'reply' }],
            continuation: 'replies-tok-2',
          });
        }
        if (cont === 'replies-tok-2') {
          return jsonRes({
            comments: [{ commentId: 'r2', author: '@r', content: 'reply 2' }],
          });
        }
        if (cont === 'page-2') {
          return jsonRes({
            commentCount: 3,
            comments: [{ commentId: 'c3', author: '@c', content: 'third' }],
          });
        }
        return jsonRes({
          commentCount: 3, continuation: 'page-2',
          comments: [
            {
              commentId: 'c1', author: '@a', content: 'first',
              replies: { replyCount: 2, continuation: 'replies-tok' },
            },
            { commentId: 'c2', author: '@b', content: 'second' },
          ],
        });
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false, discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        getComments: async () => ({ contents: [] }),
      })) as never,
    });

    const first = await service.getCommentsPage('abc', { sort: 'newest' });
    expect(first.route).toBe('invidious');
    expect(first.sort).toBe('newest');
    expect(first.totalCount).toBe(3);
    expect(urls[0]).toContain('sort_by=new');

    const replies = await service.getCommentReplies(
      'abc', first.comments[0].repliesContinuation!);
    expect(replies.comments.map((x) => x.id)).toEqual(['r1']);
    expect(urls.at(-1)).toContain('continuation=replies-tok');
    expect(urls.at(-1)).toContain('action=action_get_comment_replies');
    const replies2 = await service.getCommentReplies('abc', replies.continuation!);
    expect(replies2.comments.map((x) => x.id)).toEqual(['r2']);
    expect(replies2.hasMore).toBe(false);

    const second = await service.getCommentsPage('abc', {
      continuation: first.continuation,
    });
    expect(second.comments.map((x) => x.id)).toEqual(['c3']);
    expect(urls.at(-1)).toContain('continuation=page-2');
    expect(urls.at(-1)).not.toContain('action=');
  });

  it('piped route: nextpage pagination, repliesPage, newest sort fallback', async () => {
    const urls: string[] = [];
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'],
        pipedInstances: ['https://piped.example'],
      }),
      fetchFn: (async (url: string) => {
        urls.push(url);
        if (url.includes('inv.example')) return jsonRes({ comments: [] });
        const nextpage = new URL(url).searchParams.get('nextpage');
        if (nextpage === 'rp-tok') {
          return jsonRes({
            comments: [{ commentId: 'r1', author: '@r', commentText: 'reply' }],
          });
        }
        if (nextpage === 'np-2') {
          return jsonRes({
            comments: [{ commentId: 'p2', author: '@p', commentText: 'second' }],
          });
        }
        return jsonRes({
          nextpage: 'np-2',
          comments: [{
            commentId: 'p1', author: '@p', commentText: 'first',
            replyCount: 1, repliesPage: 'rp-tok',
          }],
        });
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false, discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        getComments: async () => ({ contents: [] }),
      })) as never,
    });

    const first = await service.getCommentsPage('abc', { sort: 'newest' });
    expect(first.route).toBe('piped');
    expect(first.sort).toBe('top');
    expect(first.sortFallback).toBe(true);

    const replies = await service.getCommentReplies(
      'abc', first.comments[0].repliesContinuation!);
    expect(replies.comments.map((x) => x.id)).toEqual(['r1']);
    expect(urls.at(-1)).toContain('nextpage=rp-tok');

    const second = await service.getCommentsPage('abc', {
      continuation: first.continuation,
    });
    expect(second.comments.map((x) => x.id)).toEqual(['p2']);
    expect(second.hasMore).toBe(false);
  });

  it('a failed continuation page can be retried with the same token', async () => {
    let page2Attempts = 0;
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (async (url: string) => {
        if (url.includes('continuation=page-2')) {
          page2Attempts += 1;
          if (page2Attempts === 1) return new Response('down', { status: 500 });
          return jsonRes({
            comments: [{ commentId: 'c2', author: '@b', content: 'second' }],
          });
        }
        return jsonRes({
          continuation: 'page-2',
          comments: [{ commentId: 'c1', author: '@a', content: 'first' }],
        });
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false, discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        getComments: async () => ({ contents: [] }),
      })) as never,
    });
    const first = await service.getCommentsPage('abc');
    await expect(service.getCommentsPage('abc', {
      continuation: first.continuation,
    })).rejects.toThrow();
    const retry = await service.getCommentsPage('abc', {
      continuation: first.continuation,
    });
    expect(retry.comments.map((x) => x.id)).toEqual(['c2']);
  });

  it('disabled comments are a real answer, not a fallthrough miss', async () => {
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: [], pipedInstances: ['https://piped.example'],
      }),
      fetchFn: (async () => jsonRes({ disabled: true, comments: [] })) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false, discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        getComments: async () => ({ contents: [] }),
      })) as never,
    });
    const page = await service.getCommentsPage('abc');
    expect(page.disabled).toBe(true);
    expect(page.comments).toEqual([]);
    expect(page.hasMore).toBe(false);
  });

  it('getComments back-compat returns the first page only', async () => {
    const service = new ExtractionService({
      getSettings: () => settings({
        invidiousInstances: ['https://inv.example'], pipedInstances: [],
      }),
      fetchFn: (async () => jsonRes({
        continuation: 'page-2',
        comments: [{ commentId: 'c1', author: '@a', content: 'first' }],
      })) as unknown as typeof fetch,
      sleep: async () => undefined,
      includeBuiltinInstances: false, discoverInvidious: false,
      poTokenProvider: noToken,
      createInnertube: (async () => ({
        getComments: async () => ({ contents: [] }),
      })) as never,
    });
    expect((await service.getComments('abc')).map((x) => x.id)).toEqual(['c1']);
  });
});

describe('watch page comments button (source audit)', () => {
  const watch = readFileSync(
    new URL('../src/ui/pages/WatchPage.vue', import.meta.url), 'utf8');
  const sheet = readFileSync(
    new URL('../src/ui/components/CommentsSheet.vue', import.meta.url), 'utf8');

  it('comments are a button opening a sheet, not an inline list', () => {
    expect(watch).toContain('class="comments-button');
    expect(watch).toContain('aria-haspopup="dialog"');
    expect(watch).toContain('<CommentsSheet');
    expect(watch).not.toContain('v-for="c in comments"');
    // Up next follows the compact button in the layout.
    expect(watch.indexOf('comments-button'))
      .toBeLessThan(watch.indexOf('class="upnext"'));
  });

  it('sheet paginates, sorts, and uses SVG icons only', () => {
    expect(sheet).toContain('svcCommentsPage');
    expect(sheet).toContain('shouldLoadMoreComments');
    expect(sheet).toContain('Load more comments');
    expect(sheet).toContain("setSort('newest')");
    expect(sheet).toContain('<AppIcon');
  });
});
