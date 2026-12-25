import 'fake-indexeddb/auto'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent } from 'vue'
import { mount } from '@vue/test-utils'
import { VueQueryPlugin } from '@tanstack/vue-query'
import { clearRoutineMirrors, readRoutine, writeRoutine } from '../../lib/db'
import { outbox } from '../../lib/outbox'
import { useAuthStore } from '../../stores/auth'
import { useSyncStore } from '../../stores/sync'
import { bindQueryClient, createAppQueryClient } from '../../services/query_client'
import { routinesListQueryFn, routineDetailQueryFn, useRoutineView, useSaveRoutine } from './composables'
import type { RoutineDetail, RoutineSummary } from '../../types'

// Offline-mirror contract (sync D2, fork F3): fresh fetches mirror to
// IndexedDB; network failures answer from the mirror.

const summary = (id: string, name: string, tags: string[]): RoutineSummary => ({
  id,
  name,
  description: null,
  tags,
  revision: 1,
  exercise_count: 2,
  total_time_s: 450,
})

const detail = (id: string): RoutineDetail => ({
  id,
  name: 'Offline Pierna',
  description: null,
  tags: ['pierna'],
  revision: 3,
  exercises: [{ exercise_id: '0001', position: 1 }],
  level: { id: 'beginner', name: 'Baja forma', scale_factor: 0.7 },
  scaled_exercises: [{ exercise_id: '0001', position: 1 }],
  total_time_s: 450,
  total_time_scaled_s: 315,
})

/** JWT-shaped access token whose sub claim is the mirror's owner. */
function loginAs(userId: string): void {
  const payload = btoa(JSON.stringify({ sub: userId })).replace(/\+/g, '-').replace(/\//g, '_')
  const auth = useAuthStore()
  auth.$patch({ accessToken: `x.${payload}.y` })
}

/** Stub fetch: routes through the given handler or fails like an offline tab.
 * The api client uses relative URLs (`/api/v1/...`) — match that shape. */
function stubFetch(handler?: (path: string) => unknown): void {
  vi.stubGlobal('fetch', vi.fn(async (_url: string | URL) => {
    if (!handler) throw new TypeError('Failed to fetch')
    const raw = String(_url)
    const path = raw.includes('/api/v1') ? raw.slice(raw.indexOf('/api/v1') + '/api/v1'.length) : raw
    const body = handler(path)
    return new Response(JSON.stringify(body), { status: 200 })
  }))
}

beforeEach(async () => {
  setActivePinia(createPinia())
  localStorage.clear()
  await clearRoutineMirrors()
  await outbox.clearForUser('user-1')
  setOnline(true)
  bindQueryClient(createAppQueryClient())
  loginAs('user-1')
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('routinesListQueryFn', () => {
  it('online: fetches fresh and mirrors the unfiltered list', async () => {
    stubFetch((path) => (path === '/routines' ? [summary('r1', 'Pierna', ['pierna'])] : []))
    const fresh = await routinesListQueryFn('')
    expect(fresh).toHaveLength(1)
    const mirror = await readRoutine('list')
    expect(mirror?.userId).toBe('user-1')
    expect((mirror?.data as RoutineSummary[])[0]!.id).toBe('r1')
  })

  it('offline: answers from the mirror, filtering by tag client-side', async () => {
    await writeRoutine('list', 'user-1', [
      summary('r1', 'Pierna', ['pierna']),
      summary('r2', 'Brazo', ['brazo']),
    ])
    stubFetch() // everything fails: offline

    expect(await routinesListQueryFn('')).toHaveLength(2)
    const filtered = await routinesListQueryFn('pierna')
    expect(filtered.map((r) => r.id)).toEqual(['r1'])
  })

  it('offline without mirror: throws (honest error, no fake empty)', async () => {
    stubFetch()
    await expect(routinesListQueryFn('')).rejects.toThrow()
  })

  it('another user’s mirror is not served (owner guard, fork F5 baseline)', async () => {
    await writeRoutine('list', 'user-2', [summary('r9', 'Ajena', ['pierna'])])
    stubFetch()
    await expect(routinesListQueryFn('')).rejects.toThrow()
  })
})

describe('routineDetailQueryFn', () => {
  it('offline: answers the mirrored detail of a routine seen before', async () => {
    await writeRoutine('detail:user-1:rt-1', 'user-1', detail('rt-1'))
    stubFetch()
    const got = await routineDetailQueryFn('rt-1')
    expect(got.id).toBe('rt-1')
    expect(got.level.scale_factor).toBe(0.7)
    expect(got.revision).toBe(3)
  })

  it('offline unseen detail: throws honestly', async () => {
    stubFetch()
    await expect(routineDetailQueryFn('ghost')).rejects.toThrow()
  })
})

// Saving the offline-first way (sync D3): a save never depends on the
// network to exist. These run the real sync store over the real outbox.

function setOnline(value: boolean): void {
  Object.defineProperty(navigator, 'onLine', { get: () => value, configurable: true })
}

interface Sent {
  method: string
  path: string
  ifMatch: string | null
  body: { id?: string; name?: string }
}

/** Stub fetch with a responder by method and path; 'network' fails like a dead connection. */
function stubApi(responder: (call: Sent) => { status: number; body: unknown } | 'network'): Sent[] {
  const sent: Sent[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const raw = String(url)
      const call: Sent = {
        method: init?.method ?? 'GET',
        path: raw.slice(raw.indexOf('/api/v1') + '/api/v1'.length),
        ifMatch: new Headers(init?.headers).get('If-Match'),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : {},
      }
      sent.push(call)
      const answer = responder(call)
      if (answer === 'network') throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify(answer.body), { status: answer.status })
    }),
  )
  return sent
}

