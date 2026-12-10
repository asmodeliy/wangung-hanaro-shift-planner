import test from 'node:test'
import assert from 'node:assert/strict'
import { generateSchedule, monthDates, validateSchedule } from './planner.js'
import { employees, allowRegularOverlap, base, verify } from './planner.fixtures.js'

test('계약직이 일반직 업무를 맡으면 직무별 최소 인원에서 일반직으로만 계산한다', async () => {
  const date = '2026-02-02'
  const staff = employees.map(employee => ({ ...employee, dutyType: employee.id <= 3 || employee.id === 7 ? 'functional' : 'support' }))
  const operations = { ...base().settings.operations, staffingMode: 'employmentType', weekdayRegularTarget: 2, weekdayRegularMinimum: 2, weekdayContractTarget: 2, weekdayContractMinimum: 2, weekendRegularTarget: 1, weekendRegularMinimum: 1, weekendContractTarget: 1, weekendContractMinimum: 1 }
  const assigned = staff.map(employee => ({ employeeId: employee.id, date, code: [1, 4].includes(employee.id) ? 'open' : [5, 7].includes(employee.id) ? 'close' : 'off', locked: true }))
  const input = allowRegularOverlap({ ...base(), employees: staff, settings: { ...base().settings, operations }, existingShifts: assigned, mode: 'rebalance', lockedThroughDate: '2026-01-31' })
  const validation = validateSchedule({ ...input, shifts: assigned })
  assert.equal(validation.issues.some(issue => issue.date === date && issue.text.includes('업무 최소 인원 미충족')), false)
  const withoutFunctionalContract = assigned.map(shift => shift.employeeId === 7 ? { ...shift, code: 'off' } : shift)
  assert.ok(validateSchedule({ ...input, shifts: withoutFunctionalContract }).issues.some(issue => issue.date === date && issue.text.includes('일반직 업무 최소 인원 미충족')))
  const onlyOneSupport = assigned.map(shift => shift.employeeId === 5 ? { ...shift, code: 'off' } : shift)
  assert.ok(validateSchedule({ ...input, shifts: onlyOneSupport }).issues.some(issue => issue.date === date && issue.text.includes('계약직 업무 최소 인원 미충족')))
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  assert.equal(validateSchedule({ ...input, shifts: result.shifts }).issues.some(issue => issue.date === date && issue.text.includes('업무 최소 인원 미충족')), false)
})
test('fill mode retains every prior work and rest assignment', async () => {
  const input = base()
  const first = await generateSchedule(input)
  const existingShifts = first.shifts.filter((_, i) => i % 3 === 0)
  const result = await generateSchedule({ ...input, mode: 'fill', existingShifts })
  verify(input, result)
  for (const prior of existingShifts) assert.deepEqual(result.shifts.find(s => s.employeeId === prior.employeeId && s.date === prior.date), prior)
})
test('정규직 미래 고정휴무가 겹치면 날짜와 직원을 표시하며 관리자가 제한을 끌 수 있다', async () => {
  const input = base()
  input.settings.operations.requireRegularEachShift = false
  input.mode = 'fill'
  input.lockedThroughDate = '2026-01-31'
  input.existingShifts = [1, 2].map(employeeId => ({ employeeId, date: '2026-02-05', code: 'off' }))
  const conflicts = () => validateSchedule({ ...input, shifts: [] }).issues.filter(issue => issue.code === 'simultaneousRegularRest')
  assert.match((await generateSchedule(input)).error, /2026-02-05 직원1·직원2 정규직 동시휴무 금지와 고정휴무 충돌/)
  assert.equal(conflicts().length, 1)
  input.settings.operations.preventSimultaneousRegularRest = false
  assert.equal(conflicts().length, 0)
})
test('baseline covers both regular shifts, exact monthly quota and weekly minimum', async () => {
  const input = base()
  const result = await generateSchedule(input)
  verify(input, result)
  const regulars = input.employees.filter(employee => employee.employmentType === '정규직')
  for (const date of monthDates(input.month).filter(date => [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay()))) assert.ok(result.shifts.filter(shift => shift.date === date && shift.code === 'full' && regulars.some(employee => employee.id === shift.employeeId)).length <= 1)
  for (const saturday of monthDates(input.month).filter(date => new Date(`${date}T00:00:00Z`).getUTCDay() === 6)) {
    const sunday = new Date(`${saturday}T00:00:00Z`)
    sunday.setUTCDate(sunday.getUTCDate() + 1)
    const sundayKey = sunday.toISOString().slice(0, 10)
    if (monthDates(input.month).includes(sundayKey)) {
      const saturdayFull = result.shifts.find(shift => shift.date === saturday && shift.code === 'full')
      const sundayFull = result.shifts.find(shift => shift.date === sundayKey && shift.code === 'full')
      if (saturdayFull && sundayFull) assert.notEqual(saturdayFull.employeeId, sundayFull.employeeId, `${saturdayFull?.employeeId} must not work full shifts both ${saturday} and ${sundayKey}`)
    }
  }
})
test('nine approved wishes cannot exceed an eight-day monthly rest quota', async () => {
  const input = { ...base(), requests: Array.from({ length: 9 }, (_, i) => ({ employeeId: 4, date: `2026-02-${String(i + 1).padStart(2, '0')}`, status: 'approved' })) }
  const result = await generateSchedule(input)
  verify(input, result)
  assert.ok(result.missedRequests.length >= 1)
})
test('종일은 하루에 한 명만 배정한다 (전체 인원 기준)', async () => {
  const input = base()
  const result = await generateSchedule(input)
  verify(input, result)
  for (const date of monthDates(input.month)) {
    assert.ok(result.shifts.filter(shift => shift.date === date && shift.code === 'full').length <= 1, `${date} should have at most one full shift`)
  }
  const shifts = monthDates(input.month).flatMap(date => input.employees.map(employee => ({ employeeId: employee.id, date, code: employee.id === 1 && date === '2026-02-07' ? 'full' : employee.id === 2 && date === '2026-02-07' ? 'full' : 'off' })))
  const issues = validateSchedule({ ...input, shifts }).issues.map(issue => issue.text)
  assert.ok(issues.some(text => text.includes('2026-02-07 종일근무 2명')), `expected global full-day limit issue, got: ${issues.join(' | ')}`)
})
test('conflicting locked days off report their dates instead of returning a broken fallback', async () => {
  const input = { ...base(), mode: 'rebalance', existingShifts: [2, 7].map(employeeId => ({ employeeId, date: '2026-02-05', code: 'off', locked: 1 })) }
  const result = await generateSchedule(input)
  assert.match(result.error, /2026-02-05.*고정휴무 충돌/)
  assert.equal(result.shifts, undefined)
})
