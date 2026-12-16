import { netWorkMinutes } from '../shared/work-time.mjs'
import * as XLSX from '@e965/xlsx'

const maxRows = 10_000
const cleanText = value => {
  if (value && typeof value === 'object' && Array.isArray(value.richText)) return value.richText.map(part => part.text).join('').trim()
  return String(value ?? '').trim()
}

export function normalizeAttendanceName(value) {
  return cleanText(value).normalize('NFKC').replace(/[\s\u200b\u3000]/g, '').toLocaleLowerCase('ko-KR')
}

function parseDate(value, date1904) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString().slice(0, 10)
  if (typeof value === 'number') {
    const parsed = XLSX.SSF.parse_date_code(value, { date1904 })
    if (parsed?.y && parsed?.m && parsed?.d) return `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`
    return null
  }
  const text = cleanText(value)
  const match = text.match(/^(\d{4})[./年-]\s*(\d{1,2})[./月-]\s*(\d{1,2})/)
  if (!match) return null
  const [, year, month, day] = match
  const key = `${year}-${String(Number(month)).padStart(2, '0')}-${String(Number(day)).padStart(2, '0')}`
  const date = new Date(`${key}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === key ? key : null
}

function parseTime(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') {
    const fractionalDay = value >= 1 ? value % 1 : value
    const parsed = XLSX.SSF.parse_date_code(fractionalDay)
    if (!parsed) return null
    return String(parsed.H).padStart(2, '0') + ':' + String(parsed.M).padStart(2, '0')
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) return `${String(value.getUTCHours()).padStart(2, '0')}:${String(value.getUTCMinutes()).padStart(2, '0')}`
  const text = cleanText(value)
  const match = text.match(/(오전|오후)?\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*(오전|오후)?/)
  if (!match) return null
  const period = match[1] ?? match[4]
  let hours = Number(match[2])
  const minutes = Number(match[3])
  if (hours > 23 || minutes > 59) return null
  if (period === '오후' && hours < 12) hours += 12
  if (period === '오전' && hours === 12) hours = 0
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}

function columnIndex(headers, aliases) {
  return headers.findIndex(header => aliases.some(alias => header.includes(alias)))
}

export function parseAttendanceWorkbook(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) throw new Error('근태 파일이 비어 있거나 올바르지 않습니다.')
  let workbook
  try {
    // Excel serial dates and times are local wall-clock values, independent of the server timezone.
    workbook = XLSX.read(buffer, { type: 'buffer', cellDates: false, bookVBA: false, WTF: false })
  } catch {
    throw new Error('엑셀 파일을 읽을 수 없습니다. 원본 .xls 또는 .xlsx 파일인지 확인해 주세요.')
  }
  const sheetName = workbook.SheetNames[0]
  const sheet = sheetName && workbook.Sheets[sheetName]
  if (!sheet) throw new Error('근태 내역이 들어 있는 시트를 찾지 못했습니다.')
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null, blankrows: false })
  const headerRow = matrix.slice(0, 50).findIndex(row => {
    const headers = row.map(value => cleanText(value).replace(/\s/g, '').toLocaleLowerCase('ko-KR'))
    return columnIndex(headers, ['이름', '성명', '사원명', '직원명']) >= 0
      && columnIndex(headers, ['근무일자', '일자', '날짜']) >= 0
      && columnIndex(headers, ['출근']) >= 0
      && columnIndex(headers, ['퇴근']) >= 0
  })
  if (headerRow < 0) throw new Error('이름, 근무일자, 출근, 퇴근 열이 있는 근태등록 파일인지 확인해 주세요.')
  const headers = matrix[headerRow].map(value => cleanText(value).replace(/\s/g, '').toLocaleLowerCase('ko-KR'))
  const indices = {
    name: columnIndex(headers, ['이름', '성명', '사원명', '직원명']),
    date: columnIndex(headers, ['근무일자', '일자', '날짜']),
    checkIn: columnIndex(headers, ['출근']),
    checkOut: columnIndex(headers, ['퇴근']),
  }
  const sourceRows = matrix.slice(headerRow + 1)
  if (sourceRows.length > maxRows) throw new Error('근태 파일은 10,000행 이내로 나누어 올려 주세요.')
  const date1904 = Boolean(workbook.Workbook?.WBProps?.date1904)
  const records = []
  for (const row of sourceRows) {
    const name = cleanText(row[indices.name])
    const date = parseDate(row[indices.date], date1904)
    if (!name || !date) continue
    records.push({ name, normalizedName: normalizeAttendanceName(name), date, checkIn: parseTime(row[indices.checkIn]), checkOut: parseTime(row[indices.checkOut]) })
  }
  if (!records.length) throw new Error('근태등록 표에서 직원명과 날짜가 있는 행을 찾지 못했습니다.')
  const grouped = new Map()
  for (const record of records) {
    const key = `${record.normalizedName}:${record.date}`
    const existing = grouped.get(key) ?? { name: record.name, normalizedName: record.normalizedName, date: record.date, checkIns: [], checkOuts: [], rowCount: 0 }
    if (record.checkIn) existing.checkIns.push(record.checkIn)
    if (record.checkOut) existing.checkOuts.push(record.checkOut)
    existing.rowCount++
    grouped.set(key, existing)
  }
  const attendance = [...grouped.values()].map(record => {
    const checkIn = record.checkIns.sort()[0] ?? null
    return {
      name: record.name,
      normalizedName: record.normalizedName,
      date: record.date,
      checkIn,
      checkOut: latestCheckOut(record.checkOuts, checkIn),
      rowCount: record.rowCount,
    }
  }).sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name, 'ko'))
  const dates = attendance.map(record => record.date)
  return { sheetName, importedRows: records.length, attendance, from: dates[0], to: dates.at(-1) }
}

const minutesOfDay = time => time ? Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)) : null
const seoulDateFromValue = value => {
  if (!value) return null
  const parsed = value instanceof Date ? value : new Date(typeof value === 'string' && !value.includes('T') && !value.includes('+') ? `${value.replace(' ', 'T')}Z` : value)
  if (!Number.isFinite(parsed.getTime())) return null
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(parsed)
}
const isInactiveEmployee = employee => employee?.active === 0 || employee?.active === false
const isAfterResignation = (employee, date) => Boolean(employee?.resignedDate && date > employee.resignedDate)

function checkoutMinute(actualEnd, actualStart, expectedStart = null) {
  const out = minutesOfDay(actualEnd)
  if (out === null) return null
  const reference = minutesOfDay(actualStart) ?? minutesOfDay(expectedStart)
  return reference !== null && out < reference ? out + 1440 : out
}

function latestCheckOut(times, checkIn, expectedStart = null) {
  let latest = null
  let latestMinute = -1
  for (const time of times) {
    if (!time) continue
    const minute = checkoutMinute(time, checkIn, expectedStart)
    if (minute !== null && minute >= latestMinute) {
      latestMinute = minute
      latest = time
    }
  }
  return latest
}

export function selectAttendanceMonth(report, month) {
  if (!month) return report
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('비교할 월을 올바르게 선택해 주세요.')
  const attendance = report.attendance.filter(record => record.date.startsWith(`${month}-`))
  if (!attendance.length) throw new Error('선택한 월에 해당하는 근태 기록이 파일에 없습니다.')
  return { ...report, attendance, from: attendance[0].date, to: attendance.at(-1).date, importedRows: attendance.reduce((sum, record) => sum + (record.rowCount ?? 1), 0) }
}

export function applyActualShifts(planned, actual) {
  const cells = new Map(planned.map(shift => [`${shift.employeeId}:${shift.date}`, shift]))
  for (const shift of actual) cells.set(`${shift.employeeId}:${shift.date}`, shift)
  return [...cells.values()]
}

export function compareAttendance({ report, employees, shifts, actualShifts = [], graceMinutes = 5, overtimeThresholdMinutes = 30, overtimeRoundMinutes = 30, now = new Date() }) {
  const planned = new Map(shifts.map(shift => [`${shift.employeeId}:${shift.date}`, shift.code]))
  const overrides = new Set(actualShifts.map(shift => `${shift.employeeId}:${shift.date}`))
  shifts = applyActualShifts(shifts, actualShifts)
  const employeeByName = new Map()
  for (const employee of employees) {
    const key = normalizeAttendanceName(employee.name)
    if (!employeeByName.has(key)) employeeByName.set(key, [])
    employeeByName.get(key).push(employee)
  }
  const employeeById = new Map(employees.map(employee => [Number(employee.id), employee]))
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  const currentMinuteParts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now).split(':').map(Number)
  const currentMinute = currentMinuteParts[0] * 60 + currentMinuteParts[1]
  const actualByCell = new Map()
  const unmatched = []
  for (const record of report.attendance) {
    if (record.date < report.from || record.date > report.to) continue
    const candidates = record.employeeId != null
      ? [employeeById.get(Number(record.employeeId))].filter(Boolean)
      : employeeByName.get(record.normalizedName) ?? []
    if (candidates.length !== 1) {
      if (record.checkIn || record.checkOut) unmatched.push({ name: record.name, date: record.date, checkIn: record.checkIn, checkOut: record.checkOut, reason: candidates.length ? '동일한 직원명이 여러 명입니다.' : '직원 목록에서 이름을 찾지 못했습니다.' })
      continue
    }
    const employee = candidates[0]
    if (isAfterResignation(employee, record.date)) continue
    const key = `${Number(employee.id)}:${record.date}`
    const existing = actualByCell.get(key)
    if (!existing) actualByCell.set(key, { ...record, employeeId: Number(employee.id) })
    else {
      existing.checkIn = [existing.checkIn, record.checkIn].filter(Boolean).sort()[0] ?? null
      existing.checkOut = latestCheckOut([existing.checkOut, record.checkOut], existing.checkIn)
    }
  }
  const rows = []
  const seen = new Set()
  const addRow = ({ employee, date, shift, actual }) => {
    const scheduledCode = shift?.code ?? null
    const actualStart = actual?.checkIn ?? null
    const actualEnd = actual?.checkOut ?? null
    const hasPunch = Boolean(actualStart || actualEnd)
    const key = `${employee?.id}:${date}`
    if (scheduledCode === 'off' && !hasPunch && !overrides.has(key)) return
    if (!scheduledCode && !hasPunch) return
    let expectedStart = shift?.start ?? null
    let expectedEnd = shift?.end ?? null
    const status = []
    let severity = 'ok'
    let lateMinutes = 0
    let earlyMinutes = 0
    let overtimeMinutes = 0
    let actualOvertimeMinutes = 0
    let actualEndNextDay = checkoutMinute(actualEnd, actualStart, expectedStart)
    actualEndNextDay = actualEndNextDay !== null && actualEndNextDay >= 1440
    if (!shift) {
      status.push('근무표 미편성')
      severity = 'warning'
    } else if (scheduledCode === 'off') {
      status.push(hasPunch ? '휴무일 출근' : '휴무')
      if (hasPunch) severity = 'warning'
    } else {
      const expectedStartMinute = minutesOfDay(expectedStart)
      const expectedEndMinute = minutesOfDay(expectedEnd)
      const inMinute = minutesOfDay(actualStart)
      const outMinute = checkoutMinute(actualEnd, actualStart, expectedStart)
      if (outMinute !== null && expectedEndMinute !== null && outMinute > expectedEndMinute) actualOvertimeMinutes = outMinute - expectedEndMinute
      overtimeMinutes = overtimeRoundMinutes > 0
        ? Math.floor(actualOvertimeMinutes / overtimeRoundMinutes) * overtimeRoundMinutes
        : actualOvertimeMinutes
      if (inMinute === null) {
        if (date > today || (date === today && expectedStartMinute !== null && currentMinute < expectedStartMinute - graceMinutes)) {
          status.push('출근 예정')
          severity = 'info'
        } else {
          status.push(date === today ? '출근 미확인' : '출근 기록 없음')
          severity = 'critical'
        }
      } else if (expectedStartMinute !== null && inMinute - expectedStartMinute > graceMinutes) {
        lateMinutes = inMinute - expectedStartMinute
        status.push(`지각 ${lateMinutes}분`)
        severity = 'warning'
      }
      if (actualEnd) {
        if (outMinute !== null && expectedEndMinute !== null && expectedEndMinute - outMinute > graceMinutes) {
          earlyMinutes = expectedEndMinute - outMinute
          status.push(`조기퇴근 ${earlyMinutes}분`)
          severity = severity === 'critical' ? severity : 'warning'
        }
      } else if (inMinute !== null && date === today && (expectedEndMinute === null || currentMinute <= expectedEndMinute + graceMinutes)) {
        status.push('근무 중')
        if (severity === 'ok') severity = 'info'
      } else if (inMinute !== null) {
        status.push('퇴근 기록 없음')
        severity = 'critical'
      }
      if (!status.length) status.push('정상')
      if (overtimeMinutes >= overtimeThresholdMinutes && overtimeMinutes > 0) {
        status.push(`초과근무 ${overtimeMinutes}분`)
        if (severity === 'ok') severity = 'info'
      }
    }
    rows.push({
      employeeId: employee?.id ?? null,
      employeeName: employee?.name ?? actual?.name ?? '이름 미확인',
      employmentType: employee?.employmentType ?? null,
      date,
      scheduledCode,
      plannedCode: planned.get(key) ?? null,
      actualShiftEdited: overrides.has(key),
      expectedStart,
      expectedEnd,
      actualStart,
      actualEnd,
      ...(actualEndNextDay ? { actualEndNextDay: true } : {}),
      status: status.join(' · '),
      severity,
      lateMinutes,
      earlyMinutes,
      overtimeMinutes,
      actualOvertimeMinutes,
      ...(employee?.dutyType === 'partTime' ? { partTimeEmployee: true } : {}),
      ...(scheduledCode === 'partTime' ? {
        breakMinutes: shift.breakMinutes,
        plannedWorkMinutes: netWorkMinutes(expectedStart, expectedEnd, shift.breakMinutes),
        actualWorkMinutes: netWorkMinutes(actualStart, actualEnd, shift.breakMinutes, { allowOvernight: true }),
      } : {}),
    })
  }
  const firstPunchByEmployee = new Map()
  for (const actual of actualByCell.values()) {
    const existing = firstPunchByEmployee.get(actual.employeeId)
    if (!existing || actual.date < existing) firstPunchByEmployee.set(actual.employeeId, actual.date)
  }
  for (const shift of shifts) {
    const date = shift.date
    if (date < report.from || date > report.to) continue
    const employee = employeeById.get(Number(shift.employeeId))
    if (!employee) continue
    if (isAfterResignation(employee, date)) continue
    const key = `${Number(employee.id)}:${date}`
    const actual = actualByCell.get(key)
    if (isInactiveEmployee(employee) && !employee.resignedDate && !actual) continue
    if (shift.fixed && !actual) {
      const createdDate = seoulDateFromValue(employee.createdAt)
      const firstPunch = firstPunchByEmployee.get(Number(employee.id))
      if (createdDate && date < createdDate && (!firstPunch || date < firstPunch)) continue
    }
    seen.add(key)
    addRow({ employee, date, shift, actual })
  }
  for (const [key, actual] of actualByCell) if (!seen.has(key)) {
    const employee = employeeById.get(actual.employeeId)
    if (isAfterResignation(employee, actual.date)) continue
    addRow({ employee, date: actual.date, actual })
  }
  rows.sort((a, b) => a.date.localeCompare(b.date) || (a.employeeName.localeCompare(b.employeeName, 'ko')))
  const eligible = rows.filter(row => row.overtimeMinutes >= overtimeThresholdMinutes && row.overtimeMinutes > 0)
  const counts = {
    compared: rows.filter(row => row.scheduledCode && row.scheduledCode !== 'off').length,
    normal: rows.filter(row => row.severity === 'ok').length,
    needsReview: rows.filter(row => ['warning', 'critical'].includes(row.severity)).length,
    inProgress: rows.filter(row => row.status.includes('근무 중')).length,
    unexpectedWork: rows.filter(row => row.status.includes('휴무일 출근') || row.status.includes('근무표 미편성')).length,
    unmatched: unmatched.length,
    overtime: eligible.length,
    overtimeMinutes: eligible.reduce((total, row) => total + row.overtimeMinutes, 0),
  }
  const overtime = eligible.map(row => ({
    employeeId: row.employeeId,
    employeeName: row.employeeName,
    employmentType: row.employmentType ?? null,
    date: row.date,
    scheduledCode: row.scheduledCode,
    expectedEnd: row.expectedEnd,
    actualEnd: row.actualEnd,
    ...(row.actualEndNextDay ? { actualEndNextDay: true } : {}),
    minutes: row.overtimeMinutes,
  }))
  return { from: report.from, to: report.to, importedRows: report.importedRows, graceMinutes, overtimeThresholdMinutes, overtimeRoundMinutes, counts, rows, overtime, unmatched, actualShifts: actualShifts.map(({ employeeId, date, code }) => ({ employeeId, date, code })) }
}

export function recompareAttendance({ savedResult, employees, shifts, actualShifts = [], graceMinutes = savedResult?.graceMinutes ?? 5, overtimeThresholdMinutes = savedResult?.overtimeThresholdMinutes ?? 30, overtimeRoundMinutes = savedResult?.overtimeRoundMinutes ?? 30, now = new Date() }) {
  if (!savedResult || !/^\d{4}-\d{2}-\d{2}$/.test(savedResult.from) || !/^\d{4}-\d{2}-\d{2}$/.test(savedResult.to)
    || !Array.isArray(savedResult.rows) || !Array.isArray(savedResult.unmatched) || !Number.isInteger(savedResult.importedRows)) {
    throw new Error('저장된 근태 비교 결과를 다시 계산할 수 없습니다.')
  }
  const attendance = savedResult.rows
    .filter(row => row.actualStart || row.actualEnd)
    .map(row => ({ employeeId: row.employeeId, name: row.employeeName, normalizedName: normalizeAttendanceName(row.employeeName), date: row.date, checkIn: row.actualStart, checkOut: row.actualEnd }))
  for (const row of savedResult.unmatched) {
    if (row.checkIn || row.checkOut) attendance.push({ name: row.name, normalizedName: normalizeAttendanceName(row.name), date: row.date, checkIn: row.checkIn, checkOut: row.checkOut })
  }
  return compareAttendance({
    report: { from: savedResult.from, to: savedResult.to, importedRows: savedResult.importedRows, attendance },
    employees,
    shifts,
    actualShifts,
    graceMinutes,
    overtimeThresholdMinutes,
    overtimeRoundMinutes,
    now,
  })
}
