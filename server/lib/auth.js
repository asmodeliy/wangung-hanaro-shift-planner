import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import db from '../postgres.js'
import { isHosted } from './env.js'

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`
}
export function verifyPassword(password, stored) {
  try {
    const [salt, expected] = stored.split(':')
    const actual = scryptSync(password, salt, 64)
    const buffer = Buffer.from(expected, 'hex')
    return buffer.length === actual.length && timingSafeEqual(buffer, actual)
  } catch { return false }
}
export function safeUser(user) {
  return { id: user.id, username: user.username, role: user.role, employeeId: user.employee_id ?? null, employeeName: user.employee_name ?? null }
}
const sessionSeconds = 60 * 60 * 24 * 14
export const cookieName = 'hanaro_session'
export async function createSession(user, res) {
  const token = randomBytes(32).toString('base64url')
  const expiresAt = Math.floor(Date.now() / 1000) + sessionSeconds
  await db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(createHash('sha256').update(token).digest('hex'), user.id, expiresAt)
  res.cookie(cookieName, token, { httpOnly: true, sameSite: 'strict', secure: isHosted || process.env.COOKIE_SECURE === 'true', maxAge: sessionSeconds * 1000, path: '/' })
}
export async function clearSession(req, res) {
  const token = req.cookies?.[cookieName] ?? parseCookies(req.headers.cookie)[cookieName]
  if (token) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(createHash('sha256').update(token).digest('hex'))
  res.clearCookie(cookieName, { httpOnly: true, sameSite: 'strict', secure: isHosted || process.env.COOKIE_SECURE === 'true', path: '/' })
}
// 깨진 쿠키 하나 때문에 모든 요청이 500이 되지 않게 한다.
function safeDecode(value) {
  try { return decodeURIComponent(value) } catch { return value }
}
export function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(part => part.trim().split(/=(.*)/s).slice(0, 2)).filter(([key, value]) => key && value).map(([key, value]) => [key, safeDecode(value)]))
}
export async function loadUser(req, _res, next) {
  const token = parseCookies(req.headers.cookie)[cookieName]
  if (token) {
    const digest = createHash('sha256').update(token).digest('hex')
    const user = await db.prepare(`SELECT u.id, u.username, u.role, u.employee_id, e.name AS employee_name
      FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN employees e ON e.id = u.employee_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND (u.role = 'admin' OR e.active = 1)`).get(digest, Math.floor(Date.now() / 1000))
    req.user = user ?? null
  }
  next()
}
export const requireUser = (req, res, next) => req.user ? next() : res.status(401).json({ error: '로그인이 필요합니다.' })
export const requireAdmin = (req, res, next) => req.user?.role === 'admin' ? next() : res.status(req.user ? 403 : 401).json({ error: req.user ? '관리자 권한이 필요합니다.' : '로그인이 필요합니다.' })