const input = (name: string) => ({ name, exercises: [{ exercise_id: '0001', target_sets: 3 }], tags: [] })
const create = (id: string) => ({ id, input: input('Tren de Gintoki'), baseRevision: null, isNew: true })
const edit = (id: string, baseRevision: number) => ({ id, input: input('Tren de Gintoki'), baseRevision, isNew: false })

describe('useSaveRoutine', () => {
  it('offline: the save goes to the queue and nothing is sent', async () => {
    setOnline(false)
    const sent = stubApi(() => ({ status: 500, body: {} }))

    await expect(useSaveRoutine().save(create('c1'))).resolves.toEqual({ id: 'c1', queued: true })
    expect(sent).toEqual([])
    const queued = await outbox.pending('user-1')
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatchObject({ kind: 'create', routineId: 'c1', baseRevision: null, status: 'pending' })
    expect(queued[0]!.payload.name).toBe('Tren de Gintoki')
  })

  it('online with nothing unsent: sent at once — the create under its device id, the edit with If-Match', async () => {
    const sent = stubApi(({ method, body }) => ({
      status: method === 'POST' ? 201 : 200,
      body: method === 'POST' ? { id: body.id, revision: 1 } : { id: 'r1', revision: 5 },
    }))

    await expect(useSaveRoutine().save(create('c1'))).resolves.toEqual({ id: 'c1', queued: false })
    await expect(useSaveRoutine().save(edit('r1', 4))).resolves.toEqual({ id: 'r1', queued: false })
    const writes = sent.filter((call) => call.method !== 'GET')
    expect(writes.map((call) => [call.method, call.path, call.ifMatch])).toEqual([
      ['POST', '/routines', null],
      ['PUT', '/routines/r1', '4'],
    ])
    expect(writes[0]!.body.id).toBe('c1')
    expect(await outbox.pending('user-1')).toEqual([])
  })

  it('a send that fails for network reasons lands in the queue', async () => {
    stubApi(({ method }) => (method === 'GET' ? { status: 200, body: { rev: 1 } } : 'network'))

    await expect(useSaveRoutine().save(edit('r1', 4))).resolves.toEqual({ id: 'r1', queued: true })
    expect(await outbox.pending('user-1')).toMatchObject([{ kind: 'update', routineId: 'r1', baseRevision: 4 }])
  })

  it('an edit of a routine with unsent work joins the queue instead of overtaking it', async () => {
    setOnline(false)
    const sync = useSyncStore()
    await sync.enqueue({ userId: 'user-1', kind: 'update', routineId: 'r1', payload: input('Antes'), baseRevision: 3 })
    stubApi(() => ({ status: 500, body: {} }))

    await useSaveRoutine().save(edit('r1', 3))
    const queued = await outbox.pending('user-1')
    expect(queued).toHaveLength(1) // one slot per routine
    expect(queued[0]).toMatchObject({ kind: 'update', baseRevision: 3 })
    expect(queued[0]!.payload.name).toBe('Tren de Gintoki') // the newer content
  })

  it('an answer from the server is shown in the editor, not queued', async () => {
    stubApi(({ method }) =>
      method === 'GET' ? { status: 200, body: { rev: 1 } } : { status: 400, body: { error: 'invalid input' } },
    )

    await expect(useSaveRoutine().save(create('c1'))).rejects.toThrow('invalid input')
    expect(await outbox.pending('user-1')).toEqual([])
  })
})

describe('useRoutineView', () => {
  function mountRoutineView(id: string) {
    const client = createAppQueryClient()
    client.setDefaultOptions({ queries: { retry: false } })
    let state!: ReturnType<typeof useRoutineView>
    const wrapper = mount(
      defineComponent({
        setup() {
          state = useRoutineView(() => id)
          return () => null
        },
      }),
      { global: { plugins: [[VueQueryPlugin, { queryClient: client }]] } },
    )
    return { state, close: () => wrapper.unmount() }
  }

  it('a routine created offline is on screen, and is never "not found"', async () => {
    setOnline(false)
    await useSyncStore().enqueue({ userId: 'user-1', kind: 'create', routineId: 'c1', payload: input('Core de Levi') })
    stubApi(() => ({ status: 404, body: { error: 'routine not found' } }))

    const { state, close } = mountRoutineView('c1')
    await vi.waitFor(() => expect(state.view.value?.name).toBe('Core de Levi'))
    expect(state.view.value?.unsynced).toBe('pending')
    expect(state.isPending.value).toBe(false)
    expect(state.isNotFound.value).toBe(false)
    close()
  })

  it('with nothing queued, the server’s 404 is "not found"', async () => {
    stubApi(({ path }) =>
      path === '/me/rev' ? { status: 200, body: { rev: 1 } } : { status: 404, body: { error: 'routine not found' } },
    )

    const { state, close } = mountRoutineView('ghost')
    await vi.waitFor(() => expect(state.isNotFound.value).toBe(true))
    expect(state.view.value).toBeNull()
    close()
  })
})
