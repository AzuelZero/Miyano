import { computed, getCurrentInstance, onBeforeUnmount, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { ApiError, apiJson, isNetworkFailure } from '../services/api'
import { queryClient } from '../services/query_client'
import { outbox, type NewOutboxEntry, type OutboxEntry, type SyncStorage } from '../lib/outbox'
import { pushEntry, type PushOutcome } from '../features/routines/push'
import { useAuthStore } from './auth'

/**
 * The sync engine (sync D3, design decisions 7 and 8).
 *
 * A cycle is pull-then-push, and cycles never overlap: a trigger that
 * arrives mid-cycle only asks for one more. Nothing is pushed before the
 * first pull of the session has landed, so a write never leaves on top of
 * a stale view of the server. Only the tab holding the origin lock runs a
 * cycle; the others are told when it is done. The queue itself lives in
 * the outbox — this store reads it and reports the state the banner shows.
 */

/** Cheap `/me/rev` poll while a session is open. */
const POLL_MS = 30_000
/** Returning to the tab or to the network asks at most this often. */
const RETURN_THROTTLE_MS = 15_000

/** Origin-wide lock and channel: one tab at a time runs a cycle. */
export const SYNC_LOCK = 'miyano-sync'
export const SYNC_CHANNEL = 'miyano-sync'

export type SyncPhase = 'idle' | 'pulling' | 'pushing'

/** What the banner shows. A rejected session is decided together with the
 * auth store (sync D3.6), not here. */
export type SyncStatus = 'synced' | 'offline' | 'unreachable' | 'unsynced'

export interface SyncMessage {
  type: 'synced'
}

/** Everything the engine needs from the outside. Injected, so tests run it
 * against fakes and Capacitor swaps the storage later. */
export interface SyncDeps {
  storage: SyncStorage
  push: (entry: OutboxEntry) => Promise<PushOutcome>
  /** Reads the profile's change counter (`GET /me/rev`). */
  fetchRev: () => Promise<number>
  /** Refetches the mirrored queries — the "pull". */
  refresh: () => Promise<void>
  /** Runs a cycle under the origin lock; resolves null when another tab holds it. */
  withLock: <T>(critical: () => Promise<T>) => Promise<T | null>
  broadcast: (message: SyncMessage) => void
  onBroadcast: (handler: (message: SyncMessage) => void) => () => void
  now: () => number
}

type Trigger = 'return' | 'poll' | 'queue' | 'manual'

interface DrainResult {
  pushed: number
  /** At least one entry was rejected for good. */
  flagged: boolean
  /** The drain stopped early: a network miss, or the session ended. */
  stopped: boolean
}

export function createSyncStore(deps: SyncDeps) {
  return defineStore('sync', () => {
    const auth = useAuthStore()

    // --- what the banner reads ---
    const online = ref(navigator.onLine)
    const phase = ref<SyncPhase>('idle')
    const entries = ref<OutboxEntry[]>([])
    /** false until the queue has been read once for this session: a view
     * must not conclude "nothing queued" — and show "this routine does not
     * exist" — before the queue has had its say. */
    const queueLoaded = ref(false)
    const lastSyncAt = ref<number | null>(null)
    const unreachable = ref(false)
    /** One-shot "De vuelta — sincronizado": true only after a cycle actually landed. */
    const backOnline = ref(false)

    const pendingCount = computed(() => entries.value.filter((e) => e.status === 'pending').length)
    const failedCount = computed(() => entries.value.filter((e) => e.status === 'failed').length)
    // The most severe truth wins: work the server rejected, then connectivity.
    const status = computed<SyncStatus>(() => {
      if (failedCount.value > 0) return 'unsynced'
      if (!online.value) return 'offline'
      if (unreachable.value) return 'unreachable'
      return 'synced'
    })

    // --- engine internals (nothing renders these) ---
    let inflight: Promise<void> | null = null
    let rerun = false
    let pulled = false
    let lastRev: number | null = null
    let lastCycleAt = 0
    let oweToast = !navigator.onLine

    async function reload(): Promise<void> {
      const userId = auth.userId
      const queued = userId ? await deps.storage.pending(userId) : []
      // A reload that raced a session change must not mark the new
      // session's queue as read — the reload that change started will.
      if (auth.userId !== userId) return
      entries.value = queued
      queueLoaded.value = true
    }

    async function pull(): Promise<void> {
      const rev = await deps.fetchRev()
      const changed = lastRev !== null && lastRev !== rev
      lastRev = rev
      // The first pull of a session always refetches: the mirrors may be
      // stale from before the network left. Afterwards only a moved cursor does.
      if (!pulled || changed) await deps.refresh()
      pulled = true
    }

    async function drain(): Promise<DrainResult> {
      const userId = auth.userId
      const result: DrainResult = { pushed: 0, flagged: false, stopped: false }
      if (!userId) return result
      for (const entry of await deps.storage.pending(userId)) {
        // The session changed under us: the entries are the previous
        // owner's and this token must never carry them.
        if (auth.userId !== userId) {
          result.stopped = true
          break
        }
        if (entry.status !== 'pending') continue // rejected work waits for the user
        const outcome = await deps.push(entry)
        if (outcome.kind === 'confirmed') {
          await deps.storage.remove(entry.id)
          result.pushed++
        } else if (outcome.kind === 'network') {
          // The queue is FIFO: stop at the first miss and keep everything
          // from there on, in order.
          await deps.storage.recordAttempt(entry.id)
          unreachable.value = true
          result.stopped = true
          break
        } else if (outcome.kind === 'session') {
          result.stopped = true // the queue is not ours to touch until the user is back
          break
        } else {
          await deps.storage.fail(entry.id, outcome.reason)
          result.flagged = true
        }
      }
      return result
    }

    /** One cycle. Only ever started through requestCycle, which has already
     * checked the network, the session and that no other cycle is running. */
    async function run(): Promise<void> {
      try {
        await deps.withLock(async () => {
          try {
            phase.value = 'pulling'
            await pull()
            phase.value = 'pushing'
            const result = await drain()
            await reload()
            if (result.pushed > 0 || result.flagged) {
              // The mirrors take the server's truth; what is still queued
              // stays visible through the mirror ∪ outbox union.
              await deps.refresh()
              deps.broadcast({ type: 'synced' })
            }
            if (!result.stopped) unreachable.value = false
            // In sync with the server only when everything it was given
            // landed. A cycle that flagged rejected work is not a sync, and
            // must never be announced or stamped as one.
            if (!result.stopped && !result.flagged) {
              lastSyncAt.value = deps.now()
              if (oweToast) {
                oweToast = false
                backOnline.value = true
              }
            }
          } catch (err) {
            if (err instanceof ApiError && err.status === 401) return // the session ended mid-cycle; the auth store owns what follows
            if (!isNetworkFailure(err)) throw err
            unreachable.value = true
          } finally {
            phase.value = 'idle'
          }
        })
      } finally {
        inflight = null
        if (rerun) {
          rerun = false
          void requestCycle('manual')
        }
      }
    }

    /** Asks for a cycle. Never runs two: a trigger that arrives mid-cycle
     * only asks for one more. */
    function requestCycle(trigger: Trigger): Promise<void> {
      if (trigger === 'return' && deps.now() - lastCycleAt < RETURN_THROTTLE_MS) {
        return inflight ?? Promise.resolve()
      }
      if (inflight) {
        rerun = true
        return inflight
      }
      // The early-outs live HERE, not inside run(): a cycle that returned
      // synchronously would clear `inflight` before this line ever set it,
      // and a resolved promise would then masquerade as a running cycle.
      if (!online.value || !auth.isAuthenticated) return Promise.resolve()
      lastCycleAt = deps.now()
      inflight = run()
      return inflight
    }

    /** Resolves once no cycle is running — for callers that want to await a sync. */
    async function settled(): Promise<void> {
      while (inflight) await inflight
    }

    /** The banner's tap: re-arm what the server rejected and sync now. */
    async function syncNow(): Promise<void> {
      if (auth.userId) await deps.storage.retryFailed(auth.userId)
      await reload()
      await requestCycle('manual')
    }

    async function enqueue(entry: NewOutboxEntry): Promise<OutboxEntry> {
      const stored = await deps.storage.enqueue(entry)
      await reload()
      if (stored.status === 'pending') void requestCycle('queue')
      return stored
    }

    /** Takes one queued write out — the user discards a routine that never
     * reached the server (fork F1: deletes are never queued). */
    async function discard(id: string): Promise<void> {
      await deps.storage.remove(id)
      await reload()
    }

    // --- browser events ---
    function goOffline(): void {
      online.value = false
      oweToast = true
    }

    function goOnline(): void {
      online.value = true
      // "De vuelta — sincronizado" is owed only once a cycle lands: it
      // must never announce a sync that did not happen.
      void requestCycle('return')
    }

    function acknowledgeBackOnline(): void {
      backOnline.value = false
    }

    function onFocus(): void {
      requestCycle('return')
    }

    function onVisible(): void {
      if (document.visibilityState === 'visible') requestCycle('return')
    }

    let listening = false
    let stopBus: () => void = () => {}
    let pollTimer: ReturnType<typeof setInterval> | undefined

    function stop(): void {
      window.removeEventListener('offline', goOffline)
      window.removeEventListener('online', goOnline)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
      clearInterval(pollTimer)
      stopBus()
      listening = false
    }

    /** Wire browser events once per app instance. */
    function listen(): void {
      if (listening) return
      listening = true
      window.addEventListener('offline', goOffline)
      window.addEventListener('online', goOnline)
      window.addEventListener('focus', onFocus)
      document.addEventListener('visibilitychange', onVisible)
      pollTimer = setInterval(() => void requestCycle('poll'), POLL_MS)
      // Another tab held the lock and ran the cycle this tab skipped: catch
      // up instead of draining the same queue twice.
      stopBus = deps.onBroadcast((message) => {
        if (message.type !== 'synced') return
        void reload()
        void deps.refresh()
      })
      if (getCurrentInstance()) onBeforeUnmount(stop)
    }

    // A session starting (login, another user) begins from a clean cursor:
    // its first cycle pulls before anything is pushed, for this owner.
    watch(
      () => auth.userId,
      () => {
        lastRev = null
        pulled = false
        queueLoaded.value = false
        void reload()
        void requestCycle('queue')
      },
      { immediate: true },
    )

    return {
      online,
      backOnline,
      phase,
      entries,
      queueLoaded,
      lastSyncAt,
      unreachable,
      pendingCount,
      failedCount,
      status,
      listen,
      requestCycle,
      settled,
      syncNow,
      enqueue,
      discard,
      reload,
      goOffline,
      goOnline,
      acknowledgeBackOnline,
    }
  })
}

/** The mirrored queries a pull refetches. The catalog is not among them:
 * it is static per build (fork F6). */
async function refreshMirroredQueries(): Promise<void> {
  const client = queryClient()
  await Promise.all([
    client.invalidateQueries({ queryKey: ['routines'] }),
    client.invalidateQueries({ queryKey: ['routine'] }),
    client.invalidateQueries({ queryKey: ['fitness-level'] }),
  ])
}

async function withSyncLock<T>(critical: () => Promise<T>): Promise<T | null> {
  const locks = navigator.locks
  if (!locks) return critical() // no Web Locks API: this tab behaves as the only one
  return locks.request(SYNC_LOCK, { ifAvailable: true }, (lock) => (lock ? critical() : null))
}

/** The engine as the app runs it: IndexedDB outbox, real API, Web Locks and
 * a BroadcastChannel that opens lazily — never as an import side effect. */
function realSyncDeps(): SyncDeps {
  let channel: BroadcastChannel | null | undefined
  const bus = (): BroadcastChannel | null =>
    (channel ??= typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(SYNC_CHANNEL))
  return {
    storage: outbox,
    push: pushEntry,
    fetchRev: async () => (await apiJson<{ rev: number }>('/me/rev')).rev,
    refresh: refreshMirroredQueries,
    withLock: withSyncLock,
    broadcast: (message) => bus()?.postMessage(message),
    onBroadcast: (handler) => {
      const own = bus()
      if (!own) return () => {}
      const listener = (event: MessageEvent<SyncMessage>) => handler(event.data)
      own.addEventListener('message', listener)
      return () => own.removeEventListener('message', listener)
    },
    now: () => Date.now(),
  }
}

export const useSyncStore = createSyncStore(realSyncDeps())
