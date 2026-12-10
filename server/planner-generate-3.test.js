import test from 'node:test'
import assert from 'node:assert/strict'
import { generateSchedule, monthDates, validateSchedule, weekDates } from './planner.js'
import { employees, allowRegularOverlap, base, verify } from './planner.fixtures.js'

test('minimum staffing remains feasible while mandatory regular coverage is maintained', async () => {
  const input = { ...base(), month: '2026-10', holidays: ['2026-10-05', '2026-10-09'] }
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  const regularIds = input.employees.filter(employee => employee.employmentType === '정규직').map(employee => employee.id)
  for (const date of monthDates(input.month)) {
    const day = result.shifts.filter(s => s.date === date)
    assert.ok(day.filter(s => ['open', 'close', 'full'].includes(s.code)).length >= 3)
    assert.ok(day.some(s => regularIds.includes(s.employeeId) && s.code !== 'off'), `${date} has all regular employees off`)
  }
})
test('generated full shifts are limited to weekend regular employees once per week', async () => {
  const onlyEmployee = { ...structuredClone(employees[0]), dutyType: 'other' }
  const forcedFull = {
    month: '2026-02', employees: [onlyEmployee], holidays: [],
    settings: { daysOffPairs: [], operations: {
      minimumEmployeesForGeneration: 1, monthlyRestMode: 'fixed', monthlyRestDays: 0,
      weekdayTarget: 1, weekendTarget: 1, weekdayMinimum: 1, weekendMinimum: 1,
      functionalMinOnDuty: 0, supportMaxOff: 0, requireProduceOpener: false,
      allowFullShiftGeneration: true, weekendRegularFullShift: true, openCloseBalanceWeight: 0,
    } },
  }
  const result = await generateSchedule(base())
  verify(base(), result)
  const regularIds = new Set(employees.filter(employee => employee.employmentType === '정규직').map(employee => employee.id))
  for (const shift of result.shifts.filter(item => item.code === 'full')) {
    assert.ok(regularIds.has(shift.employeeId), 'contract employees cannot work full shifts')
    assert.ok([0, 6].includes(new Date(`${shift.date}T00:00:00Z`).getUTCDay()), 'full shifts cannot be assigned on weekdays')
  }
  for (const employee of employees.filter(item => item.employmentType === '정규직')) for (const week of new Set(monthDates('2026-02').map(date => weekDates(date)[0]))) {
    assert.ok(result.shifts.filter(item => item.employeeId === employee.id && item.code === 'full' && weekDates(item.date)[0] === week).length <= 1, `${employee.name} may work at most one full shift during ${week}`)
  }
  assert.ok(validateSchedule({ ...forcedFull, shifts: [{ employeeId: onlyEmployee.id, date: '2026-02-02', code: 'full' }] }).issues.some(issue => issue.text.includes('종일근무는 주말 정규직만')))

  const input = base()
  const disabledInput = { ...input, settings: { ...input.settings, operations: { ...input.settings.operations, allowFullShiftGeneration: false, weekendRegularFullShift: false } } }
  const disabled = await generateSchedule(disabledInput)
  verify(disabledInput, disabled)
  assert.equal(disabled.shifts.some(shift => shift.code === 'full'), false)
})
test('조별 고정 모드의 한 달 편성은 남는 휴무를 직원에게 고르게 나눈다', async () => {
  const month = '2026-12'
  const input = { month, employees: structuredClone(employees), settings: { daysOffPairs: [], operations: { fixShiftStaffing: true } }, holidays: ['2026-12-25'], existingShifts: [], mode: 'replace', lockedThroughDate: '2026-11-30' }
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  assert.ok(!validateSchedule({ ...input, shifts: result.shifts }).issues.length)
  const rest = employees.map(employee => result.shifts.filter(shift => shift.employeeId === employee.id && shift.code === 'off').length)
  assert.ok(Math.max(...rest) - Math.min(...rest) <= 1, rest.join(','))
})
test('conflicting approved wishes are adjusted without breaking simultaneous-rest rule', async () => {
  const input = { ...base(), requests: [2, 7].map(employeeId => ({ employeeId, date: '2026-02-05', status: 'approved' })) }
  const result = await generateSchedule(input)
  verify(input, result)
  assert.equal(result.missedRequests.length, 1)
})
test('regular-gap preference does not introduce avoidable coverage gaps', async () => {
  const input = allowRegularOverlap({
    ...base(), month: '2026-10', holidays: ['2026-10-05', '2026-10-09', '2026-10-12', '2026-10-26'],
    preferEmployeeOffOnRegularGap: { employeeId: 2, excludedDates: ['2026-10-17'] },
  })
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  const validation = validateSchedule({ ...input, shifts: result.shifts })
  assert.equal(validation.issues.some(issue => /정규직 없음/.test(issue.text)), false)
  verify(input, result)
})
test('fixed work is preserved and a contradictory required rest is reported without blocking generation', async () => {
  const input = base()
  input.employees[5].workRules.offRules = [{ weekday: 5, occurrences: [2, 4] }]
  const result = await generateSchedule({ ...input, mode: 'fill', existingShifts: [{ employeeId: 6, date: '2026-02-13', code: 'open' }] })
  assert.equal(result.error, undefined)
  assert.equal(result.shifts.find(shift => shift.employeeId === 6 && shift.date === '2026-02-13').code, 'open')
  assert.ok(result.warnings.some(warning => warning.includes('정기휴무 필요')))
})
test('앞으로의 고정칸에 종일이 두 명이면 날짜와 원인을 알려준다', async () => {
  const input = { ...base(), mode: 'fill', lockedThroughDate: '2026-01-31' }
  input.existingShifts = [1, 2].map(employeeId => ({ employeeId, date: '2026-02-14', code: 'full' }))
  const result = await generateSchedule(input)
  assert.match(result.error ?? '', /2026-02-14 .*종일근무 2명/)
})
