import { createHash } from 'node:crypto'
import { Router } from 'express'
import express from 'express'
import db from '../postgres.js'
import { requireAdmin } from '../lib/auth.js'
import { compareAttendance, parseAttendanceWorkbook, recompareAttendance, selectAttendanceMonth } from '../attendance.js'
import { createOvertimeWorkbook } from '../overtime-export.js'
import { createOvertimeHwpxArchive } from '../overtime-hwpx.js'
import { validDate } from '../planner.js'
import { readSettings, shiftTimesForEmployee } from '../lib/settings.js'
import { readActualShifts, shiftWorkColumns } from '../lib/schedule-store.js'
import { readPayrollAttendance, saveAttendanceReport } from '../payroll-attendance.js'

export const router = Router()

function withAttendanceTimes(shifts, employees, settings) {
  const byId = new Map(employees.map(employee => [Number(employee.id), employee]))
  return shifts.map(shift => {
    const employeeId = Number(shift.employeeId)
    const employee = byId.get(employeeId)
    const times = shift.code === 'partTime' ? shift : !employee || shift.code === 'off' ? { start: null, end: null }
      : shiftTimesForEmployee(employee.employmentType, shift.code, settings, Boolean(employee.produceQualified), Boolean(employee.produceBackup), employeeId)
    return { ...shift, employeeId, start: times.start, end: times.end }
  })
}
router.post('/api/attendance/compare', requireAdmin, express.raw({ type: 'application/octet-stream', limit: '10mb' }), async (req, res, next) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: '근태 엑셀 파일을 선택해 주세요.' })
  const graceMinutes = Number(req.query.graceMinutes ?? 5)
  if (!Number.isInteger(graceMinutes) || graceMinutes < 0 || graceMinutes > 60) return res.status(400).json({ error: '지각·조퇴 허용 시간은 0~60분으로 설정해 주세요.' })
  const overtimeThresholdMinutes = Number(req.query.overtimeThresholdMinutes ?? 30)
  if (!Number.isInteger(overtimeThresholdMinutes) || overtimeThresholdMinutes < 0 || overtimeThresholdMinutes > 240) return res.status(400).json({ error: '시간외근무표 작성 기준은 0~240분으로 설정해 주세요.' })
  const overtimeRoundMinutes = Number(req.query.overtimeRoundMinutes ?? 30)
  if (!Number.isInteger(overtimeRoundMinutes) || overtimeRoundMinutes < 0 || overtimeRoundMinutes > 240) return res.status(400).json({ error: '시간외근무 버림 단위는 0~240분으로 설정해 주세요.' })
  let report
  try { report = selectAttendanceMonth(parseAttendanceWorkbook(req.body), req.query.month) }
  catch (error) { return res.status(400).json({ error: error instanceof Error ? error.message : '근태 파일을 읽지 못했습니다.' }) }
  const firstDate = new Date(`${report.from}T00:00:00Z`)
  const lastDate = new Date(`${report.to}T00:00:00Z`)
  if ((lastDate - firstDate) / 86400000 > 62) return res.status(400).json({ error: '한 번에 최대 63일 범위의 근태 내역을 비교할 수 있습니다.' })
  try {
    const [settings, employees] = await Promise.all([
      readSettings(),
      db.prepare('SELECT id, name, employment_type AS employmentType, duty_type AS dutyType, produce_qualified AS produceQualified, produce_backup AS produceBackup, active FROM employees ORDER BY sort_order, id').all(),
    ])
    const scheduled = await db.prepare(`SELECT s.employee_id AS employeeId, s.shift_date AS date, s.code, ${shiftWorkColumns}
      FROM shifts s WHERE s.shift_date >= ? AND s.shift_date <= ? ORDER BY s.shift_date, s.employee_id`).all(report.from, report.to)
    const shifts = withAttendanceTimes(scheduled, employees, settings)
    const actualShifts = withAttendanceTimes(await readActualShifts(report.from, report.to), employees, settings)
    const result = compareAttendance({ report, employees, shifts, actualShifts, graceMinutes, overtimeThresholdMinutes, overtimeRoundMinutes })
    let fileName = '근태등록 엑셀'
    try { fileName = decodeURIComponent(req.get('x-file-name') ?? fileName) } catch {}
    fileName = [...fileName].filter(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127 && character !== '/' && character !== '\\').join('').trim().slice(0, 120) || '근태등록 엑셀'
    const reportId = await saveAttendanceReport(fileName, result)
    res.json({ ...result, reportId, fileName })
  } catch (error) { next(error) }
})
router.get('/api/attendance/reports', requireAdmin, async (_req, res) => {
  const reports = await db.prepare(`SELECT id, file_name AS fileName, created_at AS createdAt,
    (result_json::jsonb ->> 'from') AS fromDate, (result_json::jsonb ->> 'to') AS toDate,
    (result_json::jsonb ->> 'importedRows')::integer AS importedRows
    FROM attendance_reports ORDER BY created_at DESC, id DESC LIMIT 24`).all()
  res.json(reports)
})
router.get('/api/attendance/reports/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: '근태 비교 이력 번호가 올바르지 않습니다.' })
  const report = await db.prepare('SELECT id, file_name AS fileName, result_json AS resultJson, created_at AS createdAt FROM attendance_reports WHERE id = ?').get(id)
  if (!report) return res.status(404).json({ error: '저장된 근태 비교 이력을 찾지 못했습니다.' })
  const result = JSON.parse(report.resultJson)
  delete result.sourceId
  res.json({ id: report.id, fileName: report.fileName, createdAt: report.createdAt, result })
})
router.post('/api/attendance/reports/:id/recompare', requireAdmin, async (req, res, next) => {
  const id = Number(req.params.id)
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: '근태 비교 이력 번호가 올바르지 않습니다.' })
  const report = await db.prepare('SELECT file_name AS fileName, result_json AS resultJson FROM attendance_reports WHERE id = ?').get(id)
  if (!report) return res.status(404).json({ error: '저장된 근태 비교 이력을 찾지 못했습니다.' })
  try {
    const savedResult = JSON.parse(report.resultJson)
    const graceMinutes = Number(req.body?.graceMinutes ?? savedResult.graceMinutes ?? 5)
    const overtimeThresholdMinutes = Number(req.body?.overtimeThresholdMinutes ?? savedResult.overtimeThresholdMinutes ?? 30)
    const overtimeRoundMinutes = Number(req.body?.overtimeRoundMinutes ?? savedResult.overtimeRoundMinutes ?? 30)
    if (!Number.isInteger(graceMinutes) || graceMinutes < 0 || graceMinutes > 60) return res.status(400).json({ error: '지각·조퇴 허용 시간은 0~60분으로 설정해 주세요.' })
    if (!Number.isInteger(overtimeThresholdMinutes) || overtimeThresholdMinutes < 0 || overtimeThresholdMinutes > 240) return res.status(400).json({ error: '시간외근무표 작성 기준은 0~240분으로 설정해 주세요.' })
    if (!Number.isInteger(overtimeRoundMinutes) || overtimeRoundMinutes < 0 || overtimeRoundMinutes > 240) return res.status(400).json({ error: '시간외근무 버림 단위는 0~240분으로 설정해 주세요.' })
    const [settings, employees] = await Promise.all([
      readSettings(),
      db.prepare('SELECT id, name, employment_type AS employmentType, duty_type AS dutyType, produce_qualified AS produceQualified, produce_backup AS produceBackup, active FROM employees ORDER BY sort_order, id').all(),
    ])
    const scheduled = await db.prepare(`SELECT s.employee_id AS employeeId, s.shift_date AS date, s.code, ${shiftWorkColumns}
      FROM shifts s WHERE s.shift_date >= ? AND s.shift_date <= ? ORDER BY s.shift_date, s.employee_id`).all(savedResult.from, savedResult.to)
    const shifts = withAttendanceTimes(scheduled, employees, settings)
    const previous = savedResult.actualShifts ?? []
    const overrides = req.body?.actualShifts ?? previous
    if (!Array.isArray(overrides) || overrides.length > 10000) return res.status(400).json({ error: '실제 근무 수정 내용을 확인해 주세요.' })
    const available = new Set([...savedResult.rows, ...previous].filter(row => row.employeeId != null).map(row => `${row.employeeId}:${row.date}`))
    const partTimeCells = new Set(scheduled.filter(shift => shift.code === 'partTime').map(shift => `${shift.employeeId}:${shift.date}`))
    const byId = new Map(employees.map(employee => [Number(employee.id), employee]))
    const previousCodes = new Map(previous.map(item => [`${item.employeeId}:${item.date}`, item.code]))
    const seen = new Set()
    for (const item of req.body?.actualShifts == null ? [] : overrides) {
      const key = `${item?.employeeId}:${item?.date}`
      const employee = byId.get(item?.employeeId)
      if (!Number.isSafeInteger(item?.employeeId) || !employee || typeof item.date !== 'string' || !validDate(item.date) || item.date < savedResult.from || item.date > savedResult.to || !['open', 'close', 'full', 'off'].includes(item.code) || !available.has(key) || seen.has(key) || ((employee.dutyType === 'partTime' || partTimeCells.has(key)) && item.code !== 'off' && previousCodes.get(key) !== item.code)) return res.status(400).json({ error: '실제 근무 수정 내용에 잘못된 직원, 날짜 또는 근무가 있습니다.' })
      seen.add(key)
    }
    const baseName = [...String(report.fileName || '근태등록 엑셀')].slice(0, 105).join('')
    const fileName = `${baseName} · ${req.body?.actualShifts == null ? '재비교' : '실근무 반영'}`
    const saved = await db.transaction(async () => {
      if (req.body?.actualShifts != null) {
        const upsert = db.prepare('INSERT INTO attendance_actual_shifts (shift_date, employee_id, code) VALUES (?, ?, ?) ON CONFLICT (shift_date, employee_id) DO UPDATE SET code = excluded.code')
        const remove = db.prepare('DELETE FROM attendance_actual_shifts WHERE shift_date = ? AND employee_id = ? AND code = ?')
        for (const item of previous) if (!seen.has(`${item.employeeId}:${item.date}`)) await remove.run(item.date, item.employeeId, item.code)
        for (const item of overrides) if (previousCodes.get(`${item.employeeId}:${item.date}`) !== item.code) await upsert.run(item.date, item.employeeId, item.code)
      }
      const actualShifts = withAttendanceTimes(await readActualShifts(savedResult.from, savedResult.to), employees, settings)
      const result = recompareAttendance({ savedResult, employees, shifts, actualShifts, graceMinutes, overtimeThresholdMinutes, overtimeRoundMinutes })
      const sourceId = savedResult.sourceId ?? (/ · (재비교|실근무 반영)$/.test(report.fileName) ? 0 : id)
      const reportId = await saveAttendanceReport(fileName, result, sourceId)
      return { ...result, reportId, fileName }
    })()
    res.json(saved)
  } catch (error) { next(error) }
})
async function payrollOvertime({ from, to, employmentType, overtimeThresholdMinutes = 30, overtimeRoundMinutes = 30 }) {
  if (typeof from !== 'string' || typeof to !== 'string' || !validDate(from) || !validDate(to)
    || from > to || (Date.parse(to) - Date.parse(from)) / 86400000 >= 63
    || !['정규직', '계약직'].includes(employmentType)
    || [overtimeThresholdMinutes, overtimeRoundMinutes].some(value => !Number.isInteger(value) || value < 0 || value > 240)) {
    throw new Error('채용 구분, 63일 이내의 급여 기간과 시간외 기준을 확인해 주세요.')
  }
  const dates = []
  for (const day = new Date(from); day.getTime() <= Date.parse(to); day.setUTCDate(day.getUTCDate() + 1)) {
    dates.push(day.toISOString().slice(0, 10))
  }
  const [settings, employees, planned, actual, attendance] = await Promise.all([
    readSettings(),
    db.prepare(`SELECT id, name, employment_type AS employmentType, produce_qualified AS produceQualified,
      produce_backup AS produceBackup FROM employees WHERE employment_type = ? ORDER BY sort_order, id`).all(employmentType),
    db.prepare(`SELECT employee_id AS employeeId, shift_date AS date, code, ${shiftWorkColumns}
      FROM shifts WHERE shift_date BETWEEN ? AND ?`).all(from, to),
    readActualShifts(from, to),
    readPayrollAttendance(from, to, employmentType),
  ])
  const covered = new Set(attendance.map(record => record.date))
  const missingDates = dates.filter(date => !covered.has(date))
  const ids = new Set(employees.map(employee => employee.id))
  const inScope = shift => ids.has(shift.employeeId)
  const result = compareAttendance({
    report: { from, to, attendance, importedRows: attendance.length }, employees,
    shifts: withAttendanceTimes(planned.filter(inScope), employees, settings),
    actualShifts: withAttendanceTimes(actual.filter(inScope), employees, settings),
    overtimeThresholdMinutes, overtimeRoundMinutes,
  })
  const changes = result.rows.filter(row => row.actualShiftEdited && row.plannedCode !== row.scheduledCode)
    .map(({ employeeId, employeeName, date, plannedCode, scheduledCode }) => ({ employeeId, employeeName, date, plannedCode, scheduledCode }))
  const payload = { from, to, overtime: result.overtime, missingDates, changes, totalMinutes: result.counts.overtimeMinutes }
  return { ...payload, previewId: createHash('sha256').update(JSON.stringify(payload)).digest('hex') }
}

