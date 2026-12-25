import { computed, toValue, type MaybeRefOrGetter, type Ref } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import type { RoutineDetail, RoutineInput, RoutineSummary } from '../../types'
import { ApiError, isNetworkFailure } from '../../services/api'
import { getFitnessLevel } from '../../services/me'
import { queryClient } from '../../services/query_client'
import { createRoutine, deleteRoutine, getRoutine, listRoutines, updateRoutine } from './services'
import { useAuthStore } from '../../stores/auth'
import { useSyncStore } from '../../stores/sync'
import { readRoutine, writeRoutine } from '../../lib/db'
import { mergeRoutines, routineView, type RoutineCardView, type RoutineView } from './pending'

function currentUserId(): string {
  return useAuthStore().userId ?? 'unknown'
}

/** QueryFn of the routine list: fresh fetch mirrored on success, stale
 * mirror on network failure (replicating the server's exact-tag filter
 * client-side — the only semantic the endpoint has). A mirror owned by
 * ANOTHER user reads as absent (fork F5 baseline; the warned cleanup of D3
 * sits on top of this). */
export async function routinesListQueryFn(tag = ''): Promise<RoutineSummary[]> {
  try {
    const fresh = await listRoutines(tag === '' ? undefined : tag)
    if (tag === '') void writeRoutine('list', currentUserId(), fresh)
    return fresh
  } catch (err) {
    const mirror = await readRoutine('list')
    if (mirror === undefined || mirror.userId !== currentUserId()) throw err
    const data = mirror.data
    if (!Array.isArray(data)) throw err
    const summaries = data as RoutineSummary[]
    return tag === '' ? summaries : summaries.filter((r) => r.tags.includes(tag))
  }
}

/** QueryFn of one routine's detail: same mirror contract as the list. */
export async function routineDetailQueryFn(id: string): Promise<RoutineDetail> {
  const detailKey = `detail:${currentUserId()}:${id}`
  try {
    const fresh = await getRoutine(id)
    void writeRoutine(detailKey, currentUserId(), fresh)
    return fresh
  } catch (err) {
    const mirror = await readRoutine(detailKey)
    if (mirror === undefined || mirror.userId !== currentUserId()) throw err
    return mirror.data as RoutineDetail
  }
}

/**
 * Routine list, optionally filtered by one exact tag. Offline reads (sync
 * D2): the unfiltered fetch mirrors to IndexedDB; when the network fails the
 * mirror answers (stale-while-revalidate by hand — fork F3).
 */
export function useRoutines(tag = '') {
  return useQuery({
    // '' normalizes to null so the unfiltered call shares one cache entry
    // with views that key ['routines', null] directly.
    queryKey: ['routines', tag === '' ? null : tag],
    queryFn: () => routinesListQueryFn(tag === '' ? undefined : tag),
  })
}

export function useRoutine(id: string) {
  return useQuery({
    queryKey: ['routine', id],
    queryFn: () => routineDetailQueryFn(id),
  })
}

/** The user's fitness level — the home card's query, shared by key. */
export function useFitnessLevel() {
  return useQuery({ queryKey: ['fitness-level'], queryFn: () => getFitnessLevel() })
}

/**
 * The routine list as the screen shows it (sync D3): the server's list with
 * the queue's unsent work laid over it — ALWAYS, online or not. `useRoutines`
 * takes a plain string captured at setup, so the tag switch is keyed here.
 */
export function useRoutineViews(tag: Ref<string>) {
  const queryKey = computed(() => ['routines', tag.value === '' ? null : tag.value])
  const server = useQuery({
    queryKey,
    queryFn: () => routinesListQueryFn(tag.value === '' ? undefined : tag.value),
  })
  const sync = useSyncStore()
  const routines = computed<RoutineCardView[]>(() =>
    mergeRoutines(server.data.value ?? [], sync.entries, tag.value === '' ? null : tag.value),
  )
  return { routines, isPending: server.isPending, isError: server.isError, refetch: server.refetch }
}

/**
 * One routine as the screen shows it: the queued write over the server's
 * detail when there is one. The three states are exclusive, and they wait
 * for the queue — "this routine does not exist" is only true once the queue
 * has been read, because a routine created offline lives there alone.
 */
