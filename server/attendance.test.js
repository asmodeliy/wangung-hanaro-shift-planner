import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareAttendance, recompareAttendance, selectAttendanceMonth } from './attendance.js'

test('월별 비교는 선택한 달의 실제 파일 범위와 원본 행 수만 사용한다', () => {
  const report = { from: '2026-10-30', to: '2026-12-01', importedRows: 5, attendance: [
    { date: '2026-10-30', rowCount: 1 },
    { date: '2026-11-03', rowCount: 2 },
    { date: '2026-11-16', rowCount: 1 },
    { date: '2026-12-01', rowCount: 1 },
  ] }
  const selected = selectAttendanceMonth(report, '2026-11')
  assert.equal(selected.from, '2026-11-03')
  assert.equal(selected.to, '2026-11-16')
  assert.equal(selected.importedRows, 3)
  assert.equal(selected.attendance.length, 2)
  assert.throws(() => selectAttendanceMonth(report, '2026-13'), /월/)
  assert.throws(() => selectAttendanceMonth(report, '2027-01'), /없습니다/)
  assert.equal(selectAttendanceMonth(report, ''), report)
})

test('attendance comparison exports scheduled overtime at the configured threshold and excludes shorter overtime', () => {
  const report = {
    from: '2026-11-01',
    to: '2026-11-02',
    importedRows: 2,
    attendance: [
      { name: '테스트 직원', normalizedName: '테스트직원', date: '2026-11-01', checkIn: '09:00', checkOut: '18:29' },
      { name: '테스트 직원', normalizedName: '테스트직원', date: '2026-11-02', checkIn: '09:00', checkOut: '18:30' },
    ],
  }
  const employees = [{ id: 1, name: '테스트 직원' }]
  const shifts = ['2026-11-01', '2026-11-02'].map(date => ({ employeeId: 1, date, code: 'open', start: '09:00', end: '18:00' }))

  const result = compareAttendance({ report, employees, shifts, overtimeThresholdMinutes: 30, now: new Date('2026-11-03T00:00:00Z') })

  assert.equal(result.counts.overtime, 1)
  assert.equal(result.counts.overtimeMinutes, 30)
  assert.deepEqual(result.overtime.map(row => ({ date: row.date, minutes: row.minutes })), [{ date: '2026-11-02', minutes: 30 }])
  assert.match(result.rows.find(row => row.date === '2026-11-02').status, /초과근무 30분/)
  assert.doesNotMatch(result.rows.find(row => row.date === '2026-11-01').status, /초과근무/)
})

test('attendance overtime threshold is adjustable, including zero minutes', () => {
  const report = {
    from: '2026-11-01', to: '2026-11-01', importedRows: 1,
    attendance: [{ name: '테스트 직원', normalizedName: '테스트직원', date: '2026-11-01', checkIn: '09:00', checkOut: '18:01' }],
  }
  const input = { report, employees: [{ id: 1, name: '테스트 직원' }], shifts: [{ employeeId: 1, date: '2026-11-01', code: 'open', start: '09:00', end: '18:00' }] }
  assert.equal(compareAttendance({ ...input, overtimeThresholdMinutes: 30 }).overtime.length, 0)
  assert.equal(compareAttendance({ ...input, overtimeThresholdMinutes: 0, overtimeRoundMinutes: 0 }).overtime[0].minutes, 1)
})

test('attendance overtime is rounded down to the configured unit before it is counted or exported', () => {
  const report = {
    from: '2026-11-01', to: '2026-11-03', importedRows: 3,
    attendance: [29, 59, 60].map((minutes, index) => {
      const total = 18 * 60 + minutes
      return {
        name: '테스트 직원', normalizedName: '테스트직원', date: `2026-11-0${index + 1}`,
        checkIn: '09:00', checkOut: `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`,
      }
    }),
  }
  const input = {
    report,
    employees: [{ id: 1, name: '테스트 직원' }],
    shifts: report.attendance.map(record => ({ employeeId: 1, date: record.date, code: 'open', start: '09:00', end: '18:00' })),
  }

  const rounded = compareAttendance({ ...input, overtimeThresholdMinutes: 30, overtimeRoundMinutes: 30 })
  assert.deepEqual(rounded.overtime.map(record => [record.date, record.minutes]), [['2026-11-02', 30], ['2026-11-03', 60]])
  assert.equal(rounded.counts.overtimeMinutes, 90)
  assert.equal(rounded.rows.find(row => row.date === '2026-11-02').actualOvertimeMinutes, 59)
  assert.equal(compareAttendance({ ...input, overtimeThresholdMinutes: 30, overtimeRoundMinutes: 0 }).overtime[0].minutes, 59)
})

