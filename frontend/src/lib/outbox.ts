import type { IDBPDatabase } from 'idb'
import { getDB, STORE_OUTBOX } from './db'
import type { RoutineInput } from '../types'

/**
 * The outbox (sync D3, design decision 6): every write the user makes is
 * queued durably in IndexedDB the moment it is saved, and the sync engine
 * drains it. The queue is the device's truth about unsent work — the network
 * never decides whether a write exists.
 */

/** What one queued write does to one routine. Deletes never queue: they
 * need the network (fork F1 — tombstones arrive together with workouts). */
export type OutboxKind = 'create' | 'update'

/** `failed`: the server rejected the write for good. It stays queued and
 * visible until the user retries or discards it — it is never dropped. */
export type OutboxStatus = 'pending' | 'failed'

export interface OutboxEntry {
  /** Queue id: time-prefixed, so key order is arrival order. */
  id: string
  userId: string
  kind: OutboxKind
  routineId: string
  payload: RoutineInput
  /** Revision the edit was based on (it becomes If-Match); null for a create. */
  baseRevision: number | null
  status: OutboxStatus
  /** Why the server rejected it — the "No sincronizado" action shows it. */
  lastError: string | null
  attempts: number
  createdAt: number
}

export interface NewOutboxEntry {
  userId: string
  kind: OutboxKind
  routineId: string
  payload: RoutineInput
  baseRevision?: number | null
}

/**
 * The queue as the sync engine sees it. Narrow and serializable on purpose:
 * Capacitor (Preferences/Filesystem) implements the same contract later
 * without the engine noticing.
 */
export interface SyncStorage {
  /**
   * Queues one write durably — it resolves only once the record is
   * committed. One entry per routine and owner: a newer write on a queued
   * routine replaces the queued payload in its slot, because two queued
   * edits of one routine would only conflict with themselves.
   */
  enqueue(entry: NewOutboxEntry): Promise<OutboxEntry>
  /** The owner's queue in arrival order. Includes failed entries: rejected work is still unsent work. */
  pending(userId: string): Promise<OutboxEntry[]>
  /** Takes one entry out — the server confirmed it, or the user discarded it. */
  remove(id: string): Promise<void>
  /** The server rejected the write for good: keep it, flag it. */
  fail(id: string, reason: string): Promise<void>
  /** Arms the owner's failed entries again (the banner's retry). Returns how many. */
  retryFailed(userId: string): Promise<number>
  /** Counts one send attempt that did not land — nothing is dropped; the poll retries later. */
  recordAttempt(id: string): Promise<void>
  /** Empties one owner's queue — the warned hygiene of a user switch (fork F5). Returns how many. */
  clearForUser(userId: string): Promise<number>
}

function queueId(now: number): string {
  // base-36 milliseconds: a fixed-width prefix for decades, so ids sort by
  // arrival. getRandomValues (not randomUUID): it also exists in insecure
  // contexts, and a save must never fail over an id.
  const rand = new Uint8Array(8)
  crypto.getRandomValues(rand)
  const suffix = Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${now.toString(36)}-${suffix}`
}

function byArrival(a: OutboxEntry, b: OutboxEntry): number {
  return a.createdAt - b.createdAt || a.id.localeCompare(b.id)
}

export function createOutbox(open: () => Promise<IDBPDatabase>): SyncStorage {
  return {
    async enqueue(entry) {
      const db = await open()
      // Lookup and put share ONE transaction, so two tabs saving the same
      // routine at once cannot end up with two entries for it.
      const tx = db.transaction(STORE_OUTBOX, 'readwrite')
      const store = tx.objectStore(STORE_OUTBOX)
      const queued = ((await store.getAll()) as OutboxEntry[]).find(
        (e) => e.userId === entry.userId && e.routineId === entry.routineId,
      )
      const now = Date.now()
      let stored: OutboxEntry
      if (queued) {
        // Same slot in the queue, newer content. A queued create stays a
        // create: the routine is not on the server yet, so there is nothing
        // to update — the later edit simply becomes what gets created.
        const kind: OutboxKind = queued.kind === 'create' ? 'create' : entry.kind
        stored = {
          ...queued,
          kind,
          payload: entry.payload,
          baseRevision: kind === 'create' ? null : (entry.baseRevision ?? null),
          status: 'pending',
          lastError: null,
          attempts: 0,
        }
      } else {
        stored = {
          id: queueId(now),
          userId: entry.userId,
          kind: entry.kind,
          routineId: entry.routineId,
          payload: entry.payload,
          baseRevision: entry.kind === 'create' ? null : (entry.baseRevision ?? null),
          status: 'pending',
          lastError: null,
          attempts: 0,
          createdAt: now,
        }
      }
      await store.put(stored)
      await tx.done // committed — only now is the save "done"
      return stored
    },

    async pending(userId) {
      const db = await open()
      const all = (await db.getAll(STORE_OUTBOX)) as OutboxEntry[]
      return all.filter((e) => e.userId === userId).sort(byArrival)
    },

    async remove(id) {
      const db = await open()
      await db.delete(STORE_OUTBOX, id)
    },

    async fail(id, reason) {
      const db = await open()
      const tx = db.transaction(STORE_OUTBOX, 'readwrite')
      const store = tx.objectStore(STORE_OUTBOX)
      const entry = (await store.get(id)) as OutboxEntry | undefined
      if (entry) await store.put({ ...entry, status: 'failed', lastError: reason })
      await tx.done
    },

    async retryFailed(userId) {
      const db = await open()
      const tx = db.transaction(STORE_OUTBOX, 'readwrite')
      const store = tx.objectStore(STORE_OUTBOX)
      const failed = ((await store.getAll()) as OutboxEntry[]).filter(
        (e) => e.userId === userId && e.status === 'failed',
      )
      await Promise.all(failed.map((e) => store.put({ ...e, status: 'pending' })))
      await tx.done
      return failed.length
    },

    async recordAttempt(id) {
      const db = await open()
      const tx = db.transaction(STORE_OUTBOX, 'readwrite')
      const store = tx.objectStore(STORE_OUTBOX)
      const entry = (await store.get(id)) as OutboxEntry | undefined
      if (entry) await store.put({ ...entry, attempts: entry.attempts + 1 })
      await tx.done
    },

    async clearForUser(userId) {
      const db = await open()
      const tx = db.transaction(STORE_OUTBOX, 'readwrite')
      const store = tx.objectStore(STORE_OUTBOX)
      const mine = ((await store.getAll()) as OutboxEntry[]).filter((e) => e.userId === userId)
      await Promise.all(mine.map((e) => store.delete(e.id)))
      await tx.done
      return mine.length
    },
  }
}

/** The app's outbox: the IndexedDB one. */
export const outbox: SyncStorage = createOutbox(() => getDB())
