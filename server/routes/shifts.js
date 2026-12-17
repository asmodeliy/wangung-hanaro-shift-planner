import { Router } from 'express'
import { expandPartTimeFixedShifts } from '../../shared/part-time.mjs'
import { netWorkMinutes } from '../../shared/work-time.mjs'
import db from '../postgres.js'
import { requireAdmin } from '../lib/auth.js'
import { canWorkFullShift, monthDates, seoulDateKey, validDate, validateSchedule, weekDates } from '../planner.js'
import { confirmationToken } from '../confirmation.js'
import { nextMonth } from '../lib/dates.js'
import { invalidateConfirmed, readSettings, shiftTimesForEmployee, updateSettings } from '../lib/settings.js'
import { holidaysFor, photoIssues, planningInput, readActualShifts, readDataJson, recordScheduleHistory, shiftWorkColumns, snapshotShiftSql, writeDataJson } from '../lib/schedule-store.js'

export const router = Router()

router.get('/api/shifts', async (req, res) => {
  const month = String(req.query.month ?? '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '월 형식은 YYYY-MM이어야 합니다.' })
  const [storedRows, partTimeRows, settings] = await Promise.all([
    db.prepare(`SELECT s.employee_id AS employeeId, s.shift_date AS date, s.code, ${shiftWorkColumns}, e.name AS employeeName, e.employment_type AS employmentType, e.produce_qualified AS produceQualified, e.produce_backup AS produceBackup, CASE WHEN l.employee_id IS NULL THEN 0 ELSE 1 END AS locked
      FROM shifts s JOIN employees e ON e.id = s.employee_id LEFT JOIN shift_locks l ON l.employee_id = s.employee_id AND l.shift_date = s.shift_date WHERE s.shift_date >= ? AND s.shift_date < ? ORDER BY s.shift_date, e.sort_order, e.id`)
      .all(`${month}-01`, `${nextMonth(month)}-01`),
    db.prepare(`SELECT id, name, employment_type AS employmentType, duty_type AS dutyType, produce_qualified AS produceQualified, produce_backup AS produceBackup, active, resigned_date AS resignedDate, work_rules
      FROM employees WHERE duty_type = 'partTime' ORDER BY sort_order, id`).all(),
    readSettings(),
  ])
  const partTimers = partTimeRows.map(({ work_rules, produceQualified, produceBackup, ...employee }) => ({
    ...employee,
    produceQualified: Boolean(produceQualified),
    produceBackup: Boolean(produceBackup),
    workRules: JSON.parse(work_rules),
  }))
  const rows = expandPartTimeFixedShifts({
    employees: partTimers,
    shifts: storedRows,
    dates: monthDates(month),
    holidays: holidaysFor(Number(month.slice(0, 4)), settings),
  })
  if (req.user.role === 'admin') return res.json(rows.map(row => ({ ...row, locked: Boolean(row.locked), fixed: Boolean(row.fixed) })))
  res.json(rows.map(({ employmentType, produceQualified, produceBackup, locked, fixed, ...row }) => {
    const times = row.code === 'partTime' ? row : row.code === 'off' ? null : shiftTimesForEmployee(employmentType, row.code, settings, Boolean(produceQualified), Boolean(produceBackup), row.employeeId)
    return { ...row, composeRelief: row.code !== 'off' && settings.storeDuties[row.date]?.composeRelief === row.employeeId, locked: Boolean(locked), fixed: Boolean(fixed), start: times?.start ?? null, end: times?.end ?? null }
  }))
})
router.get('/api/shifts/history', requireAdmin, async (req, res) => {
  const month = String(req.query.month ?? '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '월 형식은 YYYY-MM이어야 합니다.' })
  const rows = await db.prepare('SELECT id, month, username, action, created_at AS createdAt, json_array_length(snapshot::json->\'shifts\') AS shiftCount FROM schedule_history WHERE month = ? ORDER BY id DESC LIMIT 100').all(month)
  res.json(rows)
})
router.post('/api/shifts/history/:id/restore', requireAdmin, async (req, res, next) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: '복원할 이력을 확인해 주세요.' })
  try {
    const revision = await db.prepare('SELECT id, month, snapshot FROM schedule_history WHERE id = ?').get(id)
    if (!revision) return res.status(404).json({ error: '복원할 이력을 찾을 수 없습니다.' })
    const month = revision.month
    const snapshot = JSON.parse(revision.snapshot)
    if (!Array.isArray(snapshot.shifts) || !Array.isArray(snapshot.locks)) return res.status(409).json({ error: '이력 데이터 형식이 올바르지 않습니다.' })
    const employees = new Set((await db.prepare('SELECT id FROM employees').all()).map(row => Number(row.id)))
    // Past dates stay frozen exactly like manual edits do, unless the admin explicitly allowed them.
    const today = seoulDateKey()
    const editablePast = new Set((await readSettings()).editablePastShiftDates)
    const isFrozen = date => date < today && !editablePast.has(date)
    const restorable = item => employees.has(Number(item.employeeId)) && !isFrozen(item.date)
    const shifts = snapshot.shifts.filter(restorable)
    const locks = snapshot.locks.filter(restorable)
    const dates = monthDates(month).filter(date => !isFrozen(date))
    const frozenCurrentCount = (await db.prepare(snapshotShiftSql).all(`${month}-01`, `${nextMonth(month)}-01`)).filter(item => isFrozen(item.date)).length
    const lockedMonth = Boolean(snapshot.lockedMonth)
    const user = req.user.username
    const action = `복원 전 상태 (이력 #${id} 복원)`
    const countRemainingLocks = `SELECT 1 FROM shift_locks WHERE shift_date >= ? AND shift_date < ? LIMIT 1`
    const [from, until] = [`${month}-01`, `${nextMonth(month)}-01`]
    await db.transaction(async () => {
      await db.lock('schedule')
      await recordScheduleHistory(month, user, action)
      await db.prepare('DELETE FROM shifts WHERE shift_date = ANY(?::text[])').run(dates)
      await db.prepare('DELETE FROM shift_locks WHERE shift_date = ANY(?::text[])').run(dates)
      await db.prepare(`INSERT INTO shifts (employee_id, shift_date, code, work_start, work_end, break_minutes)
        SELECT (item->>'employeeId')::bigint, item->>'date', item->>'code', item->>'start', item->>'end',
          (item->>'breakMinutes')::integer FROM jsonb_array_elements(?::jsonb) AS entries(item)`).run(JSON.stringify(shifts))
      await db.prepare(`INSERT INTO shift_locks (employee_id, shift_date, code)
        SELECT (item->>'employeeId')::bigint, item->>'date', item->>'code'
        FROM jsonb_array_elements(?::jsonb) AS entries(item)`).run(JSON.stringify(locks))
      const keepsLocks = await db.prepare(countRemainingLocks).get(from, until)
      if (lockedMonth || keepsLocks) await db.prepare('INSERT INTO locked_months (month) VALUES (?) ON CONFLICT(month) DO NOTHING').run(month)
      else await db.prepare('DELETE FROM locked_months WHERE month = ?').run(month)
      await invalidateConfirmed(month)
    })()
    const omittedEmployees = snapshot.shifts.filter(item => !employees.has(Number(item.employeeId))).length
    const keptPastDates = frozenCurrentCount
    res.json({ ok: true, month, restored: shifts.length, omittedEmployees, keptPastDates })
  } catch (error) { next(error) }
})
router.put('/api/shifts', requireAdmin, async (req, res) => {
  const { date, code, start, end, breakMinutes } = req.body ?? {}
  const employee = Number(req.body?.employeeId)
  if (!Number.isInteger(employee) || !validDate(String(date ?? '')) || !['open', 'close', 'full', 'off', 'partTime', ''].includes(code)) return res.status(400).json({ error: '근무표 입력을 확인해 주세요.' })
  const month = date.slice(0, 7)
  // 검사와 저장을 한 잠금 안에서 처리해, 동시에 눌러도 '종일 하루 1명' 같은 규칙이 깨지지 않게 한다.
  const failure = await db.transaction(async () => {
    await db.lock('schedule')
    const settings = await readSettings()
    const explicitPastEdit = date < seoulDateKey() && settings.editablePastShiftDates.includes(date)
    if (date < seoulDateKey() && !explicitPastEdit) return [409, `${date}는 지난 날짜라 고정되어 수정할 수 없습니다.`]
    const record = await db.prepare('SELECT id, employment_type AS employmentType, duty_type AS dutyType, work_rules FROM employees WHERE id = ? AND active = 1').get(employee)
    if (!record) return [404, '재직 직원을 찾을 수 없습니다.']
    if (code && code !== 'off' && (code === 'partTime') !== (record.dutyType === 'partTime')) {
      return [422, '파트타이머 근무는 근무시간을 직접 입력해 주세요.']
    }
    if (code === 'partTime' && netWorkMinutes(start, end, breakMinutes) === null) {
      return [400, '종료 시각은 시작 시각보다 늦고, 휴게시간은 전체 근무시간보다 짧아야 합니다.']
    }
    if (code === 'full') {
      if (!canWorkFullShift({ workRules: JSON.parse(record.work_rules) })) {
        const isWeekend = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay())
        if (record.employmentType !== '정규직' || !settings.operations.weekendRegularFullShift || !isWeekend) return [422, '종일근무는 주말 정규직만 배정할 수 있습니다.']
        const [weekStart, , , , , , weekEnd] = weekDates(date)
        if (await db.prepare("SELECT 1 FROM shifts WHERE employee_id = ? AND code = 'full' AND shift_date >= ? AND shift_date <= ? AND shift_date != ?").get(employee, weekStart, weekEnd, date)) return [422, '정규직 한 명은 한 주에 종일근무를 한 번만 할 수 있습니다.']
      }
      const othersOnFull = await db.prepare("SELECT e.name FROM shifts s JOIN employees e ON e.id = s.employee_id WHERE s.shift_date = ? AND s.code = 'full' AND s.employee_id != ? AND e.active = 1").get(date, employee)
      if (othersOnFull) return [422, `${date}에는 ${othersOnFull.name} 님이 이미 종일근무 중입니다. 하루에 종일근무는 한 명만 배정할 수 있습니다.`]
    }
    if (!explicitPastEdit && await db.prepare('SELECT 1 FROM shift_locks WHERE employee_id = ? AND shift_date = ?').get(employee, date)) return [409, `${date}에 이미 입력한 근무는 확정되어 수정할 수 없습니다. 빈칸만 편집해 주세요.`]
    const previous = await db.prepare(`SELECT code, ${shiftWorkColumns} FROM shifts WHERE employee_id = ? AND shift_date = ?`).get(employee, date)
    if ((previous?.code ?? '') === code && (code !== 'partTime' || (previous.start === start && previous.end === end && previous.breakMinutes === breakMinutes))) return
    await recordScheduleHistory(month, req.user.username, `${date} 근무 수정`)
    if (explicitPastEdit) {
      await db.prepare('DELETE FROM shift_locks WHERE employee_id = ? AND shift_date = ?').run(employee, date)
      const remaining = await db.prepare('SELECT 1 FROM shift_locks WHERE shift_date >= ? AND shift_date < ? LIMIT 1').get(`${month}-01`, `${nextMonth(month)}-01`)
      if (!remaining) await db.prepare('DELETE FROM locked_months WHERE month = ?').run(month)
    }
    if (code === '') await db.prepare('DELETE FROM shifts WHERE employee_id = ? AND shift_date = ?').run(employee, date)
    else await db.prepare(`INSERT INTO shifts (employee_id, shift_date, code, work_start, work_end, break_minutes) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(employee_id, shift_date) DO UPDATE SET code = excluded.code, work_start = excluded.work_start,
      work_end = excluded.work_end, break_minutes = excluded.break_minutes, updated_at = CURRENT_TIMESTAMP`)
      .run(employee, date, code, code === 'partTime' ? start : null, code === 'partTime' ? end : null, code === 'partTime' ? breakMinutes : null)
    await invalidateConfirmed(month)
  })()
  if (failure) return res.status(failure[0]).json({ error: failure[1] })
  res.json({ ok: true })
})
router.get('/api/shifts/validation', requireAdmin, async (req, res) => {
  const month = String(req.query.month ?? '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '월 형식을 확인해 주세요.' })
  const input = await planningInput(month)
  const actualShifts = await readActualShifts(`${month}-01`, monthDates(month).at(-1))
  res.json({ ...validateSchedule({ ...input, shifts: input.existingShifts }), actualShifts })
})
router.post('/api/shifts/lock-existing', requireAdmin, async (req, res) => {
  const month = String(req.body?.month ?? '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '고정할 월 형식을 확인해 주세요.' })
  const range = [`${month}-01`, `${nextMonth(month)}-01`]
  // 칸 하나만 고정했거나 희망휴무를 승인한 달에서도, 아직 고정되지 않은 입력을 모두 고정한다.
  const result = await db.transaction(async () => {
    await db.lock('schedule')
    const added = Number((await db.prepare(`SELECT COUNT(*) AS n FROM shifts s WHERE s.shift_date >= ? AND s.shift_date < ?
      AND NOT EXISTS (SELECT 1 FROM shift_locks l WHERE l.employee_id = s.employee_id AND l.shift_date = s.shift_date)`).get(...range)).n)
    if (added) {
      await recordScheduleHistory(month, req.user.username, '기존 입력 고정')
      await db.prepare(`INSERT INTO shift_locks (employee_id, shift_date, code)
        SELECT employee_id, shift_date, code FROM shifts WHERE shift_date >= ? AND shift_date < ? ON CONFLICT(employee_id, shift_date) DO NOTHING`).run(...range)
      await db.prepare('INSERT INTO locked_months (month) VALUES (?) ON CONFLICT(month) DO NOTHING').run(month)
    }
    const locked = Number((await db.prepare('SELECT COUNT(*) AS n FROM shift_locks WHERE shift_date >= ? AND shift_date < ?').get(...range)).n)
    return { locked, added }
  })()
  res.json({ ok: true, month, ...result, alreadyLocked: result.added === 0 })
})
router.post('/api/shifts/lock-cell', requireAdmin, async (req, res) => {
  const employeeId = Number(req.body?.employeeId)
  const date = String(req.body?.date ?? '')
  const lock = req.body?.locked === true
  if (!Number.isInteger(employeeId) || !validDate(date)) return res.status(400).json({ error: '고정할 직원과 날짜를 확인해 주세요.' })
  if (lock && date < seoulDateKey() && !(await readSettings()).editablePastShiftDates.includes(date)) return res.status(400).json({ error: '과거 날짜는 운영 설정에서 수정 허용한 경우에만 고정할 수 있습니다.' })
  const shift = await db.prepare('SELECT code FROM shifts WHERE employee_id = ? AND shift_date = ?').get(employeeId, date)
  if (!shift) return res.status(404).json({ error: '먼저 근무 칸에 오픈·마감·휴무를 입력해 주세요.' })
  const currentLock = await db.prepare('SELECT 1 FROM shift_locks WHERE employee_id = ? AND shift_date = ?').get(employeeId, date)
  if (Boolean(currentLock) === lock) return res.json({ ok: true, locked: lock })
  const month = date.slice(0, 7)
  await db.transaction(async () => {
    await db.lock('schedule')
    await recordScheduleHistory(month, req.user.username, `${date} 근무 ${lock ? '고정' : '고정 해제'}`)
    if (lock) {
      await db.prepare('INSERT INTO shift_locks (employee_id, shift_date, code) VALUES (?, ?, ?) ON CONFLICT(employee_id, shift_date) DO UPDATE SET code = excluded.code').run(employeeId, date, shift.code)
      await db.prepare('INSERT INTO locked_months (month) VALUES (?) ON CONFLICT(month) DO NOTHING').run(date.slice(0, 7))
    } else {
      await db.prepare('DELETE FROM shift_locks WHERE employee_id = ? AND shift_date = ?').run(employeeId, date)
      const remaining = await db.prepare('SELECT 1 FROM shift_locks WHERE shift_date >= ? AND shift_date < ? LIMIT 1').get(`${month}-01`, `${nextMonth(month)}-01`)
      if (!remaining) await db.prepare('DELETE FROM locked_months WHERE month = ?').run(month)
    }
  })()
  res.json({ ok: true, locked: lock })
})
router.post('/api/shifts/confirm', requireAdmin, async (req, res) => {
  const month = String(req.body?.month ?? '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '월 형식을 확인해 주세요.' })
  const input = await planningInput(month)
  const validation = validateSchedule({ ...input, shifts: input.existingShifts })
  const staffingGaps = validation.issues.filter(issue => /^\d{4}-\d{2}-\d{2} (오픈|마감) 정규직 없음$/.test(issue.text))
  const blockingIssues = validation.issues.filter(issue => !staffingGaps.includes(issue))
  const pendingIssues = validation.pending
  const problems = [...blockingIssues, ...pendingIssues, ...await photoIssues(month)]
  const token = confirmationToken(month, problems)
  if (problems.length && req.body?.acknowledgement !== token) return res.status(409).json({ error: '확정 전 확인할 항목이 있습니다.', problems, acknowledgement: token })
  await updateSettings(settings => { settings.confirmedMonths = [...new Set([...settings.confirmedMonths, month])] })
  res.json({ ok: true })
})
router.post('/api/shifts/reset', requireAdmin, async (req, res, next) => {
  const month = String(req.body?.month ?? '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '초기화할 월 형식을 확인해 주세요.' })
  try {
    const lockedThroughDate = seoulDateKey()
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
    let backupPath
    backupPath = await db.backup(`${month}-before-reset-${stamp}`)

    const currentImport = await readDataJson('reference-import.json')
    if (currentImport?.month === month) {
      const history = await readDataJson('reference-import-history.json') ?? []
      history.push({ ...currentImport, archivedAt: new Date().toISOString(), archivedBy: req.user.username, reason: '월간 근무표 초기화' })
      await writeDataJson('reference-import-history.json', history)
      await writeDataJson('reference-import.json', { month, entries: [], notes: [], resetAt: new Date().toISOString() })
    }
    const result = await db.transaction(async () => {
      await db.lock('schedule')
      await recordScheduleHistory(month, req.user.username, '월간 근무표 초기화')
      return (await db.prepare(`DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ?
        AND NOT EXISTS (SELECT 1 FROM shift_locks l WHERE l.employee_id = shifts.employee_id AND l.shift_date = shifts.shift_date)`).run(lockedThroughDate, `${month}-01`, `${nextMonth(month)}-01`)).changes
    })()
    await invalidateConfirmed(month)
    res.json({ ok: true, month, deleted: result, preservedThrough: lockedThroughDate, backup: backupPath })
  } catch (error) { next(error) }
})
