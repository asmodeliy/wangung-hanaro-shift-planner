import { Router } from 'express'
import db from '../postgres.js'
import { requireAdmin } from '../lib/auth.js'
import { defaultRules, normalizeRules, seoulDateKey } from '../planner.js'
import { positiveId } from '../lib/http.js'
import { invalidateConfirmed, updateSettings } from '../lib/settings.js'

export const router = Router()


router.get('/api/employees', async (req, res) => {
  const rows = req.user.role === 'admin'
    ? (await db.prepare('SELECT id, name, employment_type AS employmentType, duty_type AS dutyType, produce_qualified AS produceQualified, produce_backup AS produceBackup, active, notes, work_rules FROM employees ORDER BY sort_order, id').all()).map(({ work_rules, produceQualified, produceBackup, ...employee }) => ({ ...employee, produceQualified: Boolean(produceQualified), produceBackup: Boolean(produceBackup), workRules: JSON.parse(work_rules) }))
    : await db.prepare('SELECT id, name, active, duty_type AS dutyType FROM employees ORDER BY sort_order, id').all()
  res.json(rows)
})
router.post('/api/employees', requireAdmin, async (req, res) => {
  const body = req.body ?? {}
  const name = String(body.name ?? '').trim()
  const employmentType = body.employmentType ?? '정규직'
  const dutyType = body.dutyType ?? (employmentType === '정규직' ? 'functional' : 'support')
  const produceQualified = body.produceQualified ?? false
  const produceBackup = body.produceBackup ?? false
  const { active = true, notes = '', workRules = defaultRules } = body
  if (!name) return res.status(400).json({ error: '직원명을 입력해 주세요.' })
  if (!['정규직', '계약직'].includes(employmentType)) return res.status(400).json({ error: '직원 정보를 확인해 주세요.' })
  if (!['functional', 'support', 'other', 'partTime'].includes(dutyType) || typeof produceQualified !== 'boolean' || typeof produceBackup !== 'boolean' || (produceQualified && produceBackup)) return res.status(400).json({ error: '운영 직무와 농산 담당 여부를 확인해 주세요.' })
  let rules
  try { rules = normalizeRules(workRules) } catch (error) { return res.status(400).json({ error: error.message }) }
  const result = await db.prepare(`INSERT INTO employees (name, employment_type, duty_type, produce_qualified, produce_backup, active, notes, work_rules, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM employees))`).run(String(name).trim(), employmentType, dutyType, produceQualified ? 1 : 0, produceBackup ? 1 : 0, active ? 1 : 0, String(notes).trim(), JSON.stringify(rules))
  await invalidateConfirmed()
  res.status(201).json({ id: Number(result.lastInsertRowid), name, employmentType, dutyType, produceQualified, produceBackup, active, notes, workRules: rules })
})
router.put('/api/employees/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id)
  const { name, employmentType, active, notes } = req.body ?? {}
  if (!Number.isInteger(id) || !String(name ?? '').trim() || !['정규직', '계약직'].includes(employmentType)) return res.status(400).json({ error: '직원 정보를 확인해 주세요.' })
  const existing = await db.prepare('SELECT work_rules, duty_type, produce_qualified, produce_backup FROM employees WHERE id = ?').get(id)
  if (!existing) return res.status(404).json({ error: '직원을 찾을 수 없습니다.' })
  const dutyType = req.body.dutyType ?? existing.duty_type ?? (employmentType === '정규직' ? 'functional' : 'support')
  const produceQualified = req.body.produceQualified ?? Boolean(existing.produce_qualified)
  const produceBackup = req.body.produceBackup ?? Boolean(existing.produce_backup)
  if (!['functional', 'support', 'other', 'partTime'].includes(dutyType) || typeof produceQualified !== 'boolean' || typeof produceBackup !== 'boolean' || (produceQualified && produceBackup)) return res.status(400).json({ error: '운영 직무와 농산 담당 여부를 확인해 주세요.' })
  let rules
  try { rules = normalizeRules(req.body.workRules ?? JSON.parse(existing.work_rules)) } catch (error) { return res.status(400).json({ error: error.message }) }
  const result = await db.prepare('UPDATE employees SET name = ?, employment_type = ?, duty_type = ?, produce_qualified = ?, produce_backup = ?, active = ?, notes = ?, work_rules = ? WHERE id = ?').run(String(name).trim(), employmentType, dutyType, produceQualified ? 1 : 0, produceBackup ? 1 : 0, active ? 1 : 0, String(notes ?? '').trim(), JSON.stringify(rules), id)
  if (!result.changes) return res.status(404).json({ error: '직원을 찾을 수 없습니다.' })
  await invalidateConfirmed()
  res.json({ id, name, employmentType, dutyType, produceQualified, produceBackup, active, notes, workRules: rules })
})
router.delete('/api/employees/:id', requireAdmin, async (req, res) => {
  const id = positiveId(req.params.id)
  const failure = await db.transaction(async () => {
    await db.lock('schedule')
    if (!id || !await db.prepare('SELECT 1 FROM employees WHERE id = ?').get(id)) return [404, '직원을 찾을 수 없습니다.']
    // 지난 근무 기록은 보존 대상이다. 삭제하면 함께 사라지므로 퇴사 처리로 안내한다.
    const worked = await db.prepare('SELECT 1 FROM shifts WHERE employee_id = ? AND shift_date < ? UNION ALL SELECT 1 FROM attendance_actual_shifts WHERE employee_id = ? UNION ALL SELECT 1 FROM attendance_punches WHERE employee_id = ? LIMIT 1').get(id, seoulDateKey(), id, id)
    if (worked) return [409, '지난 근무 기록이 있는 직원은 삭제할 수 없습니다. 직원 수정에서 ‘재직 중’을 끄면 기록을 보존한 채 편성에서 제외됩니다.']
    await db.prepare('DELETE FROM employees WHERE id = ?').run(id)
    await updateSettings(settings => {
      settings.daysOffPairs = settings.daysOffPairs.filter(pair => !pair.employeeIds.includes(id))
      for (const group of Object.keys(settings.storeDutyGroups)) settings.storeDutyGroups[group] = settings.storeDutyGroups[group].filter(item => item !== id)
      for (const duty of Object.values(settings.storeDuties)) for (const period of Object.keys(duty)) if (duty[period] === id) duty[period] = null
      settings.confirmedMonths = []
    })
  })()
  if (failure) return res.status(failure[0]).json({ error: failure[1] })
  res.status(204).end()
})
