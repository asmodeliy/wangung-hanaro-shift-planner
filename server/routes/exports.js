import { Router } from 'express'
import { expandPartTimeFixedShifts } from '../../shared/part-time.mjs'
import db from '../postgres.js'
import { buildScheduleWorkbook } from '../export.js'
import { buildSchedulePdf } from '../exportPdf.js'
import { applyActualShifts } from '../attendance.js'
import { monthDates, restTarget } from '../planner.js'
import { nextMonth } from '../lib/dates.js'
import { readSettings } from '../lib/settings.js'
import { activeEmployees, holidaysFor, readActualShifts, shiftWorkColumns } from '../lib/schedule-store.js'

export const router = Router()

router.get('/api/export/months', async (req, res) => {
  const rows = req.user.role === 'admin'
    ? await db.prepare('SELECT substr(shift_date, 1, 7) AS month FROM shifts UNION SELECT substr(shift_date, 1, 7) FROM attendance_actual_shifts ORDER BY month').all()
    : await db.prepare('SELECT DISTINCT substr(shift_date, 1, 7) AS month FROM shifts ORDER BY month').all()
  res.json(rows.map(row => row.month))
})
async function exportPayload(req) {
  const requested = String(req.query.months ?? '').split(',').map(item => item.trim()).filter(Boolean)
  if (!requested.length || requested.length > 24 || requested.some(month => !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))) return { error: '내보낼 월을 선택해 주세요.' }
  const layout = req.query.layout === 'calendar' ? 'calendar' : 'table'
  const actual = req.query.basis === 'actual'
  const months = [...new Set(requested)].sort()
  const settings = await readSettings()
  const employees = await activeEmployees()
  const activeIds = new Set(employees.map(employee => employee.id))
  const data = []
  for (const month of months) {
    const dates = monthDates(month)
    const holidays = holidaysFor(Number(month.slice(0, 4)), settings).filter(item => item.date.startsWith(`${month}-`))
    const stored = await db.prepare(`SELECT employee_id AS employeeId, shift_date AS date, code, ${shiftWorkColumns} FROM shifts WHERE shift_date >= ? AND shift_date < ? ORDER BY shift_date, employee_id`).all(`${month}-01`, `${nextMonth(month)}-01`)
    const planned = expandPartTimeFixedShifts({ employees, shifts: stored, dates, holidays })
    const shifts = (actual ? applyActualShifts(planned, await readActualShifts(`${month}-01`, dates.at(-1))) : planned)
      .filter(shift => activeIds.has(shift.employeeId))
    const storeDuties = Object.fromEntries(Object.entries(settings.storeDuties ?? {}).filter(([date]) => date.startsWith(`${month}-`)))
    for (const [date, duty] of Object.entries(storeDuties)) {
      if (duty.composeRelief && !shifts.some(s => s.date === date && s.employeeId === duty.composeRelief && s.code !== 'off')) {
        storeDuties[date] = { ...duty, composeRelief: null }
      }
    }
    data.push({ month, employees, shifts, holidays, storeDuties, actual, restTarget: restTarget(dates, holidays.map(item => item.date), settings.operations) })
  }
  const times = settings.shiftTimes
  const partTimeRows = employees
    .filter(employee => employee.dutyType === 'partTime' && employee.workRules?.partTimeSchedule)
    .map(employee => {
      const s = employee.workRules.partTimeSchedule
      return { label: `파트타이머(${employee.name})`, start: s.start, end: `${s.end} (휴게 ${s.breakMinutes}분)` }
    })
  const timeRows = [
    { label: '오픈(정규직)', ...times.open.regular }, { label: '오픈(계약직)', ...times.open.contract },
    { label: '마감(정규직)', ...times.close.regular }, { label: '마감(계약직)', ...times.close.contract },
    { label: '농산 오픈', ...times.produceOpen },
    ...(settings.storeDutyGroups.compose.length ? [{ label: '컴포즈', ...times.compose }] : []),
    ...partTimeRows,
  ]
  const label = layout === 'calendar' ? '달력' : '월표'
  const base = `${actual ? '실근무표' : '근무표'}_${label}_${months.length === 1 ? months[0] : `${months[0]}_${months.at(-1)}`}`
  return { months: data, layout, timeRows, base }
}
const sendDownload = (res, buffer, type, filename) => {
  res.setHeader('Content-Type', type)
  res.setHeader('Content-Disposition', `attachment; filename="schedule"; filename*=UTF-8''${encodeURIComponent(filename)}`)
  res.send(buffer)
}
router.get('/api/export/schedule.xlsx', async (req, res, next) => {
  if (req.query.basis === 'actual' && req.user.role !== 'admin') return res.status(403).json({ error: '관리자만 실근무표를 내보낼 수 있습니다.' })
  try {
    const payload = await exportPayload(req)
    if (payload.error) return res.status(400).json({ error: payload.error })
    sendDownload(res, await buildScheduleWorkbook(payload), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `${payload.base}.xlsx`)
  } catch (error) { next(error) }
})
router.get('/api/export/schedule.pdf', async (req, res, next) => {
  if (req.query.basis === 'actual' && req.user.role !== 'admin') return res.status(403).json({ error: '관리자만 실근무표를 내보낼 수 있습니다.' })
  try {
    const payload = await exportPayload(req)
    if (payload.error) return res.status(400).json({ error: payload.error })
    sendDownload(res, await buildSchedulePdf(payload), 'application/pdf', `${payload.base}.pdf`)
  } catch (error) { next(error) }
})
