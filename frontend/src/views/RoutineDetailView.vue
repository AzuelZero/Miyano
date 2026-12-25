<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useQueryClient } from '@tanstack/vue-query'
import { ChevronLeft, Pencil, Trash2 } from 'lucide-vue-next'
import AppShell from '../components/AppShell.vue'
import BaseButton from '../components/BaseButton.vue'
import BaseCard from '../components/BaseCard.vue'
import SyncBadge from '../components/SyncBadge.vue'
import { ApiError } from '../services/api'
import { putFitnessLevel } from '../services/me'
import { useExercises } from '../features/exercises/composables'
import { deleteSyncedRoutine, discardQueuedRoutine, useRoutineView } from '../features/routines/composables'
import { FITNESS_LEVELS, formatDuration } from '../features/routines/logic'
import { deleteState, type DeleteState } from '../features/routines/pending'
import type { RoutineExercise } from '../types'
import { useSyncStore } from '../stores/sync'

const route = useRoute()
const router = useRouter()
const queryClient = useQueryClient()

const id = route.params.id as string
const sync = useSyncStore()
// The routine as it is on screen: the server's, or the queued write over it.
// A routine created offline lives in the queue alone, so the view waits for
// the queue before it says "does not exist".
const { view, entry, isPending, isNotFound, isError, refetch } = useRoutineView(id)

// Exercise names come from the catalog cache (same ['exercises'] key as the
// catalog view — vue-query dedupes the call). 'Ejercicio' while it loads.
const { data: catalog } = useExercises()

function exerciseName(exerciseId: string): string {
  return catalog.value?.find((exercise) => exercise.id === exerciseId)?.name ?? 'Ejercicio'
}

interface RoutineRow {
  key: string
  name: string
  volume: string // '3 × 12' or '3 × 45 s'
  rest: string | null // '90 s'
}

function toRows(entries: RoutineExercise[]): RoutineRow[] {
  return entries.map((entry) => {
    const sets = entry.target_sets ?? '—'
    const volume =
      entry.target_reps !== undefined
        ? `${sets} × ${entry.target_reps}`
        : entry.target_duration_s !== undefined
          ? `${sets} × ${entry.target_duration_s} s`
          : '—'
    return {
      key: `${entry.position}-${entry.exercise_id}`,
      name: exerciseName(entry.exercise_id),
      volume,
      rest: entry.rest_s !== undefined ? `${entry.rest_s} s` : null,
    }
  })
}

const baseRows = computed(() => (view.value ? toRows(view.value.exercises) : []))
// null while the routine has unsent work: only the server scales (D007).
const scaledRows = computed(() =>
  view.value?.scaled_exercises ? toRows(view.value.scaled_exercises) : [],
)

// What to say about unsent work: where it is saved, and what happens next.
const unsyncedNote = computed<string | null>(() => {
  const status = view.value?.unsynced
  if (status === 'failed') return entry.value?.lastError ?? null
  if (status === 'pending') {
    return sync.online
      ? 'Guardada en este dispositivo. Subirá en un momento.'
      : 'Guardada en este dispositivo. Subirá sola cuando vuelva la conexión.'
  }
  return null
})

// Level switch: PUT the new level, then refetch the routine (it re-scales)
// and the home level card.
const levelPending = ref(false)
const levelError = ref<string | null>(null)

async function setLevel(levelId: string): Promise<void> {
  if (levelPending.value || !view.value || view.value.level?.id === levelId) return
  levelPending.value = true
  levelError.value = null
  try {
    await putFitnessLevel(levelId)
    await queryClient.invalidateQueries({ queryKey: ['routine', id] })
    await queryClient.invalidateQueries({ queryKey: ['fitness-level'] })
  } catch (err) {
    levelError.value =
      err instanceof ApiError
        ? err.message
        : 'No se pudo guardar tu nivel. Inténtalo de nuevo en un momento.'
  } finally {
    levelPending.value = false
  }
}

