import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDB, STORE_OUTBOX } from './db'
import { createOutbox, type NewOutboxEntry } from './outbox'
import type { RoutineInput } from '../types'

// Outbox contract (sync D3, design decision 6): a queued write is durable
// from the moment it is saved, belongs to one owner, is unique per routine
// and leaves the queue in arrival order.

const input = (name: string): RoutineInput => ({ name, exercises: [{ exercise_id: '0001' }], tags: [] })
const create = (userId: string, routineId: string, name: string): NewOutboxEntry => ({
  userId, kind: 'create', routineId, payload: input(name),
})
const update = (userId: string, routineId: string, name: string, baseRevision = 3): NewOutboxEntry => ({
  userId, kind: 'update', routineId, payload: input(name), baseRevision,
})

const box = createOutbox(getDB)

let clock: number

beforeEach(async () => {
  // A strictly increasing clock: arrival order is deterministic even when
  // two saves land within the same millisecond.
  clock = 1_000
  vi.spyOn(Date, 'now').mockImplementation(() => clock++)
  await (await getDB()).clear(STORE_OUTBOX)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('outbox', () => {
  it('enqueue is durable: the write sits in the database, not in memory', async () => {
    const stored = await box.enqueue(update('user-1', 'rt-1', 'Pierna'))

    const raw = await (await getDB()).getAll(STORE_OUTBOX)
    expect(raw).toHaveLength(1)
    expect(stored).toMatchObject({
      userId: 'user-1', kind: 'update', routineId: 'rt-1', baseRevision: 3, status: 'pending', attempts: 0,
    })
    expect(stored.payload.name).toBe('Pierna')
  })

  it('a create carries no base revision', async () => {
    const stored = await box.enqueue(create('user-1', 'rt-9', 'Nueva'))
    expect(stored.kind).toBe('create')
    expect(stored.baseRevision).toBeNull()
  })

  it('pending lists only the owner’s entries, in arrival order', async () => {
    await box.enqueue(update('user-1', 'rt-1', 'Uno'))
    await box.enqueue(update('user-2', 'rt-9', 'Ajena'))
    await box.enqueue(update('user-1', 'rt-2', 'Dos'))
    await box.enqueue(update('user-1', 'rt-3', 'Tres'))

    expect((await box.pending('user-1')).map((e) => e.routineId)).toEqual(['rt-1', 'rt-2', 'rt-3'])
    expect((await box.pending('user-2')).map((e) => e.routineId)).toEqual(['rt-9'])
    expect(await box.pending('user-3')).toEqual([])
  })

  it('one entry per routine: a newer edit replaces the queued one and keeps its place', async () => {
    const first = await box.enqueue(update('user-1', 'rt-1', 'V1'))
    await box.enqueue(create('user-1', 'rt-2', 'Nueva'))
    await box.enqueue(update('user-1', 'rt-1', 'V2', 4))

    const queue = await box.pending('user-1')
    expect(queue.map((e) => e.routineId)).toEqual(['rt-1', 'rt-2'])
    expect(queue[0]!.id).toBe(first.id) // same slot — not re-queued at the back
    expect(queue[0]!.payload.name).toBe('V2')
    expect(queue[0]!.baseRevision).toBe(4)
  })

  it('editing a queued creation updates that creation instead of queueing an update', async () => {
    await box.enqueue(create('user-1', 'rt-7', 'Nueva'))
    await box.enqueue(update('user-1', 'rt-7', 'Editada', 5))

    const queue = await box.pending('user-1')
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({ kind: 'create', baseRevision: null })
    expect(queue[0]!.payload.name).toBe('Editada')
  })

  it('concurrent enqueues for the same routine still leave one entry', async () => {
    await Promise.all([box.enqueue(update('user-1', 'rt-1', 'A')), box.enqueue(update('user-1', 'rt-1', 'B'))])
    expect(await box.pending('user-1')).toHaveLength(1)
  })

  it('a replaced entry is re-armed: failed → pending, attempts reset', async () => {
    const entry = await box.enqueue(update('user-1', 'rt-1', 'V1'))
    await box.recordAttempt(entry.id)
    await box.recordAttempt(entry.id)
    await box.fail(entry.id, 'routine not found')

    const again = await box.enqueue(update('user-1', 'rt-1', 'V2'))
    expect(again).toMatchObject({ id: entry.id, status: 'pending', lastError: null, attempts: 0 })
  })

  it('a failed entry stays queued until retried', async () => {
    const entry = await box.enqueue(update('user-1', 'rt-1', 'V1'))
    await box.fail(entry.id, 'conflict')

    expect(await box.pending('user-1')).toMatchObject([{ status: 'failed', lastError: 'conflict' }])
    expect(await box.retryFailed('user-1')).toBe(1)
    expect(await box.pending('user-1')).toMatchObject([{ status: 'pending' }])
    expect(await box.retryFailed('user-1')).toBe(0)
  })

  it('remove takes out exactly that entry', async () => {
    const a = await box.enqueue(update('user-1', 'rt-1', 'A'))
    const b = await box.enqueue(update('user-1', 'rt-2', 'B'))
    const c = await box.enqueue(update('user-1', 'rt-3', 'C'))

    await box.remove(b.id)
    expect((await box.pending('user-1')).map((e) => e.id)).toEqual([a.id, c.id])
  })

  it('recordAttempt counts without dropping the entry', async () => {
    const entry = await box.enqueue(create('user-1', 'rt-1', 'Nueva'))
    await box.recordAttempt(entry.id)
    await box.recordAttempt(entry.id)
    expect(await box.pending('user-1')).toMatchObject([{ id: entry.id, attempts: 2, status: 'pending' }])
  })

  it('clearForUser empties only that owner’s queue and says how many', async () => {
    await box.enqueue(update('user-1', 'rt-1', 'A'))
    await box.enqueue(create('user-1', 'rt-2', 'B'))
    await box.enqueue(update('user-2', 'rt-9', 'Ajena'))

    expect(await box.clearForUser('user-1')).toBe(2)
    expect(await box.pending('user-1')).toEqual([])
    expect((await box.pending('user-2')).map((e) => e.routineId)).toEqual(['rt-9'])
  })
})
