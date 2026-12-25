import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from './auth'
import { createSyncStore, type SyncMessage } from './sync'
import type { NewOutboxEntry, OutboxEntry, SyncStorage } from '../lib/outbox'
import type { PushOutcome } from '../features/routines/push'

// Sync engine contract (sync D3, design decisions 7 and 8): single-flight
// pull-then-push cycles, nothing pushed before the first pull, a FIFO drain
// that keeps what did not land, one tab at a time, honest banner state.

type SyncStore = ReturnType<ReturnType<typeof createSyncStore>>

const confirmed: PushOutcome = { kind: 'confirmed' }

/** JWT-shaped access token whose sub claim is the queue's owner. */
function loginAs(userId: string): void {
  const payload = btoa(JSON.stringify({ sub: userId })).replace(/\+/g, '-').replace(/\//g, '_')
  useAuthStore().$patch({ accessToken: `x.${payload}.y` })
}

function setOnline(value: boolean): void {
  Object.defineProperty(navigator, 'onLine', { get: () => value, configurable: true })
}

const entry = (routineId: string): NewOutboxEntry => ({
  userId: 'user-1',
  kind: 'update',
  routineId,
  payload: { name: routineId, exercises: [], tags: [] },
  baseRevision: 3,
})

/** In-memory SyncStorage that records what the engine did to the queue. */
function fakeStorage(seed: NewOutboxEntry[]) {
  const map = new Map<string, OutboxEntry>()
  seed.forEach((e, i) => {
    map.set(`e${i + 1}`, {
      userId: e.userId,
      kind: e.kind,
      routineId: e.routineId,
      payload: e.payload,
      baseRevision: e.kind === 'create' ? null : (e.baseRevision ?? null),
      id: `e${i + 1}`,
      status: 'pending',
      lastError: null,
      attempts: 0,
      createdAt: i + 1,
    })
  })
  const log: string[] = []
  const storage: SyncStorage = {
    enqueue: async (e) => {
      const id = `n${map.size + 1}`
      const stored: OutboxEntry = {
        id,
        userId: e.userId,
        kind: e.kind,
        routineId: e.routineId,
        payload: e.payload,
        baseRevision: e.baseRevision ?? null,
        status: 'pending',
        lastError: null,
        attempts: 0,
        createdAt: map.size + 1,
      }
      map.set(id, stored)
      return stored
    },
    pending: async (userId) =>
      [...map.values()].filter((e) => e.userId === userId).sort((a, b) => a.createdAt - b.createdAt),
    remove: async (id) => {
      log.push(`remove:${id}`)
      map.delete(id)
    },
    fail: async (id, reason) => {
      log.push(`fail:${id}`)
      const e = map.get(id)
      if (e) map.set(id, { ...e, status: 'failed', lastError: reason })
    },
    retryFailed: async (userId) => {
      let n = 0
      for (const [id, e] of map) {
        if (e.userId === userId && e.status === 'failed') {
          map.set(id, { ...e, status: 'pending' })
          n++
        }
      }
      return n
    },
    recordAttempt: async (id) => {
      log.push(`attempt:${id}`)
    },
    clearForUser: async (userId) => {
      let n = 0
      for (const [id, e] of map) {
        if (e.userId === userId) {
          map.delete(id)
          n++
        }
      }
      return n
    },
  }
  return { storage, map, log }
}

/** The engine under fakes: a controllable clock, a scripted network, a
 * lock another tab can hold, and a log of every call in order. */
function harness(
  options: { seed?: NewOutboxEntry[]; outcomes?: PushOutcome[]; revs?: Array<number | Error>; lockHeld?: boolean } = {},
) {
  const { storage, map, log } = fakeStorage(options.seed ?? [])
  const calls: string[] = []
  const push = vi.fn(async (e: OutboxEntry): Promise<PushOutcome> => {
    calls.push(`push:${e.routineId}`)
    return options.outcomes?.shift() ?? confirmed
  })
  const fetchRev = vi.fn(async (): Promise<number> => {
    calls.push('rev')
    const next = options.revs?.shift()
    if (next instanceof Error) throw next
    return next ?? 1
  })
  const refresh = vi.fn(async () => {
    calls.push('refresh')
  })
  const lock = { held: options.lockHeld ?? false }
  const withLock = async <T>(critical: () => Promise<T>): Promise<T | null> => {
    if (lock.held) return null
    lock.held = true
    try {
      return await critical()
    } finally {
      lock.held = false
    }
  }
  const sent: SyncMessage[] = []
  let incoming: ((message: SyncMessage) => void) | undefined
  let clock = 1_000_000
  const useSync = createSyncStore({
    storage,
    push,
    fetchRev,
    refresh,
    withLock,
    broadcast: (message) => {
      sent.push(message)
    },
    onBroadcast: (handler) => {
      incoming = handler
      return () => {}
    },
    now: () => clock,
  })
  setActivePinia(createPinia())
  loginAs('user-1')
  const sync: SyncStore = useSync()
  return {
    sync,
    storage,
    push,
    fetchRev,
    refresh,
    calls,
    map,
    log,
    lock,
    sent,
    receive: (message: SyncMessage) => incoming?.(message),
    tick: (ms: number) => {
      clock += ms
    },
  }
}

beforeEach(() => {
  setOnline(true)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('sync engine', () => {
  it('the first cycle pulls before it pushes anything', async () => {
    const h = harness({ seed: [entry('rt-1')] })
    await h.sync.settled()
    expect(h.calls.slice(0, 3)).toEqual(['rev', 'refresh', 'push:rt-1'])
    expect(h.log).toEqual(['remove:e1'])
  })

  it('drains in arrival order and removes only what the server confirmed', async () => {
    const h = harness({ seed: [entry('rt-1'), entry('rt-2'), entry('rt-3')] })
    await h.sync.settled()
    expect(h.push.mock.calls.map(([e]) => e.routineId)).toEqual(['rt-1', 'rt-2', 'rt-3'])
    expect(h.log).toEqual(['remove:e1', 'remove:e2', 'remove:e3'])
    expect(h.sync.pendingCount).toBe(0)
    expect(h.sync.status).toBe('synced')
    expect(h.sync.lastSyncAt).not.toBeNull()
  })

  it('a network miss stops the drain in order and keeps the rest queued', async () => {
    const h = harness({
      seed: [entry('rt-1'), entry('rt-2'), entry('rt-3')],
      outcomes: [confirmed, { kind: 'network' }, confirmed],
    })
    await h.sync.settled()
    expect(h.push).toHaveBeenCalledTimes(2) // never past the miss
    expect(h.log).toEqual(['remove:e1', 'attempt:e2'])
    expect([...h.map.keys()]).toEqual(['e2', 'e3'])
    expect(h.sync.status).toBe('unreachable')
  })

  it('a rejected write is flagged, not dropped, and the drain goes on', async () => {
    const h = harness({
      seed: [entry('rt-1'), entry('rt-2')],
      outcomes: [{ kind: 'rejected', reason: 'El servidor rechazó este cambio.', detail: 'invalid input' }, confirmed],
    })
    await h.sync.settled()
    expect(h.map.get('e1')).toMatchObject({ status: 'failed', lastError: 'El servidor rechazó este cambio.' })
    expect(h.log).toEqual(['fail:e1', 'remove:e2'])
    expect(h.sync.status).toBe('unsynced')
    expect(h.sent).toEqual([{ type: 'synced' }])
  })

  it('a lost session stops the drain without touching the queue', async () => {
    const h = harness({ seed: [entry('rt-1'), entry('rt-2')], outcomes: [{ kind: 'session' }, confirmed] })
    await h.sync.settled()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.log).toEqual([])
    expect(h.map.size).toBe(2)
    expect(h.sync.lastSyncAt).toBeNull()
  })

  it('failed entries wait for the user; syncNow re-arms and pushes them', async () => {
    const h = harness({
      seed: [entry('rt-1')],
      outcomes: [{ kind: 'rejected', reason: 'rechazado', detail: 'bad' }, confirmed],
    })
    await h.sync.settled()
    expect(h.push).toHaveBeenCalledTimes(1)

    await h.sync.syncNow()
    expect(h.push).toHaveBeenCalledTimes(2)
    expect(h.map.size).toBe(0)
    expect(h.sync.status).toBe('synced')
  })

  it('offline nothing is sent; coming back online syncs and confirms it', async () => {
    setOnline(false)
    const h = harness({ seed: [entry('rt-1')] })
    await h.sync.settled()
    expect(h.push).not.toHaveBeenCalled()
    expect(h.sync.status).toBe('offline')

    setOnline(true)
    h.sync.goOnline()
    await h.sync.settled()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.sync.status).toBe('synced')
    expect(h.sync.backOnline).toBe(true)

    h.sync.acknowledgeBackOnline()
    expect(h.sync.backOnline).toBe(false)
  })

  it('coming back online to a rejected write is never announced as a sync', async () => {
    setOnline(false)
    const h = harness({
      seed: [entry('rt-1')],
      outcomes: [{ kind: 'rejected', reason: 'rechazado', detail: 'bad' }],
    })
    await h.sync.settled()

    setOnline(true)
    h.sync.goOnline()
    await h.sync.settled()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.sync.backOnline).toBe(false) // "De vuelta — sincronizado" would be a lie
    expect(h.sync.lastSyncAt).toBeNull()
    expect(h.sync.status).toBe('unsynced')
  })

  it('no "back" toast when the network returns but the server does not answer', async () => {
    setOnline(false)
    const h = harness({ revs: [new TypeError('Failed to fetch')] })
    await h.sync.settled()
    setOnline(true)
    h.sync.goOnline()
    await h.sync.settled()
    expect(h.sync.backOnline).toBe(false)
    expect(h.sync.status).toBe('unreachable')
  })

  it('triggers during a running cycle coalesce into one follow-up', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const h = harness({ seed: [entry('rt-1')] })
    h.push.mockImplementation(async () => {
      await gate
      return confirmed
    })

    void h.sync.requestCycle('queue')
    void h.sync.requestCycle('queue')
    void h.sync.requestCycle('queue')
    release()
    await h.sync.settled()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.fetchRev).toHaveBeenCalledTimes(2) // the first cycle + exactly one follow-up
  })

  it('a tab without the lock neither pulls nor drains', async () => {
    const h = harness({ seed: [entry('rt-1')], lockHeld: true })
    await h.sync.settled()
    expect(h.fetchRev).not.toHaveBeenCalled()
    expect(h.push).not.toHaveBeenCalled()

    h.lock.held = false
    await h.sync.syncNow()
    expect(h.push).toHaveBeenCalledTimes(1)
  })

  it('a moved cursor triggers a refetch; an unchanged one does not', async () => {
    const h = harness({ revs: [1, 1, 2] })
    await h.sync.settled()
    expect(h.refresh).toHaveBeenCalledTimes(1) // the first pull of the session

    await h.sync.syncNow()
    expect(h.refresh).toHaveBeenCalledTimes(1)
    await h.sync.syncNow()
    expect(h.refresh).toHaveBeenCalledTimes(2)
  })

  it('a pushed write refetches the mirrored queries and tells the other tabs', async () => {
    const h = harness({ seed: [entry('rt-1')] })
    await h.sync.settled()
    expect(h.refresh).toHaveBeenCalledTimes(2) // the pull, then the drain's refetch
    expect(h.sent).toEqual([{ type: 'synced' }])
  })

  it('a "synced" broadcast from another tab reloads the queue and refetches', async () => {
    const h = harness({ seed: [entry('rt-1'), entry('rt-2')], lockHeld: true })
    h.sync.listen() // the shell wires the browser events — and the bus
    await vi.waitFor(() => expect(h.sync.pendingCount).toBe(2))

    h.map.clear() // the other tab drained it
    h.receive({ type: 'synced' })
    await vi.waitFor(() => expect(h.sync.pendingCount).toBe(0))
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.push).not.toHaveBeenCalled()
  })

  it('coming back to the tab is throttled to one cycle per 15 s', async () => {
    const h = harness()
    await h.sync.settled()
    expect(h.fetchRev).toHaveBeenCalledTimes(1)

    void h.sync.requestCycle('return')
    await h.sync.settled()
    expect(h.fetchRev).toHaveBeenCalledTimes(1) // too soon: skipped
    h.tick(16_000)
    await h.sync.requestCycle('return')
    expect(h.fetchRev).toHaveBeenCalledTimes(2)
  })

  it('polls the cursor every 30 s while the session is open', async () => {
    vi.useFakeTimers()
    const h = harness()
    h.sync.listen()
    await h.sync.settled()
    expect(h.fetchRev).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(30_000)
    await h.sync.settled()
    expect(h.fetchRev).toHaveBeenCalledTimes(2)
  })

  it('a session that ends stops the engine and leaves the queue untouched', async () => {
    const h = harness({ seed: [entry('rt-1')], lockHeld: true })
    await vi.waitFor(() => expect(h.sync.pendingCount).toBe(1))

    useAuthStore().logout()
    h.lock.held = false
    await h.sync.syncNow()
    expect(h.fetchRev).not.toHaveBeenCalled()
    expect(h.map.size).toBe(1)
  })

  it('a session that changes mid-drain never carries the previous owner’s writes', async () => {
    const h = harness({ seed: [entry('rt-1'), entry('rt-2')] })
    h.push.mockImplementationOnce(async () => {
      useAuthStore().logout() // someone signs out right after the first push
      return confirmed
    })
    await h.sync.settled()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect([...h.map.keys()]).toEqual(['e2'])
  })

  it('an enqueued write triggers a cycle that pushes it', async () => {
    const h = harness()
    await h.sync.settled()

    await h.sync.enqueue(entry('rt-9'))
    await h.sync.settled()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.sync.pendingCount).toBe(0)
  })

  it('the queue counts as read only once it has been read for this session', async () => {
    const h = harness({ seed: [entry('rt-1')], lockHeld: true })
    await vi.waitFor(() => expect(h.sync.queueLoaded).toBe(true))

    // The next session's read hangs until we let it go.
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const read = h.storage.pending
    vi.spyOn(h.storage, 'pending').mockImplementation(async (userId) => {
      await gate
      return read(userId)
    })

    loginAs('user-2') // another user signs in: a queue nobody has read yet
    await vi.waitFor(() => expect(h.storage.pending).toHaveBeenCalledTimes(1))
    expect(h.sync.queueLoaded).toBe(false) // nothing may conclude "not queued" yet

    release()
    await vi.waitFor(() => expect(h.sync.queueLoaded).toBe(true))
    expect(h.sync.entries).toEqual([]) // user-1's write is not user-2's
  })

  it('discarding takes a never-uploaded routine out of the queue for good', async () => {
    const h = harness({
      seed: [{ ...entry('rt-new'), kind: 'create' as const, baseRevision: null }],
      lockHeld: true,
    })
    await vi.waitFor(() => expect(h.sync.pendingCount).toBe(1))

    await h.sync.discard('e1')
    expect(h.map.size).toBe(0)
    expect(h.sync.pendingCount).toBe(0)
    expect(h.push).not.toHaveBeenCalled()
  })
})
