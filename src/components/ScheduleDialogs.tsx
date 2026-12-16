import { useCallback, useEffect, useState } from 'react'
import type { AppState } from '../hooks/useApp'
import type { ScheduleHistoryItem } from '../types'
import { api, messageOf } from '../lib/api'
import { askConfirm, toast } from '../lib/ui'
import { monthKey, monthLabel, shiftShort, weekdays } from '../lib/schedule'
import { Modal } from './ui/Modal'

/** 자동 편성 대안을 월 표로 비교한 뒤 적용한다. */
export function OptionsDialog({ app }: { app: AppState }) {
  const activeEmployees = app.activeEmployees.filter(employee => employee.dutyType !== 'partTime')
  const { scheduleOptions: result, setScheduleOptions, generating, applying, findMoreOptions, applyScheduleOption } = app
  const [selectedId, setSelectedId] = useState<number | null>(null)
  if (!result) return null
  const selected = result.options.find(option => option.id === selectedId) ?? result.options[0]
  const preview = new Map((selected?.shifts ?? []).map(shift => [`${shift.employeeId}:${shift.date}`, shift.code]))
  const dayCount = new Date(Number(result.month.slice(0, 4)), Number(result.month.slice(5, 7)), 0).getDate()
  const dates = Array.from({ length: dayCount }, (_, index) => `${result.month}-${String(index + 1).padStart(2, '0')}`)
  const close = () => setScheduleOptions(null)
  const weekday = (date: string) => weekdays[new Date(`${date}T12:00:00`).getDay()]
  const cell = (employeeId: number, date: string) => {
    const code = preview.get(`${employeeId}:${date}`)
    return <td key={`${employeeId}:${date}`} className={code ? `mini-${code}` : ''}>{code ? shiftShort[code] : '·'}</td>
  }
  return <Modal size="lg" title="자동 편성 대안 비교" onClose={close} busy={applying}
    description={`${result.month} · 기준 휴무 ${result.targetRestDays}일 · 적용 전까지 근무표는 바뀌지 않습니다.`}
    footer={<>
      <button type="button" className="btn" disabled={generating || applying || result.nextOffset >= 100000} onClick={() => void findMoreOptions()}>{generating ? '탐색 중… (최대 1분)' : '다른 대안 더 찾기'}</button>
      <span className="spacer"/>
      <button type="button" className="btn" disabled={applying} onClick={close}>취소</button>
      <button type="button" className="btn btn-primary" disabled={!selected || generating || applying} onClick={() => selected && void applyScheduleOption(selected, result)}>
        {applying ? '적용 중…' : selected?.issues.length ? '위반 포함 적용' : `대안 ${selected?.id ?? ''} 적용`}
      </button>
    </>}>
    {result.bestEffort && <div className="alert alert-error" role="alert"><p>모든 필수 규칙을 만족하는 안을 찾지 못해 위반이 가장 적은 안을 보여 줍니다. 적용하면 위반 항목도 저장됩니다.</p></div>}
    <div className="options">
      <ul className="option-list">{result.options.map(option => <li key={option.id}>
        <button type="button" className={selected?.id === option.id ? 'is-selected' : ''} aria-pressed={selected?.id === option.id} onClick={() => setSelectedId(option.id)}>
          <b>대안 {option.id}{option.id === 1 && <span>{result.bestEffort ? '최선안' : '추천'}</span>}</b>
          <small className={option.issues.length ? 'is-bad' : ''}>{option.issues.length ? `필수 규칙 미충족 ${option.issues.length}건` : option.warnings.length ? `확인 항목 ${option.warnings.length}건` : '운영 기준 충족'}</small>
          {option.weekendRestMin != null && option.weekendRestMax != null && <small>주말 휴무 {option.weekendRestMin}~{option.weekendRestMax}일</small>}
        </button>
      </li>)}</ul>
      <div className="option-preview">
        {selected ? <>
          <p className="muted small">오 오픈 · 마 마감 · 종 종일 · 휴 휴무</p>
          {/* 가로 스크롤 없이 한눈에: 넓은 화면은 날짜가 열, 좁은 화면은 날짜가 행 */}
          <div className="mini-wrap only-wide"><table className="grid grid-mini">
            <colgroup><col className="mini-name"/>{dates.map(date => <col key={date}/>)}</colgroup>
            <thead><tr><th className="grid-staff">직원</th>{dates.map((date, index) => <th key={date}><span>{weekday(date)}</span><b>{index + 1}</b></th>)}</tr></thead>
            <tbody>{activeEmployees.map(employee => <tr key={employee.id}>
              <th className="grid-staff" scope="row">{employee.name}</th>
              {dates.map(date => cell(employee.id, date))}
            </tr>)}</tbody>
          </table></div>
          <div className="mini-wrap only-narrow"><table className="grid grid-mini">
            <colgroup><col className="mini-date"/>{activeEmployees.map(employee => <col key={employee.id}/>)}</colgroup>
            <thead><tr><th className="grid-staff">날짜</th>{activeEmployees.map(employee => <th key={employee.id}>{employee.name}</th>)}</tr></thead>
            <tbody>{dates.map((date, index) => <tr key={date}>
              <th className="grid-staff" scope="row">{index + 1} {weekday(date)}</th>
              {activeEmployees.map(employee => cell(employee.id, date))}
            </tr>)}</tbody>
          </table></div>
          {[...selected.issues, ...selected.warnings].length > 0 && <details className="option-problems" open>
            <summary>확인할 항목 {selected.issues.length + selected.warnings.length}건</summary>
            <ul className="bullet-list">{[...selected.issues, ...selected.warnings].map((text, index) => <li key={index}>{text}</li>)}</ul>
          </details>}
        </> : <p className="muted">표시할 대안이 없습니다.</p>}
      </div>
    </div>
  </Modal>
}

