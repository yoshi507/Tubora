<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { CommentItem, CommentPage, CommentSort } from '@/core/types';
import {
  commentKey, commentsButtonLabel, mergeCommentPage, shouldLoadMoreComments,
} from '@/core/comments';
import { svcCommentsPage } from '@/stores/services';
import { formatCount } from '../format';
import AppIcon from './AppIcon.vue';
import CommentRow from './CommentRow.vue';
import SheetModal from './SheetModal.vue';

const props = defineProps<{
  open: boolean;
  videoId: string;
  /** First page already loaded for the watch-page preview, if any. */
  initialPage: CommentPage | null;
  initialState: 'idle' | 'loading' | 'error' | 'done';
}>();
const emit = defineEmits<{ close: [] }>();

const sort = ref<CommentSort>('top');
const comments = ref<CommentItem[]>([]);
const continuation = ref<string | undefined>(undefined);
const hasMore = ref(false);
const totalCount = ref<number | undefined>(undefined);
const totalCountText = ref<string | undefined>(undefined);
const disabled = ref(false);
const sortFallback = ref(false);
const state = ref<'idle' | 'loading' | 'error' | 'done'>('idle');
const loadingMore = ref(false);
const loadMoreError = ref(false);
const listEl = ref<HTMLElement | null>(null);
/** User paginated / re-sorted / retried: stop mirroring the preview page. */
let dirty = false;
let seq = 0;

const title = computed(() => commentsButtonLabel({
  state: state.value, totalCount: totalCount.value,
  totalCountText: totalCountText.value, loadedCount: comments.value.length,
  hasMore: hasMore.value, formatCount,
}));

function applyPage(page: CommentPage) {
  comments.value = page.comments;
  continuation.value = page.continuation;
  hasMore.value = page.hasMore;
  totalCount.value = page.totalCount;
  totalCountText.value = page.totalCountText;
  disabled.value = Boolean(page.disabled);
  sortFallback.value = Boolean(page.sortFallback);
  state.value = 'done';
  loadMoreError.value = false;
}

/* Mirror the preview's first page until the user does anything in here. */
watch(
  () => [props.initialPage, props.initialState] as const,
  ([page, initialState]) => {
    if (dirty || sort.value !== 'top') return;
    if (page) applyPage(page);
    else state.value = initialState === 'done' ? 'loading' : initialState;
  },
  { immediate: true },
);

/* Opening with nothing loaded (preview failed / never ran): fetch now. */
watch(() => props.open, (open) => {
  if (open && state.value !== 'done' && state.value !== 'loading') {
    void loadFirstPage();
  } else if (open && state.value === 'error') {
    void loadFirstPage();
  }
});

async function loadFirstPage() {
  dirty = true;
  const mySeq = ++seq;
  state.value = 'loading';
  loadMoreError.value = false;
  try {
    const page = await svcCommentsPage(props.videoId, { sort: sort.value });
    if (mySeq !== seq) return;
    applyPage(page);
    await nextTick();
    if (listEl.value) listEl.value.scrollTop = 0;
  } catch {
    if (mySeq !== seq) return;
    state.value = 'error';
    comments.value = [];
    hasMore.value = false;
    continuation.value = undefined;
  }
}

async function setSort(next: CommentSort) {
  if (next === sort.value || state.value === 'loading') return;
  sort.value = next;
  comments.value = [];
  continuation.value = undefined;
  hasMore.value = false;
  await loadFirstPage();
}

async function loadMore() {
  if (!hasMore.value || loadingMore.value || state.value !== 'done') return;
  const token = continuation.value;
  if (!token) { hasMore.value = false; return; }
  dirty = true;
  const mySeq = seq;
  loadingMore.value = true;
  loadMoreError.value = false;
  try {
    // Bounded empty-page budget (duplicates-only pages with fresh tokens).
    let nextToken: string | undefined = token;
    for (let attempt = 0; attempt < 3 && nextToken; attempt += 1) {
      const page = await svcCommentsPage(props.videoId, {
        sort: sort.value, continuation: nextToken,
      });
      if (mySeq !== seq) return; // sort changed / refetched meanwhile
      const merged = mergeCommentPage(comments.value, page, nextToken);
      comments.value = merged.comments;
      continuation.value = merged.continuation;
      hasMore.value = merged.hasMore;
      if (page.totalCount !== undefined) totalCount.value = page.totalCount;
      nextToken = merged.added === 0 && merged.hasMore
        ? merged.continuation : undefined;
    }
  } catch {
    // Token stays put: Retry re-asks for exactly this page.
    loadMoreError.value = true;
  } finally {
    loadingMore.value = false;
  }
}

