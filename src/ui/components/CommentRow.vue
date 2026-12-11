<script setup lang="ts">
import { computed, ref } from 'vue';
import type { CommentItem } from '@/core/types';
import { commentKey, mergeCommentPage } from '@/core/comments';
import { svcCommentReplies } from '@/stores/services';
import { formatCount, formatExact, parseCountText } from '../format';
import AppIcon from './AppIcon.vue';

const props = withDefaults(defineProps<{
  comment: CommentItem;
  videoId: string;
  /** Reply rows: smaller avatar, no further replies expansion. */
  nested?: boolean;
}>(), { nested: false });

const likeCount = computed(() =>
  props.comment.likeCount ?? parseCountText(props.comment.likeText));
const likeLabel = computed(() =>
  likeCount.value !== undefined ? formatCount(likeCount.value)
    : (props.comment.likeText ?? ''));
const replyLabel = computed(() => {
  const c = props.comment;
  const n = c.replyCount ?? parseCountText(c.replyCountText);
  if (n !== undefined) return `${formatCount(n)} ${n === 1 ? 'reply' : 'replies'}`;
  return c.replyCountText ? `${c.replyCountText} replies` : 'Replies';
});
const canExpand = computed(() =>
  !props.nested && Boolean(props.comment.repliesContinuation));

/* ---- replies state (per comment, kept while the sheet stays mounted) ---- */
const expanded = ref(false);
const replies = ref<CommentItem[]>([]);
const repliesContinuation = ref<string | undefined>(undefined);
const repliesHasMore = ref(false);
const repliesState = ref<'idle' | 'loading' | 'error' | 'done'>('idle');
const repliesLoadingMore = ref(false);
const repliesError = ref(false);
let repliesStarted = false;

async function loadRepliesPage(token: string, first: boolean) {
  if (first) repliesState.value = 'loading';
  else repliesLoadingMore.value = true;
  repliesError.value = false;
  try {
    // Bounded empty-page budget: a page of pure duplicates with a fresh
    // token should not stall the list, but must not loop forever either.
    let nextToken: string | undefined = token;
    for (let attempt = 0; attempt < 3 && nextToken; attempt += 1) {
      const page = await svcCommentReplies(props.videoId, nextToken);
      const merged = mergeCommentPage(replies.value, page, nextToken);
      replies.value = merged.comments;
      repliesContinuation.value = merged.continuation;
      repliesHasMore.value = merged.hasMore;
      nextToken = merged.added === 0 && merged.hasMore
        ? merged.continuation : undefined;
    }
    repliesState.value = 'done';
  } catch {
    repliesError.value = true;
    if (first) repliesState.value = 'error';
    // Keep the token that failed so Retry re-asks for the same page.
    repliesContinuation.value = token;
    repliesHasMore.value = true;
  } finally {
    repliesLoadingMore.value = false;
  }
}
async function toggleReplies() {
  expanded.value = !expanded.value;
  if (expanded.value && !repliesStarted && props.comment.repliesContinuation) {
    repliesStarted = true;
    await loadRepliesPage(props.comment.repliesContinuation, true);
    if (repliesState.value === 'error') repliesStarted = false;
  }
}
async function retryReplies() {
  const token = repliesContinuation.value ?? props.comment.repliesContinuation;
  if (!token) return;
  repliesStarted = true;
  await loadRepliesPage(token, replies.value.length === 0);
}
</script>
<template>
  <article
    class="comment"
    :class="{ nested }"
  >
    <img
      v-if="comment.avatar"
      :src="comment.avatar"
      alt=""
      class="c-avatar"
      loading="lazy"
    >
    <span
      v-else
      class="c-avatar c-fallback"
      aria-hidden="true"
    ><AppIcon name="profile" :size="nested ? 16 : 20" /></span>
    <div class="c-body">
      <div class="small c-meta">
        <strong>{{ comment.author }}</strong>
        <span
          v-if="comment.authorIsChannelOwner"
          class="badge"
        >Creator</span>
        <span class="muted">{{ comment.publishedText }}</span>
        <span
          v-if="comment.isPinned"
          class="badge pin"
        ><AppIcon name="pin" :size="12" /> Pinned</span>
      </div>
      <p>{{ comment.text }}</p>
      <div class="c-actions small">
        <span
          v-if="likeLabel"
          class="muted likes"
          :title="likeCount !== undefined ? `${formatExact(likeCount)} likes` : undefined"
        ><AppIcon name="heart" :size="15" /> {{ likeLabel }}</span>
        <span
          v-if="comment.isHearted"
          class="muted likes"
          title="Hearted by the creator"
        ><AppIcon name="heart" :size="15" filled /> Creator</span>
        <button
          v-if="canExpand"
          class="replies-toggle"
          :aria-expanded="expanded"
          @click="toggleReplies"
        >
          <AppIcon
            :name="expanded ? 'chevron-up' : 'chevron-down'"
            :size="16"
          />
          {{ expanded ? 'Hide replies' : replyLabel }}
        </button>
      </div>

      <div
        v-if="expanded"
        class="replies"
      >
        <div
          v-if="repliesState === 'loading'"
          class="reply-skeletons"
          aria-busy="true"
          aria-label="Loading replies"
        >
          <div
            v-for="i in 2"
            :key="i"
            class="skeleton reply-skel"
          />
        </div>
        <div
          v-else-if="repliesState === 'error'"
          class="reply-error small"
          role="alert"
        >
          <span>Replies didn’t load.</span>
          <button
            class="btn btn-ghost btn-small"
            @click="retryReplies"
          >
            Retry
          </button>
        </div>
        <template v-else>
          <CommentRow
            v-for="r in replies"
            :key="commentKey(r)"
            :comment="r"
            :video-id="videoId"
            nested
          />
          <p
            v-if="!replies.length"
            class="muted small"
          >
            No replies were returned.
          </p>
          <div
            v-if="repliesError && replies.length"
            class="reply-error small"
            role="alert"
          >
            <span>More replies didn’t load.</span>
            <button
              class="btn btn-ghost btn-small"
              @click="retryReplies"
            >
              Retry
            </button>
          </div>
          <button
            v-else-if="repliesHasMore"
            class="btn btn-ghost btn-small load-more-replies"
            :disabled="repliesLoadingMore"
            @click="repliesContinuation && loadRepliesPage(repliesContinuation, false)"
          >
            {{ repliesLoadingMore ? 'Loading…' : 'Load more replies' }}
          </button>
        </template>
      </div>
    </div>
  </article>
