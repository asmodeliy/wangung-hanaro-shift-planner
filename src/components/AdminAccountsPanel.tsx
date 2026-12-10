import { useState, type FormEvent } from 'react'
import type { Account } from '../types'
import { api, messageOf } from '../lib/api'
import { askConfirm, toast, toastError } from '../lib/ui'
import { Modal } from './ui/Modal'

function ResetPasswordDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async () => {
    setBusy(true); setError('')
    try {
      await api(`/api/users/admin/${account.id}/password`, { method: 'PUT', body: JSON.stringify({ password }) })
      toast('비밀번호를 변경하고 기존 로그인을 종료했습니다.')
      onClose()
    } catch (cause) { setError(messageOf(cause, '비밀번호를 변경하지 못했습니다.')); setBusy(false) }
  }
  return <Modal size="sm" title={`${account.username} 비밀번호 재설정`} busy={busy} onClose={onClose} onSubmit={() => void save()}
    footer={<><span className="spacer"/><button type="button" className="btn" disabled={busy} onClick={onClose}>취소</button><button className="btn btn-primary" disabled={busy}>{busy ? '저장 중…' : '재설정'}</button></>}>
    {error && <div className="alert alert-error" role="alert"><p>{error}</p></div>}
    <label className="field">새 비밀번호<input autoFocus required type="password" autoComplete="new-password" minLength={10} maxLength={128} value={password} onChange={event => setPassword(event.target.value)} placeholder="10자 이상"/></label>
  </Modal>
}

export function AdminAccountsPanel({ accounts, currentUserId, onChanged }: { accounts: Account[]; currentUserId: number; onChanged: () => Promise<void> }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [resetting, setResetting] = useState<Account | null>(null)
  const admins = accounts.filter(account => account.role === 'admin')
  const create = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true)
    try { await api('/api/users/admin', { method: 'POST', body: JSON.stringify({ username, password }) }); setUsername(''); setPassword(''); await onChanged(); toast('관리자 계정을 추가했습니다.') }
    catch (cause) { toastError(messageOf(cause, '관리자 계정을 만들지 못했습니다.')) }
    finally { setBusy(false) }
  }
  const remove = async (account: Account) => {
    if (!await askConfirm({ title: `${account.username} 관리자 계정을 삭제할까요?`, confirmLabel: '삭제', tone: 'danger' })) return
    try { await api(`/api/users/admin/${account.id}`, { method: 'DELETE' }); await onChanged(); toast('관리자 계정을 삭제했습니다.') }
    catch (cause) { toastError(messageOf(cause, '관리자 계정을 삭제하지 못했습니다.')) }
  }
  return <section className="panel pad">
    <div><h2>관리자 계정</h2><p className="muted small">관리자 계정은 2개까지 운영합니다.</p></div>
    <ul className="list">{admins.map(account => <li key={account.id}>
      <span><b>{account.username}</b><small>{account.id === currentUserId ? '지금 로그인한 계정' : '관리자'}</small></span>
      {account.id !== currentUserId && <span className="inline">
        <button type="button" className="btn btn-sm" onClick={() => setResetting(account)}>비밀번호 재설정</button>
        <button type="button" className="btn btn-sm btn-danger-ghost" onClick={() => void remove(account)}>삭제</button>
      </span>}
    </li>)}</ul>
    {admins.length < 2 && <form className="form-row" onSubmit={create}>
      <label className="field">새 관리자 아이디<input required minLength={3} maxLength={32} pattern="[a-zA-Z0-9._\-]+" autoCapitalize="none" value={username} onChange={event => setUsername(event.target.value)} placeholder="영문·숫자 3자 이상"/></label>
      <label className="field">초기 비밀번호<input required minLength={10} maxLength={128} type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} placeholder="10자 이상"/></label>
      <button className="btn btn-primary" disabled={busy}>{busy ? '추가 중…' : '관리자 추가'}</button>
    </form>}
    {resetting && <ResetPasswordDialog account={resetting} onClose={() => setResetting(null)}/>}
  </section>
}
