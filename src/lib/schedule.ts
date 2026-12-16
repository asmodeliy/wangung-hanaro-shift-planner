import type { DayRequest, Employee, Operations, Settings, Shift, ShiftCode, Times } from '../types'

export const weekdays = ['일', '월', '화', '수', '목', '금', '토']
const seoulDateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' })
/** 서울 기준 오늘. 화면을 켜 둔 채 날짜가 바뀌어도 맞도록 부를 때마다 계산한다. */
export function getTodayKey(): string {
  const parts = Object.fromEntries(seoulDateFormatter.formatToParts(new Date()).map(part => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}
export function getToday(): Date {
  const [year, month, day] = getTodayKey().split('-').map(Number)
  return new Date(year, month - 1, day)
}
export const defaultRulePriorities: Operations['rulePriorities'] = { consecutiveClose: 1, fullCloseAdjacent: 2, daysOffPairs: 3, minimumStaffing: 4, regularCoverage: 5, weekendRegularFullShift: 6, monthlyRest: 7, employeeRules: 8, produceOpening: 9, produceCoverage: 3, functionalMinimum: 10, supportRestLimit: 11, approvedRequests: 12, pendingRequests: 13, maxConsecutiveWork: 14, weeklyRestBalance: 15, weekendRestFairness: 16, shiftRotation: 17, openCloseBalance: 18, fullShiftGeneration: 19 }
export const defaultOperations: Operations = { minimumEmployeesForGeneration: 3, monthlyRestMode: 'weekendHolidayCount', monthlyRestDays: 8, capDailyStaffingAtTarget: false, fixShiftStaffing: false, weekdayOpenStaff: 3, weekdayCloseStaff: 2, weekendOpenStaff: 2, weekendCloseStaff: 2, weekdayTarget: 5, weekendTarget: 4, weekdayMinimum: 4, weekendMinimum: 3, staffingMode: 'combined', weekdayRegularTarget: 2, weekdayRegularMinimum: 1, weekdayContractTarget: 3, weekdayContractMinimum: 3, weekendRegularTarget: 2, weekendRegularMinimum: 1, weekendContractTarget: 2, weekendContractMinimum: 2, functionalMinOnDuty: 2, supportMaxOff: 2, supportMaxRequestsPerDate: 2, produceOpenCount: 0, requireRegularEachShift: true, preventSimultaneousRegularRest: true, weekendRegularFullShift: true, requireProduceOpener: true, preventSimultaneousProduceRest: true, noConsecutiveClose: true, noFullCloseAdjacent: true, maxConsecutiveWorkDays: 0, maxWishDaysPerEmployee: 0, requestDueDay: 15, publishDay: 20, allowFullShiftGeneration: true, approvedWishWeight: 3, pendingWishWeight: 1, weeklyRestBalanceWeight: 100, weekendRestFairnessWeight: 100, shiftRotationWeight: 100, openCloseBalanceWeight: 100, rulePriorities: defaultRulePriorities }
export const defaultSettings: Settings = { shiftTimes: { open: { regular: { start: '08:00', end: '17:00' }, contract: { start: '08:30', end: '17:30' } }, close: { regular: { start: '11:00', end: '20:00' }, contract: { start: '11:00', end: '20:00' } }, produceOpen: { start: '08:00', end: '17:00' }, compose: { start: '09:30', end: '18:30' } }, storeDutyGroups: { office: [], compose: [], butcher: [] }, daysOffPairs: [], additionalHolidays: [], produceOpenExceptions: [], editablePastShiftDates: [], storeDuties: {}, confirmedMonths: [], operations: defaultOperations }
export const monthLabel = (date: Date) => `${date.getFullYear()}년 ${date.getMonth() + 1}월`
export const monthKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
export const dateKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
export const shiftTimesForEmployee = (employmentType: Employee['employmentType'], code: 'open' | 'close', settings: Settings) => {
  const type = employmentType === '계약직' ? 'contract' : 'regular'
  return settings.shiftTimes?.[code]?.[type] ?? defaultSettings.shiftTimes[code][type]
}
export const fullShiftTimesForEmployee = (employee: Employee, settings: Settings): Times => ({
  start: employee.produceQualified || employee.produceBackup ? settings.shiftTimes.produceOpen.start : shiftTimesForEmployee(employee.employmentType, 'open', settings).start,
  end: shiftTimesForEmployee(employee.employmentType, 'close', settings).end,
})
export const shiftTimesForStaff = (employee: Employee, code: 'open' | 'close', settings: Settings) => (employee.produceQualified || employee.produceBackup) && code === 'open' ? settings.shiftTimes.produceOpen : shiftTimesForEmployee(employee.employmentType, code, settings)
export const shiftTimeGroup = (settings: Settings, code: 'open' | 'close') => settings.shiftTimes?.[code] ?? defaultSettings.shiftTimes[code]
export const shiftTime = (settings: Settings, code: 'open' | 'close', type: 'regular' | 'contract') => shiftTimeGroup(settings, code)?.[type] ?? defaultSettings.shiftTimes[code][type]
export const isLockedDate = (date: string, settings: Settings) => date < getTodayKey() && !settings.editablePastShiftDates.includes(date)
export const isActive = (employee: Employee) => employee.active === true || employee.active === 1


export const shiftText: Record<ShiftCode, string> = { open: '오픈', close: '마감', full: '종일', off: '휴무', partTime: '파트타임' }
export const shiftShort: Record<ShiftCode, string> = { open: '오', close: '마', full: '종', off: '휴', partTime: '파' }
export const employmentLabel = (employee: Employee) => employee.employmentType === '계약직' ? '계약직' : '정규직'

/** Working hours for one assignment. Managers see the configured times, staff see the server-provided ones. */
export function shiftHours(employee: Employee, shift: Shift | undefined, settings: Settings, isAdmin: boolean): Times | null {
  if (!shift || shift.code === 'off') return null
  if (!isAdmin || shift.code === 'partTime') return shift.start && shift.end ? { start: shift.start, end: shift.end } : null
  if (settings.storeDutyGroups.compose.includes(employee.id)) return settings.shiftTimes.compose
  return shift.code === 'full' ? fullShiftTimesForEmployee(employee, settings) : shiftTimesForStaff(employee, shift.code, settings)
}

export const requestStatusText: Record<DayRequest['status'], string> = { pending: '확인 대기', approved: '승인됨', rejected: '반려' }
