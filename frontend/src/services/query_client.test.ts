import { afterEach, describe, expect, it } from 'vitest'
import { onlineManager } from '@tanstack/vue-query'
import { createAppQueryClient } from './query_client'

// The offline-first QueryClient (sync D3): the queryFns own the offline
// behavior, so they must RUN while the browser reports no network.

afterEach(() => {
  onlineManager.setOnline(true)
})

describe('createAppQueryClient', () => {
  it('runs its queries while the browser is offline', async () => {
    onlineManager.setOnline(false)
    const client = createAppQueryClient()
    const answer = await client.fetchQuery({
      queryKey: ['offline-probe'],
      queryFn: () => 'from the mirror',
      retry: false,
    })
    expect(answer).toBe('from the mirror')
  })

  it('still fails honestly when the queryFn throws offline', async () => {
    onlineManager.setOnline(false)
    const client = createAppQueryClient()
    await expect(
      client.fetchQuery({ queryKey: ['offline-probe-2'], queryFn: () => Promise.reject(new Error('no mirror')), retry: false }),
    ).rejects.toThrow('no mirror')
  })
})
