import { Router } from 'express'
import { Worker } from 'node:worker_threads'
import db from '../postgres.js'
import { requireAdmin } from '../lib/auth.js'
import { monthDates, restTarget, seoulDateKey, validDate, validateSchedule } from '../planner.js'
import { nextMonth } from '../lib/dates.js'
import { invalidateConfirmed } from '../lib/settings.js'
import { planningInput, recordScheduleHistory } from '../lib/schedule-store.js'
import { currentDataRevision } from '../lib/revision.js'

export const router = Router()
const autoEditableEmployees = "employee_id IN (SELECT id FROM employees WHERE active = 1 AND duty_type <> 'partTime')"

// One database round trip per batch. Existing and locked cells always win.
async function insertGeneratedShifts(shifts, lockedThroughDate) {
  const rows = shifts.filter(entry => entry.date > lockedThroughDate)
    .map(entry => [entry.employeeId, entry.date, entry.code])
  if (!rows.length) return
  await db.prepare(`INSERT INTO shifts (employee_id, shift_date, code)
    SELECT (item->>0)::bigint, item->>1, item->>2 FROM jsonb_array_elements(?::jsonb) AS entries(item)
    ON CONFLICT(employee_id, shift_date) DO NOTHING`).run(JSON.stringify(rows))
}