export function HistoryDialog({ app, onClose }: { app: AppState; onClose: () => void }) {
  const month = monthKey(app.month)
  const [items, setItems] = useState<ScheduleHistoryItem[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const refresh = useCallback(async () => {
    try { setItems(await api<ScheduleHistoryItem[]>(`/api/shifts/history?month=${month}`)); setError('') }
    catch (cause) { setItems([]); setError(messageOf(cause, '변경 이력을 불러오지 못했습니다.')) }
  }, [month])
  useEffect(() => { void refresh() }, [refresh])
  const restore = async (item: ScheduleHistoryItem) => {
    if (!await askConfirm({ title: '이 시점으로 되돌릴까요?', message: `${new Date(item.createdAt).toLocaleString('ko-KR')} · ${item.action}\n현재 상태도 이력에 저장되므로 다시 되돌릴 수 있습니다.`, confirmLabel: '되돌리기' })) return
    setBusy(true); setError('')
    try {
      const result = await api<{ omittedEmployees: number; keptPastDates: number }>(`/api/shifts/history/${item.id}/restore`, { method: 'POST' })
      await app.load(); await refresh()
      toast(['근무표를 되돌렸습니다.', result.omittedEmployees && `삭제된 직원의 배정 ${result.omittedEmployees}건은 제외했습니다.`, result.keptPastDates && `지난 날짜 ${result.keptPastDates}건은 현재 값을 유지했습니다.`].filter(Boolean).join(' '))
    } catch (cause) { setError(messageOf(cause, '근무표를 되돌리지 못했습니다.')) }
    finally { setBusy(false) }
  }
  return <Modal title={`${monthLabel(app.month)} 변경 이력`} onClose={onClose} busy={busy}
    description="수동 수정, 자동 편성, 초기화, 복원 직전의 상태가 저장됩니다."
    footer={<><span className="spacer"/><button type="button" className="btn" disabled={busy} onClick={onClose}>닫기</button></>}>
    {error && <div className="alert alert-error" role="alert"><p>{error}</p></div>}
    {items === null ? <p className="muted">이력을 불러오는 중입니다.</p>
      : items.length === 0 ? !error && <p className="muted">이 달에는 저장된 변경 이력이 없습니다.</p>
        : <ul className="list">{items.map(item => <li key={item.id}>
          <span><b>{item.action}</b><small>{new Date(item.createdAt).toLocaleString('ko-KR')} · {item.username} · 배정 {item.shiftCount}칸</small></span>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void restore(item)}>되돌리기</button>
        </li>)}</ul>}
  </Modal>
}

