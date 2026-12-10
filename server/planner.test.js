import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultRules, fallbackMinimumWorkersForDate, generateSchedule, isRequiredOff, minimumWorkersForDate, monthDates, normalizeRules, restTarget, validDate, validateSchedule, weekDates } from './planner.js'

const employees = Array.from({ length: 7 }, (_, i) => ({ id: i + 1, name: `직원${i + 1}`, employmentType: i < 3 ? '정규직' : '계약직', workRules: structuredClone(defaultRules) }))
// 정규직 동시휴무 제한보다 먼저 만든 고정 자료를 쓰는 테스트는 이 설정으로 해당 제한만 끈다.
const allowRegularOverlap = input => ({ ...input, settings: { ...input.settings, operations: { ...input.settings.operations, preventSimultaneousRegularRest: false } } })
const base = () => ({ month: '2026-02', employees: structuredClone(employees), settings: { daysOffPairs: [{ employeeIds: [2, 7] }], operations: { weekdayTarget: 3, weekendTarget: 3, weekdayMinimum: 3, weekendMinimum: 3 } }, holidays: [] })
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
test('조별 고정 모드의 한 달 편성은 남는 휴무를 직원에게 고르게 나눈다', async () => {
  const month = '2026-12'
  const input = { month, employees: structuredClone(employees), settings: { daysOffPairs: [], operations: { fixShiftStaffing: true } }, holidays: ['2026-12-25'], existingShifts: [], mode: 'replace', lockedThroughDate: '2026-11-30' }
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  assert.ok(!validateSchedule({ ...input, shifts: result.shifts }).issues.length)
  const rest = employees.map(employee => result.shifts.filter(shift => shift.employeeId === employee.id && shift.code === 'off').length)
  assert.ok(Math.max(...rest) - Math.min(...rest) <= 1, rest.join(','))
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
function verify(input, result) {
  assert.equal(result.error, undefined)
  assert.equal(result.shifts.length, input.employees.length * monthDates(input.month).length)
  assert.deepEqual(validateSchedule({ ...input, shifts: result.shifts }).issues, [])
  for (const employee of input.employees) assert.equal(result.shifts.filter(s => s.employeeId === employee.id && s.code === 'off').length, result.targetRestDays)
}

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
test('validator catches the same regular employee assigned full shifts on Saturday and Sunday', () => {
  const input = { ...base(), month: '2026-02' }
  const shifts = monthDates(input.month).flatMap(date => input.employees.map(employee => ({ employeeId: employee.id, date, code: employee.id === 1 && ['2026-02-07', '2026-02-08'].includes(date) ? 'full' : employee.id === 2 ? 'open' : employee.id === 3 ? 'close' : 'off' })))
  const result = validateSchedule({ ...input, shifts })
  assert.ok(result.issues.some(issue => issue.text.includes('2026-02-07~2026-02-08 직원1 주말 연속 종일근무')))
})
test('turning off the weekend regular full-shift rule disables generated full shifts', async () => {
  const input = base()
  input.settings.operations.weekendRegularFullShift = false
  const result = await generateSchedule(input)
  verify(input, result)
  assert.equal(result.shifts.filter(shift => shift.code === 'full').length, 0)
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
test('conflicting approved wishes are adjusted without breaking simultaneous-rest rule', async () => {
  const input = { ...base(), requests: [2, 7].map(employeeId => ({ employeeId, date: '2026-02-05', status: 'approved' })) }
  const result = await generateSchedule(input)
  verify(input, result)
  assert.equal(result.missedRequests.length, 1)
})
test('pending wishes cannot remove required regular coverage', async () => {
  const input = { ...base(), requests: [1, 2, 3].map(employeeId => ({ employeeId, date: '2026-02-05', status: 'pending' })) }
  const result = await generateSchedule(input)
  verify(input, result)
  assert.equal(result.missedRequests.length, 2)
})
test('time-limited alternatives never overlap all regular employees on a day off', async () => {
  const input = { ...base(), month: '2026-12', seed: 112446, alternativeSearch: true }
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  const regulars = input.employees.filter(employee => employee.employmentType === '정규직')
  for (const date of monthDates(input.month)) assert.ok(result.shifts.some(shift => shift.date === date && shift.code !== 'off' && regulars.some(employee => employee.id === shift.employeeId)), `${date} has all regular employees off`)
})
test('nine approved wishes cannot exceed an eight-day monthly rest quota', async () => {
  const input = { ...base(), requests: Array.from({ length: 9 }, (_, i) => ({ employeeId: 4, date: `2026-02-${String(i + 1).padStart(2, '0')}`, status: 'approved' })) }
  const result = await generateSchedule(input)
  verify(input, result)
  assert.ok(result.missedRequests.length >= 1)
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
test('fill mode retains every prior work and rest assignment', async () => {
  const input = base()
  const first = await generateSchedule(input)
  const existingShifts = first.shifts.filter((_, i) => i % 3 === 0)
  const result = await generateSchedule({ ...input, mode: 'fill', existingShifts })
  verify(input, result)
  for (const prior of existingShifts) assert.deepEqual(result.shifts.find(s => s.employeeId === prior.employeeId && s.date === prior.date), prior)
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
test('November default keeps the staffing floor and balances daily open and close teams', async () => {
  const input = { ...base(), month: '2026-11', holidays: ['2026-11-03'] }
  const result = await generateSchedule(input)
  assert.equal(result.error, undefined)
  for (const date of monthDates(input.month)) {
    const day = result.shifts.filter(shift => shift.date === date)
    const working = day.filter(shift => ['open', 'close', 'full'].includes(shift.code)).length
    const opens = day.filter(shift => shift.code === 'open').length
    const closes = day.filter(shift => shift.code === 'close').length
    assert.ok(working >= fallbackMinimumWorkersForDate(date, input.holidays, input.settings.operations), `${date} below fallback floor`)
    assert.ok(Math.abs(opens - closes) <= 1, `${date} open/close teams are imbalanced: ${opens}/${closes}`)
  }
})
test('November balancing compares weekend rest with the previous month', async () => {
  const priorOffDates = ['2026-10-03', '2026-10-04', '2026-10-10', '2026-10-11']
  const adjacentShifts = employees.flatMap(employee => priorOffDates.map(date => ({ employeeId: employee.id, date, code: employee.id === 1 ? 'off' : 'open' })))
  const input = { ...base(), month: '2026-11', holidays: [], adjacentShifts }
  const result = await generateSchedule(input)
  verify(input, result)
  const combinedWeekendOff = employees.map(employee => adjacentShifts.filter(shift => shift.employeeId === employee.id && shift.code === 'off').length + result.shifts.filter(shift => shift.employeeId === employee.id && shift.code === 'off' && [0, 6].includes(new Date(`${shift.date}T00:00:00Z`).getUTCDay())).length)
  assert.ok(Math.max(...combinedWeekendOff) - Math.min(...combinedWeekendOff) <= 3, `combined weekend rest is uneven: ${combinedWeekendOff.join(', ')}`)
})
test('fixed work is preserved and a contradictory required rest is reported without blocking generation', async () => {
  const input = base()
  input.employees[5].workRules.offRules = [{ weekday: 5, occurrences: [2, 4] }]
  const result = await generateSchedule({ ...input, mode: 'fill', existingShifts: [{ employeeId: 6, date: '2026-02-13', code: 'open' }] })
  assert.equal(result.error, undefined)
  assert.equal(result.shifts.find(shift => shift.employeeId === 6 && shift.date === '2026-02-13').code, 'open')
  assert.ok(result.warnings.some(warning => warning.includes('정기휴무 필요')))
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
test('cross-month week includes already assigned adjacent rest', async () => {
  const input = base()
  input.adjacentShifts = input.employees.flatMap(e => ['2026-01-30', '2026-01-31'].map(date => ({ employeeId: e.id, date, code: 'off' })))
  const result = await generateSchedule(input)
  verify(input, result)
  assert.ok(!validateSchedule({ ...input, shifts: result.shifts }).pending.some(p => p.text.includes('2026-01-26')))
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
test('앞으로의 고정칸에 종일이 두 명이면 날짜와 원인을 알려준다', async () => {
  const input = { ...base(), mode: 'fill', lockedThroughDate: '2026-01-31' }
  input.existingShifts = [1, 2].map(employeeId => ({ employeeId, date: '2026-02-14', code: 'full' }))
  const result = await generateSchedule(input)
  assert.match(result.error ?? '', /2026-02-14 .*종일근무 2명/)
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
test('alternative search produces distinct valid schedules across seeds', async () => {
  const input = base()
  const results = []
  for (const seed of [7717, 112466, 217215]) {
    const result = await generateSchedule({ ...input, seed, alternativeSearch: true })
    verify(input, result)
    results.push(result)
  }
  const signatures = new Set(results.map(result => result.shifts.map(shift => `${shift.employeeId}:${shift.date}:${shift.code}`).join('|')))
  assert.equal(signatures.size, results.length, 'alternative search should not return duplicate assignments')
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

const closeRotationIssues = (shifts, operations = {}, extra = {}) => {
  const input = { ...base(), settings: { ...base().settings, operations: { ...base().settings.operations, ...operations } }, ...extra }
  return validateSchedule({ ...input, shifts }).issues.filter(issue => /마감 연속|종일·마감/.test(issue.text))
}
const cell = (employeeId, date, code) => ({ employeeId, date, code })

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

test('conflicting locked days off report their dates instead of returning a broken fallback', async () => {
  const input = { ...base(), mode: 'rebalance', existingShifts: [2, 7].map(employeeId => ({ employeeId, date: '2026-02-05', code: 'off', locked: 1 })) }
  const result = await generateSchedule(input)
  assert.match(result.error, /2026-02-05.*고정휴무 충돌/)
  assert.equal(result.shifts, undefined)
})

test('one full-day functional worker satisfies functional coverage of two while headcount remains one', () => {
  const input = { ...base(), month: '2026-11', employees: employees.map(e => ({ ...e, dutyType: e.id <= 3 ? 'functional' : 'support' })), settings: { operations: { functionalMinOnDuty: 2 } } }
  const date = '2026-11-01'
  const shifts = input.employees.map(e => ({ employeeId: e.id, date, code: e.id === 1 ? 'full' : e.id <= 3 ? 'off' : 'open' }))
  assert.equal(validateSchedule({ ...input, shifts }).issues.some(i => i.date === date && /일반직 출근 부족|정규직 없음/.test(i.text)), false)
})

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

test('rotation validation includes a saved close shift on the first day of the next month', () => {
  const input = base()
  const shifts = [{ employeeId: 1, date: '2026-02-28', code: 'close' }]
  const adjacentShifts = [{ employeeId: 1, date: '2026-03-01', code: 'close' }]
  assert.ok(validateSchedule({ ...input, shifts, adjacentShifts }).issues.some(i => i.employeeId === 1 && i.date === '2026-03-01' && i.text.includes('마감 연속')))
})

const winterInput = (fullShiftIds, regulars = 2, size = 8) => {
  const team = Array.from({ length: size }, (_, i) => ({ id: i + 1, name: `직원${i + 1}`, employmentType: i < regulars ? '정규직' : '계약직', workRules: { ...structuredClone(defaultRules), ...(fullShiftIds.includes(i + 1) ? { fullShift: true } : {}) } }))
  const operations = { fixShiftStaffing: true, weekdayOpenStaff: 3, weekdayCloseStaff: 3, weekendOpenStaff: 2, weekendCloseStaff: 3 }
  return { month: '2027-01', employees: team, settings: { daysOffPairs: [], operations }, holidays: ['2027-01-01'], existingShifts: [], mode: 'replace', lockedThroughDate: '2026-12-31' }
}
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
test('휴무 확보 계산이 시간 초과되면 휴무가 사라진 표 대신 오류를 돌려준다', async () => {
  const result = await generateSchedule({ ...winterInput([5, 6, 7, 8]), restTimeLimit: 0.001 })
  assert.match(result.error, /월 휴무를 지키는 근무표를 찾지 못했습니다/)
  assert.equal(result.shifts, undefined)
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