router.post('/api/attendance/payroll-overtime', requireAdmin, async (req, res) => {
  try {
    const { overtime, missingDates, changes, totalMinutes, previewId } = await payrollOvertime(req.body ?? {})
    res.json({ count: overtime.length, overtime, missingDates, changes, totalMinutes, previewId })
  } catch (error) { res.status(400).json({ error: error.message }) }
})
async function exportInput(body) {
  if (!body?.payroll) return body ?? {}
  const input = await payrollOvertime(body.payroll)
  if (body.previewId != null && body.previewId !== input.previewId) {
    throw new Error('근무표나 출퇴근 내역이 변경되었습니다. 내역을 다시 확인해 주세요.')
  }
  return input
}
router.post('/api/attendance/overtime-sheet', requireAdmin, async (req, res) => {
  try {
    const input = await exportInput(req.body)
    const workbook = await createOvertimeWorkbook(input)
    const buffer = await workbook.xlsx.writeBuffer()
    const { from, to } = input
    const filename = `시간외 근무 기록부_${from}_${to}.xlsx`
    res.setHeader('Content-Disposition', `attachment; filename="overtime-record.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`)
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(Buffer.from(buffer))
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : '시간외 근무 기록부를 만들지 못했습니다.' })
  }
})
router.post('/api/attendance/overtime-hwpx', requireAdmin, async (req, res) => {
  try {
    const input = await exportInput(req.body)
    const result = await createOvertimeHwpxArchive(input)
    const filename = `시간외근무명령부_${input.from}_${input.to}.${result.extension}`
    res.setHeader('Content-Disposition', `attachment; filename="overtime.${result.extension}"; filename*=UTF-8''${encodeURIComponent(filename)}`)
    res.type(result.type).send(result.data)
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : '한글 명령부를 만들지 못했습니다.' })
  }
})
