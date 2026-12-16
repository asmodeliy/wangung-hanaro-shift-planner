import { Router } from 'express'
import db from '../postgres.js'
import { requireAdmin } from '../lib/auth.js'
import { seoulDateKey, validDate } from '../planner.js'
import { nextMonth } from '../lib/dates.js'
import { positiveId } from '../lib/http.js'
import { invalidateConfirmed, readSettings } from '../lib/settings.js'
import { recordScheduleHistory } from '../lib/schedule-store.js'

const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/
const isFrozen = async date => date < seoulDateKey() && !(await readSettings()).editablePastShiftDates.includes(date)

export const router = Router()

router.get('/api/requests', async (req, res) => {
  const month = String(req.query.month ?? '')
  if (!monthPattern.test(month)) return res.status(400).json({ error: '월 형식은 YYYY-MM이어야 합니다.' })
  let query = `SELECT r.id, r.employee_id AS employeeId, e.name AS employeeName, r.request_date AS date, r.status
    FROM requests r JOIN employees e ON e.id = r.employee_id WHERE r.request_date >= ? AND r.request_date < ?`
  const params = [`${month}-01`, `${nextMonth(month)}-01`]
  if (req.user.role === 'employee') { query += ' AND r.employee_id = ?'; params.push(req.user.employee_id) }
  query += ' ORDER BY r.request_date, e.sort_order, e.id'
  res.json(await db.prepare(query).all(...params))
})

router.post('/api/requests', async (req, res) => {
  const employeeId = req.user.role === 'employee' ? req.user.employee_id : positiveId(req.body?.employeeId)
  const dates = req.body?.dates
  if (!employeeId || !Array.isArray(dates) || !dates.length || dates.length > 31 || dates.some(date => typeof date !== 'string' || !validDate(date))) return res.status(400).json({ error: '희망휴무 날짜를 확인해 주세요.' })
  const uniqueDates = [...new Set(dates)].sort()
  if (uniqueDates[0] < seoulDateKey()) return res.status(400).json({ error: '지난 날짜에는 희망휴무를 신청할 수 없습니다.' })

  // 한도 확인과 등록을 한 잠금 안에서 처리해, 동시에 신청해도 한도를 넘지 않게 한다.
  const failure = await db.transaction(async () => {
    await db.lock('requests')
    const employee = await db.prepare('SELECT id, duty_type AS dutyType FROM employees WHERE id = ? AND active = 1').get(employeeId)
    if (!employee) return [404, '재직 중인 직원을 찾을 수 없습니다.']
    const { operations } = await readSettings()
    if (employee.dutyType === 'support' && operations.supportMaxRequestsPerDate > 0) {
      for (const date of uniqueDates) {
        const existing = Number((await db.prepare("SELECT COUNT(*) AS n FROM requests r JOIN employees e ON e.id = r.employee_id WHERE r.request_date = ? AND r.status != 'rejected' AND e.active = 1 AND e.duty_type = 'support' AND r.employee_id != ?").get(date, employeeId)).n)
        if (existing >= operations.supportMaxRequestsPerDate) return [400, `${date}: 계약직 희망휴무는 같은 날 최대 ${operations.supportMaxRequestsPerDate}명까지 신청할 수 있습니다.`]
      }
    }
    const maxPerMonth = operations.maxWishDaysPerEmployee
    if (maxPerMonth > 0) {
      for (const [month, selected] of Map.groupBy(uniqueDates, date => date.slice(0, 7))) {
        const existing = await db.prepare("SELECT request_date AS date FROM requests WHERE employee_id = ? AND request_date >= ? AND request_date < ? AND status != 'rejected'").all(employeeId, `${month}-01`, `${nextMonth(month)}-01`)
        const taken = new Set(existing.map(row => row.date))
        if (taken.size + selected.filter(date => !taken.has(date)).length > maxPerMonth) return [400, `한 달 희망휴무는 최대 ${maxPerMonth}일까지 신청할 수 있습니다.`]
      }
    }
    const insert = db.prepare("INSERT INTO requests (employee_id, request_date) VALUES (?, ?) ON CONFLICT(employee_id, request_date) DO UPDATE SET status = 'pending' WHERE requests.status = 'rejected'")
    for (const date of uniqueDates) await insert.run(employeeId, date)
  })()
  if (failure) return res.status(failure[0]).json({ error: failure[1] })
  res.status(201).json({ ok: true })
})

