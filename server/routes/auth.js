import { Router } from 'express'
import { createHash, timingSafeEqual } from 'node:crypto'
import db from '../postgres.js'
import { clearSession, cookieName, createSession, hashPassword, parseCookies, requireUser, safeUser, verifyPassword } from '../lib/auth.js'
import { isHosted } from '../lib/env.js'

const loginWindowSeconds = 15 * 60
const maxLoginFailures = 10
const clientAddress = req => String((isHosted && req.headers['x-forwarded-for']) || req.socket.remoteAddress || '').split(',')[0].trim()

export const router = Router()

router.get('/api/auth/status', async (_req, res) => res.json({ setupNeeded: (await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get()).n === 0, setupKeyRequired: isHosted }))
router.post('/api/auth/setup', async (req, res) => {
  if (await db.prepare("SELECT 1 FROM users WHERE role = 'admin'").get()) return res.status(409).json({ error: '관리자 계정이 이미 설정되어 있습니다. 로그인해 주세요.' })
  if (isHosted) {
    const expectedBytes = Buffer.from(String(process.env.INITIAL_ADMIN_SETUP_KEY ?? ''))
    const suppliedBytes = Buffer.from(String(req.body?.setupKey ?? ''))
    if (!expectedBytes.length || expectedBytes.length !== suppliedBytes.length || !timingSafeEqual(expectedBytes, suppliedBytes)) return res.status(403).json({ error: '최초 관리자 설정 키를 확인해 주세요.' })
  } else {
    const address = String(req.socket.remoteAddress ?? '')
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) return res.status(403).json({ error: '최초 관리자 계정은 서버 PC에서 설정해 주세요.' })
  }
  const username = String(req.body?.username ?? '').trim()
  const password = String(req.body?.password ?? '')
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) return res.status(400).json({ error: '아이디는 영문, 숫자, 점, 밑줄, 하이픈으로 3~32자 입력해 주세요.' })
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: '비밀번호는 10자 이상 입력해 주세요.' })
  const result = await db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)').run(username, hashPassword(password), 'admin')
  await createSession({ id: result.lastInsertRowid }, res)
  res.status(201).json({ user: { id: Number(result.lastInsertRowid), username, role: 'admin', employeeId: null, employeeName: null } })
})
router.post('/api/auth/login', async (req, res) => {
  const username = String(req.body?.username ?? '').trim()
  const password = String(req.body?.password ?? '')
  const now = Math.floor(Date.now() / 1000)
  const attemptKey = `${clientAddress(req)}|${username.toLowerCase().slice(0, 64)}`
  await db.prepare('DELETE FROM login_failures WHERE failed_at < ?').run(now - loginWindowSeconds)
  const failures = Number((await db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE attempt_key = ?').get(attemptKey)).n)
  if (failures >= maxLoginFailures) return res.status(429).json({ error: '로그인 시도가 너무 많습니다. 15분 뒤에 다시 시도해 주세요.' })
  const user = await db.prepare(`SELECT u.id, u.username, u.password_hash, u.role, u.employee_id, e.name AS employee_name, e.active AS employee_active
    FROM users u LEFT JOIN employees e ON e.id = u.employee_id WHERE u.username = ?`).get(username)
  if (!user || (user.role === 'employee' && !user.employee_active) || !verifyPassword(password, user.password_hash)) {
    await db.prepare('INSERT INTO login_failures (attempt_key, failed_at) VALUES (?, ?)').run(attemptKey, now)
    return res.status(401).json({ error: '아이디 또는 비밀번호를 확인해 주세요.' })
  }
  await db.prepare('DELETE FROM login_failures WHERE attempt_key = ?').run(attemptKey)
  await clearSession(req, res)
  await createSession(user, res)
  res.json({ user: safeUser(user) })
})
router.post('/api/auth/logout', async (req, res) => { await clearSession(req, res); res.status(204).end() })
router.get('/api/auth/me', requireUser, (req, res) => res.json({ user: safeUser(req.user) }))
router.put('/api/auth/password', requireUser, async (req, res) => {
  const currentPassword = String(req.body?.currentPassword ?? '')
  const newPassword = String(req.body?.newPassword ?? '')
  if (newPassword.length < 10 || newPassword.length > 128) return res.status(400).json({ error: '새 비밀번호는 10~128자로 입력해 주세요.' })
  const user = await db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id)
  if (!user || !verifyPassword(currentPassword, user.password_hash)) return res.status(400).json({ error: '현재 비밀번호를 확인해 주세요.' })
  const token = parseCookies(req.headers.cookie)[cookieName]
  const digest = createHash('sha256').update(token).digest('hex')
  await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(newPassword), req.user.id)
  await db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(req.user.id, digest)
  res.json({ ok: true })
})
