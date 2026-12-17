import { formatWorkMinutes, netWorkMinutes } from '../../shared/work-time.mjs'
import { useContext } from 'react'
import type { AppState } from '../hooks/useApp'
import { MarkContext, markKey } from '../lib/marks'
import { Icon } from './Icon'
import type { Employee } from '../types'
import { getTodayKey, isLockedDate, shiftHours, shiftShort, shiftText } from '../lib/schedule'

/** 근무표 한 칸의 상태. 월 표·주간·모바일 카드가 같은 규칙을 쓴다. */
export function cellState(app: AppState, employee: Employee, date: string) {
  const key = `${employee.id}:${date}`
  const shift = app.shiftMap.get(key)
  const request = app.requestMap.get(key)
  const pastLocked = isLockedDate(date, app.settings)
  const explicitPastEdit = date < getTodayKey() && app.settings.editablePastShiftDates.includes(date)
  const pinned = Boolean(shift?.locked && !explicitPastEdit)
  const label = shift ? shiftText[shift.code] : '미정'
  const change = app.actualChangeMap.get(key)
  const hours = shiftHours(employee, shift, app.settings, app.isAdmin)
  const netMinutes = shift?.code === 'partTime' ? netWorkMinutes(shift.start, shift.end, shift.breakMinutes) : null
  const relief = Boolean(shift && shift.code !== 'off' && (app.isAdmin
    ? app.settings.storeDuties[date]?.composeRelief === employee.id : shift.composeRelief))
  const description = [
    change ? `계획 ${label} → 실근무 ${shiftText[change.code]}` : label,
    relief && '컴포즈 교대자',
    shift?.fixed && '고정',
    hours && `${hours.start}–${hours.end}`,
    netMinutes !== null && `휴게 ${shift?.breakMinutes}분 · 실근로 ${formatWorkMinutes(netMinutes)}`,
    request && `희망휴무 ${request.status === 'approved' ? '승인' : '신청'}`,
    pinned ? '고정됨 · 해제 후 수정' : pastLocked ? '지난 날짜 · 수정 잠금' : null,
  ].filter(Boolean).join(' · ')
  return { relief, shift, request, change, hours, netMinutes, label, description, pinned, frozen: pastLocked || pinned, canPin: app.isAdmin && Boolean(shift) && !shift?.fixed && !pastLocked }
}

export function PinButton({ app, employee, date }: { app: AppState; employee: Employee; date: string }) {
  const { shift, canPin } = cellState(app, employee, date)
  const { marking } = useContext(MarkContext)
  if (!shift || !canPin || marking) return null
  return <button
    type="button"
    className={`pin ${shift.locked ? 'is-on' : ''}`}
    aria-pressed={Boolean(shift.locked)}
    aria-label={`${employee.name} ${date} ${shift.locked ? '고정 해제' : '고정'}`}
    title={shift.locked ? '고정됨 · 눌러서 해제' : '자동 편성에서 이 칸 고정'}
    onClick={() => void app.toggleCellLock(shift)}
  ><Icon name="pin" size={11}/></button>
}

export function ShiftCell({ app, employee, date, showHours = false, compact = false }: { app: AppState; employee: Employee; date: string; showHours?: boolean; compact?: boolean }) {
  const { relief, shift, request, change, hours, netMinutes, label, description, frozen } = cellState(app, employee, date)
  const approved = request?.status === 'approved'
  const { marking, picked, toggle, reported } = useContext(MarkContext)
  const key = markKey(employee.id, date)
  const reports = reported.get(key)
  const marked = picked.has(key)
  return <>
    <button
      type="button"
      className={['chip', relief && 'is-relief', compact && 'chip-compact', shift ? `chip-${shift.code}` : 'chip-empty', request && 'has-request', approved && 'is-approved', frozen && 'is-frozen', change && 'has-change', marking && 'is-markable', marked && 'is-marked', reports && 'is-reported'].filter(Boolean).join(' ')}
      disabled={!marking && (!app.isAdmin || frozen)}
      title={reports ? `${description}\n접수됨: ${reports.join(', ')}` : description}
      aria-pressed={marking ? marked : undefined}
      aria-label={`${employee.name} ${date} ${description}${reports ? ' · 의견 접수됨' : ''}`}
      onClick={() => { if (marking) toggle(employee.id, date); else app.editShift(employee.id, date) }}
    >
      <span>{change
        ? compact ? `${shift ? shiftShort[shift.code] : '·'}→${shiftShort[change.code]}` : `${label} → ${shiftText[change.code]}`
        : shift ? (compact ? shiftShort[shift.code] : label) : '·'}</span>
      {showHours && hours && <small>{hours.start}–{hours.end}{netMinutes !== null ? ` · ${formatWorkMinutes(netMinutes)}` : ''}</small>}
      {request && <i className="chip-dot" aria-hidden="true"/>}
    </button>
    <PinButton app={app} employee={employee} date={date}/>
  </>
}
