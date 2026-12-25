<script setup lang="ts">
import { CloudAlert, CloudUpload } from 'lucide-vue-next'
import type { OutboxStatus } from '../lib/outbox'

// The mark of unsent work (sync D3): the routine on screen is this
// device's version, and the server does not have it yet. Never color
// alone — the icon and the words carry it too.
defineProps<{ status: OutboxStatus }>()
</script>

<template>
  <span
    class="inline-flex shrink-0 items-center gap-1 rounded-full border py-0.5 pl-1.5 pr-2 text-label uppercase"
    :class="status === 'failed' ? 'border-danger/50 text-danger' : 'border-white/25 text-text'"
  >
    <component :is="status === 'failed' ? CloudAlert : CloudUpload" class="size-3" aria-hidden="true" />
    <span>{{ status === 'failed' ? 'No sincronizado' : 'Sin subir' }}</span>
  </span>
</template>