export function useRoutineView(id: MaybeRefOrGetter<string>) {
  const sync = useSyncStore()
  const server = useQuery({
    queryKey: computed(() => ['routine', toValue(id)]),
    queryFn: () => routineDetailQueryFn(toValue(id)),
  })
  const { data: profileLevel } = useFitnessLevel()
  const entry = computed(() => sync.entries.find((queued) => queued.routineId === toValue(id)))
  const view = computed<RoutineView | null>(() =>
    routineView(server.data.value, entry.value, profileLevel.value),
  )
  const known = computed(() => view.value !== null)
  const notFound = computed(() => server.error.value instanceof ApiError && server.error.value.status === 404)
  // On a Pinia store, refs read unwrapped: sync.queueLoaded is the boolean.
  const settled = computed(() => known.value || sync.queueLoaded)
  return {
    view,
    entry,
    isPending: computed(() => !known.value && (server.isPending.value || !sync.queueLoaded)),
    isNotFound: computed(() => settled.value && !known.value && notFound.value),
    isError: computed(() => settled.value && !known.value && server.isError.value && !notFound.value),
    refetch: server.refetch,
  }
}

export interface SaveRoutineRequest {
  /** Device-chosen for a create (newRoutineId); the routine's id for an edit. */
  id: string
  input: RoutineInput
  /** The revision the edit was based on (it becomes If-Match); ignored for a create. */
  baseRevision: number | null
  isNew: boolean
}

export type SaveRoutineResult =
  /** The server has it. */
  | { id: string; queued: false }
  /** Saved on this device: the queue owns it from here. */
  | { id: string; queued: true }

/**
 * Saves a routine the offline-first way (sync D3). Straight to the server
 * when there is a network and nothing unsent for this routine; otherwise to
 * the outbox. A send that fails for network reasons lands in the outbox too,
 * so a save never depends on the network to exist — and the editor reports
 * what happened either way.
 */
export function useSaveRoutine() {
  const auth = useAuthStore()
  const sync = useSyncStore()

  async function save(request: SaveRoutineRequest): Promise<SaveRoutineResult> {
    // Decide on the real queue: an older queued edit of this routine must
    // never be overtaken by a direct send.
    if (!sync.queueLoaded) await sync.reload()
    const queued = sync.entries.find((entry) => entry.routineId === request.id)
    const userId = auth.userId
    if (!sync.online || !userId || queued) {
      if (!userId) throw new Error('There is no session to save under')
      await sync.enqueue({
        userId,
        kind: request.isNew ? 'create' : 'update',
        routineId: request.id,
        payload: request.input,
        baseRevision: request.isNew ? null : (queued?.baseRevision ?? request.baseRevision),
      })
      return { id: request.id, queued: true }
    }
    try {
      const detail = request.isNew
        ? await createRoutine(request.input, request.id)
        : await updateRoutine(request.id, request.input, request.baseRevision ?? undefined)
      // The saved routine is on screen at once, from the server's own answer.
      queryClient().setQueryData(['routine', detail.id], detail)
      await queryClient().invalidateQueries({ queryKey: ['routines'] })
      return { id: detail.id, queued: false }
    } catch (err) {
      if (!isNetworkFailure(err)) throw err // the server answered: the editor shows it
      // The send did not land — or its answer was lost. The queue owns it
      // now; the id and If-Match make the retry safe either way.
      if (!userId) throw new Error('There is no session to save under')
      await sync.enqueue({
        userId,
        kind: request.isNew ? 'create' : 'update',
        routineId: request.id,
        payload: request.input,
        baseRevision: request.isNew ? null : request.baseRevision,
      })
      return { id: request.id, queued: true }
    }
  }

  return { save }
}

/**
 * Deletes a routine that is on the server. Never queued (fork F1): the
 * caller has already made sure there is a network and nothing unsent
 * (deleteState).
 */
export async function deleteSyncedRoutine(id: string): Promise<void> {
  await deleteRoutine(id)
  queryClient().removeQueries({ queryKey: ['routine', id] })
  await queryClient().invalidateQueries({ queryKey: ['routines'] })
}

/** Takes a never-uploaded routine out of this device: the queue held its
 * only copy (deleteState: 'discards-create'). */
export async function discardQueuedRoutine(routineId: string, entryId: string): Promise<void> {
  await useSyncStore().discard(entryId)
  queryClient().removeQueries({ queryKey: ['routine', routineId] })
  await queryClient().invalidateQueries({ queryKey: ['routines'] })
}
