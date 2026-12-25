import { QueryClient } from '@tanstack/vue-query'

let client: QueryClient | null = null

/**
 * The app's QueryClient and its two non-default choices.
 *
 * networkMode 'always': this app is offline-first and its queryFns OWN the
 * offline behavior (answer from the IndexedDB mirror, else throw). TanStack
 * defaults to 'online', which parks a fetch in `paused` whenever the
 * browser reports no network — the queryFn would never run, and the mirror
 * would never be read in a real airplane mode.
 *
 * Mutations too: a save that cannot wait for the network must fail now and
 * fall back to the outbox, not hang until the browser fires `online`.
 */
export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { networkMode: 'always' },
      mutations: { networkMode: 'always' },
    },
  })
}

/** Called once at boot (main.ts): the sync engine refetches the mirrored
 * queries through this handle — it lives outside components, where
 * `useQueryClient()` has nothing to inject from. */
export function bindQueryClient(bound: QueryClient): void {
  client = bound
}

export function queryClient(): QueryClient {
  if (!client) throw new Error('QueryClient not bound — call bindQueryClient() at boot')
  return client
}
