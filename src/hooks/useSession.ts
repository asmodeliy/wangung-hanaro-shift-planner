import { useCallback, useEffect, useState } from 'react'
import type { User } from '../types'
import { api, setUnauthorizedHandler } from '../lib/api'
import { clearToasts } from '../lib/ui'

/** 로그인 상태. 사용 중 세션이 만료되면 로그인 화면으로 돌려보낸다. */
export function useSession() {
  const [authChecked, setAuthChecked] = useState(false)
  const [setupNeeded, setSetupNeeded] = useState(false)
  const [setupKeyRequired, setSetupKeyRequired] = useState(false)
  const [user, setUser] = useState<User | null>(null)
  const [authMessage, setAuthMessage] = useState('')

  useEffect(() => {
    void (async () => {
      try {
        const status = await api<{ setupNeeded: boolean; setupKeyRequired?: boolean }>('/api/auth/status')
        setSetupNeeded(status.setupNeeded)
        setSetupKeyRequired(Boolean(status.setupKeyRequired))
        if (!status.setupNeeded) setUser((await api<{ user: User }>('/api/auth/me')).user)
      } catch (error) {
        if (!(error instanceof Error) || !('status' in error) || error.status !== 401) setAuthMessage('서버에 연결할 수 없습니다. 잠시 후 새로고침해 주세요.')
      } finally { setAuthChecked(true) }
    })()
  }, [])

  useEffect(() => {
    if (!user) return
    setUnauthorizedHandler(() => { clearToasts(); setUser(null); setAuthMessage('로그인이 만료되었습니다. 다시 로그인해 주세요.') })
    return () => setUnauthorizedHandler(null)
  }, [user])

  const authenticate = useCallback(async (username: string, password: string, setup: boolean, setupKey: string) => {
    const result = await api<{ user: User }>(setup ? '/api/auth/setup' : '/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password, setupKey }) })
    setUser(result.user); setSetupNeeded(false); setAuthMessage('')
  }, [])
  const logout = useCallback(async () => {
    try { await api('/api/auth/logout', { method: 'POST' }) } finally { clearToasts(); setUser(null); setAuthMessage('') }
  }, [])

  return { authChecked, setupNeeded, setupKeyRequired, user, authMessage, authenticate, logout }
}