test('saved attendance can be re-compared against the current schedule and rounding settings', () => {
  const savedResult = {
    from: '2026-11-01', to: '2026-11-01', importedRows: 1, graceMinutes: 5,
    overtimeThresholdMinutes: 30, overtimeRoundMinutes: 0,
    rows: [{ employeeId: 1, employeeName: '테스트 직원', date: '2026-11-01', scheduledCode: 'open', expectedStart: '09:00', expectedEnd: '17:00', actualStart: '09:00', actualEnd: '19:29', overtimeMinutes: 149, status: '초과근무 149분', severity: 'info' }],
    overtime: [], unmatched: [{ name: '미등록 직원', date: '2026-11-01', checkIn: '09:01', checkOut: '18:45', reason: '등록된 직원을 찾지 못했습니다.' }],
  }
  const current = recompareAttendance({
    savedResult,
    employees: [{ id: 1, name: '테스트 직원' }],
    shifts: [{ employeeId: 1, date: '2026-11-01', code: 'open', start: '09:00', end: '18:30' }],
    overtimeThresholdMinutes: 30, overtimeRoundMinutes: 30, now: new Date('2026-11-03T00:00:00Z'),
  })
  assert.equal(current.rows[0].expectedEnd, '18:30')
  assert.equal(current.rows[0].actualOvertimeMinutes, 59)
  assert.equal(current.rows[0].overtimeMinutes, 30)
  assert.equal(current.overtime[0].minutes, 30)
  assert.equal(current.graceMinutes, 5)
  assert.equal(current.unmatched[0].name, '미등록 직원')
})

test('실제 근무 수정은 계획을 보존하면서 지문 퇴근과 실제 근무 종료시각으로 시간외를 다시 계산한다', () => {
  const date = '2026-11-01'
  const employees = [{ id: 1, name: '직원' }]
  const shifts = [{ employeeId: 1, date, code: 'open', start: '08:00', end: '17:00' }]
  const report = { from: date, to: date, importedRows: 1, attendance: [{ name: '직원', normalizedName: '직원', date, checkIn: '11:00', checkOut: '20:45' }] }
  const savedResult = compareAttendance({ report, employees, shifts, overtimeRoundMinutes: 30 })
  assert.equal(savedResult.overtime[0].minutes, 210)
  const actualShifts = [{ employeeId: 1, date, code: 'close', start: '11:00', end: '20:00' }]
  const revised = recompareAttendance({ savedResult, employees, shifts, actualShifts, overtimeRoundMinutes: 30 })
  assert.equal(revised.rows[0].plannedCode, 'open')
  assert.equal(revised.rows[0].scheduledCode, 'close')
  assert.equal(revised.rows[0].actualEnd, '20:45')
  assert.equal(revised.overtime[0].expectedEnd, '20:00')
  assert.equal(revised.overtime[0].minutes, 30)
  assert.deepEqual(revised.actualShifts, [{ employeeId: 1, date, code: 'close' }])
  assert.equal(shifts[0].code, 'open')
  const nextDate = '2026-11-02'
  const extended = compareAttendance({
    report: { ...report, to: nextDate, attendance: [...report.attendance, { ...report.attendance[0], date: nextDate }] },
    employees, shifts, actualShifts, overtimeRoundMinutes: 30,
  })
  assert.equal(extended.rows[0].actualShiftEdited, true)
  assert.equal(extended.overtime[0].minutes, 30)
  assert.equal(extended.rows[1].actualShiftEdited, false)
  const reset = recompareAttendance({ savedResult: revised, employees, shifts, actualShifts: [], overtimeRoundMinutes: 30 })
  assert.equal(reset.overtime[0].minutes, 210)
  const noPunch = compareAttendance({ report: { ...report, attendance: [] }, employees, shifts, now: new Date('2026-11-03T00:00:00Z') })
  const rest = recompareAttendance({ savedResult: noPunch, employees, shifts, actualShifts: [{ employeeId: 1, date, code: 'off', start: null, end: null }] })
  assert.equal(rest.rows[0].scheduledCode, 'off')
  assert.equal(rest.rows[0].status, '휴무')
  assert.equal(rest.rows[0].actualShiftEdited, true)
})

