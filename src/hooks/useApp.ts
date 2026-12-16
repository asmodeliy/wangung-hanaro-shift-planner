import { useState } from 'react'
import { monthKey } from '../lib/schedule'
import { useSession } from './useSession'
import { useScheduleData } from './useScheduleData'
import { usePlanner } from './usePlanner'

type Notice = { date?: string; text: string }
const dismissedStorageKey = 'wangung-dismissed-schedule-notices'
const noticeKey = (notice: Notice) => `${notice.date ?? ''}:${notice.text}`

/** 화면이 공유하는 상태. 로그인·월 데이터·편성 동작을 묶고 파생 값을 계산한다. */
export function useApp() {
  const session = useSession()
  const data = useScheduleData(session.user)
  const planner = usePlanner(data)
  const { month, shifts, shiftMap, requests, settings, holidayMap, dayCount, validation } = data
  const isAdmin = session.user?.role === 'admin'
  const selectedMonth = monthKey(month)

  const [dismissed, setDismissed] = useState<Record<string, string[]>>(() => {
    try { return JSON.parse(localStorage.getItem(dismissedStorageKey) ?? '{}') as Record<string, string[]> }
    catch { return {} }
  })
  const dismissNotice = (notice: Notice) => setDismissed(current => {
    const next = { ...current, [selectedMonth]: [...new Set([...(current[selectedMonth] ?? []), noticeKey(notice)])] }
    localStorage.setItem(dismissedStorageKey, JSON.stringify(next))
    return next
  })
  const hidden = new Set(dismissed[selectedMonth] ?? [])

  const restTarget = settings.operations.monthlyRestMode === 'fixed'
    ? settings.operations.monthlyRestDays
    : Array.from({ length: dayCount }, (_, index) => {
      const date = `${selectedMonth}-${String(index + 1).padStart(2, '0')}`
      const weekday = new Date(`${date}T12:00:00`).getDay()
      return weekday === 0 || weekday === 6 || holidayMap.has(date) ? 1 : 0
    }).reduce<number>((total, value) => total + value, 0)

  // 반드시 고쳐야 하는 항목은 숨길 수 없고, 참고 경고와 희망휴무 미반영만 숨길 수 있다.
  const issues = isAdmin ? [...validation.issues, ...validation.pending] : []
  const warnings = isAdmin ? (validation.warnings ?? []).filter(item => !item.text.includes('최소 운영 기준 충족') && !item.text.includes('최소 기준 충족')) : []
  const requestWarnings = isAdmin ? requests.filter(item => item.status !== 'rejected' && shiftMap.get(`${item.employeeId}:${item.date}`)?.code !== 'off').map(item => ({ date: item.date, text: `${item.employeeName}: ${item.date} 희망휴무 미반영` })) : []
  const notices = [
    ...issues.map(item => ({ ...item, dismissible: false })),
    ...[...warnings, ...requestWarnings].filter(item => !hidden.has(noticeKey(item))).map(item => ({ ...item, dismissible: true })),
  ]

  const actualShiftChanges = (isAdmin ? validation.actualShifts ?? [] : []).flatMap(shift => {
    if (!shift.date.startsWith(`${selectedMonth}-`)) return []
    const plannedCode = shiftMap.get(`${shift.employeeId}:${shift.date}`)?.code
    return plannedCode === shift.code ? [] : [{ ...shift, plannedCode }]
  })

  const activeIds = new Set(data.activeEmployees.map(employee => employee.id))

  return {
    ...session, ...data, ...planner,
    isAdmin, restTarget, notices, dismissNotice, actualShiftChanges,
    actualChangeMap: new Map(actualShiftChanges.map(shift => [`${shift.employeeId}:${shift.date}`, shift])),
    employeeStats: new Map(validation.stats.map(stat => [stat.employeeId, stat])),
    noticeDates: new Set(notices.flatMap(item => item.date ? [item.date] : [])),
    pendingCount: requests.filter(item => item.status === 'pending').length,
    workCount: shifts.filter(shift => activeIds.has(shift.employeeId) && shift.code !== 'off').length,
    scheduledWorkCount: shifts.filter(shift => activeIds.has(shift.employeeId) && shift.code !== 'off' && shift.code !== 'partTime').length,
  }
}

export type AppState = ReturnType<typeof useApp>