let generating = false
function solveInWorker(input, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    let received = false
    const worker = new Worker(new URL('../planner-worker.js', import.meta.url), { workerData: input })
    const timer = setTimeout(() => { void worker.terminate(); reject(new Error('자동편성 시간이 초과되었습니다.')) }, timeoutMs)
    worker.once('message', value => { received = true; clearTimeout(timer); resolve(value) })
    worker.once('error', error => { clearTimeout(timer); reject(error) })
    worker.once('exit', code => { clearTimeout(timer); if (!received || code !== 0) reject(new Error('자동편성 작업이 종료되었습니다.')) })
  })
}
router.post('/api/shifts/options', requireAdmin, async (req, res, next) => {
  const month = String(req.body?.month ?? '')
  const mode = req.body?.mode ?? 'replace'
  const offset = Number(req.body?.offset ?? 0)
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !['replace', 'fill', 'rebalance'].includes(mode)) return res.status(400).json({ error: '월과 자동편성 방식을 확인해 주세요.' })
  if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) return res.status(400).json({ error: '추가 탐색 값을 확인해 주세요.' })
  if (mode === 'replace' && await db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month)) return res.status(409).json({ error: `${month}은 기존에 입력한 근무가 확정되어 있습니다. 빈칸 채우기를 사용해 주세요.` })
  if (mode === 'rebalance' && !await db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month)) return res.status(409).json({ error: '먼저 ‘입력된 칸 고정’으로 직접 입력한 근무를 보호해 주세요.' })
  if (generating) return res.status(409).json({ error: '자동편성 중입니다. 잠시 후 다시 실행해 주세요.' })
  generating = true
  try {
    const revision = await currentDataRevision()
    const input = { ...await planningInput(month), mode, lockedThroughDate: seoulDateKey(), alternativeSearch: true }
    const options = []
    const bestEffortOptions = []
    const seen = new Set()
    const rejectedIssues = new Set()
    let rejectedAllRegularOff = false
    const results = []
    // A time-limited solve can return a feasible incumbent that still breaks
    // operational rules. Replace rejected candidates with one more batch so
    // the manager usually receives three valid alternatives in one search.
    for (let batch = 0; batch < 2 && options.length < 3; batch += 1) {
      const batchOffset = offset + results.length
      const batchResults = await Promise.allSettled(Array.from({ length: 3 }, (_, attempt) => solveInWorker({ ...input, seed: 7717 + (batchOffset + attempt) * 104729 }, 55_000)))
      results.push(...batchResults)
      for (const attempt of batchResults) {
        if (attempt.status !== 'fulfilled' || attempt.value.error) continue
        const result = attempt.value
        const { issues, stats } = validateSchedule({ ...input, shifts: result.shifts })
        const signature = result.shifts.map(shift => `${shift.employeeId}:${shift.date}:${shift.code}`).join('|')
        if (seen.has(signature)) continue
        seen.add(signature)
        const weekendCount = monthDates(month).filter(date => [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay())).length
        const weekendRestCounts = stats.map(stat => weekendCount - stat.weekendWork)
        const weekendRestMin = weekendRestCounts.length ? Math.min(...weekendRestCounts) : 0
        const weekendRestMax = weekendRestCounts.length ? Math.max(...weekendRestCounts) : 0
        const weekendRestSpread = weekendRestMax - weekendRestMin
        const averageWeekendRest = weekendRestCounts.length ? weekendRestCounts.reduce((sum, count) => sum + count, 0) / weekendRestCounts.length : 0
        const weekendRestVariance = weekendRestCounts.reduce((sum, count) => sum + (count - averageWeekendRest) ** 2, 0)
        const option = { id: 0, shifts: result.shifts, warnings: [...new Set(result.warnings ?? [])], optimal: result.optimal, issues: issues.map(issue => issue.text), missedRequests: result.missedRequests?.length ?? 0, weekendRestMin, weekendRestMax, weekendRestSpread, weekendRestVariance }
        const regularEmployees = input.employees.filter(employee => employee.employmentType === '정규직')
        const allRegularOffDates = input.settings.operations.requireRegularEachShift && regularEmployees.length
          ? monthDates(month).filter(date => date > input.lockedThroughDate && regularEmployees.every(employee => !result.shifts.some(shift => shift.employeeId === employee.id && shift.date === date && shift.code !== 'off')))
          : []
        if (allRegularOffDates.length) {
          rejectedAllRegularOff = true
          for (const date of allRegularOffDates) rejectedIssues.add(`${date} 정규직 전원 휴무`)
          continue
        }
        const regularRestConflicts = issues.filter(issue => issue.code === 'simultaneousRegularRest')
        if (regularRestConflicts.length) {
          for (const issue of regularRestConflicts) rejectedIssues.add(issue.text)
          continue
        }
        const hasConsecutiveWeekendFull = input.settings.operations.weekendRegularFullShift && issues.some(issue => issue.text.includes('주말 연속 종일근무'))
        if (hasConsecutiveWeekendFull) {
          for (const issue of issues.filter(issue => issue.text.includes('주말 연속 종일근무'))) rejectedIssues.add(issue.text)
          continue
        }
        const hasForbiddenFullShift = issues.some(issue => issue.text.includes('종일근무는 주말 정규직만 가능') || issue.text.includes('주간 종일근무'))
        if (hasForbiddenFullShift) {
          for (const issue of issues.filter(issue => issue.text.includes('종일근무는 주말 정규직만 가능') || issue.text.includes('주간 종일근무'))) rejectedIssues.add(issue.text)
          continue
        }
        if (issues.length) {
          for (const issue of issues) rejectedIssues.add(issue.text)
          bestEffortOptions.push(option)
          continue
        }
        if (options.length < 3) options.push({ ...option, id: options.length + 1 })
      }
    }
    const bestEffort = options.length === 0 && bestEffortOptions.length > 0
    if (bestEffort) {
      bestEffortOptions.sort((a, b) => a.issues.length - b.issues.length || Number(b.optimal) - Number(a.optimal) || a.warnings.length - b.warnings.length)
      options.push(...bestEffortOptions.slice(0, 3).map((option, index) => ({ ...option, id: index + 1 })))
    }
    // Recommend the strongest candidate first so the default selection is the
    // most complete plan, not merely the first seed that happened to solve.
    // When several candidates satisfy the rules, recommend the one that gives
    // the most even Saturday/Sunday rest distribution. Previously the first
    // solver seed won ties, even if its weekend assignments were much less fair.
    options.sort((a, b) => a.issues.length - b.issues.length || Number(b.optimal) - Number(a.optimal) || a.missedRequests - b.missedRequests || a.weekendRestSpread - b.weekendRestSpread || a.weekendRestVariance - b.weekendRestVariance || a.warnings.length - b.warnings.length)
    options.forEach((option, index) => { option.id = index + 1 })
    const explored = results.length
    const plannerError = results.find(attempt => attempt.status === 'fulfilled' && attempt.value.error)?.value.error
    if (!options.length && plannerError) return res.status(422).json({ error: plannerError })
    if (revision !== await currentDataRevision()) return res.status(409).json({ error: '편성 중 직원·일정·조건이 변경되었습니다. 최신 정보로 다시 실행해 주세요.' })
    if (!options.length && rejectedAllRegularOff) return res.status(422).json({ error: '정규직 전원이 쉬는 날짜가 포함된 안은 제외했습니다. 고정 근무와 휴무 조건을 확인한 뒤 다시 탐색해 주세요.' })
    if (!options.length && rejectedIssues.size) return res.status(422).json({ error: `필수 운영 규칙을 충족하는 대안을 찾지 못했습니다. 후보에서 위반 ${rejectedIssues.size}건을 발견했습니다. 예: ${[...rejectedIssues].slice(0, 3).join(' · ')}. 인원·고정 근무·휴무 조건을 확인한 뒤 다시 탐색해 주세요.` })
    if (!options.length) return res.status(422).json({ error: '조건을 충족하는 대안을 찾지 못했습니다. 제약 기준과 기존 고정 배정을 확인해 주세요.' })
    res.json({ month, mode, targetRestDays: restTarget(monthDates(month), input.holidays, input.settings.operations), options, bestEffort, exhaustive: false, explored: offset + explored, nextOffset: offset + explored, revision })
  } catch (error) { next(error) }
  finally { generating = false }
})
router.post('/api/shifts/apply-option', requireAdmin, async (req, res, next) => {
  const month = String(req.body?.month ?? '')
  const shifts = req.body?.shifts
  const mode = req.body?.mode ?? 'replace'
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !['replace', 'fill', 'rebalance'].includes(mode) || !Array.isArray(shifts)) return res.status(400).json({ error: '선택한 편성안을 확인해 주세요.' })
  if (mode === 'replace' && await db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month)) return res.status(409).json({ error: `${month}은 기존 입력이 고정되어 있습니다. 고정 입력을 유지하는 방식으로 다시 대안을 찾아 주세요.` })
  if (mode === 'rebalance' && !await db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month)) return res.status(409).json({ error: '고정된 근무 칸이 없습니다. 다시 대안을 찾아 주세요.' })
  if (!Number.isInteger(req.body?.revision) || req.body.revision !== await currentDataRevision()) return res.status(409).json({ error: '대안을 만든 뒤 근무표나 조건이 변경되었습니다. 최신 정보로 다시 대안을 찾아 주세요.' })
  try {
    const input = { ...await planningInput(month), mode, lockedThroughDate: seoulDateKey() }
    const dates = new Set(monthDates(month))
    const employeeIds = new Set(input.employees.map(employee => employee.id))
    if (shifts.length !== dates.size * employeeIds.size || shifts.some(item => !employeeIds.has(item?.employeeId) || !dates.has(item.date) || !['open', 'close', 'full', 'off'].includes(item.code))) return res.status(400).json({ error: '편성안의 직원·날짜·근무 항목이 올바르지 않습니다.' })
    if (new Set(shifts.map(item => `${item.employeeId}:${item.date}`)).size !== shifts.length) return res.status(400).json({ error: '편성안에 중복된 근무 칸이 있습니다.' })
    const issues = validateSchedule({ ...input, shifts }).issues
    const regularRestConflict = issues.find(issue => issue.code === 'simultaneousRegularRest')
    if (regularRestConflict) return res.status(422).json({ error: `정규직 동시휴무가 포함된 편성안은 적용할 수 없습니다. ${regularRestConflict.text}` })
    if (input.settings.operations.fixShiftStaffing && issues.some(issue => issue.text.includes('고정 인원 불일치'))) return res.status(422).json({ error: '조별 고정 인원을 충족하지 않는 편성안입니다. 다시 편성해 주세요.' })
    const regularEmployees = input.employees.filter(employee => employee.employmentType === '정규직')
    const hasAllRegularOffDay = input.settings.operations.requireRegularEachShift && monthDates(month).some(date => date > input.lockedThroughDate && regularEmployees.length > 0 && regularEmployees.every(employee => !shifts.some(shift => Number(shift.employeeId) === employee.id && shift.date === date && shift.code !== 'off')))
    if (hasAllRegularOffDay) return res.status(422).json({ error: '정규직 전원이 쉬는 날짜가 포함된 편성안은 적용할 수 없습니다.' })
    if (input.settings.operations.weekendRegularFullShift && issues.some(issue => issue.text.includes('주말 연속 종일근무'))) return res.status(422).json({ error: '같은 정규직의 토·일 연속 종일근무가 포함된 편성안은 적용할 수 없습니다.' })
    if (issues.some(issue => issue.text.includes('종일근무는 주말 정규직만 가능') || issue.text.includes('주간 종일근무'))) return res.status(422).json({ error: '종일근무는 주말 정규직만, 한 주에 한 번만 배정할 수 있습니다.' })
    if (issues.length && req.body?.confirmIssues !== true) return res.status(422).json({ error: `필수 운영 규칙 위반 ${issues.length}건이 있습니다. 확인 후 다시 적용해 주세요. ${[...new Set(issues.map(issue => issue.text))].slice(0, 3).join(' · ')}` })
    const applied = await db.transaction(async () => {
      await db.lock('schedule')
      if (req.body.revision !== await currentDataRevision()) return false
      await recordScheduleHistory(month, req.user.username, '자동 편성안 적용')
      if (mode === 'replace') await db.prepare(`DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ? AND ${autoEditableEmployees}`).run(input.lockedThroughDate, `${month}-01`, `${nextMonth(month)}-01`)
      if (mode === 'rebalance') await db.prepare(`DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ? AND ${autoEditableEmployees} AND NOT EXISTS (SELECT 1 FROM shift_locks l WHERE l.employee_id = shifts.employee_id AND l.shift_date = shifts.shift_date)`).run(input.lockedThroughDate, `${month}-01`, `${nextMonth(month)}-01`)
      await insertGeneratedShifts(shifts, input.lockedThroughDate)
      await invalidateConfirmed(month)
      return true
    })()
    if (!applied) return res.status(409).json({ error: '편성 중 근무표가 변경되었습니다. 최신 정보로 다시 실행해 주세요.' })
    res.json({ ok: true })
  } catch (error) { next(error) }
})
router.post('/api/shifts/generate', requireAdmin, async (req, res, next) => {
  const month = String(req.body?.month ?? '')
  const mode = req.body?.mode ?? 'replace'
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !['replace', 'fill', 'rebalance'].includes(mode)) return res.status(400).json({ error: '월과 자동편성 방식을 확인해 주세요.' })
  if (mode === 'replace' && await db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month)) return res.status(409).json({ error: `${month}은 기존에 입력한 근무가 확정되어 있습니다. 기존 입력을 유지하려면 ‘빈칸 채우기’를 사용해 주세요.` })
  if (mode === 'rebalance' && !await db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month)) return res.status(409).json({ error: '먼저 ‘입력된 칸 고정’으로 직접 입력한 근무를 보호해 주세요.' })
  if (generating) return res.status(409).json({ error: '자동편성 중입니다. 잠시 후 다시 실행해 주세요.' })
  generating = true
  try {
    const revision = await currentDataRevision()
    const lockedThroughDate = seoulDateKey()
    const preferredDates = Array.isArray(req.body?.prioritizeRegularCoverageDates)
      ? [...new Set(req.body.prioritizeRegularCoverageDates.map(String).filter(date => validDate(date) && date.startsWith(`${month}-`)))]
      : []
    const planning = await planningInput(month)
    const rawGapPreference = req.body?.preferEmployeeOffOnRegularGap
    const gapEmployeeId = Number(rawGapPreference?.employeeId)
    const preferEmployeeOffOnRegularGap = Number.isInteger(gapEmployeeId) && planning.employees.some(employee => employee.id === gapEmployeeId && employee.employmentType === '정규직')
      ? { employeeId: gapEmployeeId, excludedDates: Array.isArray(rawGapPreference?.excludedDates) ? [...new Set(rawGapPreference.excludedDates.map(String).filter(date => validDate(date) && date.startsWith(`${month}-`)))] : [] }
      : undefined
    const input = { ...planning, mode, lockedThroughDate, prioritizeRegularCoverageDates: preferredDates, preferEmployeeOffOnRegularGap }
    const result = await solveInWorker(input, 55_000)
    if (result.error) return res.status(422).json({ error: result.error })
    if (revision !== await currentDataRevision()) return res.status(409).json({ error: '편성 중 직원·일정·조건이 변경되었습니다. 최신 정보로 다시 실행해 주세요. 기존 근무표는 유지됩니다.' })
    const validation = validateSchedule({ ...input, shifts: result.shifts })
    const regularCoverageGaps = validation.issues.filter(issue => /^\d{4}-\d{2}-\d{2} (오픈|마감) 정규직 없음$/.test(issue.text))
    if (validation.issues.length) return res.status(422).json({ error: `필수 운영 규칙을 충족하지 못해 근무표를 저장하지 않았습니다. ${[...new Set(validation.issues.map(issue => issue.text))].slice(0, 3).join(' · ')}` })
    const warnings = [...(result.warnings ?? [])]
    if (regularCoverageGaps.length && !warnings.some(warning => warning.includes('정규직 오픈·마감 배치'))) {
      warnings.unshift(`월 휴무 기준을 유지해 정규직 오픈·마감 배치가 ${regularCoverageGaps.length}회 부족합니다. ${regularCoverageGaps.map(issue => issue.text).join(' · ')} 해당 근무는 가능한 직원으로 편성했습니다.`)
    }
    const existingCells = new Set(input.existingShifts.map(entry => `${entry.employeeId}:${entry.date}`))
    const skippedLockedBlanks = result.shifts.filter(entry => entry.date <= lockedThroughDate && !existingCells.has(`${entry.employeeId}:${entry.date}`))
    if (skippedLockedBlanks.length) warnings.push(`지난 날짜 ${lockedThroughDate}까지 입력되지 않은 ${skippedLockedBlanks.length}칸은 고정 기간이라 자동 편성하지 않았습니다.`)
    let backupPath
    if (mode === 'rebalance') {
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
      backupPath = await db.backup(`${month}-before-rebalance-${stamp}`)
    }
    const applied = await db.transaction(async () => {
      await db.lock('schedule')
      if (revision !== await currentDataRevision()) return false
      await recordScheduleHistory(month, req.user.username, `자동 편성 (${mode})`)
      if (mode === 'replace') await db.prepare(`DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ? AND ${autoEditableEmployees}`).run(lockedThroughDate, month + '-01', nextMonth(month) + '-01')
      if (mode === 'rebalance') await db.prepare(`DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ?
        AND ${autoEditableEmployees} AND NOT EXISTS (SELECT 1 FROM shift_locks l WHERE l.employee_id = shifts.employee_id AND l.shift_date = shifts.shift_date)`).run(lockedThroughDate, month + '-01', nextMonth(month) + '-01')
      await insertGeneratedShifts(result.shifts, lockedThroughDate)
      await invalidateConfirmed(month)
      return true
    })()
    if (!applied) return res.status(409).json({ error: '편성 중 근무표가 변경되었습니다. 최신 정보로 다시 실행해 주세요.' })
    res.json({ ok: true, targetRestDays: result.targetRestDays, assignments: result.shifts.length - skippedLockedBlanks.length, warnings, optimal: result.optimal, backup: backupPath })
  } catch (error) { next(error) }
  finally { generating = false }
})
