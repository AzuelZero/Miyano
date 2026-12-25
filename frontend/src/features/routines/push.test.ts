import { afterEach, describe, expect, it, vi } from 'vitest'
import { CONFLICT_REASON, pushEntry, REJECTED_REASON } from './push'
import type { OutboxEntry } from '../../lib/outbox'

// Push contract (sync D3): one queued write per call, with the API's F2/F4
// semantics translated into an outcome the engine can act on.

const ROUTINE_ID = '019b4a6c-9f2e-7cc4-9d5a-2f6b8e4c1a30'

const create = (): OutboxEntry => ({
  id: 'q1',
  userId: 'user-1',
  kind: 'create',
  routineId: ROUTINE_ID,
  payload: { name: 'Empuje', exercises: [{ exercise_id: '0001' }], tags: ['casa'] },
  baseRevision: null,
  status: 'pending',
  lastError: null,
  attempts: 0,
  createdAt: 1,
})

const update = (baseRevision = 3): OutboxEntry => ({
  ...create(),
  id: 'q2',
  kind: 'update',
  routineId: '11111111-2222-4333-8444-555555555555',
  baseRevision,
})

interface Sent {
  method: string
  path: string
  ifMatch: string | null
  body: unknown
}

/** Stub fetch with a scripted sequence of answers; records every send. */
function stubFetch(answers: Array<{ status: number; body?: unknown } | 'network'>): Sent[] {
  const sent: Sent[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const raw = String(url)
      sent.push({
        method: init?.method ?? 'GET',
        path: raw.slice(raw.indexOf('/api/v1') + '/api/v1'.length),
        ifMatch: new Headers(init?.headers).get('If-Match'),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      })
      const next = answers.shift()
      if (next === 'network') throw new TypeError('Failed to fetch')
      return new Response(next?.body === undefined ? null : JSON.stringify(next?.body), {
        status: next?.status ?? 200,
      })
    }),
  )
  return sent
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('pushEntry', () => {
  it('a create posts the client-chosen id and is confirmed on 201', async () => {
    const sent = stubFetch([{ status: 201, body: { id: ROUTINE_ID, revision: 1 } }])
    await expect(pushEntry(create())).resolves.toEqual({ kind: 'confirmed' })
    expect(sent[0]).toMatchObject({ method: 'POST', path: '/routines', ifMatch: null })
    expect(sent[0]!.body).toMatchObject({ id: ROUTINE_ID, name: 'Empuje' })
  })

  it('a create replayed over revision 1 is re-applied with a conditioned PUT', async () => {
    const sent = stubFetch([
      { status: 200, body: { id: ROUTINE_ID, revision: 1 } },
      { status: 200, body: { id: ROUTINE_ID, revision: 2 } },
    ])
    await expect(pushEntry(create())).resolves.toEqual({ kind: 'confirmed' })
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ method: 'PUT', path: `/routines/${ROUTINE_ID}`, ifMatch: '1' })
    expect(sent[1]!.body).not.toHaveProperty('id') // on a PUT the path owns the id
  })

  it('a create whose routine was edited on another device is a conflict, not a replay', async () => {
    const server = { id: ROUTINE_ID, revision: 4, name: 'Editada en el móvil' }
    const sent = stubFetch([{ status: 200, body: server }])
    await expect(pushEntry(create())).resolves.toEqual({ kind: 'conflict', reason: CONFLICT_REASON, server })
    expect(sent).toHaveLength(1) // nothing is overwritten
  })

  it('an update sends If-Match with the revision it was based on', async () => {
    const sent = stubFetch([{ status: 200, body: { revision: 4 } }])
    await expect(pushEntry(update(3))).resolves.toEqual({ kind: 'confirmed' })
    expect(sent[0]).toMatchObject({ method: 'PUT', ifMatch: '3' })
  })

  it('a 409 comes back as a conflict carrying the server’s routine', async () => {
    const server = { id: 'x', revision: 5, name: 'V2' }
    stubFetch([{ status: 409, body: { error: 'routine was modified concurrently', routine: server } }])
    await expect(pushEntry(update(3))).resolves.toEqual({ kind: 'conflict', reason: CONFLICT_REASON, server })
  })

  it('a definitive 4xx is rejected, with the server’s message kept as detail', async () => {
    stubFetch([{ status: 400, body: { error: 'invalid input: unknown exercise "9999"' } }])
    await expect(pushEntry(update())).resolves.toEqual({
      kind: 'rejected',
      reason: REJECTED_REASON,
      detail: 'invalid input: unknown exercise "9999"',
    })
  })

  it('no network, a 5xx and a 429 all mean "try later"', async () => {
    stubFetch(['network'])
    await expect(pushEntry(update())).resolves.toEqual({ kind: 'network' })
    vi.unstubAllGlobals()

    stubFetch([{ status: 503, body: { error: 'unavailable' } }])
    await expect(pushEntry(update())).resolves.toEqual({ kind: 'network' })
    vi.unstubAllGlobals()

    stubFetch([{ status: 429, body: { error: 'slow down' } }])
    await expect(pushEntry(update())).resolves.toEqual({ kind: 'network' })
  })

  it('a 401 means the session is gone', async () => {
    stubFetch([{ status: 401, body: { error: 'missing or invalid token' } }])
    await expect(pushEntry(update())).resolves.toEqual({ kind: 'session' })
  })

  it('an unexpected failure is not disguised as a network miss', async () => {
    stubFetch([{ status: 200 }]) // a 200 whose body is not JSON is a bug, not a flaky network
    await expect(pushEntry(update())).rejects.toThrow()
  })
})
