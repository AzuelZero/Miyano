<script setup lang="ts">
import type { RoutineCardView } from '../pending'
import { formatDuration } from '../logic'
import SyncBadge from '../../../components/SyncBadge.vue'

defineProps<{ routine: RoutineCardView }>()
</script>

<template>
  <RouterLink
    :to="`/routines/${routine.id}`"
    class="flex flex-col gap-2.5 rounded-lg border border-white/6 bg-surface p-4 transition-colors hover:border-primary-bright/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-bright"
  >
    <div class="flex items-start justify-between gap-3">
      <p class="min-w-0 font-semibold leading-snug">{{ routine.name }}</p>
      <!-- The one authored moment of the mark: it fades as the change lands.
           Reduced motion is honored globally (main.css). -->
      <Transition
        enter-active-class="transition-opacity duration-200 ease-out"
        leave-active-class="transition-opacity duration-200 ease-out"
        enter-from-class="opacity-0"
        leave-to-class="opacity-0"
      >
        <SyncBadge v-if="routine.unsynced" :status="routine.unsynced" />
      </Transition>
    </div>
    <p v-if="routine.description" class="line-clamp-1 text-sm leading-relaxed text-muted">
      {{ routine.description }}
    </p>
    <p v-if="routine.tags.length" class="flex flex-wrap gap-1.5">
      <span
        v-for="tag in routine.tags"
        :key="tag"
        class="rounded-full border border-white/15 px-2 py-0.5 text-xs text-muted"
      >
        {{ tag }}
      </span>
    </p>
    <p class="text-sm text-muted">
      <span class="tabular-nums">{{ routine.exercise_count }}</span> ejercicios ·
      <span class="tabular-nums">{{ formatDuration(routine.total_time_s) }}</span>
    </p>
  </RouterLink>
</template>
