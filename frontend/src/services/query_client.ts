import type { QueryClient } from '@tanstack/vue-query'

let client: QueryClient | null = null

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
