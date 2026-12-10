import test from 'node:test'
import assert from 'node:assert/strict'
import { monthDates, normalizeRules, restTarget, validDate, validateSchedule } from './planner.js'
import { employees, base, closeRotationIssues, cell } from './planner.fixtures.js'

test('validator catches the same regular employee assigned full shifts on Saturday and Sunday', () => {
  const input = { ...base(), month: '2026-02' }
  const shifts = monthDates(input.month).flatMap(date => input.employees.map(employee => ({ employeeId: employee.id, date, code: employee.id === 1 && ['2026-02-07', '2026-02-08'].includes(date) ? 'full' : employee.id === 2 ? 'open' : employee.id === 3 ? 'close' : 'off' })))
  const result = validateSchedule({ ...input, shifts })
  assert.ok(result.issues.some(issue => issue.text.includes('2026-02-07~2026-02-08 직원1 주말 연속 종일근무')))
})
test('a full-day assignment covers both regular shifts and counts once as a worker', () => {
  const input = base()
  const date = '2026-02-05'
  const shifts = input.employees.map(employee => ({ employeeId: employee.id, date, code: employee.id === 1 ? 'full' : employee.id === 2 ? 'open' : employee.id === 3 ? 'close' : 'off' }))
  const result = validateSchedule({ ...input, shifts })
  assert.equal(result.issues.some(issue => issue.date === date && /정규직 없음/.test(issue.text)), false)
  assert.equal(result.issues.some(issue => issue.date === date && /최소 근무인원 미충족/.test(issue.text)), false)
  assert.equal(result.stats.find(item => item.employeeId === 1).full, 1)
})
test('a full-day functional employee counts toward minimum functional coverage', () => {
  const input = { ...base(), employees: employees.map(employee => ({ ...employee, dutyType: employee.id <= 2 ? 'functional' : 'support' })), settings: { operations: { functionalMinOnDuty: 1 } } }
  const date = '2026-02-05'
  const shifts = input.employees.map(employee => ({ employeeId: employee.id, date, code: employee.id === 1 ? 'full' : employee.id === 2 ? 'off' : 'close' }))
  const result = validateSchedule({ ...input, shifts })
  assert.equal(result.issues.some(issue => issue.date === date && issue.text.includes('일반직 출근 부족')), false)
})
test('holiday weekends count once; leap days and real dates validate', () => {
  assert.equal(restTarget(monthDates('2026-02'), ['2026-02-01', '2026-02-02']), 9)
  assert.equal(monthDates('2028-02').length, 29)
  assert.equal(validDate('2026-02-30'), false)
  assert.equal(validDate('2028-02-29'), true)
  assert.throws(() => normalizeRules({ allowedShifts: [], offRules: [] }))
})
test('monthly rest can follow the calendar or a manager-selected fixed amount', () => {
  const dates = monthDates('2026-02')
  assert.equal(restTarget(dates, []), 8)
  assert.equal(restTarget(dates, [], { monthlyRestMode: 'fixed', monthlyRestDays: 10 }), 10)
  assert.equal(restTarget(dates, ['2026-02-02'], { monthlyRestMode: 'weekendHolidayCount' }), 9)
})
test('validator rejects weekday, contract and repeated weekly full shifts', () => {
  const input = { ...base(), month: '2026-02' }
  const shifts = monthDates(input.month).flatMap(date => input.employees.map(employee => ({
    employeeId: employee.id, date,
    code: employee.id === 1 && ['2026-02-02', '2026-02-07'].includes(date) ? 'full' : employee.id === 4 && date === '2026-02-08' ? 'full' : 'off',
  })))
  const issues = validateSchedule({ ...input, shifts }).issues.map(issue => issue.text)
  assert.ok(issues.some(text => text.includes('2026-02-02 종일근무는 주말 정규직만')))
  assert.ok(issues.some(text => text.includes('2026-02-08 종일근무는 주말 정규직만')))
  assert.ok(issues.some(text => text.includes('2026-02-02 주간 종일근무')))
})
test('manager produce-open exception is honored by schedule validation', () => {
  const input = {
    ...base(), month: '2026-10',
    employees: structuredClone(employees).map(employee => ({ ...employee, produceQualified: employee.id === 1 })),
    settings: { operations: { produceOpenCount: 1 }, produceOpenExceptions: [] },
    shifts: monthDates('2026-10').flatMap(date => employees.map(employee => ({ employeeId: employee.id, date, code: employee.id === 1 ? 'off' : 'open' }))),
  }
  assert.ok(validateSchedule(input).issues.some(issue => issue.date === '2026-10-01' && issue.text.includes('농산 오픈조 부족')))
  input.settings.produceOpenExceptions = ['2026-10-01']
  assert.ok(!validateSchedule(input).issues.some(issue => issue.date === '2026-10-01' && issue.text.includes('농산 오픈조 부족')))
})
test('agricultural employee and backup may both open', () => {
  const input = { ...base(), employees: structuredClone(employees).map(employee => ({ ...employee, produceQualified: employee.id === 4, produceBackup: employee.id === 5 })) }
  const date = '2026-02-02'
  const shifts = input.employees.map(employee => ({ employeeId: employee.id, date, code: employee.id === 4 ? 'off' : employee.id === 5 ? 'open' : 'close' }))
  let issues = validateSchedule({ ...input, shifts }).issues.filter(issue => issue.date === date)
  assert.ok(!issues.some(issue => issue.text.includes('농산 담당자 또는 대직자 오픈 근무 없음')))
  shifts.find(shift => shift.employeeId === 4).code = 'open'
  issues = validateSchedule({ ...input, shifts }).issues.filter(issue => issue.date === date)
  assert.equal(issues.some(issue => issue.text.includes('농산 대직자 오픈은 불필요')), false)
  shifts.find(shift => shift.employeeId === 4).code = 'off'
  shifts.find(shift => shift.employeeId === 5).code = 'close'
  issues = validateSchedule({ ...input, shifts }).issues.filter(issue => issue.date === date)
  assert.ok(issues.some(issue => issue.text.includes('농산 담당자 또는 대직자 오픈 근무 없음')))
})
test('agricultural coverage requires an opener only, without a closer requirement', () => {
  const input = { ...base(), employees: structuredClone(employees).map(employee => ({ ...employee, produceQualified: employee.id === 4 || employee.id === 5 })) }
  const date = '2026-02-02'
  const shifts = input.employees.map(employee => ({ employeeId: employee.id, date, code: employee.id === 4 || employee.id === 5 ? 'open' : 'close' }))
  const agriculturalIssues = validateSchedule({ ...input, shifts }).issues.filter(issue => issue.date === date && issue.text.includes('농산'))
  assert.equal(agriculturalIssues.length, 0)
})
test('regular staff cannot close on consecutive days, and the rule can be switched off', () => {
  const shifts = [cell(1, '2026-02-03', 'close'), cell(1, '2026-02-04', 'close')]
  assert.equal(closeRotationIssues(shifts).length, 1)
  assert.equal(closeRotationIssues(shifts, { noConsecutiveClose: false }).length, 0)
})
test('regular staff cannot pair a full day with a close shift on adjacent days', () => {
  const fullThenClose = [cell(1, '2026-02-03', 'full'), cell(1, '2026-02-04', 'close')]
  const closeThenFull = [cell(1, '2026-02-03', 'close'), cell(1, '2026-02-04', 'full')]
  assert.equal(closeRotationIssues(fullThenClose).length, 1)
  assert.equal(closeRotationIssues(closeThenFull).length, 1)
  assert.equal(closeRotationIssues(fullThenClose, { noFullCloseAdjacent: false }).length, 0)
  assert.equal(closeRotationIssues(closeThenFull, { noFullCloseAdjacent: false }).length, 0)
})
test('close rotation rules ignore contract staff and respect the previous month', () => {
  assert.equal(closeRotationIssues([cell(5, '2026-02-03', 'close'), cell(5, '2026-02-04', 'close')]).length, 0)
  const adjacentShifts = [cell(1, '2026-01-31', 'close')]
  assert.equal(closeRotationIssues([cell(1, '2026-02-01', 'close')], {}, { adjacentShifts }).length, 1)
})
test('one full-day functional worker satisfies functional coverage of two while headcount remains one', () => {
  const input = { ...base(), month: '2026-11', employees: employees.map(e => ({ ...e, dutyType: e.id <= 3 ? 'functional' : 'support' })), settings: { operations: { functionalMinOnDuty: 2 } } }
  const date = '2026-11-01'
  const shifts = input.employees.map(e => ({ employeeId: e.id, date, code: e.id === 1 ? 'full' : e.id <= 3 ? 'off' : 'open' }))
  assert.equal(validateSchedule({ ...input, shifts }).issues.some(i => i.date === date && /일반직 출근 부족|정규직 없음/.test(i.text)), false)
})
test('rotation validation includes a saved close shift on the first day of the next month', () => {
  const input = base()
  const shifts = [{ employeeId: 1, date: '2026-02-28', code: 'close' }]
  const adjacentShifts = [{ employeeId: 1, date: '2026-03-01', code: 'close' }]
  assert.ok(validateSchedule({ ...input, shifts, adjacentShifts }).issues.some(i => i.employeeId === 1 && i.date === '2026-03-01' && i.text.includes('마감 연속')))
})
test('종일근무 가능 설정은 오픈·마감이 모두 가능한 직원에게만 저장한다', () => {
  assert.equal(normalizeRules({ allowedShifts: ['open', 'close'], offRules: [], fullShift: true }).fullShift, true)
  assert.equal(normalizeRules({ allowedShifts: ['open'], offRules: [], fullShift: true }).fullShift, undefined)
  assert.equal(normalizeRules({ allowedShifts: ['open', 'close'], offRules: [] }).fullShift, undefined)
})
test('농산 오픈 최소 인원은 대직자 오픈도 인정하고 둘 다 없을 때만 알린다', () => {
  const team = structuredClone(employees).map(employee => ({ ...employee, produceQualified: employee.id === 4, produceBackup: employee.id === 5 }))
  const input = { month: '2026-12', employees: team, settings: { operations: { produceOpenCount: 1 } }, holidays: [] }
  const shifts = team.flatMap(employee => monthDates('2026-12').map(date => ({ employeeId: employee.id, date, code: employee.id === 5 && date !== '2026-12-02' ? 'open' : 'off' })))
  const warnings = validateSchedule({ ...input, shifts }).issues.filter(issue => issue.text.includes('농산 오픈조 부족'))
  assert.deepEqual(warnings.map(issue => issue.date), ['2026-12-02'])
})