test('Excel date and time serials retain wall-clock values across timezones and both Excel date systems', async () => {
  const XLSX = await import('@e965/xlsx')
  const { parseAttendanceWorkbook } = await import('./attendance.js')
  for (const date1904 of [false, true]) {
    const workbook = XLSX.utils.book_new()
    workbook.Workbook = { WBProps: { date1904 } }
    const date = Date.UTC(2026, 11, 1) / 86400000 + 25569 - (date1904 ? 1462 : 0)
    const sheet = XLSX.utils.aoa_to_sheet([['이름', '근무일자', '출근', '퇴근'], ['직원', date, 9 / 24, 18 / 24]])
    sheet.B2.z = 'yyyy-mm-dd'
    sheet.C2.z = sheet.D2.z = 'hh:mm'
    XLSX.utils.book_append_sheet(workbook, sheet, '근태')
    const report = parseAttendanceWorkbook(XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' }))
    assert.equal(report.from, '2026-12-01')
    assert.equal(report.attendance[0].checkIn, '09:00')
    assert.equal(report.attendance[0].checkOut, '18:00')
  }
})

test('a saved punch cannot be reassigned to a different employee with the same name', () => {
  const date = '2026-11-01'
  const result = compareAttendance({
    report: { from: date, to: date, attendance: [{ employeeId: 1, name: '동명', normalizedName: '동명', date, checkOut: '19:30' }] },
    employees: [{ id: 2, name: '동명' }],
    shifts: [{ employeeId: 2, date, code: 'open', start: '08:00', end: '17:00' }],
  })
  assert.equal(result.unmatched.length, 1)
  assert.equal(result.overtime.length, 0)
})

test('자정 이후 익일 퇴근 기록은 조기퇴근이 아니라 초과근무로 계산한다', async () => {
  const XLSX = await import('@e965/xlsx')
  const { parseAttendanceWorkbook } = await import('./attendance.js')
  const date = '2026-12-14'
  const employees = [
    { id: 1, name: '김은주' },
    { id: 2, name: '차용호' },
    { id: 3, name: '정지희' },
  ]
  const shifts = [
    { employeeId: 1, date, code: 'close', start: '11:00', end: '20:00' },
    { employeeId: 2, date, code: 'open', start: '08:00', end: '17:00' },
    { employeeId: 3, date, code: 'open', start: '08:00', end: '17:00' },
  ]
  const workbook = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([
    ['이름', '근무일자', '출근', '퇴근'],
    ['김은주', date, '10:38', '20:00'],
    ['김은주', date, '', '01:09'],
    ['차용호', date, '07:53', '01:12'],
    ['정지희', date, '08:00', '16:00'],
  ])
  XLSX.utils.book_append_sheet(workbook, sheet, '근태')
  const parsed = parseAttendanceWorkbook(XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' }))
  assert.equal(parsed.attendance.find(row => row.name === '김은주').checkOut, '01:09')

  const result = compareAttendance({ report: parsed, employees, shifts, overtimeThresholdMinutes: 30, overtimeRoundMinutes: 30 })
  const closeRow = result.rows.find(row => row.employeeName === '김은주')
  assert.equal(closeRow.earlyMinutes, 0)
  assert.equal(closeRow.actualOvertimeMinutes, 309)
  assert.equal(closeRow.overtimeMinutes, 300)
  assert.equal(closeRow.actualEndNextDay, true)
  assert.doesNotMatch(closeRow.status, /조기퇴근/)
  assert.match(closeRow.status, /초과근무 300분/)

  const openRow = result.rows.find(row => row.employeeName === '차용호')
  assert.equal(openRow.earlyMinutes, 0)
  assert.equal(openRow.actualOvertimeMinutes, 492)
  assert.equal(openRow.overtimeMinutes, 480)
  assert.equal(openRow.actualEndNextDay, true)

  const earlyRow = result.rows.find(row => row.employeeName === '정지희')
  assert.equal(earlyRow.earlyMinutes, 60)
  assert.equal(earlyRow.actualEndNextDay, undefined)
  assert.match(earlyRow.status, /조기퇴근 60분/)

  const missingIn = compareAttendance({
    report: { from: date, to: date, attendance: [{ name: '김은주', normalizedName: '김은주', date, checkIn: null, checkOut: '01:09' }] },
    employees: [{ id: 1, name: '김은주' }],
    shifts: [{ employeeId: 1, date, code: 'open', start: '08:00', end: '17:00' }],
    now: new Date('2026-12-16T00:00:00Z'),
  })
  assert.equal(missingIn.rows[0].earlyMinutes, 0)
  assert.equal(missingIn.rows[0].actualOvertimeMinutes, 489)
  assert.equal(missingIn.rows[0].actualEndNextDay, true)
})

test('퇴사자는 퇴사일 이후 근태 비교에서 제외되고, 퇴사일 미지정 퇴사자는 출근 기록 없는 날을 제외한다', () => {
  const employees = [
    { id: 1, name: '이화진', active: 0, resignedDate: '2026-11-30' },
    { id: 2, name: '미지정퇴사', active: 0, resignedDate: null },
  ]
  const shifts = [
    { employeeId: 1, date: '2026-11-30', code: 'open', start: '08:00', end: '17:00' },
    { employeeId: 1, date: '2026-12-01', code: 'open', start: '08:00', end: '17:00' },
    { employeeId: 2, date: '2026-11-30', code: 'close', start: '11:00', end: '20:00' },
    { employeeId: 2, date: '2026-12-01', code: 'close', start: '11:00', end: '20:00' },
  ]
  const report = {
    from: '2026-11-30',
    to: '2026-12-01',
    importedRows: 3,
    attendance: [
      { name: '이화진', normalizedName: '이화진', date: '2026-11-30', checkIn: '07:55', checkOut: '17:05' },
      { name: '이화진', normalizedName: '이화진', date: '2026-12-01', checkIn: '07:55', checkOut: '17:05' },
      { name: '미지정퇴사', normalizedName: '미지정퇴사', date: '2026-11-30', checkIn: '10:55', checkOut: '20:02' },
    ],
  }
  const result = compareAttendance({ report, employees, shifts, now: new Date('2026-12-16T00:00:00Z') })
  assert.deepEqual(
    result.rows.map(row => [row.employeeName, row.date]),
    [['미지정퇴사', '2026-11-30'], ['이화진', '2026-11-30']],
  )
  assert.equal(result.unmatched.length, 0)
})

test('근태 비교 결과와 시간외 목록에 채용 구분이 포함되어 정규직·계약직 분리 조회가 가능하다', () => {
  const date = '2026-12-10'
  const result = compareAttendance({
    report: {
      from: date,
      to: date,
      importedRows: 2,
      attendance: [
        { name: '정규직원', normalizedName: '정규직원', date, checkIn: '08:00', checkOut: '18:00' },
        { name: '계약직원', normalizedName: '계약직원', date, checkIn: '08:30', checkOut: '18:30' },
      ],
    },
    employees: [
      { id: 1, name: '정규직원', employmentType: '정규직', active: 1 },
      { id: 2, name: '계약직원', employmentType: '계약직', active: 1 },
    ],
    shifts: [
      { employeeId: 1, date, code: 'open', start: '08:00', end: '17:00' },
      { employeeId: 2, date, code: 'open', start: '08:30', end: '17:30' },
    ],
  })
  assert.equal(result.rows.find(row => row.employeeName === '정규직원')?.employmentType, '정규직')
  assert.equal(result.rows.find(row => row.employeeName === '계약직원')?.employmentType, '계약직')
  assert.equal(result.overtime.find(row => row.employeeName === '정규직원')?.employmentType, '정규직')
  assert.equal(result.overtime.find(row => row.employeeName === '계약직원')?.employmentType, '계약직')
})
