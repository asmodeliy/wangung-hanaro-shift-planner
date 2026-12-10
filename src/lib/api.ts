export class ApiError extends Error {
  status: number
  body: Record<string, unknown>
  constructor(message: string, status: number, body: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.body = body
  }
}

let onUnauthorized: (() => void) | null = null
/** 로그인이 만료되면 호출된다. 로그인 관련 요청의 401은 화면에서 직접 처리한다. */
export const setUnauthorizedHandler = (handler: (() => void) | null) => { onUnauthorized = handler }

export async function request(url: string, options: RequestInit = {}): Promise<Response> {
  const json = typeof options.body === 'string'
  let response: Response
  try {
    response = await fetch(url, { credentials: 'same-origin', ...options, headers: { ...(json ? { 'Content-Type': 'application/json' } : {}), ...options.headers } })
  } catch {
    throw new ApiError('서버에 연결할 수 없습니다. 인터넷 연결을 확인해 주세요.', 0)
  }
  if (!response.ok) {
    if (response.status === 401 && !url.startsWith('/api/auth/')) onUnauthorized?.()
    const body = await response.json().catch(() => ({})) as Record<string, unknown>
    throw new ApiError(typeof body.error === 'string' ? body.error : `요청을 처리하지 못했습니다. (${response.status})`, response.status, body)
  }
  return response
}

export async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await request(url, options)
  return response.status === 204 ? undefined as T : await response.json() as T
}

export const messageOf = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback
