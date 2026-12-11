/**
 * Pure comments list logic shared by the extraction layer and the UI:
 * de-duplication across continuation pages, page merging, the watch-page
 * comments-button label, and the infinite-scroll trigger check.
 * No fetching here — routes live in core/extraction.
 */
import type { CommentItem, CommentPage } from './types';

/**
 * Stable identity for de-dupe / list keys. Route comment ids are unique
 * when present; some routes omit them, so fall back to author+text+time
 * (two genuinely identical comments by one author at one time collapsing
 * into one is the acceptable cost of not rendering duplicates forever).
 */
export function commentKey(c: Pick<CommentItem, 'id' | 'author' | 'text' | 'publishedText'>): string {
  if (c.id) return `id:${c.id}`;
  return `x:${c.author}\n${c.publishedText ?? ''}\n${c.text}`;
}

/** First occurrence wins; order preserved. */
export function dedupeComments(comments: readonly CommentItem[]): CommentItem[] {
  const seen = new Set<string>();
  const out: CommentItem[] = [];
  for (const c of comments) {
    const key = commentKey(c);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

export interface MergedComments {
  comments: CommentItem[];
  /** How many of the incoming page were actually new. */
  added: number;
  continuation?: string;
  hasMore: boolean;
}

/**
 * Append a continuation page to the loaded list.
 *
 * Termination guards (a misbehaving route must not infinite-loop the
 * sheet): no continuation token => done; a token identical to the one
 * just consumed => done even if the route claims more; a page that adds
 * nothing but hands back a *new* token keeps hasMore so the caller may
 * try the next page (bounded by the caller's empty-page budget).
 */
export function mergeCommentPage(
  existing: readonly CommentItem[],
  page: Pick<CommentPage, 'comments' | 'continuation' | 'hasMore'>,
  consumedToken?: string,
): MergedComments {
  const seen = new Set(existing.map(commentKey));
  const fresh = page.comments.filter((c) => {
    const key = commentKey(c);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const continuation = page.continuation && page.continuation !== consumedToken
    ? page.continuation : undefined;
  return {
    comments: [...existing, ...fresh],
    added: fresh.length,
    continuation,
    hasMore: Boolean(continuation) && page.hasMore !== false,
  };
}

export type CommentsButtonState = 'loading' | 'error' | 'done' | 'idle';

/**
 * Watch-page button heading, e.g. "Comments · 8.4K". `formatCount` is
 * injected from ui/format so core stays presentation-free; a route that
 * only gave pre-formatted text ("8,432 comments") is shown via that text
 * with the trailing noun stripped, never re-parsed into fake precision.
 */
export function commentsButtonLabel(opts: {
  state: CommentsButtonState;
  totalCount?: number;
  totalCountText?: string;
  loadedCount: number;
  hasMore?: boolean;
  formatCount: (_n: number) => string;
}): string {
  const { state, totalCount, totalCountText, loadedCount, hasMore, formatCount } = opts;
  if (totalCount !== undefined && Number.isFinite(totalCount)) {
    return `Comments · ${formatCount(totalCount)}`;
  }
  const text = totalCountText?.trim().replace(/\s+comments?$/i, '');
  if (text) return `Comments · ${text}`;
  if (state === 'done' && loadedCount > 0) {
    // No total from the route: loaded-so-far, "+" while more pages exist.
    return `Comments · ${formatCount(loadedCount)}${hasMore ? '+' : ''}`;
  }
  return 'Comments';
}

/** Preview line under the button heading. */
export function commentsPreviewText(opts: {
  state: CommentsButtonState;
  top?: CommentItem;
  disabled?: boolean;
}): string {
  if (opts.state === 'loading' || opts.state === 'idle') return 'Loading comments…';
  if (opts.state === 'error') return 'Comments didn’t load — tap to retry';
  if (opts.disabled) return 'Comments are turned off for this video';
  if (!opts.top) return 'No comments yet';
  return opts.top.text.replace(/\s+/g, ' ').trim();
}

/**
 * Infinite-scroll trigger: true when the scroll position is within
 * `thresholdPx` of the bottom. Guards against zero-height containers
 * (sheet not laid out yet) firing spurious loads.
 */
export function shouldLoadMoreComments(opts: {
  scrollTop: number; clientHeight: number; scrollHeight: number;
  thresholdPx?: number; hasMore: boolean; loading: boolean;
}): boolean {
  if (!opts.hasMore || opts.loading) return false;
  if (opts.clientHeight <= 0 || opts.scrollHeight <= 0) return false;
  const threshold = opts.thresholdPx ?? 600;
  return opts.scrollTop + opts.clientHeight >= opts.scrollHeight - threshold;
}