</template>
<style scoped>
.comment { display: flex; gap: var(--space-3); padding: var(--space-3) 0; border-bottom: 1px solid var(--glass-border); }
.comment.nested { border-bottom: 0; padding: var(--space-2) 0; }
.c-body { flex: 1; min-width: 0; }
.c-body p { margin: 2px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.c-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.c-avatar { width: 38px; height: 38px; border-radius: 50%; object-fit: cover; flex: none; }
.nested .c-avatar { width: 28px; height: 28px; }
.c-fallback { display: grid; place-items: center; background: var(--glass-tint-strong); color: var(--ink-2); }
.badge { display: inline-flex; align-items: center; gap: 3px; padding: 1px 8px; border-radius: var(--radius-pill);
  background: var(--glass-tint-strong); border: 1px solid var(--glass-border); font-size: .7rem; font-weight: 700; }
.c-actions { display: flex; align-items: center; gap: var(--space-4); margin-top: 2px; flex-wrap: wrap; }
.likes { display: inline-flex; align-items: center; gap: 5px; }
.replies-toggle { display: inline-flex; align-items: center; gap: 4px; color: var(--accent);
  font-weight: 700; min-height: 36px; padding: 0 6px; margin-left: -6px; }
.replies { margin-top: var(--space-1); border-left: 2px solid var(--glass-border); padding-left: var(--space-3); }
.reply-skeletons { display: grid; gap: var(--space-2); padding: var(--space-2) 0; }
.reply-skel { height: 44px; }
.reply-error { display: flex; align-items: center; gap: var(--space-3); padding: var(--space-2) 0; }
.btn-small { min-height: 36px; padding: 0 var(--space-3); font-size: var(--text-s); }
.load-more-replies { margin: var(--space-2) 0; }
</style>