export function ReferenceDialog({ onClose }: { onClose: () => void }) {
  return <Modal size="lg" title="수기 근무표" description="관리자 전용 · 업로드한 원본 이미지" onClose={onClose}>
    <img className="reference-image" src="/api/reference-schedule" alt="수기 근무표 원본"/>
  </Modal>
}

const monthText = (month: string) => `${month.slice(0, 4)}년 ${Number(month.slice(5, 7))}월`

/** 파일 형식·배치·월을 골라 내려받는다. PDF 쪽과 엑셀 시트는 한 달에 하나씩. */
export function ExportDialog({ currentMonth, allowActual, onClose }: { currentMonth: string; allowActual: boolean; onClose: () => void }) {
  const [format, setFormat] = useState<'pdf' | 'xlsx'>('pdf')
  const [basis, setBasis] = useState<'planned' | 'actual'>(allowActual ? 'actual' : 'planned')
  const [layout, setLayout] = useState<'table' | 'calendar'>('table')
  const [months, setMonths] = useState<string[] | null>(null)
  const [selected, setSelected] = useState<string[]>([currentMonth])
  const [failed, setFailed] = useState('')
  useEffect(() => {
    void api<string[]>('/api/export/months').then(list => setMonths([...new Set([...list, currentMonth])].sort()))
      .catch(error => setFailed(messageOf(error, '내보낼 월을 불러오지 못했습니다.')))
  }, [currentMonth])
  const toggle = (month: string) => setSelected(current => current.includes(month) ? current.filter(item => item !== month) : [...current, month].sort())
  const choice = <T extends string>(value: T, current: T, set: (next: T) => void, title: string, hint: string) =>
    <button type="button" className={`choice ${value === current ? 'is-selected' : ''}`} aria-pressed={value === current} onClick={() => set(value)}><b>{title}</b><small>{hint}</small></button>
  const downloadLabel = `${basis === 'actual' ? '실근무 ' : ''}${format === 'pdf' ? 'PDF' : '엑셀'} 받기${selected.length > 1 ? ` · ${selected.length}개월` : ''}`
  return <Modal size="sm" title="내보내기" description="A4 가로 용지에 한 달을 한 장(한 시트)으로 만듭니다." onClose={onClose}
    footer={<>
      <span className="spacer"/>
      <button className="btn" type="button" onClick={onClose}>취소</button>
      {selected.length
        ? <a className="btn btn-primary" href={`/api/export/schedule.${format}?layout=${layout}&months=${selected.join(',')}&basis=${basis}`} download onClick={() => window.setTimeout(onClose, 300)}>{downloadLabel}</a>
        : <button type="button" className="btn btn-primary" disabled>월을 선택해 주세요</button>}
    </>}>
    <div className="field">파일 형식<div className="choices">
      {choice('pdf', format, setFormat, 'PDF', '인쇄용 · 가로 A4')}
      {choice('xlsx', format, setFormat, '엑셀', '월마다 시트 · 수정 가능')}
    </div></div>
    {allowActual && <div className="field">근무표 기준<div className="choices">
      {choice('planned', basis, setBasis, '계획 근무표', '월간 근무표 그대로')}
      {choice('actual', basis, setBasis, '실근무 반영', '저장한 실근무를 적용')}
    </div></div>}
    <div className="field">보기 방식<div className="choices">
      {choice('table', layout, setLayout, '월 표', '직원 × 날짜')}
      {choice('calendar', layout, setLayout, '달력', '날짜별 오픈·마감·휴무')}
    </div></div>
    <div className="field">월 선택
      {failed ? <p className="muted">{failed}</p> : !months ? <p className="muted">불러오는 중입니다.</p>
        : <ul>{months.map(month => <li key={month}>
          <label className="check"><input type="checkbox" checked={selected.includes(month)} onChange={() => toggle(month)}/><span>{monthText(month)}{month === currentMonth && <small className="muted"> · 보고 있는 달</small>}</span></label>
        </li>)}</ul>}
    </div>
  </Modal>
}
