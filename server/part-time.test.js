import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultPartTimeSchedule, expandPartTimeFixedShifts, formatPartTimeSchedule } from '../shared/part-time.mjs'
import { normalizeRules } from './planner.js'
import { compareAttendance } from './attendance.js'

test('파트타이머 고정 근무시간 규칙을 검증하고 요약 문구를 만든다', () => {
  const normalized = normalizeRules({
    allowedShifts: ['open', 'close'],
    offRules: [],
    partTimeSchedule: { start: '09:30', end: '17:30', breakMinutes: 60, weekdays: [5, 1, 3, 1], excludeHolidays: true },
  })
  assert.deepEqual(normalized.partTimeSchedule, {
    start: '09:30',
    end: '17:30',
    breakMinutes: 60,
    weekdays: [1, 3, 5],
    excludeHolidays: true,
  })
  assert.equal(formatPartTimeSchedule(defaultPartTimeSchedule), '평일 09:30–17:30 (휴게 60분)')
  assert.equal(formatPartTimeSchedule(normalized.partTimeSchedule), '월·수·금 09:30–17:30 (휴게 60분)')

  assert.throws(() => normalizeRules({
    allowedShifts: ['open'],
    offRules: [],
    partTimeSchedule: { start: '17:30', end: '09:30', breakMinutes: 60, weekdays: [1], excludeHolidays: true },
  }), /고정 근무시간/)

  assert.throws(() => normalizeRules({
    allowedShifts: ['open'],
    offRules: [],
    partTimeSchedule: { start: '09:30', end: '17:30', breakMinutes: 60, weekdays: [], excludeHolidays: true },
  }), /근무 요일/)
})

test('파트타이머 고정 근무시간은 지정 요일에 자동 채워지고 공휴일과 개별 수정을 반영한다', () => {
  const employees = [{
    id: 11,
    name: '서정애',
    dutyType: 'partTime',
    active: 1,
    resignedDate: null,
    workRules: { allowedShifts: ['open', 'close'], offRules: [], partTimeSchedule: defaultPartTimeSchedule },
  }]
  // 2026-12-24 (Thu), 2026-12-25 (Fri, Christmas), 2026-12-26 (Sat), 2026-12-28 (Mon), 2026-12-29 (Tue)
  const dates = ['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-28', '2026-12-29']
  const holidays = ['2026-12-25']
  const explicit = [
    { employeeId: 11, date: '2026-12-28', code: 'off', start: null, end: null, breakMinutes: null },
    { employeeId: 11, date: '2026-12-29', code: 'partTime', start: '10:00', end: '16:00', breakMinutes: 30 },
  ]
  const expanded = expandPartTimeFixedShifts({ employees, shifts: explicit, dates, holidays })
  const byDate = new Map(expanded.map(shift => [shift.date, shift]))

  assert.equal(byDate.get('2026-12-24')?.code, 'partTime')
  assert.equal(byDate.get('2026-12-24')?.start, '09:30')
  assert.equal(byDate.get('2026-12-24')?.end, '17:30')
  assert.equal(byDate.get('2026-12-24')?.breakMinutes, 60)
  assert.equal(byDate.get('2026-12-24')?.fixed, true)
  assert.equal(byDate.has('2026-12-25'), false)
  assert.equal(byDate.has('2026-12-26'), false)
  assert.equal(byDate.get('2026-12-28')?.code, 'off')
  assert.equal(byDate.get('2026-12-29')?.start, '10:00')
})

test('파트타이머 고정 근무시간은 등록 이전 기간의 과거 근태 비교에서 결근으로 잡지 않는다', () => {
  const employees = [{
    id: 11,
    name: '서정애',
    dutyType: 'partTime',
    active: 1,
    createdAt: '2026-12-16T03:00:00Z',
    workRules: { allowedShifts: ['open', 'close'], offRules: [], partTimeSchedule: defaultPartTimeSchedule },
  }]
  const shifts = expandPartTimeFixedShifts({
    employees,
    shifts: [],
    dates: ['2026-12-14', '2026-12-17'],
    holidays: [],
  })
  const result = compareAttendance({
    report: {
      from: '2026-12-14',
      to: '2026-12-17',
      importedRows: 1,
      attendance: [{ name: '서정애', normalizedName: '서정애', date: '2026-12-17', checkIn: '09:28', checkOut: '17:32' }],
    },
    employees,
    shifts,
    now: new Date('2026-12-18T00:00:00Z'),
  })
  assert.equal(result.rows.length, 1)
  assert.equal(result.rows[0].date, '2026-12-17')
  assert.equal(result.rows[0].status, '정상')
  assert.equal(result.rows[0].actualWorkMinutes, 424)
})
