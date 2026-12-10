import test from 'node:test'
import assert from 'node:assert/strict'
import { fallbackMinimumWorkersForDate, generateSchedule, minimumWorkersForDate, monthDates, validateSchedule } from './planner.js'
import { employees, base, verify, winterInput } from './planner.fixtures.js'

test('November approved locks produce zero violations and zero staffing warnings across alternative seeds', async () => {
  const { readFileSync } = await import('node:fs')
  const input = JSON.parse(readFileSync(new URL('./fixtures/november-planning.json', import.meta.url)))
  for (const seed of [7717, 112446, 217175]) {
    const result = await generateSchedule({ ...input, seed })
    verify(input, result)
    assert.deepEqual(validateSchedule({ ...input, shifts: result.shifts }).warnings, [])
    for (const pinned of input.existingShifts) assert.equal(result.shifts.find(s => s.employeeId === pinned.employeeId && s.date === pinned.date)?.code, pinned.code)
    assert.equal(result.missedRequests.length, 0)
  }
})
test('조별 고정 모드는 짧은 계산 시간에서도 종일근무 가능 인원으로 월 휴무를 맞춘다', async () => {
  const input = winterInput([5, 6, 7, 8])
  input.employees = input.employees.map(employee => ({
    ...employee,
    dutyType: employee.employmentType === '정규직' ? 'functional' : 'support',
    produceQualified: employee.id === 2 || employee.id === 7,
    produceBackup: employee.id === 3,
  }))
  input.settings = {
    daysOffPairs: [{ employeeIds: [2, 7] }, { employeeIds: [4, 6] }],
    operations: { ...input.settings.operations, produceOpenCount: 1 },
  }
  const result = await generateSchedule({ ...input, restTimeLimit: 0.5 })
  assert.equal(result.error, undefined)
  const count = (id, code) => result.shifts.filter(shift => shift.employeeId === id && shift.code === code).length
  for (const employee of input.employees) assert.ok(count(employee.id, 'off') >= 11, `직원${employee.id} 휴무 ${count(employee.id, 'off')}일`)
  assert.equal(result.shifts.filter(shift => shift.code === 'full').length, 15)
})
test('조별 고정 모드는 휴무 부족이 불가피할 때도 짧은 시간 안에 부족분을 고르게 나눈다', async () => {
  const input = {
    month: '2027-01',
    employees: structuredClone(employees),
    settings: {
      daysOffPairs: [{ employeeIds: [2, 7] }, { employeeIds: [4, 6] }],
      operations: { fixShiftStaffing: true, weekdayOpenStaff: 3, weekdayCloseStaff: 2, weekendOpenStaff: 2, weekendCloseStaff: 2 },
    },
    holidays: ['2027-01-01'],
    existingShifts: [],
    mode: 'replace',
    lockedThroughDate: '2026-12-31',
    restTimeLimit: 0.5,
  }
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  const offCounts = input.employees.map(employee => result.shifts.filter(shift => shift.employeeId === employee.id && shift.code === 'off').length)
  for (const off of offCounts) assert.ok(off >= 10, `휴무 ${off}일`)
  const totalShortfall = offCounts.reduce((sum, off) => sum + Math.max(0, 11 - off), 0)
  assert.equal(totalShortfall, 4)
})
test('목표 인원 상한은 고정 근무를 유지하고 남는 인력을 휴무로 편성한다', async () => {
  const month = '2026-02'
  const dates = monthDates(month)
  const staff = employees.slice(0, 7)
  const existingShifts = dates.slice(1).flatMap((date, index) => staff.flatMap((employee, i) => {
    if (index > 0 && i >= 5) return []
    return [{ employeeId: employee.id, date, code: i < 2 ? 'open' : i < 5 ? 'close' : 'open', locked: true }]
  }))
  const operations = {
    capDailyStaffingAtTarget: true, weekdayTarget: 5, weekendTarget: 5, weekdayMinimum: 5, weekendMinimum: 5,
    monthlyRestMode: 'fixed', monthlyRestDays: 0, noConsecutiveClose: false, noFullCloseAdjacent: false,
    requireRegularEachShift: false, weekendRegularFullShift: false,
  }
  const input = { month, employees: staff, settings: { operations }, holidays: [], existingShifts, mode: 'rebalance', lockedThroughDate: '2026-01-31' }
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  const workers = date => result.shifts.filter(shift => shift.date === date && shift.code !== 'off').length
  assert.equal(workers(dates[0]), 5)
  assert.equal(workers(dates[1]), 7)
  assert.equal(workers(dates[2]), 5)
  const adjacentShifts = monthDates('2026-01').map((date, index) => ({ date, employeeId: staff[0].id, code: index === 0 ? 'off' : 'open' }))
  const validation = validateSchedule({ ...input, shifts: result.shifts, adjacentShifts })
  assert.deepEqual(validation.stats[0].previousRest, { target: 0, off: 1, missing: 0 })
  assert.equal(validation.stats[0].missing, 0)
  assert.ok(validation.warnings.some(issue => issue.date === dates[1] && issue.text.includes('목표 근무인원 초과')))
  assert.ok(validation.warnings.some(issue => issue.text.includes('기준휴무')))
})
test('time-limited alternatives never overlap all regular employees on a day off', async () => {
  const input = { ...base(), month: '2026-12', seed: 112446, alternativeSearch: true }
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  const regulars = input.employees.filter(employee => employee.employmentType === '정규직')
  for (const date of monthDates(input.month)) assert.ok(result.shifts.some(shift => shift.date === date && shift.code !== 'off' && regulars.some(employee => employee.id === shift.employeeId)), `${date} has all regular employees off`)
})
test('employment type staffing mode applies separate targets, floors, validation and generation', async () => {
  const operations = {
    ...base().settings.operations, staffingMode: 'employmentType',
    weekdayRegularTarget: 2, weekdayRegularMinimum: 1, weekdayContractTarget: 3, weekdayContractMinimum: 2,
    weekendRegularTarget: 2, weekendRegularMinimum: 1, weekendContractTarget: 2, weekendContractMinimum: 1,
  }
  assert.equal(minimumWorkersForDate('2026-02-02', [], operations), 5)
  assert.equal(fallbackMinimumWorkersForDate('2026-02-02', [], operations), 3)
  const date = '2026-02-02'
  const underContract = employees.map(employee => ({ employeeId: employee.id, date, code: employee.id <= 3 ? 'open' : employee.id === 4 ? 'close' : 'off' }))
  const validation = validateSchedule({ ...base(), settings: { ...base().settings, operations }, shifts: underContract })
  assert.ok(validation.issues.some(issue => issue.text.includes(`${date} 계약직 업무 최소 인원 미충족`)))
  const input = { ...base(), settings: { ...base().settings, operations } }
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  const day = result.shifts.filter(shift => shift.date === date && ['open', 'close', 'full'].includes(shift.code))
  assert.ok(day.filter(shift => employees.find(employee => employee.id === shift.employeeId).employmentType === '정규직').length >= 1)
  assert.ok(day.filter(shift => employees.find(employee => employee.id === shift.employeeId).employmentType === '계약직').length >= 2)
  assert.deepEqual(validateSchedule({ ...input, shifts: result.shifts }).issues, [])
})
test('cross-month week includes already assigned adjacent rest', async () => {
  const input = base()
  input.adjacentShifts = input.employees.flatMap(e => ['2026-01-30', '2026-01-31'].map(date => ({ employeeId: e.id, date, code: 'off' })))
  const result = await generateSchedule(input)
  verify(input, result)
  assert.ok(!validateSchedule({ ...input, shifts: result.shifts }).pending.some(p => p.text.includes('2026-01-26')))
})
test('generated schedules never give regular staff consecutive closes or full/close pairs', async () => {
  const input = base()
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  const regular = new Set(input.employees.filter(employee => employee.employmentType === '정규직').map(employee => employee.id))
  const byKey = new Map(result.shifts.map(shift => [`${shift.employeeId}:${shift.date}`, shift.code]))
  const dates = monthDates(input.month)
  for (const id of regular) for (let i = 1; i < dates.length; i++) {
    const previous = byKey.get(`${id}:${dates[i - 1]}`)
    const current = byKey.get(`${id}:${dates[i]}`)
    assert.ok(!(previous === 'close' && current === 'close'), `${id} closes on ${dates[i - 1]} and ${dates[i]}`)
    assert.ok(!((previous === 'full' && current === 'close') || (previous === 'close' && current === 'full')), `${id} full/close pair on ${dates[i]}`)
  }
})
