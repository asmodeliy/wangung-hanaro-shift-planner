import { useEffect, useState } from 'react'
import type { AppState } from '../hooks/useApp'
import type { Mark } from '../lib/marks'
import { api, messageOf } from '../lib/api'
import { customReplyOption, isPresetReplyEmail, presetReplyEmails, readSavedReplyEmail, saveReplyEmail } from '../lib/feedbackEmail'
import { toast } from '../lib/ui'
import { monthKey, monthLabel } from '../lib/schedule'
import { Icon } from './Icon'

const reasons = ['인원이 안 맞아요', '휴무가 이상해요', '오픈·마감이 틀려요', '화면이 이상해요']
const markLimit = 60

/** 근무표 아래에 붙는 접수 창. 찍은 칸과 한 줄만으로 바로 보낸다. */
export function MarkDock({ app, marks, onRemove, onClose, onSent }: { app: AppState; marks: Mark[]; onRemove: (mark: Mark) => void; onClose: () => void; onSent: () => void }) {
  const [reason, setReason] = useState('')
  const [note, setNote] = useState('')
  const [email, setEmail] = useState(readSavedReplyEmail)
  const [customEmailMode, setCustomEmailMode] = useState(() => !isPresetReplyEmail(readSavedReplyEmail()))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !document.querySelector('dialog[open]')) onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const describe = (mark: Mark) => `${Number(mark.date.slice(5, 7))}/${Number(mark.date.slice(8))} ${mark.employeeId === null ? '전체' : app.employees.find(item => item.id === mark.employeeId)?.name ?? '직원'}`
  const send = async () => {
    if (!reason && !note.trim()) return setError('무엇이 이상한지 고르거나 적어 주세요.')
    if (marks.length > markLimit) return setError(`한 번에 ${markLimit}곳까지 보낼 수 있습니다.`)
    setBusy(true)
    setError('')
    const summary = reason || note.trim().split('\n')[0]
    const where = marks.length ? `${describe(marks[0])}${marks.length > 1 ? ` 외 ${marks.length - 1}곳` : ''}` : monthLabel(app.month)
    const form = new FormData()
    Object.entries({
      category: 'bug', page: 'schedule', area: '달력·근무표 표시', detail: `${monthLabel(app.month)} 근무표`, replyEmail: email,
      title: `${where}: ${summary}`.slice(0, 120),
      description: [`[${monthKey(app.month)} 근무표] ${reason}`.trim(), note.trim()].filter(Boolean).join('\n'),
      marks: JSON.stringify(marks),
    }).forEach(([key, value]) => form.set(key, value))
    try {
      await api('/api/feedback', { method: 'POST', body: form })
      saveReplyEmail(email)
      toast('접수했습니다. 처리되면 메일로 알려드립니다.')
      onSent()
    } catch (cause) { setError(messageOf(cause, '보내지 못했습니다.')) }
    finally { setBusy(false) }
  }

  return <form className="mark-dock" aria-label="이상한 곳 알리기" onSubmit={event => { event.preventDefault(); void send() }}>
    <div className="mark-dock-head">
      <strong>{marks.length ? `${marks.length}곳 표시함` : '이상한 칸이나 날짜를 누르세요'}</strong>
      <button type="button" className="icon-btn" onClick={onClose} aria-label="표시 끝내기"><Icon name="close"/></button>
    </div>
    {marks.length > 0 && <ul className="mark-list">{marks.map(mark => <li key={`${mark.employeeId}:${mark.date}`}>
      <button type="button" onClick={() => onRemove(mark)} aria-label={`${describe(mark)} 표시 해제`}>{describe(mark)}<Icon name="close" size={12}/></button>
    </li>)}</ul>}
    <div className="mark-reasons" role="group" aria-label="자주 있는 문제">{reasons.map(item =>
      <button type="button" key={item} aria-pressed={reason === item} onClick={() => setReason(reason === item ? '' : item)}>{item}</button>)}</div>
    <div className="mark-fields">
      <input aria-label="어떻게 되어야 하는지" value={note} maxLength={1000} onChange={event => setNote(event.target.value)} placeholder="어떻게 되어야 하는지 한 줄 (선택)"/>
      <div className="mark-email">
        <select aria-label="답변받을 왕궁농협 메일" value={customEmailMode ? customReplyOption : email} onChange={event => {
          const value = event.target.value
          if (value === customReplyOption) {
            setCustomEmailMode(true)
            if (isPresetReplyEmail(email)) setEmail('')
          } else {
            setCustomEmailMode(false)
            setEmail(value)
          }
        }}>
          {presetReplyEmails.map(address => <option key={address} value={address}>{address}</option>)}
          <option value={customReplyOption}>직접 입력</option>
        </select>
        {customEmailMode && <input aria-label="답변받을 메일 직접 입력" type="email" required value={email} maxLength={254} autoComplete="email" onChange={event => setEmail(event.target.value)} placeholder="답변받을 메일"/>}
      </div>
      <button className="btn btn-primary" disabled={busy}>{busy ? '보내는 중' : '보내기'}</button>
    </div>
    {error && <p className="mark-error" role="alert">{error}</p>}
  </form>
}
