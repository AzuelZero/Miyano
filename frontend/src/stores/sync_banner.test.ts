import { describe, expect, it } from 'vitest'
import { syncBanner, type SyncBannerInput } from './sync_banner'

// The sync line's words (sync D3): the most urgent truth first, and never a
// claim the engine has not earned.

const base: SyncBannerInput = {
  online: true,
  phase: 'idle',
  status: 'synced',
  pendingCount: 0,
  failedCount: 0,
  lastSyncAt: 1_000,
}

const time = () => '20:41'

describe('syncBanner', () => {
  it('at rest: synced, with the time of the last sync', () => {
    expect(syncBanner(base, time)).toEqual({ kind: 'synced', text: 'Sincronizado', detail: '20:41' })
  })

  it('never claims "synced" before a cycle has landed', () => {
    expect(syncBanner({ ...base, lastSyncAt: null }, time)).toEqual({
      kind: 'syncing',
      text: 'Sincronizando…',
      detail: null,
    })
  })

  it('offline, with nothing to send: just the fact, in one short line', () => {
    expect(syncBanner({ ...base, online: false, status: 'offline' }, time)).toEqual({
      kind: 'offline',
      text: 'Sin conexión',
      detail: null,
    })
  })

  it('counts what is waiting, in good Spanish', () => {
    expect(syncBanner({ ...base, online: false, status: 'offline', pendingCount: 1 }, time).detail).toBe(
      '1 cambio sin subir',
    )
    expect(syncBanner({ ...base, online: false, status: 'offline', pendingCount: 3 }, time).detail).toBe(
      '3 cambios sin subir',
    )
    expect(syncBanner({ ...base, pendingCount: 2 }, time)).toMatchObject({
      kind: 'pending',
      text: '2 cambios sin subir',
    })
  })

  it('a running cycle says so', () => {
    expect(syncBanner({ ...base, phase: 'pushing' }, time).text).toBe('Sincronizando…')
  })

  it('an unreachable server is named, and so is its recovery', () => {
    expect(syncBanner({ ...base, status: 'unreachable' }, time)).toEqual({
      kind: 'unreachable',
      text: 'Servidor inalcanzable',
      detail: 'Se reintenta solo',
    })
  })

  it('rejected work outranks everything, even offline', () => {
    expect(syncBanner({ ...base, online: false, status: 'unsynced', failedCount: 1 }, time)).toEqual({
      kind: 'failed',
      text: 'No sincronizado',
      detail: '1 cambio rechazado',
    })
    expect(syncBanner({ ...base, status: 'unsynced', failedCount: 2 }, time).detail).toBe('2 cambios rechazados')
  })

  it('keeps every state within the one row the header gives it (390px phone)', () => {
    // The longest line known to fit the header's row at 14px Sora on a 390px
    // phone, measured in the browser: «Servidor inalcanzable · Se reintenta
    // solo», 41 characters. Longer copy wrapped the state label itself
    // («No / sincronizado»); the browser flow asserts the row for real.
    const ROW_BUDGET = 41
    const states: SyncBannerInput[] = [
      { ...base, online: false, status: 'offline', pendingCount: 12 },
      { ...base, pendingCount: 12 },
      { ...base, status: 'unreachable' },
      { ...base, status: 'unsynced', failedCount: 12 },
    ]
    for (const input of states) {
      const state = syncBanner(input, time)
      const line = `${state.text}${state.detail ? ` · ${state.detail}` : ''}`
      expect(line.length, line).toBeLessThanOrEqual(ROW_BUDGET)
    }
  })
})
