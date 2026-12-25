/**
 * API client: one thin wrapper over native fetch.
 *
 * The auth store binds itself at boot via bindAuth() — this module never
 * imports the store, avoiding a circular dependency. Every request carries
 * the Bearer token; a 401 triggers ONE refresh attempt and a single retry.
 */

const BASE_URL = import.meta.env.VITE_API_URL ?? '/api/v1'

export class ApiError extends Error {
  readonly status: number
  /** The parsed error body when the server sent JSON — e.g. the current
   * routine a 409 attaches (`body.routine`). */
  readonly body: unknown

  constructor(status: number, message: string, body: unknown = null) {
    super(message)
    this.status = status
    this.body = body
  }
}

type TokenProvider = () => string | null
type RefreshFlow = () => Promise<boolean>

let tokenProvider: TokenProvider = () => null
let refreshFlow: RefreshFlow | null = null

/** Called once by the auth store when it initializes. */
export function bindAuth(provider: TokenProvider, refresher: RefreshFlow): void {
  tokenProvider = provider
  refreshFlow = refresher
}

export async function apiFetch(path: string, init: RequestInit = {}, retry = true): Promise<Response> {
  const token = tokenProvider()
  const response = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    },
  })

  if (response.status === 401 && retry && refreshFlow) {
    const refreshed = await refreshFlow()
    if (refreshed) return apiFetch(path, init, false)
  }
  return response
}

async function errorFrom(response: Response): Promise<ApiError> {
  let message = `HTTP ${response.status}`
  let body: unknown = null
  try {
    body = await response.json()
    if (isErrorBody(body)) message = body.error
  } catch {
    // non-JSON error body: keep the generic message
  }
  return new ApiError(response.status, message, body)
}

/**
 * Status plus parsed JSON, for the endpoints whose STATUS carries meaning
 * (201 vs 200 on an idempotent create). Throws ApiError on !ok, like apiJson.
 */
export async function apiJsonStatus<T>(path: string, init?: RequestInit, retry = true): Promise<{ status: number; body: T }> {
  const response = await apiFetch(path, init, retry)
  if (!response.ok) throw await errorFrom(response)
  if (response.status === 204) return { status: response.status, body: undefined as T }
  return { status: response.status, body: (await response.json()) as T }
}

/** JSON helper: throws ApiError(status, server message) on !ok. Pass retry=false for the refresh call itself (a 401 here must not trigger another refresh). */
export async function apiJson<T>(path: string, init?: RequestInit, retry = true): Promise<T> {
  return (await apiJsonStatus<T>(path, init, retry)).body
}

/**
 * Whether an error means "it did not land, try later": fetch itself failing
 * (always a TypeError — also for Safari's "Load failed"), or the server
 * answering 5xx / 429. Anything else is either an answer (4xx) or a bug,
 * and neither may be retried as if it were the network.
 */
export function isNetworkFailure(err: unknown): boolean {
  if (err instanceof ApiError) return err.status >= 500 || err.status === 429
  return err instanceof TypeError
}

function isErrorBody(body: unknown): body is { error: string } {
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as { error?: unknown }).error === 'string'
  )
}
