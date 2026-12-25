<script setup lang="ts">
import { computed, type Component } from 'vue'
import { CloudAlert, CloudCheck, CloudOff, CloudUpload } from 'lucide-vue-next'
import { useSyncStore } from '../stores/sync'
import { syncBanner, type SyncBannerKind } from '../stores/sync_banner'

// The sync line (sync D3): the header's second row, on every authenticated
// screen. It changes its words with the engine's state — it is never an
// interruption, and it never claims a sync that did not happen.

const sync = useSyncStore()
const state = computed(() =>
  syncBanner({
    online: sync.online,
    phase: sync.phase,
    status: sync.status,
    pendingCount: sync.pendingCount,
    failedCount: sync.failedCount,
    lastSyncAt: sync.lastSyncAt,
  }),
)

// One metaphor in one stroke: the cloud is the server.
const CLOUD: Record<SyncBannerKind, Component> = {
  syncing: CloudUpload,
  offline: CloudOff,
  unreachable: CloudOff,
  pending: CloudUpload,
  failed: CloudAlert,
  synced: CloudCheck,
}

// Rest and work-in-progress stay quiet; a blocked network speaks up; only a
// rejection is red.
const tone = computed(() => {
  if (state.value.kind === 'failed') return 'text-danger'
  if (state.value.kind === 'synced' || state.value.kind === 'syncing') return 'text-muted'
  return 'text-text'
})

// Screen readers hear state changes, not the clock: the time of the last
// sync would otherwise be announced on every poll.
const announcement = computed(() =>
  state.value.kind === 'synced'
    ? state.value.text
    : [state.value.text, state.value.detail].filter(Boolean).join(', '),
)
</script>

<template>
  <!-- Full width, in the topbar's own padding band: the line hangs under the
       wordmark at every size instead of floating over the content column's
       heading. The air sits BELOW it — the header is one tight group.
       One row, always: the state never breaks, and a detail that cannot
       fit is elided (screen readers still get it in full). -->
  <div class="px-5">
    <p class="flex items-center gap-2 pb-4 text-sm" :class="tone" aria-hidden="true">
      <component :is="CLOUD[state.kind]" class="size-4 shrink-0" />
      <span class="shrink-0 whitespace-nowrap">{{ state.text }}</span>
      <span v-if="state.detail" class="min-w-0 truncate tabular-nums">· {{ state.detail }}</span>
    </p>
    <span class="sr-only" role="status">{{ announcement }}</span>
  </div>
</template>
