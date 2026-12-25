import { describe, expect, it } from 'vitest'
import { deleteState, mergeRoutines, newRoutineId, routineView } from './pending'
import type { OutboxEntry, OutboxKind } from '../../lib/outbox'
import type { RoutineDetail, RoutineExerciseInput, RoutineInput, RoutineSummary } from '../../types'

// Mirror ∪ outbox (sync D3, design decision 6): the queue's unsent work is
// always on screen, laid over the server's data, and never hidden by a pull.

const summary = (id: string, name: string, tags = ['pierna']): RoutineSummary => ({
  id,
  name,
  description: null,
  tags,
  revision: 2,
  exercise_count: 2,
  total_time_s: 450,
})

const push = (exerciseId: string, overrides: Partial<RoutineExerciseInput> = {}): RoutineExerciseInput => ({
  exercise_id: exerciseId,
  target_sets: 3,
  target_reps: 10,
  rest_s: 60,
  ...overrides,
})

const entry = (
  routineId: string,
  kind: OutboxKind,
  payload: Partial<RoutineInput> = {},
  overrides: Partial<OutboxEntry> = {},
): OutboxEntry => ({
  id: `q-${routineId}`,
  userId: 'user-1',
  kind,
  routineId,
  payload: { name: routineId, exercises: [push('0001')], tags: ['pierna'], ...payload },
  baseRevision: kind === 'create' ? null : 2,
  status: 'pending',
  lastError: null,
  attempts: 0,
  createdAt: 1,
  ...overrides,
})

const detail = (id: string): RoutineDetail => ({
  id,
  name: 'Pierna de Zoro',
  description: null,
  tags: ['pierna'],
  revision: 4,
  exercises: [{ exercise_id: '0001', position: 1 }],
  level: { id: 'intermediate', name: 'En forma', scale_factor: 1 },
  scaled_exercises: [{ exercise_id: '0001', position: 1 }],
  total_time_s: 450,
  total_time_scaled_s: 450,
})

