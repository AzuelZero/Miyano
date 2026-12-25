import { ApiError, apiJsonStatus, isNetworkFailure } from '../../services/api'
import type { OutboxEntry } from '../../lib/outbox'
import type { RoutineDetail } from '../../types'

/**
 * Sends one queued write to the server and reports what happened — without
 * touching the queue. The sync engine decides what a result means for the
 * entry (sync D3); this file only talks to the API.
 */
export type PushOutcome =
  /** The server has the write. */
  | { kind: 'confirmed' }
  /** It did not land (no network, server down): nothing is lost, try later. */
  | { kind: 'network' }
  /** The session is gone (401 after the refresh attempt): stop, touch nothing. */
  | { kind: 'session' }
  /** The server will never take this write as it is (400, 404, 413…). */
  | { kind: 'rejected'; reason: string; detail: string }
  /** The routine changed since the entry's base: policy F4 decides. */
  | { kind: 'conflict'; reason: string; server: RoutineDetail | null }

// Reasons are final UI copy (Spanish, ADR D009): they land in the queue and
// the "No sincronizado" action shows them as they are.
export const REJECTED_REASON = 'El servidor rechazó este cambio.'
export const CONFLICT_REASON = 'La rutina cambió en otro dispositivo desde que la editaste.'

/** The same conflict, said in the editor when a DIRECT save loses the race
 * (nothing is queued for the engine to resolve). */
export const CONFLICT_SAVE_MESSAGE =
  'Esta rutina cambió en otro dispositivo. Vuelve a abrirla, revisa la versión actual y repite tus cambios.'

export async function pushEntry(entry: OutboxEntry): Promise<PushOutcome> {
  try {
    return entry.kind === 'create' ? await pushCreate(entry) : await pushUpdate(entry)
  } catch (err) {
    return outcomeOf(err)
  }
}

async function pushCreate(entry: OutboxEntry): Promise<PushOutcome> {
  const created = await apiJsonStatus<RoutineDetail>('/routines', {
    method: 'POST',
    body: JSON.stringify({ id: entry.routineId, ...entry.payload }),
  })
  if (created.status === 201) return { kind: 'confirmed' }

  // 200: the id was already ours. Revision 1 is our own create whose first
  // answer got lost — re-apply the queued payload over it, conditioned.
  // Anything older was edited on another device since: a conflict, not a replay.
  if (created.body.revision !== 1) return { kind: 'conflict', reason: CONFLICT_REASON, server: created.body }
  await apiJsonStatus<RoutineDetail>(`/routines/${entry.routineId}`, {
    method: 'PUT',
    headers: { 'If-Match': '1' },
    body: JSON.stringify(entry.payload),
  })
  return { kind: 'confirmed' }
}

async function pushUpdate(entry: OutboxEntry): Promise<PushOutcome> {
  const headers: Record<string, string> = {}
  if (entry.baseRevision !== null) headers['If-Match'] = String(entry.baseRevision)
  await apiJsonStatus<RoutineDetail>(`/routines/${entry.routineId}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(entry.payload),
  })
  return { kind: 'confirmed' }
}

function outcomeOf(err: unknown): PushOutcome {
  if (isNetworkFailure(err)) return { kind: 'network' }
  if (!(err instanceof ApiError)) throw err // a bug must not look like "try later"
  if (err.status === 401) return { kind: 'session' }
  if (err.status === 409) return { kind: 'conflict', reason: CONFLICT_REASON, server: attachedRoutine(err.body) }
  return { kind: 'rejected', reason: REJECTED_REASON, detail: err.message }
}

function attachedRoutine(body: unknown): RoutineDetail | null {
  const routine = (body as { routine?: unknown } | null)?.routine
  return routine && typeof routine === 'object' ? (routine as RoutineDetail) : null
}