/** 승인이 취소되면 승인 때 넣었던 고정 휴무를 되돌린다. 지난 날짜의 기록은 그대로 둔다. */
async function releaseApprovedRest(request, username) {
  if (await isFrozen(request.date)) return
  const cell = [request.employeeId, request.date]
  const locked = await db.prepare("SELECT 1 FROM shift_locks WHERE employee_id = ? AND shift_date = ? AND code = 'off'").get(...cell)
  if (!locked) return
  const month = request.date.slice(0, 7)
  await recordScheduleHistory(month, username, `${request.date} 희망휴무 승인 취소`)
  await db.prepare('DELETE FROM shift_locks WHERE employee_id = ? AND shift_date = ?').run(...cell)
  await db.prepare("DELETE FROM shifts WHERE employee_id = ? AND shift_date = ? AND code = 'off'").run(...cell)
  const remaining = await db.prepare('SELECT 1 FROM shift_locks WHERE shift_date >= ? AND shift_date < ? LIMIT 1').get(`${month}-01`, `${nextMonth(month)}-01`)
  if (!remaining) await db.prepare('DELETE FROM locked_months WHERE month = ?').run(month)
  await invalidateConfirmed(month)
}
const findRequest = id => db.prepare('SELECT employee_id AS employeeId, request_date AS date, status FROM requests WHERE id = ?').get(id)

router.patch('/api/requests/:id', requireAdmin, async (req, res) => {
  const status = req.body?.status
  if (!['pending', 'approved', 'rejected'].includes(status)) return res.status(400).json({ error: '신청 상태를 확인해 주세요.' })
  const id = positiveId(req.params.id)
  const failure = await db.transaction(async () => {
    await db.lock('schedule')
    const request = id && await findRequest(id)
    if (!request) return [404, '신청을 찾을 수 없습니다.']
    if (status === 'approved') {
      if (await isFrozen(request.date)) return [409, `${request.date}는 지난 날짜라 승인해도 근무표에 반영할 수 없습니다.`]
      const month = request.date.slice(0, 7)
      await recordScheduleHistory(month, req.user.username, `${request.date} 희망휴무 승인 및 고정`)
      await db.prepare('UPDATE requests SET status = ? WHERE id = ?').run(status, id)
      await db.prepare(`INSERT INTO shifts (employee_id, shift_date, code) VALUES (?, ?, 'off')
        ON CONFLICT(employee_id, shift_date) DO UPDATE SET code = 'off', work_start = NULL, work_end = NULL, break_minutes = NULL, updated_at = CURRENT_TIMESTAMP`).run(request.employeeId, request.date)
      await db.prepare(`INSERT INTO shift_locks (employee_id, shift_date, code) VALUES (?, ?, 'off')
        ON CONFLICT(employee_id, shift_date) DO UPDATE SET code = 'off'`).run(request.employeeId, request.date)
      await db.prepare('INSERT INTO locked_months (month) VALUES (?) ON CONFLICT(month) DO NOTHING').run(month)
      await invalidateConfirmed(month)
    } else {
      await db.prepare('UPDATE requests SET status = ? WHERE id = ?').run(status, id)
      if (request.status === 'approved') await releaseApprovedRest(request, req.user.username)
    }
  })()
  if (failure) return res.status(failure[0]).json({ error: failure[1] })
  res.json({ ok: true })
})

router.delete('/api/requests/:id', async (req, res) => {
  const id = positiveId(req.params.id)
  const removed = id && await db.transaction(async () => {
    await db.lock('schedule')
    const request = await findRequest(id)
    if (!request) return false
    if (req.user.role !== 'admin' && (request.employeeId !== req.user.employee_id || request.status !== 'pending')) return false
    await db.prepare('DELETE FROM requests WHERE id = ?').run(id)
    if (request.status === 'approved') await releaseApprovedRest(request, req.user.username)
    return true
  })()
  if (!removed) return res.status(404).json({ error: '취소할 수 있는 신청을 찾을 수 없습니다.' })
  res.status(204).end()
})