describe('newRoutineId', () => {
  it('is a canonical UUID v7 (the form the server accepts)', () => {
    expect(newRoutineId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  it('embeds its creation time, so ids sort in creation order', () => {
    const first = newRoutineId(1_792_000_000_000)
    const second = newRoutineId(1_792_000_000_001)
    // 1 792 000 000 000 ms = 0x01a13b860000: the timestamp leads the id
    // (12 hex digits, so the last four sit in the second group).
    expect(first.slice(0, 13)).toBe('01a13b86-0000')
    expect(second.slice(0, 13)).toBe('01a13b86-0001')
    expect([first, second].sort()).toEqual([first, second])
  })

  it('does not repeat', () => {
    const ids = new Set(Array.from({ length: 2_000 }, () => newRoutineId()))
    expect(ids.size).toBe(2_000)
  })
})

describe('mergeRoutines', () => {
  it('with an empty queue is the server list, unmarked', () => {
    const server = [summary('r1', 'Pierna de Zoro'), summary('r2', 'Empuje JoJo', ['empuje'])]
    expect(mergeRoutines(server, [])).toEqual([
      { ...server[0], unsynced: null },
      { ...server[1], unsynced: null },
    ])
  })

  it('a queued create opens the list, newest first', () => {
    const merged = mergeRoutines([summary('r1', 'Pierna de Zoro')], [
      entry('c1', 'create', { name: 'Core de Levi' }, { createdAt: 1 }),
      entry('c2', 'create', { name: 'Tren de Gintoki' }, { createdAt: 2 }),
    ])
    expect(merged.map((card) => card.id)).toEqual(['c2', 'c1', 'r1'])
    expect(merged[0]).toMatchObject({ name: 'Tren de Gintoki', unsynced: 'pending' })
    expect(merged[2]!.unsynced).toBeNull()
  })

  it('a queued update takes its routine’s place, with the queued content', () => {
    const merged = mergeRoutines([summary('r1', 'Antes'), summary('r2', 'Otra')], [
      entry('r2', 'update', { name: 'Después', tags: ['core'] }),
    ])
    expect(merged.map((card) => [card.id, card.name])).toEqual([
      ['r1', 'Antes'],
      ['r2', 'Después'],
    ])
    // The revision is still the server's: an edit builds on it (If-Match).
    expect(merged[1]).toMatchObject({ revision: 2, tags: ['core'], unsynced: 'pending' })
  })

  it('a create whose answer was lost is not shown twice', () => {
    const merged = mergeRoutines([summary('c1', 'Ya en el servidor')], [entry('c1', 'create')])
    expect(merged).toHaveLength(1)
    expect(merged[0]!.unsynced).toBe('pending')
  })

  it('rejected work stays on screen, flagged', () => {
    const merged = mergeRoutines([], [entry('r1', 'update', {}, { status: 'failed' })])
    expect(merged[0]!.unsynced).toBe('failed')
  })

  it('the tag filter follows the queued content', () => {
    const server = [summary('r1', 'Pierna de Zoro', ['pierna'])]
    // The queued edit dropped the tag: the routine leaves that view…
    expect(mergeRoutines(server, [entry('r1', 'update', { tags: ['core'] })], 'pierna')).toEqual([])
    // …and appears under the tag the server does not know it by yet.
    expect(mergeRoutines([], [entry('r1', 'update', { tags: ['core'] })], 'core').map((c) => c.id)).toEqual(['r1'])
    expect(mergeRoutines([], [entry('c1', 'create', { tags: ['casa'] })], 'casa').map((c) => c.id)).toEqual(['c1'])
  })

  it('shows the time the server will report (same formula)', () => {
    const payload: RoutineInput = {
      name: 'Core de Levi',
      exercises: [push('0001'), push('0002', { target_sets: 0, target_duration_s: 45, rest_s: 0 })],
      tags: [],
    }
    // 3 × 45 + 2 × 60 = 255, plus one set of 45 with no rest.
    expect(mergeRoutines([], [entry('c1', 'create', payload)])[0]).toMatchObject({
      exercise_count: 2,
      total_time_s: 300,
    })
  })
})

describe('routineView', () => {
  it('without queued work is the server detail', () => {
    expect(routineView(detail('r1'), undefined)).toMatchObject({
      revision: 4,
      unsynced: null,
      scaled_exercises: [{ exercise_id: '0001', position: 1 }],
    })
    expect(routineView(undefined, undefined)).toBeNull()
  })

  it('a queued create is built from the payload; scaling waits for the server', () => {
    const level = { id: 'beginner', name: 'Baja forma', scale_factor: 0.7 }
    const view = routineView(undefined, entry('c1', 'create', { exercises: [push('0009'), push('0007')] }), level)
    expect(view).toMatchObject({
      revision: 0,
      unsynced: 'pending',
      level,
      scaled_exercises: null,
      total_time_scaled_s: null,
    })
    expect(view?.exercises.map((row) => [row.position, row.exercise_id])).toEqual([
      [1, '0009'],
      [2, '0007'],
    ])
  })

  it('a queued update builds on the queued chain’s base, not on a newer server row', () => {
    const stale = { ...detail('r1'), revision: 9 }
    expect(routineView(stale, entry('r1', 'update', {}, { baseRevision: 4 }))).toMatchObject({
      revision: 4,
      level: stale.level,
      unsynced: 'pending',
    })
  })
})

describe('deleteState', () => {
  it('a routine on the server, with nothing unsent, deletes when online', () => {
    expect(deleteState(true, undefined)).toBe('ready')
  })

  it('offline there is nothing to send: deletes are never queued (fork F1)', () => {
    expect(deleteState(false, undefined)).toBe('blocked-offline')
    expect(deleteState(false, entry('r1', 'update'))).toBe('blocked-unsent')
    expect(deleteState(true, entry('r1', 'update'))).toBe('blocked-unsent')
  })

  it('a routine that never reached the server is simply discarded', () => {
    expect(deleteState(false, entry('c1', 'create'))).toBe('discards-create')
    expect(deleteState(true, entry('c1', 'create'))).toBe('discards-create')
  })
})