function onScroll() {
  const el = listEl.value;
  if (!el) return;
  if (shouldLoadMoreComments({
    scrollTop: el.scrollTop, clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight, hasMore: hasMore.value,
    loading: loadingMore.value || loadMoreError.value,
  })) void loadMore();
}
</script>
<template>
  <SheetModal
    :open="open"
    :title="title"
    size="large"
    @close="emit('close')"
  >
    <div class="toolbar">
      <div
        class="segmented"
        role="group"
        aria-label="Sort comments"
      >
        <button
          :aria-pressed="sort === 'top'"
          @click="setSort('top')"
        >
          Top
        </button>
        <button
          :aria-pressed="sort === 'newest'"
          @click="setSort('newest')"
        >
          Newest
        </button>
      </div>
      <span
        v-if="state === 'done' && comments.length"
        class="muted small"
        aria-live="polite"
      >{{ formatCount(comments.length) }} loaded{{ hasMore ? ' · more below' : '' }}</span>
    </div>
    <p
      v-if="sortFallback && sort === 'newest' && state === 'done'"
      class="muted small note"
      role="note"
    >
      Newest sorting isn’t available from the route that answered, so these
      are top comments.
    </p>

    <div
      ref="listEl"
      class="list"
      @scroll.passive="onScroll"
    >
      <div
        v-if="state === 'loading' || state === 'idle'"
        class="skeletons"
        aria-busy="true"
        aria-label="Loading comments"
      >
        <div
          v-for="i in 5"
          :key="i"
          class="skel-row"
        >
          <div class="skeleton skel-avatar" />
          <div class="skel-lines">
            <div class="skeleton skel-line short" />
            <div class="skeleton skel-line" />
            <div class="skeleton skel-line mid" />
          </div>
        </div>
      </div>

      <div
        v-else-if="state === 'error'"
        class="state"
        role="alert"
      >
        <AppIcon name="comment" :size="40" />
        <h3>Comments didn’t load</h3>
        <p class="muted">
          The video still plays — comments come through a separate route
          that failed this time.
        </p>
        <button
          class="btn btn-primary"
          @click="loadFirstPage"
        >
          Retry comments
        </button>
      </div>

      <div
        v-else-if="disabled && !comments.length"
        class="state"
      >
        <AppIcon name="comment" :size="40" />
        <h3>Comments are off</h3>
        <p class="muted">
          Comments are turned off for this video.
        </p>
      </div>

      <div
        v-else-if="!comments.length"
        class="state"
      >
        <AppIcon name="comment" :size="40" />
        <h3>No comments</h3>
        <p class="muted">
          Either comments are off for this video or none were returned.
        </p>
      </div>

      <template v-else>
        <CommentRow
          v-for="c in comments"
          :key="commentKey(c)"
          :comment="c"
          :video-id="videoId"
        />
        <div class="footer">
          <div
            v-if="loadingMore"
            class="more-skeletons"
            aria-busy="true"
            aria-label="Loading more comments"
          >
            <div
              v-for="i in 2"
              :key="i"
              class="skeleton skel-line tall"
            />
          </div>
          <div
            v-else-if="loadMoreError"
            class="more-error"
            role="alert"
          >
            <span>More comments didn’t load.</span>
            <button
              class="btn btn-ghost"
              @click="loadMore"
            >
              Retry
            </button>
          </div>
          <button
            v-else-if="hasMore"
            class="btn btn-ghost load-more"
            @click="loadMore"
          >
            Load more comments
          </button>
          <p
            v-else
            class="muted small end"
          >
            That’s all {{ formatCount(comments.length) }} comments.
          </p>
        </div>
      </template>
    </div>
  </SheetModal>
</template>
<style scoped>
.toolbar { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap;
  padding: var(--space-3) 0 var(--space-2); flex: none; }
.note { margin: 0 0 var(--space-2); flex: none; }
.list { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain;
  padding-bottom: calc(var(--safe-bottom) + var(--space-2)); scrollbar-width: thin; }
.skeletons { display: grid; gap: var(--space-4); padding: var(--space-3) 0; }
.skel-row { display: flex; gap: var(--space-3); }
.skel-avatar { width: 38px; height: 38px; border-radius: 50%; flex: none; }
.skel-lines { flex: 1; display: grid; gap: 8px; align-content: start; }
.skel-line { height: 14px; }
.skel-line.short { width: 34%; } .skel-line.mid { width: 62%; }
.skel-line.tall { height: 52px; }
.state { text-align: center; padding: var(--space-6) var(--space-4); color: var(--accent); }
.state h3 { color: var(--ink); margin: var(--space-3) 0 var(--space-2); font-size: var(--text-l); }
.state p { margin: 0 auto var(--space-4); max-width: 42ch; }
.footer { padding: var(--space-4) 0 var(--space-2); display: grid; justify-items: center; gap: var(--space-3); }
.more-skeletons { display: grid; gap: var(--space-3); width: 100%; }
.more-error { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; justify-content: center; }
.load-more { min-width: 220px; }
.end { margin: 0; }
</style>