// Deleting is the one write that never queues (fork F1): without a network
// there is nothing to send, and a routine with unsent edits cannot leave
// until they do — except one that never reached the server, which is simply
// taken out of this device.
const deletion = computed(() => deleteState(sync.online, entry.value))
const DELETE_NOTE: Record<Exclude<DeleteState, 'ready'>, string> = {
  'discards-create': 'Aún no está en el servidor: se borrará de este dispositivo.',
  'blocked-unsent': 'Tiene cambios sin subir. Podrás borrarla cuando se sincronice.',
  'blocked-offline': 'Borrar necesita conexión. La rutina sigue guardada en este dispositivo.',
}
const deleteNote = computed(() => (deletion.value === 'ready' ? null : DELETE_NOTE[deletion.value]))
const deleteBlocked = computed(() => deletion.value === 'blocked-unsent' || deletion.value === 'blocked-offline')

const isDeleting = ref(false)
const deleteError = ref<string | null>(null)

function onDelete(): void {
  const state = deletion.value
  if (!view.value || isDeleting.value || deleteBlocked.value) return
  const confirmed =
    state === 'discards-create'
      ? window.confirm('¿Descartar esta rutina? Aún no está en el servidor y se borrará de este dispositivo.')
      : window.confirm('¿Borrar esta rutina? Esta acción no se puede deshacer.')
  if (!confirmed) return
  isDeleting.value = true
  deleteError.value = null
  const queuedEntry = entry.value
  const removal =
    state === 'discards-create' && queuedEntry
      ? discardQueuedRoutine(id, queuedEntry.id)
      : deleteSyncedRoutine(id)
  void removal
    .then(() => router.push('/routines'))
    .catch((err: unknown) => {
      deleteError.value =
        err instanceof ApiError
          ? err.message
          : 'No se pudo borrar la rutina. Inténtalo de nuevo en un momento.'
    })
    .finally(() => {
      isDeleting.value = false
    })
}
</script>

