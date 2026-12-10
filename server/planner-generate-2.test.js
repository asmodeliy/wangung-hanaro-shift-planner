import test from 'node:test'
import assert from 'node:assert/strict'
import { generateSchedule, isRequiredOff, monthDates, validateSchedule } from './planner.js'
import { employees, allowRegularOverlap, base, verify, winterInput } from './planner.fixtures.js'

test('October staffing never drops below the relaxed threshold when three people can cover a fixed Sunday', async () => {
  const fixedDay = '2026-10-17'
  const existingShifts = employees.map(employee => ({ employeeId: employee.id, date: fixedDay, code: employee.id === 1 || employee.id === 3 || employee.id === 4 || employee.id === 5 ? 'off' : employee.id === 6 ? 'open' : 'close', locked: true }))
  const input = allowRegularOverlap({ ...base(), month: '2026-10', mode: 'rebalance', lockedThroughDate: '2026-10-08', existingShifts })
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  assert.equal(result.shifts.filter(shift => shift.date === fixedDay && ['open', 'close', 'full'].includes(shift.code)).length, 3)
  assert.equal(result.warnings.some(warning => warning.includes(`${fixedDay} 최소 근무인원 미충족`)), false)
  const belowFallback = employees.map(employee => ({ employeeId: employee.id, date: fixedDay, code: employee.id === 1 ? 'open' : employee.id === 7 ? 'close' : 'off' }))
  assert.ok(validateSchedule({ ...input, shifts: belowFallback }).issues.some(issue => issue.text === `${fixedDay} 최소 근무인원 미충족 (2명 / 완화 기준 3명)`))
})
test('rebalance keeps locked cells and prioritizes regular coverage on requested dates', async () => {
  const input = { ...base(), month: '2026-10', lockedThroughDate: '2026-10-08' }
  const initial = await generateSchedule(input)
  const locked = initial.shifts.filter(s => s.date <= input.lockedThroughDate || (s.employeeId === 1 && s.date === '2026-10-10')).map(s => ({ ...s, locked: s.date > input.lockedThroughDate }))
  const result = await generateSchedule({ ...input, mode: 'rebalance', existingShifts: locked, prioritizeRegularCoverageDates: ['2026-10-10', '2026-10-16', '2026-10-21'] })
  verify(input, result)
  for (const prior of locked) assert.equal(result.shifts.find(s => s.employeeId === prior.employeeId && s.date === prior.date)?.code, prior.code)
  for (const date of ['2026-10-10', '2026-10-16', '2026-10-21']) for (const code of ['open', 'close']) {
    assert.ok(result.shifts.some(s => s.date === date && [code, 'full'].includes(s.code) && employees.find(e => e.id === s.employeeId)?.employmentType === '정규직'))
  }
})
test('조별 고정 모드는 평일과 주말·공휴일의 오픈·마감 인원을 각각 맞춘다', async () => {
  const month = '2026-02'
  const dates = monthDates(month)
  const holidays = ['2026-02-02']
  const openDates = ['2026-02-01', holidays[0], '2026-02-03']
  const operations = { fixShiftStaffing: true, requireRegularEachShift: false, noConsecutiveClose: false, noFullCloseAdjacent: false }
  const existingShifts = dates.filter(date => !openDates.includes(date)).flatMap(date =>
    employees.map((employee, i) => ({ date, employeeId: employee.id, code: i < 2 ? 'open' : i < 4 ? 'close' : 'off', locked: true })))
  const input = { month, employees, settings: { operations }, holidays, existingShifts, mode: 'rebalance', lockedThroughDate: '2026-01-31' }
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  for (const [date, open] of openDates.map((date, index) => [date, index < 2 ? 2 : 3])) {
    const codes = result.shifts.filter(shift => shift.date === date).map(shift => shift.code)
    assert.equal(codes.filter(code => code === 'open').length, open)
    assert.equal(codes.filter(code => code === 'close').length, 2)
    assert.equal(codes.filter(code => code === 'off').length, 7 - open - 2)
  }
  const validation = validateSchedule({ ...input, shifts: result.shifts })
  assert.ok(validation.warnings.some(issue => issue.text.includes('2026-02-04 오픈 고정 인원 불일치')))
  assert.ok(!validation.issues.some(issue => openDates.includes(issue.date) && issue.text.includes('고정 인원 불일치')))
  const pinned = employees.slice(0, 3).map(employee => ({ employeeId: employee.id, date: holidays[0], code: 'open', locked: true }))
  const conflict = await generateSchedule({ ...input, existingShifts: [...existingShifts, ...pinned] })
  assert.match(conflict.error, /2026-02-02 오픈 고정 근무 3명 \/ 기준 2명/)
})
test('turning off the weekend regular full-shift rule disables generated full shifts', async () => {
  const input = base()
  input.settings.operations.weekendRegularFullShift = false
  const result = await generateSchedule(input)
  verify(input, result)
  assert.equal(result.shifts.filter(shift => shift.code === 'full').length, 0)
})
test('employee recurring weekdays and allowed shift types are mandatory', async () => {
  const input = base()
  input.employees[5].workRules.offRules = [{ weekday: 5, occurrences: [2, 4] }, { weekday: 0, occurrences: [2, 4] }]
  input.employees[3].workRules.offRules = [{ weekday: 0, occurrences: [1, 3, 5] }]
  input.employees[4].workRules.allowedShifts = ['open']
  const result = await generateSchedule(input)
  verify(input, result)
  for (const employee of input.employees) for (const shift of result.shifts.filter(s => s.employeeId === employee.id)) {
    if (isRequiredOff(employee, shift.date)) assert.equal(shift.code, 'off')
    if (shift.code === 'full') assert.ok(['open', 'close'].every(code => employee.workRules.allowedShifts.includes(code)))
    else if (shift.code !== 'off') assert.ok(employee.workRules.allowedShifts.includes(shift.code))
  }
})
test('이미 종일이 두 명인 지난 날짜가 있어도 남은 날짜는 편성한다', async () => {
  const input = base()
  input.lockedThroughDate = '2026-02-07'
  input.existingShifts = [1, 2].map(employeeId => ({ employeeId, date: '2026-02-07', code: 'full' }))
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  for (const date of monthDates(input.month).filter(date => date > input.lockedThroughDate)) {
    assert.ok(result.shifts.filter(shift => shift.date === date && shift.code === 'full').length <= 1, `${date} should have at most one full shift`)
  }
  const checked = validateSchedule({ ...input, shifts: result.shifts })
  assert.equal(checked.issues.some(issue => issue.text.includes('종일근무 2명')), false)
  assert.ok(checked.warnings.some(issue => issue.text.includes('2026-02-07 종일근무 2명')))
})
test('휴무 확보 계산이 시간 초과되면 휴무가 사라진 표 대신 오류를 돌려준다', async () => {
  const result = await generateSchedule({ ...winterInput([5, 6, 7, 8]), restTimeLimit: 0.001 })
  assert.match(result.error, /월 휴무를 지키는 근무표를 찾지 못했습니다/)
  assert.equal(result.shifts, undefined)
})
