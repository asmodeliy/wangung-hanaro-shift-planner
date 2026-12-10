import assert from 'node:assert/strict'
import { defaultRules, monthDates, validateSchedule } from './planner.js'

export const employees = Array.from({ length: 7 }, (_, i) => ({ id: i + 1, name: `직원${i + 1}`, employmentType: i < 3 ? '정규직' : '계약직', workRules: structuredClone(defaultRules) }))
// 정규직 동시휴무 제한보다 먼저 만든 고정 자료를 쓰는 테스트는 이 설정으로 해당 제한만 끈다.
export const allowRegularOverlap = input => ({ ...input, settings: { ...input.settings, operations: { ...input.settings.operations, preventSimultaneousRegularRest: false } } })
export const base = () => ({ month: '2026-02', employees: structuredClone(employees), settings: { daysOffPairs: [{ employeeIds: [2, 7] }], operations: { weekdayTarget: 3, weekendTarget: 3, weekdayMinimum: 3, weekendMinimum: 3 } }, holidays: [] })
export function verify(input, result) {
  assert.equal(result.error, undefined)
  assert.equal(result.shifts.length, input.employees.length * monthDates(input.month).length)
  assert.deepEqual(validateSchedule({ ...input, shifts: result.shifts }).issues, [])
  for (const employee of input.employees) assert.equal(result.shifts.filter(s => s.employeeId === employee.id && s.code === 'off').length, result.targetRestDays)
}
export const closeRotationIssues = (shifts, operations = {}, extra = {}) => {
  const input = { ...base(), settings: { ...base().settings, operations: { ...base().settings.operations, ...operations } }, ...extra }
  return validateSchedule({ ...input, shifts }).issues.filter(issue => /마감 연속|종일·마감/.test(issue.text))
}
export const cell = (employeeId, date, code) => ({ employeeId, date, code })
export const winterInput = (fullShiftIds, regulars = 2, size = 8) => {
  const team = Array.from({ length: size }, (_, i) => ({ id: i + 1, name: `직원${i + 1}`, employmentType: i < regulars ? '정규직' : '계약직', workRules: { ...structuredClone(defaultRules), ...(fullShiftIds.includes(i + 1) ? { fullShift: true } : {}) } }))
  const operations = { fixShiftStaffing: true, weekdayOpenStaff: 3, weekdayCloseStaff: 3, weekendOpenStaff: 2, weekendCloseStaff: 3 }
  return { month: '2027-01', employees: team, settings: { daysOffPairs: [], operations }, holidays: ['2027-01-01'], existingShifts: [], mode: 'replace', lockedThroughDate: '2026-12-31' }
}
