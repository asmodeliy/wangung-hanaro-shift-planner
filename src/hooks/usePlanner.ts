import { useRef, useState } from 'react'
import type { ScheduleOption, Shift, ShiftCode, StoreDuty } from '../types'
import { ApiError, api, messageOf } from '../lib/api'
import { askConfirm, toast, toastError } from '../lib/ui'
import { getTodayKey, isLockedDate, monthKey, monthLabel } from '../lib/schedule'
import type { ScheduleData } from './useScheduleData'

export type PlanMode = 'replace' | 'fill' | 'rebalance'
export type OptionsResult = { month: string; mode: PlanMode; targetRestDays: number; options: ScheduleOption[]; bestEffort: boolean; explored: number; nextOffset: number; revision: number }
type ConfirmReview = { month: string; acknowledgement: string; problems: { text: string }[] }

const signature = (option: ScheduleOption) => option.shifts.map(shift => `${shift.employeeId}:${shift.date}:${shift.code}`).join('|')

/** 근무표를 바꾸는 동작: 칸 수정, 고정, 자동 편성, 확정, 초기화. */
export function usePlanner(data: ScheduleData) {
  const { month, shifts, setShifts, employees, shiftMap, settings, setSettings, load, refreshValidation } = data
  const [partTimeEdit, setPartTimeEdit] = useState<{ employeeId: number; date: string } | null>(null)
  const [savingCount, setSavingCount] = useState(0)
  const [generating, setGenerating] = useState(false)
  const [applying, setApplying] = useState(false)
  const [scheduleOptions, setScheduleOptions] = useState<OptionsResult | null>(null)
  const [confirmReview, setConfirmReview] = useState<ConfirmReview | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const cellQueues = useRef(new Map<string, Promise<void>>())
  const generatingRef = useRef(false)

  const selectedMonth = monthKey(month)
  const confirmed = settings.confirmedMonths.includes(selectedMonth)
  const lockedShiftCount = shifts.filter(shift => shift.locked && shift.date.startsWith(`${selectedMonth}-`)).length
  const hasLockedShifts = lockedShiftCount > 0

  const saveShift = async (employeeId: number, date: string, code: ShiftCode | '') => {
    const explicitPastEdit = date < getTodayKey() && settings.editablePastShiftDates.includes(date)
    if (isLockedDate(date, settings)) return toastError(`${date}는 지난 날짜라 고정되어 수정할 수 없습니다.`)
    if (shiftMap.get(`${employeeId}:${date}`)?.locked && !explicitPastEdit) return toastError(`${date}에 입력한 근무는 고정되어 있습니다. 고정을 해제한 뒤 수정해 주세요.`)
    if (confirmed) {
      const ok = await askConfirm({ title: '확정된 근무표를 수정할까요?', message: '수정하면 확정이 해제됩니다. 대직자와 필수업무 담당자 일정을 함께 확인해 주세요.', confirmLabel: '수정하기' })
      if (!ok) return
      setSettings(current => ({ ...current, confirmedMonths: current.confirmedMonths.filter(item => item !== date.slice(0, 7)) }))
    }
    const employee = employees.find(item => item.id === employeeId)
    setShifts(list => [...list.filter(item => !(item.employeeId === employeeId && item.date === date)), ...(code ? [{ employeeId, employeeName: employee?.name ?? '', date, code, employmentType: employee?.employmentType }] : [])])

    // 같은 칸을 빠르게 눌러도 마지막에 누른 값이 저장되도록 순서대로 보낸다.
    const key = `${employeeId}:${date}`
    setSavingCount(count => count + 1)
    const next = (cellQueues.current.get(key) ?? Promise.resolve()).then(async () => {
      try { await api('/api/shifts', { method: 'PUT', body: JSON.stringify({ employeeId, date, code }) }) }
      catch (error) { toastError(messageOf(error, '근무를 저장하지 못했습니다.')); await load() }
      finally { setSavingCount(count => count - 1) }
    })
    cellQueues.current.set(key, next)
    await next
    if (cellQueues.current.get(key) === next) { cellQueues.current.delete(key); await refreshValidation() }
  }

  /** 칸을 누를 때마다 오픈 → 마감 → 종일(가능할 때) → 휴무 → 비움 순서로 바뀐다. */
  const cycleShift = (employeeId: number, date: string): ShiftCode | '' => {
    const shift = shiftMap.get(`${employeeId}:${date}`)
    const employee = employees.find(item => item.id === employeeId)
    if (!shift) return 'open'
    if (shift.code === 'open') return 'close'
    if (shift.code === 'full') return 'off'
    if (shift.code === 'off') return ''
    // 종일은 하루 한 명: 이미 있으면 건너뛰고 휴무로 넘어간다.
    if (shifts.some(item => item.code === 'full' && item.date === date && item.employeeId !== employeeId && employees.some(person => person.id === item.employeeId && person.active))) return 'off'
    if (employee?.workRules?.fullShift === true && employee.workRules.allowedShifts.length === 2) return 'full'
    const weekStart = (value: string) => {
      const day = new Date(`${value}T00:00:00Z`)
      day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7)
      return day.toISOString().slice(0, 10)
    }
    const weekend = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay())
    const eligible = employee?.employmentType === '정규직' && settings.operations.weekendRegularFullShift && weekend
      && !shifts.some(item => item.code === 'full' && item.employeeId === employeeId && item.date !== date && weekStart(item.date) === weekStart(date))
    return eligible ? 'full' : 'off'
  }

  const editShift = (employeeId: number, date: string) => {
    const employee = employees.find(item => item.id === employeeId)
    if (employee?.dutyType === 'partTime') setPartTimeEdit({ employeeId, date })
    else void saveShift(employeeId, date, cycleShift(employeeId, date))
  }
  const savePartTime = async (cell: { employeeId: number; date: string }, code: 'partTime' | 'off' | '', times?: { start: string; end: string; breakMinutes: number }) => {
    if (confirmed && !await askConfirm({ title: '확정된 근무표를 수정할까요?', message: '수정하면 이 달의 확정이 해제됩니다.', confirmLabel: '수정하기' })) return false
    await api('/api/shifts', { method: 'PUT', body: JSON.stringify({ ...cell, code, ...times }) })
    await load()
    setPartTimeEdit(null)
    toast('파트타임 근무를 저장했습니다.')
    return true
  }

  const toggleCellLock = async (shift: Shift) => {
    try {
      const result = await api<{ locked: boolean }>('/api/shifts/lock-cell', { method: 'POST', body: JSON.stringify({ employeeId: shift.employeeId, date: shift.date, locked: !shift.locked }) })
      setShifts(current => current.map(item => item.employeeId === shift.employeeId && item.date === shift.date ? { ...item, locked: result.locked } : item))
      toast(`${shift.employeeName} · ${Number(shift.date.slice(-2))}일 근무를 ${result.locked ? '고정했습니다.' : '고정 해제했습니다.'}`)
    } catch (error) { toastError(messageOf(error, '근무 칸을 고정하지 못했습니다.')) }
  }

  const lockExistingShifts = async () => {
    try {
      const result = await api<{ locked: number; added: number }>('/api/shifts/lock-existing', { method: 'POST', body: JSON.stringify({ month: selectedMonth }) })
      await load()
      toast(result.added ? `${result.added}칸을 새로 고정했습니다. 이 달 고정 ${result.locked}칸` : `새로 고정할 칸이 없습니다. 이 달 고정 ${result.locked}칸`)
    } catch (error) { toastError(messageOf(error, '입력된 칸을 고정하지 못했습니다.')) }
  }

  const resetMonth = async () => {
    const count = shifts.filter(shift => shift.date.startsWith(selectedMonth) && shift.date > getTodayKey() && !shift.locked).length
    const ok = await askConfirm({ title: `${monthLabel(month)} 근무표를 초기화할까요?`, message: `내일부터 고정되지 않은 근무 ${count}건을 지웁니다. 오늘까지의 근무는 유지되며, 초기화 전 상태는 변경 이력에서 되돌릴 수 있습니다.`, confirmLabel: '초기화', tone: 'danger' })
    if (!ok) return
    try {
      const result = await api<{ deleted: number }>('/api/shifts/reset', { method: 'POST', body: JSON.stringify({ month: selectedMonth }) })
      await load()
      toast(`${monthLabel(month)} 근무 ${result.deleted}건을 초기화했습니다.`)
    } catch (error) { toastError(messageOf(error, '근무표를 초기화하지 못했습니다.')) }
  }

  const saveStoreDuty = async (date: string, period: 'morning' | 'afternoon', employeeId: number | null) => {
    try {
      const duty = await api<StoreDuty>(`/api/store-duties/${date}`, { method: 'PUT', body: JSON.stringify({ period, employeeId }) })
      setSettings(current => ({ ...current, storeDuties: { ...current.storeDuties, [date]: duty } }))
    } catch (error) { toastError(messageOf(error, '매장 당번을 저장하지 못했습니다.')) }
  }

  const assignStoreDuties = async () => {
    const ok = await askConfirm({ title: `${monthLabel(month)} 매장 당번을 자동 배정할까요?`, message: '당일 근무자 중에서 그룹 우선순위에 따라 오전·오후 당번을 정합니다. 이 달에 이미 지정한 당번도 다시 배정됩니다.', confirmLabel: '당번 배정' })
    if (!ok) return
    try {
      const duties = await api<Record<string, StoreDuty>>('/api/store-duties/assign', { method: 'POST', body: JSON.stringify({ month: selectedMonth }) })
      setSettings(current => ({ ...current, storeDuties: { ...current.storeDuties, ...duties } }))
      const assigned = Object.values(duties).flatMap(duty => [duty.morning, duty.afternoon]).filter(id => id !== null).length
      toast(`매장 당번 ${assigned}칸을 배정했습니다. 미정 ${Object.keys(duties).length * 2 - assigned}칸`)
    } catch (error) { toastError(messageOf(error, '매장 당번을 배정하지 못했습니다.')) }
  }

  const applyScheduleOption = async (option: ScheduleOption, source: OptionsResult, confirmWarnings = false) => {
    const hasIssues = option.issues.length > 0
    const problems = hasIssues ? option.issues : confirmWarnings ? option.warnings : []
    if (problems.length) {
      const ok = await askConfirm({
        title: hasIssues ? `필수 규칙 위반 ${problems.length}건이 있습니다` : `확인할 항목 ${problems.length}건이 있습니다`,
        message: hasIssues ? '모든 필수 규칙을 만족하는 안을 찾지 못했습니다. 위반을 포함해 적용할까요?' : '그래도 이 편성안을 적용할까요?',
        items: [...problems.slice(0, 6), ...(problems.length > 6 ? [`외 ${problems.length - 6}건`] : [])],
        confirmLabel: '적용', tone: hasIssues ? 'danger' : 'primary',
      })
      if (!ok) return
    }
    setApplying(true)
    try {
      await api('/api/shifts/apply-option', { method: 'POST', body: JSON.stringify({ month: source.month, mode: source.mode, shifts: option.shifts, revision: source.revision, confirmIssues: hasIssues }) })
      setScheduleOptions(null)
      await load()
      if (hasIssues) toast(`규칙 위반 ${option.issues.length}건을 포함해 적용했습니다. 근무표의 확인 항목을 검토해 주세요.`, 'info')
      else toast('편성안을 근무표에 적용했습니다.')
    } catch (error) { toastError(messageOf(error, '편성안을 적용하지 못했습니다.')) }
    finally { setApplying(false) }
  }

  const generate = async (mode: PlanMode, autoApply = false) => {
    if (generatingRef.current) return
    if (mode === 'replace' && hasLockedShifts) return toastError('고정된 입력이 있는 달은 전체를 새로 편성할 수 없습니다. 빈칸 채우기나 재편성을 사용해 주세요.')
    const currentMonth = getTodayKey().slice(0, 7)
    const scope = selectedMonth > currentMonth ? `${monthLabel(month)}의 기존 배정을 모두 교체합니다.`
      : selectedMonth === currentMonth ? `지난 날짜는 유지하고 이후 배정만 교체합니다.`
        : `지난 달이라 기존 배정은 모두 유지됩니다.`
    const ops = settings.operations
    const staffing = ops.fixShiftStaffing
      ? `오픈·마감 인원: 평일 ${ops.weekdayOpenStaff}·${ops.weekdayCloseStaff}명, 휴일 ${ops.weekendOpenStaff}·${ops.weekendCloseStaff}명`
      : `목표 인원: 평일 ${ops.weekdayTarget}명(최소 ${ops.weekdayMinimum}), 휴일 ${ops.weekendTarget}명(최소 ${ops.weekendMinimum})`
    if (mode !== 'fill') {
      const ok = await askConfirm({
        title: `${monthLabel(month)} ${mode === 'rebalance' ? '근무표를 다시 편성할까요?' : '근무표를 새로 편성할까요?'}`,
        message: `${mode === 'rebalance' ? '고정한 근무와 지난 날짜는 유지하고 나머지만 다시 편성합니다.' : scope}${autoApply ? '\n추천안을 바로 적용합니다.' : '\n적용 전에 대안을 비교할 수 있습니다.'}\n${staffing}`,
        confirmLabel: '편성 시작',
      })
      if (!ok) return
    }
    if (generatingRef.current) return
    generatingRef.current = true
    setGenerating(true)
    try {
      const result = await api<OptionsResult>('/api/shifts/options', { method: 'POST', body: JSON.stringify({ month: selectedMonth, mode, offset: 0 }) })
      if (autoApply && result.options[0]) await applyScheduleOption(result.options[0], result, true)
      else setScheduleOptions(result)
    } catch (error) { toastError(messageOf(error, '자동 편성 결과를 만들지 못했습니다.')) }
    finally { generatingRef.current = false; setGenerating(false) }
  }

  const findMoreOptions = async () => {
    if (!scheduleOptions || generatingRef.current) return
    generatingRef.current = true
    setGenerating(true)
    try {
      const result = await api<OptionsResult>('/api/shifts/options', { method: 'POST', body: JSON.stringify({ month: scheduleOptions.month, mode: scheduleOptions.mode, offset: scheduleOptions.nextOffset }) })
      setScheduleOptions(current => {
        if (!current) return current
        const known = new Set(current.options.map(signature))
        const added = result.options.filter(option => !known.has(signature(option))).map((option, index) => ({ ...option, id: current.options.length + index + 1 }))
        if (!added.length) toast('새로운 대안을 더 찾지 못했습니다.', 'info')
        const options = [...current.options, ...added]
        return { ...current, options, bestEffort: result.bestEffort && options.every(option => option.issues.length > 0), explored: result.explored, nextOffset: result.nextOffset, revision: result.revision }
      })
    } catch (error) { toastError(messageOf(error, '추가 대안을 찾지 못했습니다.')) }
    finally { generatingRef.current = false; setGenerating(false) }
  }

  const confirmSchedule = async (review?: ConfirmReview) => {
    if (confirmBusy) return
    setConfirmBusy(true)
    const target = review?.month ?? selectedMonth
    try {
      await api('/api/shifts/confirm', { method: 'POST', body: JSON.stringify({ month: target, ...(review ? { acknowledgement: review.acknowledgement } : {}) }) })
      setConfirmReview(null)
      await load()
      toast('근무표를 확정했습니다.')
    } catch (error) {
      const body = error instanceof ApiError && error.status === 409 ? error.body : null
      if (body && Array.isArray(body.problems) && typeof body.acknowledgement === 'string') {
        setConfirmReview({ month: target, acknowledgement: body.acknowledgement, problems: body.problems as { text: string }[] })
        if (review) toastError('확인 항목이 변경되었습니다. 다시 검토한 뒤 확정해 주세요.')
      } else {
        toastError(messageOf(error, '확정하지 못했습니다.'))
        await load()
      }
    } finally { setConfirmBusy(false) }
  }

  return {
    saving: savingCount > 0, generating, applying, scheduleOptions, setScheduleOptions, confirmed, confirmReview, setConfirmReview, confirmBusy, lockedShiftCount, hasLockedShifts,
    saveShift, cycleShift, editShift, partTimeEdit, setPartTimeEdit, savePartTime, toggleCellLock, lockExistingShifts, resetMonth, saveStoreDuty, assignStoreDuties, generate, findMoreOptions, applyScheduleOption, confirmSchedule,
  }
}
