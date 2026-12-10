import test from 'node:test'
import assert from 'node:assert/strict'
import { fallbackMinimumWorkersForDate, generateSchedule, minimumWorkersForDate, monthDates, validateSchedule } from './planner.js'
import { employees, base, verify, winterInput } from './planner.fixtures.js'

test('종일근무 가능 직원에게만 필요한 만큼 종일을 배정해 월 휴무를 맞춘다', async () => {
  const input = winterInput([5, 6, 7, 8])
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  assert.equal(result.targetRestDays, 11)
  const count = (id, code) => result.shifts.filter(shift => shift.employeeId === id && shift.code === code).length
  for (const employee of input.employees) assert.ok(count(employee.id, 'off') >= 11, `직원${employee.id} 휴무 ${count(employee.id, 'off')}일`)
  for (const employee of input.employees.slice(0, 4)) assert.equal(count(employee.id, 'full'), 0)
  // 필요한 175칸을 8명 × 20일로 채우려면 종일 15회면 충분하다.
  assert.equal(result.shifts.filter(shift => shift.code === 'full').length, 15)
  assert.ok(!validateSchedule({ ...input, shifts: result.shifts }).issues.some(issue => /종일|고정 인원|기준휴무/.test(issue.text)))
})
test('정규직 동시휴무 제한은 채용 구분을 따르고 고정된 지난 휴무는 경고로 표시한다', async () => {
  const input = base()
  input.employees[0].dutyType = 'support'
  input.employees[3].dutyType = 'functional'
  input.settings.operations = {
    ...input.settings.operations, requireRegularEachShift: false, noConsecutiveClose: false,
    noFullCloseAdjacent: false, monthlyRestMode: 'fixed', monthlyRestDays: 1, functionalMinOnDuty: 0,
  }
  const past = '2026-02-01'
  const future = '2026-02-03'
  const off = (employeeId, date) => ({ employeeId, date, code: 'off' })
  input.lockedThroughDate = past
  input.existingShifts = [off(1, past), off(2, past), off(4, past)]
  input.requests = [1, 2, 3].map(employeeId => ({ employeeId, date: future, status: 'approved' }))
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  assert.deepEqual(result.shifts.filter(shift => shift.date === past && [1, 2, 4].includes(shift.employeeId)), input.existingShifts)
  for (const date of monthDates(input.month).slice(1)) {
    assert.ok(result.shifts.filter(shift => shift.date === date && shift.employeeId <= 3 && shift.code === 'off').length <= 1, date)
  }
  const validation = validateSchedule({ ...input, shifts: result.shifts })
  assert.ok(validation.stats.every(stat => stat.off === 1))
  assert.equal(validation.issues.filter(issue => issue.code === 'simultaneousRegularRest').length, 0)
  assert.match(validation.warnings.find(issue => issue.code === 'simultaneousRegularRest')?.text ?? '', /직원1·직원2/)
  assert.ok(!validateSchedule({ ...input, shifts: [off(1, future), off(4, future)] }).issues.some(issue => issue.code === 'simultaneousRegularRest'))
})
test('조별 고정 모드는 정규직이 적어도 월 휴무를 정규직 오픈·마감 배치보다 먼저 지킨다', async () => {
  const team = structuredClone(employees).map(employee => ({
    ...employee, employmentType: employee.id <= 2 ? '정규직' : '계약직', produceQualified: employee.id === 1, produceBackup: employee.id === 3,
  }))
  const input = { month: '2026-12', employees: team, settings: { daysOffPairs: [], operations: { fixShiftStaffing: true, produceOpenCount: 1 } }, holidays: ['2026-12-25'], existingShifts: [], mode: 'replace', lockedThroughDate: '2026-11-30' }
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  for (const employee of team) {
    const rest = result.shifts.filter(shift => shift.employeeId === employee.id && shift.code === 'off').length
    assert.ok(rest >= result.targetRestDays, `직원${employee.id} 휴무 ${rest}일`)
  }
  for (const date of monthDates(input.month)) assert.ok(result.shifts.some(shift => shift.date === date && shift.employeeId <= 2 && shift.code !== 'off'), date)
})
test('pending wishes cannot remove required regular coverage', async () => {
  const input = { ...base(), requests: [1, 2, 3].map(employeeId => ({ employeeId, date: '2026-02-05', status: 'pending' })) }
  const result = await generateSchedule(input)
  verify(input, result)
  assert.equal(result.missedRequests.length, 2)
})
test('weekday and holiday targets are five and four, with fallback-only staffing warnings', async () => {
  assert.equal(minimumWorkersForDate('2026-09-30'), 5)
  assert.equal(fallbackMinimumWorkersForDate('2026-09-30'), 4)
  assert.equal(minimumWorkersForDate('2026-10-08', ['2026-10-09']), 5)
  assert.equal(minimumWorkersForDate('2026-10-09', ['2026-10-09']), 4)
  assert.equal(minimumWorkersForDate('2026-10-10', ['2026-10-09']), 4)
  assert.equal(fallbackMinimumWorkersForDate('2026-10-08', ['2026-10-09']), 4)
  assert.equal(fallbackMinimumWorkersForDate('2026-10-10', ['2026-10-09']), 3)
  assert.equal(minimumWorkersForDate('2026-11-02', ['2026-11-03']), 5)
  assert.equal(minimumWorkersForDate('2026-11-01', ['2026-11-03']), 4)
  assert.equal(minimumWorkersForDate('2026-11-03', ['2026-11-03']), 4)
  assert.equal(fallbackMinimumWorkersForDate('2026-11-03', ['2026-11-03']), 3)
  const fixedDay = '2026-10-12'
  const existingShifts = employees.map(employee => ({ employeeId: employee.id, date: fixedDay, code: employee.id <= 3 ? 'off' : employee.id % 2 === 0 ? 'open' : 'close', locked: true }))
  const input = { ...base(), month: '2026-10', holidays: ['2026-10-09'], mode: 'rebalance', lockedThroughDate: '2026-10-08', existingShifts }
  const result = await generateSchedule(input)
  assert.match(result.error, /2026-10-12 정규직 전원이 고정휴무/)
  assert.equal(result.shifts, undefined)
})
test('conflicting store staffing rules produce a best-effort schedule and identify the shortfalls', async () => {
  const input = {
    ...base(), month: '2026-10', holidays: ['2026-10-03', '2026-10-09'],
    employees: employees.map((employee, index) => ({ ...employee, dutyType: index < 3 ? 'functional' : 'support', produceQualified: false })),
    settings: {
      daysOffPairs: [{ employeeIds: [5, 6] }], weeklyRestPolicy: 'minimum',
      operations: { weekdayTarget: 5, weekendTarget: 4, weekdayMinimum: 4, weekendMinimum: 3, functionalMinOnDuty: 2, supportMaxOff: 2, produceOpenCount: 0, requireRegularEachShift: true },
    },
    mode: 'fill', lockedThroughDate: '2026-10-08',
    existingShifts: [{ employeeId: 3, date: '2026-10-19', code: 'open' }],
  }
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  assert.equal(result.shifts.length, 7 * 31)
  assert.equal(result.shifts.find(shift => shift.employeeId === 3 && shift.date === '2026-10-19').code, 'open')
  const validation = validateSchedule({ ...input, shifts: result.shifts })
  assert.equal(result.warnings.some(warning => warning.includes('기준휴무')), validation.issues.some(issue => issue.text.includes('기준휴무')))
  assert.equal(result.warnings.some(warning => warning.includes('권장 근무인원')), validation.warnings.some(warning => warning.text.includes('권장 근무인원')))
  assert.ok(!result.warnings.some(warning => warning.includes('동시에 만족할 수 없습니다')))
})
test('manager priority weights from disabled to maximum produce complete valid plans', async () => {
  for (const weight of [0, 100]) {
    const input = {
      ...base(), requests: [
        { employeeId: 1, date: '2026-02-05', status: 'approved' },
        { employeeId: 2, date: '2026-02-06', status: 'pending' },
      ],
    }
    input.settings.operations = {
      ...input.settings.operations,
      approvedWishWeight: weight, pendingWishWeight: 100 - weight,
      weeklyRestBalanceWeight: weight, weekendRestFairnessWeight: weight,
      shiftRotationWeight: weight, openCloseBalanceWeight: weight,
    }
    verify(input, await generateSchedule(input))
  }
})
