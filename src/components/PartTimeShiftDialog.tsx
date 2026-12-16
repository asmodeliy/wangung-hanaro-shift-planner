import { useState } from 'react'
import { formatWorkMinutes, netWorkMinutes } from '../../shared/work-time.mjs'
import type { AppState } from '../hooks/useApp'
import { messageOf } from '../lib/api'
import { Modal } from './ui/Modal'

export function PartTimeShiftDialog({ app, cell }: { app: AppState; cell: { employeeId: number; date: string } }) {
  const shift = app.shiftMap.get(`${cell.employeeId}:${cell.date}`)
  const employee = app.employees.find(person => person.id === cell.employeeId)
  const fallbackSchedule = employee?.workRules?.partTimeSchedule ?? employee?.partTimeSchedule
  const [start, setStart] = useState(shift?.start ?? fallbackSchedule?.start ?? '')
  const [end, setEnd] = useState(shift?.end ?? fallbackSchedule?.end ?? '')
  const [breakValue, setBreakValue] = useState(String(shift?.breakMinutes ?? fallbackSchedule?.breakMinutes ?? ''))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const breakMinutes = breakValue === '' ? NaN : Number(breakValue)
  const minutes = netWorkMinutes(start, end, breakMinutes)
  const submit = async (code: 'partTime' | 'off' | '') => {
    if (code === 'partTime' && minutes === null) return
    setBusy(true)
    setError('')
    try { await app.savePartTime(cell, code, code === 'partTime' ? { start, end, breakMinutes } : undefined) }
    catch (cause) { setError(messageOf(cause, '근무시간을 저장하지 못했습니다.')) }
    finally { setBusy(false) }
  }
  return <Modal title="파트타이머 근무시간" description={`${employee?.name ?? '직원'} · ${cell.date}`} size="sm"
    busy={busy} onClose={() => app.setPartTimeEdit(null)} onSubmit={() => void submit('partTime')}
    footer={<>
      {shift && !shift.fixed && <button type="button" className="btn" disabled={busy} onClick={() => void submit('')}>{fallbackSchedule ? '고정시간으로 되돌리기' : '비우기'}</button>}
      <button type="button" className="btn" disabled={busy} onClick={() => void submit('off')}>휴무로 저장</button>
      <span className="spacer"/>
      <button type="submit" className="btn btn-primary" disabled={busy || minutes === null}>근무 저장</button>
    </>}>
    {shift?.fixed && <p className="muted small">직원 관리에 설정된 고정 근무시간입니다. 이 날만 시간을 바꾸거나 휴무로 변경할 수 있습니다.</p>}
    <label className="field">시작 시각<input type="time" value={start} onChange={event => setStart(event.target.value)}/></label>
    <label className="field">종료 시각<input type="time" value={end} onChange={event => setEnd(event.target.value)}/></label>
    <label className="field">점심·휴게시간(분)<input type="number" min="0" step="1" placeholder="휴게시간이 없으면 0" required value={breakValue} onChange={event => setBreakValue(event.target.value)}/></label>
    <p aria-live="polite">{minutes === null ? '같은 날의 시작·종료 시각과 휴게시간을 입력하세요.' : `휴게시간을 뺀 실근로 ${formatWorkMinutes(minutes)}`}</p>
    {error && <p role="alert">{error}</p>}
  </Modal>
}
