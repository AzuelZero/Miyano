import { apiJson } from '../../services/api'
import type { RoutineDetail, RoutineInput, RoutineSummary } from '../../types'

export async function listRoutines(tag = ''): Promise<RoutineSummary[]> {
  const suffix = tag ? `?tag=${encodeURIComponent(tag)}` : ''
  return apiJson<RoutineSummary[]>(`/routines${suffix}`)
}

export async function getRoutine(id: string): Promise<RoutineDetail> {
  return apiJson<RoutineDetail>(`/routines/${id}`)
}

/**
 * Creates the routine under a device-chosen id (fork F2). Every create
 * carries one, online or not: if the server's answer is lost, the queued
 * retry sends the SAME id and the server answers 200 instead of adding a
 * second routine.
 */
export async function createRoutine(input: RoutineInput, id: string): Promise<RoutineDetail> {
  return apiJson<RoutineDetail>('/routines', {
    method: 'POST',
    body: JSON.stringify({ id, ...input }),
  })
}

/** A conditioned write: with `ifMatch` the server answers 409 instead of
 * overwriting a routine that changed since this edit began (sync D1). */
export async function updateRoutine(id: string, input: RoutineInput, ifMatch?: number): Promise<RoutineDetail> {
  return apiJson<RoutineDetail>(`/routines/${id}`, {
    method: 'PUT',
    headers: ifMatch === undefined ? {} : { 'If-Match': String(ifMatch) },
    body: JSON.stringify(input),
  })
}

export async function deleteRoutine(id: string): Promise<void> {
  return apiJson<void>(`/routines/${id}`, { method: 'DELETE' })
}
