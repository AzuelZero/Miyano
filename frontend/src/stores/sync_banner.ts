import type { SyncPhase, SyncStatus } from './sync'

/**
 * What the sync line says (sync D3, fork F6: copy is part of the design).
 * Pure: the store reports the facts, this turns them into words — the most
 * urgent truth first, and never a claim the engine has not earned.
 */

export type SyncBannerKind = 'failed' | 'offline' | 'syncing' | 'pending' | 'unreachable' | 'synced'

export interface SyncBannerState {
  kind: SyncBannerKind
  /** The state, in words. */
  text: string
  /** The count or the time, when there is one. */
  detail: string | null
}

export interface SyncBannerInput {
  online: boolean
  phase: SyncPhase
  status: SyncStatus
  pendingCount: number
  failedCount: number
  /** When the last cycle landed; null until one does. */
  lastSyncAt: number | null
}

const changes = (count: number): string => `${count} ${count === 1 ? 'cambio' : 'cambios'}`

export function syncBanner(input: SyncBannerInput, time: (ms: number) => string = clockTime): SyncBannerState {
  // Rejected work needs the user, whatever the network is doing. Short on
  // purpose: the line has one row, and the routine's detail says who
  // rejected it.
  if (input.failedCount > 0) {
    return { kind: 'failed', text: 'No sincronizado', detail: `${changes(input.failedCount)} rechazado${input.failedCount === 1 ? '' : 's'}` }
  }
  if (!input.online) {
    // Offline with nothing queued says just that; the reassurance comes
    // when there is something waiting («1 cambio sin subir») and on the
    // screen of what was saved.
    return {
      kind: 'offline',
      text: 'Sin conexión',
      detail: input.pendingCount > 0 ? `${changes(input.pendingCount)} sin subir` : null,
    }
  }
  if (input.phase !== 'idle') return { kind: 'syncing', text: 'Sincronizando…', detail: null }
  if (input.pendingCount > 0) {
    return { kind: 'pending', text: `${changes(input.pendingCount)} sin subir`, detail: 'Se enviarán solos' }
  }
  if (input.status === 'unreachable') {
    return { kind: 'unreachable', text: 'Servidor inalcanzable', detail: 'Se reintenta solo' }
  }
  // No cycle has landed yet: "synced" would be a claim, not a fact.
  if (input.lastSyncAt === null) return { kind: 'syncing', text: 'Sincronizando…', detail: null }
  return { kind: 'synced', text: 'Sincronizado', detail: time(input.lastSyncAt) }
}

/** '20:41' in the device's zone. */
function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })
}
