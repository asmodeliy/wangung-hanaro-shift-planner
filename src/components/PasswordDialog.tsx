import { useState } from 'react'
import { api, messageOf } from '../lib/api'
import { toast } from '../lib/ui'
import { Modal } from './ui/Modal'

export function PasswordDialog({ onClose }: { onClose: () => void }) {
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setError('')
    if (newPassword !== confirmPassword) return setError('새 비밀번호 확인이 일치하지 않습니다.')
    setBusy(true)
    try {
      await api('/api/auth/password', { method: 'PUT', body: JSON.stringify({ currentPassword, newPassword }) })
      toast('비밀번호를 변경했습니다.')
      onClose()
    } catch (cause) { setError(messageOf(cause, '비밀번호를 변경하지 못했습니다.')); setBusy(false) }
  }
  return <Modal title="비밀번호 변경" description="새 비밀번호는 10자 이상입니다. 다른 기기에서는 다시 로그인해야 합니다." size="sm" busy={busy} onClose={onClose} onSubmit={() => void submit()}
    footer={<><span className="spacer"/><button type="button" className="btn" disabled={busy} onClick={onClose}>취소</button><button className="btn btn-primary" disabled={busy}>{busy ? '저장 중…' : '저장'}</button></>}>
    <label className="field">현재 비밀번호<input autoFocus required type="password" autoComplete="current-password" value={currentPassword} onChange={event => setCurrentPassword(event.target.value)}/></label>
    <label className="field">새 비밀번호<input required type="password" autoComplete="new-password" minLength={10} maxLength={128} value={newPassword} onChange={event => setNewPassword(event.target.value)} placeholder="10자 이상"/></label>
    <label className="field">새 비밀번호 확인<input required type="password" autoComplete="new-password" minLength={10} maxLength={128} value={confirmPassword} onChange={event => setConfirmPassword(event.target.value)} placeholder="다시 입력"/></label>
    {error && <div className="alert alert-error" role="alert"><p>{error}</p></div>}
  </Modal>
}
