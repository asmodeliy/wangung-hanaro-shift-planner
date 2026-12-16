import { useState } from 'react'
import { defaultPayPeriod } from '../../shared/pay-period.mjs'
import { formatWorkMinutes } from '../../shared/work-time.mjs'
import { api, messageOf, request } from '../lib/api'
import { getTodayKey, shiftText } from '../lib/schedule'
import type { ShiftCode } from '../types'

type PayGroup = '정규직' | '계약직'
type Preview = {
  previewId: string
  overtime: { employeeId: number; employeeName: string; date: string; expectedEnd: string; actualEnd: string; minutes: number }[]
  count: number
  totalMinutes: number
  missingDates: string[]
  changes: { employeeId: number; employeeName: string; date: string; plannedCode: ShiftCode | null; scheduledCode: ShiftCode | null }[]
}

export function PayrollOvertime({ threshold, round, hasUnsavedActual, loading, latestReport }: { threshold: number; round: number; hasUnsavedActual: boolean; loading: boolean; latestReport?: number }) {
  const [payMonth, setPayMonth] = useState(() => getTodayKey().slice(0, 7))
  const [employmentType, setEmploymentType] = useState<PayGroup>('정규직')
  const [range, setRange] = useState(() => defaultPayPeriod(payMonth, employmentType))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<{ key: string; data: Preview } | null>(null)
  const payroll = { ...range, employmentType, overtimeThresholdMinutes: threshold, overtimeRoundMinutes: round }
  const key = JSON.stringify({ payroll, latestReport })
  const result = preview?.key === key ? preview.data : null
  const ready = Boolean(range.from && range.to && range.from <= range.to && !busy && !loading && !hasUnsavedActual)

  const run = async (format?: 'xlsx' | 'hwpx') => {
    if (!ready) return
    setBusy(true)
    setError('')
    try {
      if (!format) {
        setPreview({ key, data: await api<Preview>('/api/attendance/payroll-overtime', { method: 'POST', body: JSON.stringify(payroll) }) })
        return
      }
      const endpoint = format === 'xlsx' ? '/api/attendance/overtime-sheet' : '/api/attendance/overtime-hwpx'
      const response = await request(endpoint, { method: 'POST', body: JSON.stringify({ payroll, previewId: result?.previewId }) })
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement('a')
      link.href = url
      const extension = response.headers.get('content-type')?.includes('application/zip') ? 'zip' : format
      link.download = `시간외근무명령부_${employmentType}_${range.from}_${range.to}.${extension}`
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (cause) { setPreview(null); setError(messageOf(cause, '급여 기간의 시간외 내역을 불러오지 못했습니다.')) }
    finally { setBusy(false) }
  }

  return <section className="panel pad">
    <h2>급여 기간별 시간외근무표</h2>
    <p className="muted small">직원별로 가장 최근에 올린 출퇴근 기록과 저장된 실근무를 사용합니다. 위의 시간외 기준과 버림 단위가 적용됩니다.</p>
    <div className="attendance-controls">
      <label className="field">급여 대상 월<input type="month" value={payMonth} disabled={busy} onChange={event => {
        setPayMonth(event.target.value)
        setRange(defaultPayPeriod(event.target.value, employmentType))
      }}/></label>
      <label className="field">채용 구분<select value={employmentType} disabled={busy} onChange={event => {
        const group = event.target.value as PayGroup
        setEmploymentType(group)
        setRange(defaultPayPeriod(payMonth, group))
      }}><option>정규직</option><option>계약직</option></select></label>
      <label className="field">기간 시작<input type="date" value={range.from} disabled={busy} onChange={event => setRange({ ...range, from: event.target.value })}/></label>
      <label className="field">기간 종료<input type="date" value={range.to} disabled={busy} min={range.from} onChange={event => setRange({ ...range, to: event.target.value })}/></label>
    </div>
    <div className="page-actions">
      <button type="button" className="btn btn-primary" disabled={!ready} onClick={() => void run()}>{busy ? '처리 중…' : '내역 확인'}</button>
      <button type="button" className="btn" disabled={!ready || !result?.count} onClick={() => void run('xlsx')}>엑셀 다운로드</button>
      <button type="button" className="btn" disabled={!ready || !result?.count} onClick={() => void run('hwpx')}>한글 다운로드</button>
    </div>
    {hasUnsavedActual && <p className="muted small">실제 근무 수정을 먼저 저장해 주세요.</p>}
    {error && <p className="alert alert-error" role="alert">{error}</p>}
    {result && !hasUnsavedActual && !loading && <>
      <p role="status">시간외근무 <b>{result.count}건 · {formatWorkMinutes(result.totalMinutes)}</b></p>
      {result.count > 0 && <details><summary>직원별 인정 시간 확인</summary>
        <div className="table-wrap"><table className="data-table">
          <thead><tr><th>날짜</th><th>직원</th><th>기준 퇴근</th><th>지문 퇴근</th><th>인정 시간</th></tr></thead>
          <tbody>{result.overtime.map(row => <tr key={`${row.employeeId}:${row.date}`}>
            <td>{row.date}</td><th scope="row">{row.employeeName}</th><td>{row.expectedEnd}</td><td>{row.actualEnd}</td><td>{formatWorkMinutes(row.minutes)}</td>
          </tr>)}</tbody>
        </table></div>
      </details>}
      {result.missingDates.length > 0 && <details><summary>{employmentType} 출퇴근 기록이 없는 날 {result.missingDates.length}일</summary><p>{result.missingDates.join(', ')}</p></details>}
      {result.changes.length > 0 && <details><summary>계획과 다른 실근무 {result.changes.length}건</summary>
        <ul className="bullet-list">{result.changes.map(row => <li key={`${row.employeeId}:${row.date}`}>
          {row.date} · {row.employeeName} · {row.plannedCode ? shiftText[row.plannedCode] : '미정'} → {row.scheduledCode ? shiftText[row.scheduledCode] : '미정'}
        </li>)}</ul>
      </details>}
    </>}
  </section>
}
