// 형평성(오픈·마감 균형, 주말 휴무)은 다듬기 단계의 결과라, 이 파일만 계산 시간을 길게 준다.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fallbackMinimumWorkersForDate, generateSchedule, monthDates } from './planner.js'
import { base, employees, verify } from './planner.fixtures.js'

process.env.PLANNER_POLISH_SECONDS = '18'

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
test('alternative search produces distinct valid schedules across seeds', async () => {
  // 다양성 확인은 균형 최적화를 끝까지 돌릴 필요가 없다.
  process.env.PLANNER_POLISH_SECONDS = '8'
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
