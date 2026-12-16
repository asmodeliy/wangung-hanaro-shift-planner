import Holidays from 'date-holidays'
import db from '../postgres.js'
import { monthDates, weekDates } from '../planner.js'
import { nextMonth } from './dates.js'
import { readSettings } from './settings.js'

const historyLimitPerMonth = 200
function snapshotRange(month) { return [`${month}-01`, `${nextMonth(month)}-01`] }
export const shiftWorkColumns = 'work_start AS start, work_end AS end, break_minutes AS breakMinutes'
export const snapshotShiftSql = `SELECT employee_id AS employeeId, shift_date AS date, code, ${shiftWorkColumns} FROM shifts WHERE shift_date >= ? AND shift_date < ? ORDER BY shift_date, employee_id`
const snapshotLockSql = 'SELECT employee_id AS employeeId, shift_date AS date, code FROM shift_locks WHERE shift_date >= ? AND shift_date < ? ORDER BY shift_date, employee_id'
async function captureScheduleSnapshot(month) {
  const [from, until] = snapshotRange(month)
  const shifts = await db.prepare(snapshotShiftSql).all(from, until)
  const locks = await db.prepare(snapshotLockSql).all(from, until)
  const lockedMonth = await db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month)
  return JSON.stringify({ shifts, locks, lockedMonth: Boolean(lockedMonth) })
}
const historyInsertSql = 'INSERT INTO schedule_history (month, username, action, snapshot) VALUES (?, ?, ?, ?)'
const historyPruneSql = 'DELETE FROM schedule_history WHERE month = ? AND id NOT IN (SELECT id FROM schedule_history WHERE month = ? ORDER BY id DESC LIMIT ?)'
// The snapshot is taken inside the same transaction as the change so the stored "before" state is never stale.
export async function recordScheduleHistory(month, username, action) {
  await db.prepare(historyInsertSql).run(month, username, action, await captureScheduleSnapshot(month))
  await db.prepare(historyPruneSql).run(month, month, historyLimitPerMonth)
}
export async function activeEmployees() {
  return (await db.prepare('SELECT id, name, employment_type AS employmentType, duty_type AS dutyType, produce_qualified AS produceQualified, produce_backup AS produceBackup, active, resigned_date AS resignedDate, notes, work_rules FROM employees WHERE active = 1 ORDER BY sort_order, id').all()).map(({ work_rules, produceQualified, produceBackup, ...employee }) => ({ ...employee, produceQualified: Boolean(produceQualified), produceBackup: Boolean(produceBackup), workRules: JSON.parse(work_rules) }))
}
function addDays(date, offset) {
  const next = new Date(`${date}T00:00:00Z`)
  next.setUTCDate(next.getUTCDate() + offset)
  return next.toISOString().slice(0, 10)
}
function expandHoliday(item) {
  const anchor = item.date.slice(0, 10)
  const span = Math.max(1, Math.round((new Date(item.end) - new Date(item.start)) / 86_400_000))
  // date-holidays uses `korean 01-0-01 P3D` for 설날, which anchors on 설날 당일 (lunar 1/1)
  // rather than the eve, so shift non-substitute 3-day 설날 back by one day.
  if (!item.substitute && item.name === '설날' && span === 3) {
    return [-1, 0, 1].map(offset => ({ date: addDays(anchor, offset), name: item.name }))
  }
  return Array.from({ length: span }, (_, offset) => ({ date: addDays(anchor, offset), name: item.name }))
}
export function holidaysFor(year, settings) {
  const holidays = new Holidays('KR').getHolidays(year)
    .filter(item => item.type === 'public')
    .flatMap(expandHoliday)
    .filter(item => item.date.startsWith(`${year}-`))
  const custom = settings.additionalHolidays.filter(date => date.startsWith(`${year}-`)).map(date => ({ date, name: '추가 공휴일' }))
  return [...new Map([...holidays, ...custom].map(item => [item.date, item])).values()].sort((a, b) => a.date.localeCompare(b.date))
}
export async function planningInput(month) {
  const dates = monthDates(month)
  const [year, monthNumber] = month.split('-').map(Number)
  const previousMonthDate = new Date(Date.UTC(year, monthNumber - 2, 1))
  const previousMonth = `${previousMonthDate.getUTCFullYear()}-${String(previousMonthDate.getUTCMonth() + 1).padStart(2, '0')}`
  const shifts = await db.prepare(`SELECT s.employee_id AS employeeId, s.shift_date AS date, s.code,
    CASE WHEN l.employee_id IS NULL THEN 0 ELSE 1 END AS locked
    FROM shifts s JOIN employees e ON e.id = s.employee_id AND e.active = 1 AND e.duty_type <> 'partTime'
    LEFT JOIN shift_locks l ON l.employee_id = s.employee_id AND l.shift_date = s.shift_date
    WHERE s.code <> 'partTime' AND s.shift_date >= ? AND s.shift_date <= ?`).all(`${previousMonth}-01`, weekDates(dates.at(-1))[6])
  const settings = await readSettings()
  return { month, employees: (await activeEmployees()).filter(employee => employee.dutyType !== 'partTime'), settings, holidays: holidaysFor(Number(month.slice(0, 4)), settings), adjacentHolidays: holidaysFor(previousMonthDate.getUTCFullYear(), settings).filter(item => item.date.startsWith(`${previousMonth}-`)), existingShifts: shifts.filter(s => s.date.startsWith(month)), adjacentShifts: shifts.filter(s => !s.date.startsWith(month)), requests: await db.prepare("SELECT employee_id AS employeeId, request_date AS date, status FROM requests WHERE request_date >= ? AND request_date < ? AND status != 'rejected'").all(`${month}-01`, `${nextMonth(month)}-01`) }
}
export async function readDataJson(name) {
  const row = await db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?').get(`file:${name}`)
  return row ? JSON.parse(row.setting_value) : null
}
export async function writeDataJson(name, value) {
  const contents = JSON.stringify(value, null, 2)
  await db.prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value').run(`file:${name}`, contents)
}
export async function photoIssues(month) {
  const data = await readDataJson('reference-import.json')
  if (!data) return []
  return data.month === month ? data.notes.filter(note => !note.resolved).map(note => ({ date: note.date, text: `사진 확인 필요: ${note.text}` })) : []
}
export function readActualShifts(from, to) {
  return db.prepare('SELECT employee_id AS employeeId, shift_date AS date, code FROM attendance_actual_shifts WHERE shift_date BETWEEN ? AND ? ORDER BY shift_date, employee_id').all(from, to)
}
