import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Account, DayRequest, Employee, Holiday, PhotoImport, Settings, Shift, User, Validation } from '../types'
import { api, messageOf } from '../lib/api'
import { toastError } from '../lib/ui'
import { dateKey, defaultSettings, getToday, isActive, monthKey } from '../lib/schedule'

export type ViewMode = 'table' | 'week' | 'calendar'
const emptyValidation: Validation = { issues: [], pending: [], stats: [] }
const weekOfDay = (date: Date) => Math.floor((date.getDate() - 1 + (new Date(date.getFullYear(), date.getMonth(), 1).getDay() + 6) % 7) / 7)

/** 선택한 달과 그 달의 서버 데이터. */
export function useScheduleData(user: User | null) {
  const [month, setMonth] = useState(() => new Date(getToday().getFullYear(), getToday().getMonth(), 1))
  const [weekIndex, setWeekIndex] = useState(() => weekOfDay(getToday()))
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    const saved = localStorage.getItem('wangung-schedule-view')
    return saved === 'calendar' || saved === 'week' ? saved : 'table'
  })
  const [employees, setEmployees] = useState<Employee[]>([])
  const [shifts, setShifts] = useState<Shift[]>([])
  const [requests, setRequests] = useState<DayRequest[]>([])
  const [settings, setSettings] = useState<Settings>(defaultSettings)
  const [holidays, setHolidays] = useState<Holiday[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [validation, setValidation] = useState<Validation>(emptyValidation)
  const [photoImport, setPhotoImport] = useState<PhotoImport | null>(null)
  const [referenceAvailable, setReferenceAvailable] = useState(false)
  const [loadedKey, setLoadedKey] = useState('')

  const viewKey = user ? `${user.id}:${monthKey(month)}` : ''
  // 늦게 도착한 이전 요청이 지금 화면을 덮어쓰지 않도록 요청 번호를 매긴다.
  const ticket = useRef(0)
  const current = useRef({ user, month })
  const shownKey = useRef('')

  const load = useCallback(async () => {
    const { user, month } = current.current
    if (!user) return
    const mine = ++ticket.current
    const key = `${user.id}:${monthKey(month)}`
    try {
      const target = monthKey(month)
      const [staff, entries, dayRequests, days, admin] = await Promise.all([
        api<Employee[]>('/api/employees'),
        api<Shift[]>(`/api/shifts?month=${target}`),
        api<DayRequest[]>(`/api/requests?month=${target}`),
        api<Holiday[]>(`/api/holidays?year=${month.getFullYear()}`),
        user.role === 'admin' ? Promise.all([
          api<Settings>('/api/settings'), api<Account[]>('/api/users'), api<{ available: boolean }>('/api/reference-schedule/status'),
          api<Validation>(`/api/shifts/validation?month=${target}`), api<PhotoImport | null>('/api/reference-schedule/import'),
        ]) : null,
      ])
      if (mine !== ticket.current) return
      setEmployees(staff); setShifts(entries); setRequests(dayRequests); setHolidays(days)
      if (admin) {
        const [savedSettings, accountRows, reference, checked, imported] = admin
        setSettings(savedSettings); setAccounts(accountRows); setReferenceAvailable(reference.available); setValidation(checked); setPhotoImport(imported)
      }
    } catch (error) {
      if (mine !== ticket.current) return
      if (shownKey.current !== key) { setShifts([]); setRequests([]); setValidation(emptyValidation) }
      toastError(messageOf(error, '서버에 연결할 수 없습니다.'))
    } finally {
      if (mine === ticket.current) { shownKey.current = key; setLoadedKey(key) }
    }
  }, [])

  useEffect(() => {
    current.current = { user, month }
    if (user) { void load(); return }
    // 로그아웃하면 앞 사용자의 데이터를 남기지 않는다.
    ticket.current++
    shownKey.current = ''
    setLoadedKey(''); setEmployees([]); setShifts([]); setRequests([]); setSettings(defaultSettings); setAccounts([]); setValidation(emptyValidation); setPhotoImport(null)
  }, [user, month, load])

  const validationTicket = useRef(0)
  const refreshValidation = useCallback(async () => {
    const { user, month } = current.current
    if (user?.role !== 'admin') return
    const mine = ++validationTicket.current
    try {
      const checked = await api<Validation>(`/api/shifts/validation?month=${monthKey(month)}`)
      if (mine === validationTicket.current && monthKey(current.current.month) === monthKey(month)) setValidation(checked)
    } catch { /* 저장된 근무표는 그대로 보여 준다. 다음 새로고침에서 다시 검사한다. */ }
  }, [])

  const changeMonth = useCallback((delta: number) => { setMonth(value => new Date(value.getFullYear(), value.getMonth() + delta, 1)); setWeekIndex(0) }, [])
  const goToToday = useCallback(() => {
    const today = getToday()
    setMonth(value => monthKey(value) === monthKey(today) ? value : new Date(today.getFullYear(), today.getMonth(), 1))
    setWeekIndex(weekOfDay(today))
  }, [])
  const changeViewMode = useCallback((value: ViewMode) => { localStorage.setItem('wangung-schedule-view', value); setViewMode(value) }, [])

  const dayCount = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()
  const calendarLead = new Date(month.getFullYear(), month.getMonth(), 1).getDay()
  const mondayLead = (calendarLead + 6) % 7
  const weekCount = Math.ceil((mondayLead + dayCount) / 7)
  const slotFor = (day: number) => { const d = new Date(month.getFullYear(), month.getMonth(), day); return { day, d, date: dateKey(d) } }
  const monthSlots = Array.from({ length: dayCount }, (_, index) => slotFor(index + 1))
  const weekDates = Array.from({ length: 7 }, (_, column) => {
    const day = Math.min(weekIndex, weekCount - 1) * 7 + column - mondayLead + 1
    return day < 1 || day > dayCount ? null : slotFor(day)
  })
  const shownDays = weekDates.flatMap(slot => slot ? [slot.day] : [])
  const weekRangeLabel = shownDays.length ? `${shownDays[0]}일 – ${shownDays.at(-1)}일` : ''

  const activeEmployees = useMemo(() => employees.filter(isActive), [employees])
  const requestMap = useMemo(() => new Map(requests.filter(item => item.status !== 'rejected').map(item => [`${item.employeeId}:${item.date}`, item])), [requests])
  const shiftMap = useMemo(() => new Map(shifts.map(shift => [`${shift.employeeId}:${shift.date}`, shift])), [shifts])
  const holidayMap = useMemo(() => new Map(holidays.map(holiday => [holiday.date, holiday.name])), [holidays])

  return {
    month, weekIndex, setWeekIndex, weekCount, weekDates, weekRangeLabel, monthSlots, dayCount, calendarLead, viewMode, changeViewMode, changeMonth, goToToday,
    employees, activeEmployees, shifts, setShifts, shiftMap, requests, requestMap, settings, setSettings, holidays, holidayMap, accounts, validation, photoImport, referenceAvailable,
    loading: Boolean(user) && loadedKey !== viewKey, load, refreshValidation,
  }
}

export type ScheduleData = ReturnType<typeof useScheduleData>
