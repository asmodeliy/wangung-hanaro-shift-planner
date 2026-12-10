import { useState, type FormEvent } from 'react'
import { messageOf } from '../lib/api'
import { BrandMark } from './Icon'

export function AuthScreen({ setup, setupKeyRequired, message, onSubmit }: { setup: boolean; setupKeyRequired: boolean; message: string; onSubmit: (username: string, password: string, setup: boolean, setupKey: string) => Promise<void> }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [setupKey, setSetupKey] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setError('')
    if (setup && password !== confirm) return setError('비밀번호 확인이 일치하지 않습니다.')
    setBusy(true)
    try { await onSubmit(username, password, setup, setupKey) }
    catch (cause) { setError(messageOf(cause, '로그인하지 못했습니다.')); setBusy(false) }
  }
  return <main className="auth">
      <div className="auth-card">
        <div className="brand"><BrandMark/><strong>왕궁농협 <span>하나로마트</span></strong></div>
        <h1>{setup ? '관리자 계정 만들기' : '근무표 로그인'}</h1>
        <p>{setup ? '처음 한 번, 관리자 아이디와 비밀번호를 정해 주세요.' : '발급받은 계정으로 로그인해 주세요.'}</p>
        <form onSubmit={submit}>
          {setup && setupKeyRequired && <label className="field">최초 관리자 설정 키<input required autoComplete="off" type="password" value={setupKey} onChange={event => setSetupKey(event.target.value)} placeholder="배포 담당자가 전달한 설정 키"/></label>}
          <label className="field">아이디<input autoFocus required autoComplete="username" autoCapitalize="none" minLength={3} maxLength={32} value={username} onChange={event => setUsername(event.target.value)} placeholder="아이디 입력"/></label>
          <label className="field">비밀번호<input required type="password" autoComplete={setup ? 'new-password' : 'current-password'} minLength={setup ? 10 : 1} maxLength={128} value={password} onChange={event => setPassword(event.target.value)} placeholder={setup ? '10자 이상' : '비밀번호 입력'}/></label>
          {setup && <label className="field">비밀번호 확인<input required type="password" autoComplete="new-password" minLength={10} maxLength={128} value={confirm} onChange={event => setConfirm(event.target.value)} placeholder="다시 입력"/></label>}
          {(error || message) && <div className="alert alert-error" role="alert"><p>{error || message}</p></div>}
          <button className="btn btn-primary btn-block" disabled={busy}>{busy ? '확인 중…' : setup ? '관리자 계정 만들기' : '로그인'}</button>
        </form>
        <small className="muted">계정이 없거나 비밀번호를 잊었다면 관리자에게 문의해 주세요.</small>
      </div>
  </main>
}
