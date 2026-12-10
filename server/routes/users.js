import { Router } from 'express'
import db from '../postgres.js'
import { hashPassword, requireAdmin } from '../lib/auth.js'

export const router = Router()

router.get('/api/users', requireAdmin, async (_req, res) => res.json(await db.prepare(`SELECT u.id, u.username, u.role, u.employee_id AS employeeId, e.name AS employeeName
  FROM users u LEFT JOIN employees e ON e.id = u.employee_id ORDER BY u.role, e.sort_order, u.username`).all()))
router.post('/api/users/admin', requireAdmin, async (req, res) => {
  const username = String(req.body?.username ?? '').trim()
  const password = String(req.body?.password ?? '')
  if ((await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get()).n >= 2) return res.status(409).json({ error: '관리자 계정은 최대 2개까지 만들 수 있습니다.' })
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) return res.status(400).json({ error: '아이디는 영문, 숫자, 점, 밑줄, 하이픈으로 3~32자 입력해 주세요.' })
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: '비밀번호는 10~128자로 입력해 주세요.' })
  try {
    const result = await db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)').run(username, hashPassword(password), 'admin')
    res.status(201).json({ id: Number(result.lastInsertRowid), username, role: 'admin', employeeId: null, employeeName: null })
  } catch (error) {
    if (String(error?.code).includes('CONSTRAINT') || error?.code === '23505') return res.status(409).json({ error: '이미 사용 중인 아이디입니다.' })
    throw error
  }
})
router.put('/api/users/admin/:id/password', requireAdmin, async (req, res) => {
  const id = Number(req.params.id)
  const password = String(req.body?.password ?? '')
  if (!Number.isInteger(id) || id === req.user.id) return res.status(400).json({ error: '다른 관리자 계정을 선택해 주세요.' })
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: '비밀번호는 10~128자로 입력해 주세요.' })
  const result = await db.prepare("UPDATE users SET password_hash = ? WHERE id = ? AND role = 'admin'").run(hashPassword(password), id)
  if (!result.changes) return res.status(404).json({ error: '관리자 계정을 찾을 수 없습니다.' })
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id)
  res.json({ ok: true })
})
router.delete('/api/users/admin/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id)) return res.status(400).json({ error: '관리자 계정을 확인해 주세요.' })
  if (id === req.user.id) return res.status(409).json({ error: '현재 로그인한 관리자 계정은 여기서 삭제할 수 없습니다.' })
  if ((await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get()).n <= 1) return res.status(409).json({ error: '관리자 계정은 최소 한 개 이상 유지해야 합니다.' })
  const result = await db.prepare("DELETE FROM users WHERE id = ? AND role = 'admin'").run(id)
  if (!result.changes) return res.status(404).json({ error: '관리자 계정을 찾을 수 없습니다.' })
  res.status(204).end()
})
router.put('/api/users/employee/:employeeId', requireAdmin, async (req, res) => {
  const employeeId = Number(req.params.employeeId)
  const username = String(req.body?.username ?? '').trim()
  const password = String(req.body?.password ?? '')
  if (!await db.prepare('SELECT 1 FROM employees WHERE id = ?').get(employeeId)) return res.status(404).json({ error: '직원을 찾을 수 없습니다.' })
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) return res.status(400).json({ error: '아이디는 영문, 숫자, 점, 밑줄, 하이픈으로 3~32자 입력해 주세요.' })
  if (password && (password.length < 10 || password.length > 128)) return res.status(400).json({ error: '새 비밀번호는 10~128자로 입력해 주세요.' })
  const existing = await db.prepare('SELECT id FROM users WHERE employee_id = ?').get(employeeId)
  try {
    if (existing) {
      await db.prepare(`UPDATE users SET username = ?, password_hash = CASE WHEN ? = '' THEN password_hash ELSE ? END WHERE employee_id = ?`)
        .run(username, password, password ? hashPassword(password) : '', employeeId)
      // 비밀번호를 바꾸면 기존에 로그인해 둔 기기도 다시 로그인해야 한다.
      if (password) await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(existing.id)
    } else {
      if (!password) return res.status(400).json({ error: '처음 계정을 만들 때는 비밀번호가 필요합니다.' })
      await db.prepare('INSERT INTO users (username, password_hash, role, employee_id) VALUES (?, ?, ?, ?)').run(username, hashPassword(password), 'employee', employeeId)
    }
  } catch (error) {
    if (String(error?.code).includes('CONSTRAINT') || error?.code === '23505') return res.status(409).json({ error: '이미 사용 중인 아이디입니다.' })
    throw error
  }
  res.json({ ok: true })
})
router.delete('/api/users/employee/:employeeId', requireAdmin, async (req, res) => {
  await db.prepare("DELETE FROM users WHERE employee_id = ? AND role = 'employee'").run(Number(req.params.employeeId))
  res.status(204).end()
})