<template>
  <AppShell>
    <div class="flex flex-col gap-4 pt-4">
      <RouterLink
        to="/routines"
        class="-ml-2 w-fit rounded-md px-2 py-1 text-sm font-semibold text-muted transition-colors hover:text-primary-bright focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-bright"
      >
        <ChevronLeft class="mr-1 inline size-4" aria-hidden="true" /> Rutinas
      </RouterLink>

      <div v-if="isPending" class="animate-pulse" aria-label="Cargando rutina">
        <div class="h-8 w-2/3 rounded bg-secondary/40" />
        <div class="mt-3 h-4 w-1/2 rounded bg-secondary/40" />
        <div class="mt-6 h-44 rounded-lg bg-secondary/40" />
      </div>

      <BaseCard v-else-if="isNotFound" class="border-danger/40">
        <p class="font-semibold">Esta rutina no existe</p>
        <p class="mt-1 text-sm text-muted">Se ha borrado o pertenece a otra cuenta.</p>
        <BaseButton variant="ghost" type="button" class="mt-4" @click="router.push('/routines')">
          Ver mis rutinas
        </BaseButton>
      </BaseCard>

      <BaseCard v-else-if="isError" class="border-danger/40">
        <p class="font-semibold">No se pudo cargar la rutina</p>
        <p class="mt-1 text-sm text-muted">Comprueba que la API está corriendo y reintenta.</p>
        <BaseButton variant="ghost" type="button" class="mt-4" @click="() => refetch()">
          Reintentar
        </BaseButton>
      </BaseCard>

      <template v-else-if="view">
        <header>
          <h1 class="font-display text-3xl font-bold tracking-[0.04em]">{{ view.name }}</h1>
          <div v-if="view.unsynced" class="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
            <SyncBadge :status="view.unsynced" />
            <p class="text-sm leading-relaxed text-muted">{{ unsyncedNote }}</p>
          </div>
          <p v-if="view.description" class="mt-1.5 leading-relaxed text-muted">
            {{ view.description }}
          </p>
          <p v-if="view.tags.length" class="mt-2 flex flex-wrap gap-1.5">
            <span
              v-for="tag in view.tags"
              :key="tag"
              class="rounded-full border border-white/15 px-2 py-0.5 text-xs text-muted"
            >
              {{ tag }}
            </span>
          </p>
        </header>

        <BaseCard>
          <div class="flex items-baseline justify-between gap-3">
            <h2 class="text-lg font-semibold">Base</h2>
            <p class="tabular-nums shrink-0 text-sm text-muted">{{ formatDuration(view.total_time_s) }}</p>
          </div>
          <ul class="mt-2">
            <li
              v-for="row in baseRows"
              :key="row.key"
              class="flex items-baseline justify-between gap-3 border-b border-white/6 py-2.5 last:border-b-0"
            >
              <p class="min-w-0 truncate">{{ row.name }}</p>
              <p class="tabular-nums shrink-0 text-sm text-muted">
                {{ row.volume }}<span v-if="row.rest"> · descanso {{ row.rest }}</span>
              </p>
            </li>
          </ul>
        </BaseCard>

        <BaseCard>
          <div class="flex items-baseline justify-between gap-3">
            <h2 class="text-lg font-semibold">
              <template v-if="view.level">
                Tu nivel: {{ view.level.name }}
                <span class="tabular-nums">×{{ view.level.scale_factor.toFixed(2) }}</span>
              </template>
              <template v-else>Tu nivel</template>
            </h2>
            <p v-if="view.total_time_scaled_s !== null" class="tabular-nums shrink-0 text-sm text-muted">
              {{ formatDuration(view.total_time_scaled_s) }}
            </p>
          </div>
          <p v-if="view.scaled_exercises === null" class="mt-2 text-sm leading-relaxed text-muted">
            Se recalcula cuando la rutina se sincronice.
          </p>
          <ul v-else class="mt-2">
            <li
              v-for="row in scaledRows"
              :key="row.key"
              class="flex items-baseline justify-between gap-3 border-b border-white/6 py-2.5 last:border-b-0"
            >
              <p class="min-w-0 truncate">{{ row.name }}</p>
              <p class="tabular-nums shrink-0 text-sm text-muted">
                {{ row.volume }}<span v-if="row.rest"> · descanso {{ row.rest }}</span>
              </p>
            </li>
          </ul>
        </BaseCard>

        <BaseCard>
          <p class="text-label uppercase text-muted">Tu nivel de forma</p>
          <div class="mt-3 flex flex-wrap gap-2" role="group" aria-label="Cambiar tu nivel de forma">
            <button
              v-for="level in FITNESS_LEVELS"
              :key="level.id"
              type="button"
              :disabled="levelPending"
              :aria-pressed="view.level?.id === level.id"
              class="rounded-full border px-3.5 py-1.5 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-bright disabled:cursor-not-allowed disabled:opacity-55"
              :class="
                view.level?.id === level.id
                  ? 'border-primary-bright bg-primary-bright/15 text-primary-bright'
                  : 'border-white/15 text-muted hover:border-white/30 hover:text-text'
              "
              @click="setLevel(level.id)"
            >
              {{ level.label }}
            </button>
          </div>
          <p v-if="levelError" class="mt-2 text-sm text-danger" role="alert">{{ levelError }}</p>
          <p class="mt-3 text-sm leading-relaxed text-muted">
            Al cambiar de nivel, tus rutinas se recalculan a la nueva escala.
          </p>
        </BaseCard>

        <div class="grid grid-cols-2 gap-3">
          <BaseButton variant="ghost" type="button" @click="router.push(`/routines/${view.id}/edit`)">
            <Pencil class="size-4" aria-hidden="true" />
            Editar
          </BaseButton>
          <button
            type="button"
            :disabled="isDeleting || deleteBlocked"
            class="flex items-center justify-center gap-2 rounded-md border border-danger/50 px-4 py-3 font-semibold text-danger transition-colors duration-150 hover:bg-danger/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-bright disabled:cursor-not-allowed disabled:opacity-55"
            @click="onDelete"
          >
            <Trash2 class="size-4" aria-hidden="true" />
            {{ deletion === 'discards-create' ? 'Descartar' : 'Borrar' }}
          </button>
        </div>
        <p v-if="deleteNote" class="text-sm leading-relaxed text-muted">{{ deleteNote }}</p>
        <p v-if="deleteError" class="text-sm text-danger" role="alert">{{ deleteError }}</p>
      </template>
    </div>
  </AppShell>
</template>
