import type {
  FitnessLevel,
  RoutineDetail,
  RoutineExercise,
  RoutineExerciseInput,
  RoutineInput,
  RoutineSummary,
} from '../../types'
import type { OutboxEntry, OutboxStatus } from '../../lib/outbox'
import { estimateTotalTimeS } from './logic'

/**
 * The mirror ∪ outbox union (sync D3, design decision 6). What the user
 * sees is ALWAYS the server's data with the queue's unsent work laid over
 * it: a pull never hides what is still queued, and a routine created
 * offline is on screen from the moment it is saved. The network only
 * decides when a change is shared, never whether it exists.
 */

/** null when what is shown is the server's truth. */
export type Unsynced = OutboxStatus | null

/** A list card: the server's summary, or the queued write in its place. */
export interface RoutineCardView extends RoutineSummary {
  unsynced: Unsynced
}

/** One routine as the screen shows it. */
export interface RoutineView {
  id: string
  name: string
  description?: string | null
  tags: string[]
  /** Base rows in order, with their 1-based position. */
  exercises: RoutineExercise[]
  total_time_s: number
  /** The revision an edit must be based on (it becomes If-Match). */
  revision: number
  /** The user's level when known: the server's, else the profile's. */
  level: FitnessLevel | null
  /** Server-scaled rows. null while unsent: only the server scales (D007). */
  scaled_exercises: RoutineExercise[] | null
  total_time_scaled_s: number | null
  unsynced: Unsynced
}

/**
 * A routine id chosen on the device (fork F2): UUID v7 — canonical, and
 * its leading timestamp keeps ids in creation order. Every create carries
 * one, online or not: if the server's answer to a direct save is lost, the
 * queued retry sends the SAME id and the server answers 200 instead of
 * making a second routine. getRandomValues, not randomUUID: it also exists
 * in insecure contexts, and a save must never fail over an id.
 */
export function newRoutineId(now: number = Date.now()): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let stamp = now
  for (let i = 5; i >= 0; i--) {
    bytes[i] = stamp % 256
    stamp = Math.floor(stamp / 256)
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70 // version 7
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80 // the RFC 9562 variant
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function queuedRows(entries: RoutineExerciseInput[]): RoutineExercise[] {
  return entries.map((entry, index) => ({ ...entry, position: index + 1 }))
}

function estimateOf(input: RoutineInput): number {
  // estimateTotalTimeS mirrors the server's formula (Go EstimatedSeconds):
  // absent sets count as 1, absent duration as 45 s, absent rest as 0 — so
  // the number shown while unsent is the one the server will report.
  return estimateTotalTimeS(
    input.exercises.map((entry) => ({
      exerciseId: entry.exercise_id,
      exerciseName: '',
      sets: entry.target_sets ?? 0,
      reps: entry.target_reps,
      durationS: entry.target_duration_s,
      restS: entry.rest_s ?? 0,
    })),
  )
}

function cardFromQueue(entry: OutboxEntry, server: RoutineSummary | undefined): RoutineCardView {
  return {
    id: entry.routineId,
    name: entry.payload.name,
    description: entry.payload.description ?? null,
    tags: entry.payload.tags,
    revision: server?.revision ?? entry.baseRevision ?? 0,
    exercise_count: entry.payload.exercises.length,
    total_time_s: estimateOf(entry.payload),
    unsynced: entry.status,
  }
}

/**
 * The list as the screen shows it. The server lists newest first; a queued
 * create is newer than anything there, so it opens the list (in arrival
 * order among themselves). A queued update takes its routine's place.
 */
export function mergeRoutines(
  server: RoutineSummary[],
  entries: OutboxEntry[],
  tag: string | null = null,
): RoutineCardView[] {
  const queued = entries.filter((entry) => tag === null || entry.payload.tags.includes(tag))
  const touched = new Set(entries.map((entry) => entry.routineId))
  const creates: RoutineCardView[] = []
  const updates = new Map<string, RoutineCardView>()
  for (const entry of queued) {
    const card = cardFromQueue(
      entry,
      server.find((summary) => summary.id === entry.routineId),
    )
    if (entry.kind === 'create') creates.unshift(card)
    else updates.set(entry.routineId, card)
  }
  const listed: RoutineCardView[] = []
  // A routine with unsent work never shows its server row: the queued
  // version replaces it, or — under a tag the queued content dropped —
  // leaves this view altogether.
  for (const summary of server) {
    const update = updates.get(summary.id)
    if (update) listed.push(update)
    else if (!touched.has(summary.id)) listed.push({ ...summary, unsynced: null })
  }
  // A queued update whose routine is not in this list (a tag the server
  // does not know the routine by yet) still belongs on screen.
  const listedIds = new Set(listed.map((card) => card.id))
  const unlisted = [...updates.values()].filter((card) => !listedIds.has(card.id))
  return [...creates, ...listed, ...unlisted]
}

/**
 * One routine: the server's detail, with the queued write laid over it
 * when there is one. While unsent the scaled block is unknown — only the
 * server scales — and the time shown is the estimate the server will
 * reproduce.
 */
export function routineView(
  detail: RoutineDetail | undefined,
  entry: OutboxEntry | undefined,
  level?: FitnessLevel,
): RoutineView | null {
  if (!entry) {
    return detail ? { ...detail, unsynced: null } : null
  }
  return {
    id: entry.routineId,
    name: entry.payload.name,
    description: entry.payload.description ?? null,
    tags: entry.payload.tags,
    exercises: queuedRows(entry.payload.exercises),
    total_time_s: estimateOf(entry.payload),
    // An edit builds on what the user last saw: the queued chain's base.
    revision: entry.baseRevision ?? detail?.revision ?? 0,
    level: detail?.level ?? level ?? null,
    scaled_exercises: null,
    total_time_scaled_s: null,
    unsynced: entry.status,
  }
}

/** What the delete control can do. Deletes are never queued (fork F1 —
 * tombstones arrive together with workouts): without a network there is
 * nothing to send, and a routine with unsent edits cannot leave until they
 * do — except one that never reached the server, which is simply taken out
 * of this device's queue. */
export type DeleteState = 'ready' | 'discards-create' | 'blocked-unsent' | 'blocked-offline'

export function deleteState(online: boolean, entry: Pick<OutboxEntry, 'kind'> | undefined): DeleteState {
  if (entry?.kind === 'create') return 'discards-create'
  if (entry) return 'blocked-unsent'
  return online ? 'ready' : 'blocked-offline'
}
