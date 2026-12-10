import Holidays from 'date-holidays'
import express from 'express'
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import multer from 'multer'
import nodemailer from 'nodemailer'
import postgres, { initializePostgres } from './postgres.js'
import { buildScheduleWorkbook } from './export.js'
import { buildSchedulePdf } from './exportPdf.js'
import { applyActualShifts, compareAttendance, parseAttendanceWorkbook, recompareAttendance, selectAttendanceMonth } from './attendance.js'
import { createOvertimeWorkbook } from './overtime-export.js'
import { assignStoreDuties, dutyGroups, dutyPeriods, eligibleStoreDuty } from './store-duty.js'
import { createOvertimeHwpxArchive } from './overtime-hwpx.js'
import { confirmationToken } from './confirmation.js'
import { defaultRules, defaultOperationRules, defaultRulePriorities, normalizeRules, validDate, monthDates, weekDates, restTarget, validateSchedule, seoulDateKey, canWorkFullShift } from './planner.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const isHosted = process.env.VERCEL === '1'
if (!process.env.DATABASE_URL) throw new Error('Neon 연결을 위해 DATABASE_URL 환경변수를 설정해 주세요.')
const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(root, 'data')
if (!isHosted) mkdirSync(dataDir, { recursive: true })
const db = postgres
await initializePostgres()

const defaultSettings = {
  shiftTimes: {
    open: { regular: { start: '08:00', end: '17:00' }, contract: { start: '08:30', end: '17:30' } },
    close: { regular: { start: '11:00', end: '20:00' }, contract: { start: '11:00', end: '20:00' } },
    produceOpen: { start: '08:00', end: '17:00' },
    compose: { start: '09:30', end: '18:30' },
  },
  storeDutyGroups: { office: [], compose: [], butcher: [] },
  daysOffPairs: [], additionalHolidays: [], produceOpenExceptions: [], editablePastShiftDates: [], storeDuties: {}, confirmedMonths: [], operations: { ...defaultOperationRules },
}

const employeeCount = Number((await db.prepare('SELECT COUNT(*) AS n FROM employees').get()).n)
if (employeeCount === 0) {
  const seedPath = path.join(dataDir, 'initial-employees.json')
  if (existsSync(seedPath)) {
    const seed = JSON.parse(readFileSync(seedPath, 'utf8').replace(/^\uFEFF/, ''))
    const insert = db.prepare('INSERT INTO employees (name, employment_type, duty_type, produce_qualified, produce_backup, work_rules, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)')
    await db.transaction(async () => {
      for (const [index, employee] of seed.entries()) await insert.run(employee.name, employee.employmentType ?? '정규직', employee.dutyType ?? (employee.employmentType === '계약직' ? 'support' : 'functional'), employee.produceQualified ? 1 : 0, employee.produceBackup ? 1 : 0, JSON.stringify(normalizeRules(employee.workRules ?? defaultRules)), index)
    })()
  }
}

if (!(await db.prepare('SELECT 1 FROM app_settings WHERE setting_key = ?').get('main'))) {
  const settings = structuredClone(defaultSettings)
  const seedPath = path.join(dataDir, 'initial-settings.json')
  if (existsSync(seedPath)) Object.assign(settings, JSON.parse(readFileSync(seedPath, 'utf8').replace(/^\uFEFF/, '')))
  await db.prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)').run('main', JSON.stringify(settings))
}
async function readSettings() {
  const row = await db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?').get('main')
  if (!row) return structuredClone(defaultSettings)
  const stored = JSON.parse(row.setting_value)
  const savedTimes = stored.shiftTimes && typeof stored.shiftTimes === 'object' ? stored.shiftTimes : {}
  const mergeShiftTime = (shift, type) => {
    const value = savedTimes[shift]?.[type]
    return { ...defaultSettings.shiftTimes[shift][type], ...(value && typeof value === 'object' ? value : {}) }
  }
  const settings = {
    ...defaultSettings,
    ...stored,
    shiftTimes: {
      open: { regular: mergeShiftTime('open', 'regular'), contract: mergeShiftTime('open', 'contract') },
      close: { regular: mergeShiftTime('close', 'regular'), contract: mergeShiftTime('close', 'contract') },
      produceOpen: { ...defaultSettings.shiftTimes.produceOpen, ...(savedTimes.produceOpen && typeof savedTimes.produceOpen === 'object' ? savedTimes.produceOpen : {}) },
      compose: { ...defaultSettings.shiftTimes.compose, ...savedTimes.compose },
    },
    operations: { ...defaultOperationRules, ...stored.operations, rulePriorities: { ...defaultRulePriorities, ...stored.operations?.rulePriorities } },
  }
  delete settings.operations.avoidUnneededProduceBackup
  settings.daysOffPairs = Array.isArray(settings.daysOffPairs) ? settings.daysOffPairs : []
  settings.produceOpenExceptions = Array.isArray(settings.produceOpenExceptions) ? settings.produceOpenExceptions.filter(validDate) : []
  settings.editablePastShiftDates = Array.isArray(settings.editablePastShiftDates) ? settings.editablePastShiftDates.filter(validDate) : []
  settings.storeDuties = settings.storeDuties && typeof settings.storeDuties === 'object' && !Array.isArray(settings.storeDuties) ? settings.storeDuties : {}
  settings.storeDutyGroups = Object.fromEntries(dutyGroups.map(group => [group, Array.isArray(stored.storeDutyGroups?.[group]) ? stored.storeDutyGroups[group] : []]))
  return settings
}
function shiftTimesForEmployee(employmentType, code, settings, produceQualified = false, produceBackup = false, employeeId) {
  if (settings.storeDutyGroups.compose.includes(employeeId)) return settings.shiftTimes.compose
  const type = employmentType === '계약직' ? 'contract' : 'regular'
  if (code === 'open' && (produceQualified || produceBackup)) return settings?.shiftTimes?.produceOpen ?? defaultSettings.shiftTimes.produceOpen
  if (code === 'full') {
    const openTime = (produceQualified || produceBackup) ? (settings?.shiftTimes?.produceOpen ?? defaultSettings.shiftTimes.produceOpen) : settings?.shiftTimes?.open?.[type] ?? defaultSettings.shiftTimes.open[type]
    return {
      start: openTime.start,
      end: settings?.shiftTimes?.close?.[type]?.end ?? defaultSettings.shiftTimes.close[type].end,
    }
  }
  return settings?.shiftTimes?.[code]?.[type] ?? defaultSettings.shiftTimes[code][type]
}
async function saveSettings(value) {
  await db.prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value').run('main', JSON.stringify(value))
}
const fullShiftMigration = await db.prepare('SELECT 1 FROM app_settings WHERE setting_key = ?').get('migration:allow-full-shift-generation')
if (!fullShiftMigration) {
  const row = await db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?').get('main')
  if (row) {
    const value = JSON.parse(row.setting_value)
    value.operations = { ...defaultOperationRules, ...value.operations }
    value.operations.allowFullShiftGeneration = true
    await saveSettings(value)
  }
  await db.prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO NOTHING').run('migration:allow-full-shift-generation', 'done')
}
async function runTransaction(asyncWork) {
  return db.transaction(asyncWork)()
}
const historyLimitPerMonth = 200
function snapshotRange(month) { return [`${month}-01`, `${nextMonth(month)}-01`] }
const snapshotShiftSql = 'SELECT employee_id AS employeeId, shift_date AS date, code FROM shifts WHERE shift_date >= ? AND shift_date < ? ORDER BY shift_date, employee_id'
const snapshotLockSql = 'SELECT employee_id AS employeeId, shift_date AS date, code FROM shift_locks WHERE shift_date >= ? AND shift_date < ? ORDER BY shift_date, employee_id'
async function captureScheduleSnapshot(month) {
  const [from, until] = snapshotRange(month)
  const [shifts, locks, lockedMonth] = await Promise.all([
    db.prepare(snapshotShiftSql).all(from, until),
    db.prepare(snapshotLockSql).all(from, until),
    db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month),
  ])
  return JSON.stringify({ shifts, locks, lockedMonth: Boolean(lockedMonth) })
}
function captureScheduleSnapshotSync(month) {
  const [from, until] = snapshotRange(month)
  return JSON.stringify({ shifts: db.prepare(snapshotShiftSql).all(from, until), locks: db.prepare(snapshotLockSql).all(from, until), lockedMonth: Boolean(db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month)) })
}
const historyInsertSql = 'INSERT INTO schedule_history (month, username, action, snapshot) VALUES (?, ?, ?, ?)'
const historyPruneSql = 'DELETE FROM schedule_history WHERE month = ? AND id NOT IN (SELECT id FROM schedule_history WHERE month = ? ORDER BY id DESC LIMIT ?)'
// The snapshot is taken inside the same transaction as the change so the stored "before" state is never stale.
async function recordScheduleHistory(month, username, action) {
  await db.prepare(historyInsertSql).run(month, username, action, await captureScheduleSnapshot(month))
  await db.prepare(historyPruneSql).run(month, month, historyLimitPerMonth)
}
function recordScheduleHistorySync(month, username, action) {
  db.prepare(historyInsertSql).run(month, username, action, captureScheduleSnapshotSync(month))
  db.prepare(historyPruneSql).run(month, month, historyLimitPerMonth)
}
async function invalidateConfirmed() { const settings = await readSettings(); settings.confirmedMonths = []; await saveSettings(settings) }
async function activeEmployees() {
  return (await db.prepare('SELECT id, name, employment_type AS employmentType, duty_type AS dutyType, produce_qualified AS produceQualified, produce_backup AS produceBackup, active, notes, work_rules FROM employees WHERE active = 1 ORDER BY sort_order, id').all()).map(({ work_rules, produceQualified, produceBackup, ...employee }) => ({ ...employee, produceQualified: Boolean(produceQualified), produceBackup: Boolean(produceBackup), workRules: JSON.parse(work_rules) }))
}
function holidaysFor(year, settings) {
  const holidays = new Holidays('KR').getHolidays(year).filter(item => item.type === 'public').map(item => ({ date: item.date.slice(0, 10), name: item.name }))
  const custom = settings.additionalHolidays.filter(date => date.startsWith(`${year}-`)).map(date => ({ date, name: '추가 공휴일' }))
  return [...new Map([...holidays, ...custom].map(item => [item.date, item])).values()].sort((a, b) => a.date.localeCompare(b.date))
}
async function planningInput(month) {
  const dates = monthDates(month)
  const [year, monthNumber] = month.split('-').map(Number)
  const previousMonthDate = new Date(Date.UTC(year, monthNumber - 2, 1))
  const previousMonth = `${previousMonthDate.getUTCFullYear()}-${String(previousMonthDate.getUTCMonth() + 1).padStart(2, '0')}`
  const shifts = await db.prepare(`SELECT s.employee_id AS employeeId, s.shift_date AS date, s.code,
    CASE WHEN l.employee_id IS NULL THEN 0 ELSE 1 END AS locked
    FROM shifts s LEFT JOIN shift_locks l ON l.employee_id = s.employee_id AND l.shift_date = s.shift_date
    WHERE s.shift_date >= ? AND s.shift_date <= ?`).all(`${previousMonth}-01`, weekDates(dates.at(-1))[6])
  const settings = await readSettings()
  return { month, employees: await activeEmployees(), settings, holidays: holidaysFor(Number(month.slice(0, 4)), settings), adjacentHolidays: holidaysFor(previousMonthDate.getUTCFullYear(), settings).filter(item => item.date.startsWith(`${previousMonth}-`)), existingShifts: shifts.filter(s => s.date.startsWith(month)), adjacentShifts: shifts.filter(s => !s.date.startsWith(month)), requests: await db.prepare("SELECT employee_id AS employeeId, request_date AS date, status FROM requests WHERE request_date >= ? AND request_date < ? AND status != 'rejected'").all(`${month}-01`, `${nextMonth(month)}-01`) }
}
async function photoIssues(month) {
  const data = await readDataJson('reference-import.json')
  if (!data) return []
  return data.month === month ? data.notes.filter(note => !note.resolved).map(note => ({ date: note.date, text: `사진 확인 필요: ${note.text}` })) : []
}
async function readDataJson(name) {
  const row = await db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?').get(`file:${name}`)
  return row ? JSON.parse(row.setting_value) : null
}
async function writeDataJson(name, value) {
  const contents = JSON.stringify(value, null, 2)
  await db.prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value').run(`file:${name}`, contents)
}
function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`
}
function verifyPassword(password, stored) {
  try {
    const [salt, expected] = stored.split(':')
    const actual = scryptSync(password, salt, 64)
    const buffer = Buffer.from(expected, 'hex')
    return buffer.length === actual.length && timingSafeEqual(buffer, actual)
  } catch { return false }
}
function safeUser(user) {
  return { id: user.id, username: user.username, role: user.role, employeeId: user.employee_id ?? null, employeeName: user.employee_name ?? null }
}

const app = express()
async function currentDataRevision() {
  return Number((await db.prepare("SELECT meta_value FROM app_meta WHERE meta_key = 'data_revision'").get())?.meta_value ?? 0)
}
app.use('/api', (req, res, next) => {
  const pathname = req.originalUrl.split('?')[0]
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
    && !pathname.startsWith('/api/auth/')
    && !pathname.startsWith('/api/users')
    && pathname !== '/api/shifts/options'
    && pathname !== '/api/attendance/compare'
  if (mutating) {
    let revisionSaved = false
    const originalJson = res.json.bind(res)
    const originalEnd = res.end.bind(res)
    const sendAfterRevision = (send, args) => {
      if (!revisionSaved && res.statusCode < 400) {
        revisionSaved = true
        const bump = db.prepare("UPDATE app_meta SET meta_value = meta_value + 1 WHERE meta_key = 'data_revision'").run()
        Promise.resolve(bump).then(() => send(...args)).catch(error => {
          console.error('Could not update the schedule revision', error)
          if (!res.headersSent) { res.statusCode = 500; originalJson({ error: '변경 사항을 기록하지 못했습니다.' }) }
        })
        return res
      }
      return send(...args)
    }
    res.json = (...args) => sendAfterRevision(originalJson, args)
    res.end = (...args) => sendAfterRevision(originalEnd, args)
  }
  next()
})
app.disable('x-powered-by')
app.use(express.json({ limit: '100kb' }))
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader('Cache-Control', 'no-store')
  next()
})
const sessionSeconds = 60 * 60 * 24 * 14
const cookieName = 'hanaro_session'
async function createSession(user, res) {
  const token = randomBytes(32).toString('base64url')
  const expiresAt = Math.floor(Date.now() / 1000) + sessionSeconds
  await db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(createHash('sha256').update(token).digest('hex'), user.id, expiresAt)
  res.cookie(cookieName, token, { httpOnly: true, sameSite: 'strict', secure: isHosted || process.env.COOKIE_SECURE === 'true', maxAge: sessionSeconds * 1000, path: '/' })
}
async function clearSession(req, res) {
  const token = req.cookies?.[cookieName] ?? parseCookies(req.headers.cookie)[cookieName]
  if (token) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(createHash('sha256').update(token).digest('hex'))
  res.clearCookie(cookieName, { httpOnly: true, sameSite: 'strict', secure: isHosted || process.env.COOKIE_SECURE === 'true', path: '/' })
}
function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(part => part.trim().split(/=(.*)/s).slice(0, 2)).filter(([key, value]) => key && value).map(([key, value]) => [key, decodeURIComponent(value)]))
}
async function loadUser(req, _res, next) {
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
app.use(loadUser)
const requireUser = (req, res, next) => req.user ? next() : res.status(401).json({ error: '로그인이 필요합니다.' })
const requireAdmin = (req, res, next) => req.user?.role === 'admin' ? next() : res.status(req.user ? 403 : 401).json({ error: req.user ? '관리자 권한이 필요합니다.' : '로그인이 필요합니다.' })

app.get('/api/health', (_req, res) => res.json({ ok: true }))
app.get('/api/auth/status', async (_req, res) => res.json({ setupNeeded: (await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get()).n === 0, setupKeyRequired: isHosted }))
app.post('/api/auth/setup', async (req, res) => {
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
app.post('/api/auth/login', async (req, res) => {
  const username = String(req.body?.username ?? '').trim()
  const password = String(req.body?.password ?? '')
  const user = await db.prepare(`SELECT u.id, u.username, u.password_hash, u.role, u.employee_id, e.name AS employee_name, e.active AS employee_active
    FROM users u LEFT JOIN employees e ON e.id = u.employee_id WHERE u.username = ?`).get(username)
  if (!user || (user.role === 'employee' && !user.employee_active) || !verifyPassword(password, user.password_hash)) return res.status(401).json({ error: '아이디 또는 비밀번호를 확인해 주세요.' })
  await clearSession(req, res)
  await createSession(user, res)
  res.json({ user: safeUser(user) })
})
app.post('/api/auth/logout', async (req, res) => { await clearSession(req, res); res.status(204).end() })
app.get('/api/auth/me', requireUser, (req, res) => res.json({ user: safeUser(req.user) }))
app.use('/api', (req, res, next) => ['/auth/status', '/auth/setup', '/auth/login', '/auth/logout', '/auth/me', '/health'].includes(req.path) ? next() : requireUser(req, res, next))
app.put('/api/auth/password', async (req, res) => {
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

app.get('/api/employees', async (req, res) => {
  const rows = req.user.role === 'admin'
    ? (await db.prepare('SELECT id, name, employment_type AS employmentType, duty_type AS dutyType, produce_qualified AS produceQualified, produce_backup AS produceBackup, active, notes, work_rules FROM employees ORDER BY sort_order, id').all()).map(({ work_rules, produceQualified, produceBackup, ...employee }) => ({ ...employee, produceQualified: Boolean(produceQualified), produceBackup: Boolean(produceBackup), workRules: JSON.parse(work_rules) }))
    : await db.prepare('SELECT id, name, active FROM employees ORDER BY sort_order, id').all()
  res.json(rows)
})
const feedbackPages = { schedule: '월간 근무표', requests: '희망휴무', attendance: '근태 모니터링', employees: '직원 관리', settings: '운영 설정', common: '공통·로그인' }
const feedbackUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024, files: 3, fields: 7, parts: 10 },
  fileFilter: (_req, file, callback) => ['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype)
    ? callback(null, true)
    : callback(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname)),
}).array('photos', 3)
const htmlEscape = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character])
function validFeedbackImage(file) {
  const bytes = file.buffer
  if (file.mimetype === 'image/png') return bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  if (file.mimetype === 'image/jpeg') return bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
  if (file.mimetype === 'image/webp') return bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  return false
}
app.get('/api/feedback/status', (req, res) => {
  const sender = process.env.GMAIL_USER || 'rillerosion@gmail.com'
  res.json({ configured: Boolean(process.env.GMAIL_APP_PASSWORD), sender })
})
app.post('/api/feedback', (req, res, next) => feedbackUpload(req, res, error => {
  if (error) return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? '사진 한 장은 1MB 이하로 올려 주세요.' : error.code === 'LIMIT_FILE_COUNT' ? '사진은 최대 3장까지 첨부할 수 있습니다.' : '첨부 파일을 확인해 주세요.' })
  next()
}), async (req, res) => {
  const { category, page, area, detail, title, description } = req.body ?? {}
  const clean = value => typeof value === 'string' ? value.trim() : ''
  const fields = { category: clean(category), page: clean(page), area: clean(area), detail: clean(detail), title: clean(title), description: clean(description) }
  if (!['bug', 'feedback'].includes(fields.category)) return res.status(400).json({ error: '피드백 종류를 선택해 주세요.' })
  if (!Object.hasOwn(feedbackPages, fields.page)) return res.status(400).json({ error: '화면 위치를 선택해 주세요.' })
  if (!fields.area || fields.area.length > 100 || fields.detail.length > 120) return res.status(400).json({ error: '수정 위치를 확인해 주세요.' })
  if (fields.title.length < 3 || fields.title.length > 120) return res.status(400).json({ error: '제목은 3~120자로 입력해 주세요.' })
  if (fields.description.length < 10 || fields.description.length > 5000) return res.status(400).json({ error: '내용은 10~5,000자로 입력해 주세요.' })
  const photos = req.files ?? []
  if (photos.some(file => !validFeedbackImage(file))) return res.status(400).json({ error: 'PNG, JPEG, WebP 사진만 첨부할 수 있습니다.' })
  if (photos.reduce((total, file) => total + file.size, 0) > 3 * 1024 * 1024) return res.status(400).json({ error: '사진 전체 용량은 3MB 이하로 올려 주세요.' })
  const sender = process.env.GMAIL_USER || 'rillerosion@gmail.com'
  const appPassword = process.env.GMAIL_APP_PASSWORD?.replace(/\s/g, '')
  if (!appPassword) return res.status(503).json({ error: '피드백 메일 발송이 아직 연결되지 않았습니다. 관리자에게 Gmail 발송 설정을 요청해 주세요.' })
  const typeName = fields.category === 'bug' ? '버그 신고' : '사용성 피드백'
  const detailLines = [
    `유형: ${typeName}`,
    `화면: ${feedbackPages[fields.page]}`,
    `위치: ${fields.area}${fields.detail ? ` · ${fields.detail}` : ''}`,
    `작성자: ${req.user.username} (${req.user.role === 'admin' ? '관리자' : '직원'})`,
    `접수 시각: ${new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short' }).format(new Date())}`,
    '',
    fields.description,
  ]
  const safeName = value => path.win32.basename(path.basename(value)).replace(/[\r\n]/g, '_').split('').filter(character => character.charCodeAt(0) >= 32).join('').slice(0, 150) || 'feedback-image'
  try {
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: sender, pass: appPassword },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    })
    await transporter.sendMail({
      from: `왕궁농협 하나로마트 피드백 <${sender}>`,
      to: process.env.FEEDBACK_TO_EMAIL || 'rillerosion@gmail.com',
      subject: `[${typeName}] ${fields.title}`,
      text: detailLines.join('\n'),
      html: `<h2>${htmlEscape(typeName)}: ${htmlEscape(fields.title)}</h2><p><b>화면</b>: ${htmlEscape(feedbackPages[fields.page])}<br><b>위치</b>: ${htmlEscape(fields.area)}${fields.detail ? ` · ${htmlEscape(fields.detail)}` : ''}<br><b>작성자</b>: ${htmlEscape(req.user.username)} (${req.user.role === 'admin' ? '관리자' : '직원'})</p><hr><p>${htmlEscape(fields.description).replace(/\n/g, '<br>')}</p>`,
      attachments: photos.map(file => ({ filename: safeName(file.originalname), content: file.buffer, contentType: file.mimetype })),
    })
    res.json({ sent: true })
  } catch (error) {
    const mailError = error instanceof Error ? error.message : ''
    const authenticationRejected = error?.code === 'EAUTH' || error?.responseCode === 535 || /535-5\.7\.8|BadCredentials/i.test(mailError)
    console.error('Feedback email delivery failed', authenticationRejected ? 'Gmail authentication rejected the configured sender credentials' : mailError || 'unknown error')
    if (authenticationRejected) return res.status(502).json({ error: `Gmail 인증이 거부되었습니다. Vercel의 GMAIL_APP_PASSWORD가 GMAIL_USER 계정(${sender})에서 발급한 앱 비밀번호인지 확인해 주세요.` })
    res.status(502).json({ error: '피드백 메일을 보내지 못했습니다. 잠시 후 다시 시도해 주세요.' })
  }
})
function readActualShifts(from, to) {
  return db.prepare('SELECT employee_id AS employeeId, shift_date AS date, code FROM attendance_actual_shifts WHERE shift_date BETWEEN ? AND ? ORDER BY shift_date, employee_id').all(from, to)
}
function withAttendanceTimes(shifts, employees, settings) {
  const byId = new Map(employees.map(employee => [Number(employee.id), employee]))
  return shifts.map(shift => {
    const employeeId = Number(shift.employeeId)
    const employee = byId.get(employeeId)
    const times = !employee || shift.code === 'off' ? { start: null, end: null }
      : shiftTimesForEmployee(employee.employmentType, shift.code, settings, Boolean(employee.produceQualified), Boolean(employee.produceBackup), employeeId)
    return { ...shift, employeeId, start: times.start, end: times.end }
  })
}
app.post('/api/attendance/compare', requireAdmin, express.raw({ type: 'application/octet-stream', limit: '10mb' }), async (req, res, next) => {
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
      db.prepare('SELECT id, name, employment_type AS employmentType, produce_qualified AS produceQualified, produce_backup AS produceBackup, active FROM employees ORDER BY sort_order, id').all(),
    ])
    const scheduled = await db.prepare(`SELECT s.employee_id AS employeeId, s.shift_date AS date, s.code
      FROM shifts s WHERE s.shift_date >= ? AND s.shift_date <= ? ORDER BY s.shift_date, s.employee_id`).all(report.from, report.to)
    const shifts = withAttendanceTimes(scheduled, employees, settings)
    const actualShifts = withAttendanceTimes(await readActualShifts(report.from, report.to), employees, settings)
    const result = compareAttendance({ report, employees, shifts, actualShifts, graceMinutes, overtimeThresholdMinutes, overtimeRoundMinutes })
    let fileName = '근태등록 엑셀'
    try { fileName = decodeURIComponent(req.get('x-file-name') ?? fileName) } catch {}
    fileName = [...fileName].filter(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127 && character !== '/' && character !== '\\').join('').trim().slice(0, 120) || '근태등록 엑셀'
    const saved = await db.prepare('INSERT INTO attendance_reports (file_name, result_json) VALUES (?, ?)').run(fileName, JSON.stringify(result))
    await db.prepare('DELETE FROM attendance_reports WHERE id NOT IN (SELECT id FROM attendance_reports ORDER BY created_at DESC, id DESC LIMIT 24)').run()
    res.json({ ...result, reportId: saved.lastInsertRowid, fileName })
  } catch (error) { next(error) }
})
app.get('/api/attendance/reports', requireAdmin, async (_req, res) => {
  const reports = await db.prepare(`SELECT id, file_name AS fileName, created_at AS createdAt,
    (result_json::jsonb ->> 'from') AS fromDate, (result_json::jsonb ->> 'to') AS toDate,
    (result_json::jsonb ->> 'importedRows')::integer AS importedRows
    FROM attendance_reports ORDER BY created_at DESC, id DESC LIMIT 24`).all()
  res.json(reports)
})
app.get('/api/attendance/reports/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: '근태 비교 이력 번호가 올바르지 않습니다.' })
  const report = await db.prepare('SELECT id, file_name AS fileName, result_json AS resultJson, created_at AS createdAt FROM attendance_reports WHERE id = ?').get(id)
  if (!report) return res.status(404).json({ error: '저장된 근태 비교 이력을 찾지 못했습니다.' })
  res.json({ id: report.id, fileName: report.fileName, createdAt: report.createdAt, result: JSON.parse(report.resultJson) })
})
app.post('/api/attendance/reports/:id/recompare', requireAdmin, async (req, res, next) => {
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
      db.prepare('SELECT id, name, employment_type AS employmentType, produce_qualified AS produceQualified, produce_backup AS produceBackup, active FROM employees ORDER BY sort_order, id').all(),
    ])
    const scheduled = await db.prepare(`SELECT s.employee_id AS employeeId, s.shift_date AS date, s.code
      FROM shifts s WHERE s.shift_date >= ? AND s.shift_date <= ? ORDER BY s.shift_date, s.employee_id`).all(savedResult.from, savedResult.to)
    const shifts = withAttendanceTimes(scheduled, employees, settings)
    const previous = savedResult.actualShifts ?? []
    const overrides = req.body?.actualShifts ?? previous
    if (!Array.isArray(overrides) || overrides.length > 10000) return res.status(400).json({ error: '실제 근무 수정 내용을 확인해 주세요.' })
    const available = new Set([...savedResult.rows, ...previous].filter(row => row.employeeId != null).map(row => `${row.employeeId}:${row.date}`))
    const seen = new Set()
    for (const item of req.body?.actualShifts == null ? [] : overrides) {
      const key = `${item?.employeeId}:${item?.date}`
      const employee = employees.find(row => Number(row.id) === item?.employeeId)
      if (!Number.isSafeInteger(item?.employeeId) || !employee || typeof item.date !== 'string' || !validDate(item.date) || item.date < savedResult.from || item.date > savedResult.to || !['open', 'close', 'full', 'off'].includes(item.code) || !available.has(key) || seen.has(key)) return res.status(400).json({ error: '실제 근무 수정 내용에 잘못된 직원, 날짜 또는 근무가 있습니다.' })
      seen.add(key)
    }
    const baseName = [...String(report.fileName || '근태등록 엑셀')].slice(0, 105).join('')
    const fileName = `${baseName} · ${req.body?.actualShifts == null ? '재비교' : '실근무 반영'}`
    const saved = await runTransaction(async () => {
      if (req.body?.actualShifts != null) {
        const previousCodes = new Map(previous.map(item => [`${item.employeeId}:${item.date}`, item.code]))
        const upsert = db.prepare('INSERT INTO attendance_actual_shifts (shift_date, employee_id, code) VALUES (?, ?, ?) ON CONFLICT (shift_date, employee_id) DO UPDATE SET code = excluded.code')
        const remove = db.prepare('DELETE FROM attendance_actual_shifts WHERE shift_date = ? AND employee_id = ? AND code = ?')
        for (const item of previous) if (!seen.has(`${item.employeeId}:${item.date}`)) await remove.run(item.date, item.employeeId, item.code)
        for (const item of overrides) if (previousCodes.get(`${item.employeeId}:${item.date}`) !== item.code) await upsert.run(item.date, item.employeeId, item.code)
      }
      const actualShifts = withAttendanceTimes(await readActualShifts(savedResult.from, savedResult.to), employees, settings)
      const result = recompareAttendance({ savedResult, employees, shifts, actualShifts, graceMinutes, overtimeThresholdMinutes, overtimeRoundMinutes })
      const record = await db.prepare('INSERT INTO attendance_reports (file_name, result_json) VALUES (?, ?)').run(fileName, JSON.stringify(result))
      await db.prepare('DELETE FROM attendance_reports WHERE id NOT IN (SELECT id FROM attendance_reports ORDER BY created_at DESC, id DESC LIMIT 24)').run()
      return { ...result, reportId: record.lastInsertRowid, fileName }
    })
    res.json(saved)
  } catch (error) { next(error) }
})
app.post('/api/attendance/overtime-sheet', requireAdmin, async (req, res) => {
  try {
    const input = req.body ?? {}
    const workbook = await createOvertimeWorkbook(input)
    const buffer = await workbook.xlsx.writeBuffer()
    const from = req.body.from
    const to = req.body.to
    const filename = `시간외 근무 기록부_${from}_${to}.xlsx`
    res.setHeader('Content-Disposition', `attachment; filename="overtime-record.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`)
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(Buffer.from(buffer))
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : '시간외 근무 기록부를 만들지 못했습니다.' })
  }
})
app.post('/api/attendance/overtime-hwpx', requireAdmin, async (req, res) => {
  try {
    const result = await createOvertimeHwpxArchive(req.body ?? {})
    const filename = `시간외근무명령부_${req.body.from}_${req.body.to}.${result.extension}`
    res.setHeader('Content-Disposition', `attachment; filename="overtime.${result.extension}"; filename*=UTF-8''${encodeURIComponent(filename)}`)
    res.type(result.type).send(result.data)
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : '한글 명령부를 만들지 못했습니다.' })
  }
})
app.get('/api/reference-schedule', requireAdmin, async (_req, res) => {
  const image = await db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?').get('file:reference-schedule.png')
  if (!image) return res.status(404).json({ error: '등록된 참고 이미지가 없습니다.' })
  res.type('png').send(Buffer.from(image.setting_value, 'base64'))
})
app.get('/api/reference-schedule/status', requireAdmin, async (_req, res) => {
  const image = await db.prepare('SELECT 1 FROM app_settings WHERE setting_key = ?').get('file:reference-schedule.png')
  res.json({ available: Boolean(image) })
})
app.get('/api/reference-schedule/import', requireAdmin, async (_req, res) => {
  res.json(await readDataJson('reference-import.json'))
})
app.patch('/api/reference-schedule/import/:id', requireAdmin, async (req, res) => {
  const data = await readDataJson('reference-import.json')
  if (!data) return res.status(404).json({ error: '사진 반영 기록이 없습니다.' })
  const note = data.notes.find(note => note.id === Number(req.params.id))
  if (!note) return res.status(404).json({ error: '확인 항목이 없습니다.' })
  if (typeof req.body?.resolved !== 'boolean') return res.status(400).json({ error: '확인 상태를 확인해 주세요.' })
  note.resolved = req.body.resolved
  if (!note.resolved) await invalidateConfirmed()
  await writeDataJson('reference-import.json', data)
  res.json({ ok: true })
})
app.post('/api/employees', requireAdmin, async (req, res) => {
  const body = req.body ?? {}
  const name = String(body.name ?? '').trim()
  const employmentType = body.employmentType ?? '정규직'
  const dutyType = body.dutyType ?? (employmentType === '정규직' ? 'functional' : 'support')
  const produceQualified = body.produceQualified ?? false
  const produceBackup = body.produceBackup ?? false
  const { active = true, notes = '', workRules = defaultRules } = body
  if (!name) return res.status(400).json({ error: '직원명을 입력해 주세요.' })
  if (!['정규직', '계약직'].includes(employmentType)) return res.status(400).json({ error: '직원 정보를 확인해 주세요.' })
  if (!['functional', 'support', 'other'].includes(dutyType) || typeof produceQualified !== 'boolean' || typeof produceBackup !== 'boolean' || (produceQualified && produceBackup)) return res.status(400).json({ error: '운영 직무와 농산 담당 여부를 확인해 주세요.' })
  let rules
  try { rules = normalizeRules(workRules) } catch (error) { return res.status(400).json({ error: error.message }) }
  const result = await db.prepare(`INSERT INTO employees (name, employment_type, duty_type, produce_qualified, produce_backup, active, notes, work_rules, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM employees))`).run(String(name).trim(), employmentType, dutyType, produceQualified ? 1 : 0, produceBackup ? 1 : 0, active ? 1 : 0, String(notes).trim(), JSON.stringify(rules))
  await invalidateConfirmed()
  res.status(201).json({ id: Number(result.lastInsertRowid), name, employmentType, dutyType, produceQualified, produceBackup, active, notes, workRules: rules })
})
app.put('/api/employees/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id)
  const { name, employmentType, active, notes } = req.body ?? {}
  if (!Number.isInteger(id) || !String(name ?? '').trim() || !['정규직', '계약직'].includes(employmentType)) return res.status(400).json({ error: '직원 정보를 확인해 주세요.' })
  const existing = await db.prepare('SELECT work_rules, duty_type, produce_qualified, produce_backup FROM employees WHERE id = ?').get(id)
  if (!existing) return res.status(404).json({ error: '직원을 찾을 수 없습니다.' })
  const dutyType = req.body.dutyType ?? existing.duty_type ?? (employmentType === '정규직' ? 'functional' : 'support')
  const produceQualified = req.body.produceQualified ?? Boolean(existing.produce_qualified)
  const produceBackup = req.body.produceBackup ?? Boolean(existing.produce_backup)
  if (!['functional', 'support', 'other'].includes(dutyType) || typeof produceQualified !== 'boolean' || typeof produceBackup !== 'boolean' || (produceQualified && produceBackup)) return res.status(400).json({ error: '운영 직무와 농산 담당 여부를 확인해 주세요.' })
  let rules
  try { rules = normalizeRules(req.body.workRules ?? JSON.parse(existing.work_rules)) } catch (error) { return res.status(400).json({ error: error.message }) }
  const result = await db.prepare('UPDATE employees SET name = ?, employment_type = ?, duty_type = ?, produce_qualified = ?, produce_backup = ?, active = ?, notes = ?, work_rules = ? WHERE id = ?').run(String(name).trim(), employmentType, dutyType, produceQualified ? 1 : 0, produceBackup ? 1 : 0, active ? 1 : 0, String(notes ?? '').trim(), JSON.stringify(rules), id)
  if (!result.changes) return res.status(404).json({ error: '직원을 찾을 수 없습니다.' })
  await invalidateConfirmed()
  res.json({ id, name, employmentType, dutyType, produceQualified, produceBackup, active, notes, workRules: rules })
})
app.delete('/api/employees/:id', requireAdmin, async (req, res) => {
  const result = await db.prepare('DELETE FROM employees WHERE id = ?').run(Number(req.params.id))
  if (!result.changes) return res.status(404).json({ error: '직원을 찾을 수 없습니다.' })
  await invalidateConfirmed()
  res.status(204).end()
})

app.get('/api/users', requireAdmin, async (_req, res) => res.json(await db.prepare(`SELECT u.id, u.username, u.role, u.employee_id AS employeeId, e.name AS employeeName
  FROM users u LEFT JOIN employees e ON e.id = u.employee_id ORDER BY u.role, e.sort_order, u.username`).all()))
app.post('/api/users/admin', requireAdmin, async (req, res) => {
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
app.put('/api/users/admin/:id/password', requireAdmin, async (req, res) => {
  const id = Number(req.params.id)
  const password = String(req.body?.password ?? '')
  if (!Number.isInteger(id) || id === req.user.id) return res.status(400).json({ error: '다른 관리자 계정을 선택해 주세요.' })
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: '비밀번호는 10~128자로 입력해 주세요.' })
  const result = await db.prepare("UPDATE users SET password_hash = ? WHERE id = ? AND role = 'admin'").run(hashPassword(password), id)
  if (!result.changes) return res.status(404).json({ error: '관리자 계정을 찾을 수 없습니다.' })
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id)
  res.json({ ok: true })
})
app.delete('/api/users/admin/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id)) return res.status(400).json({ error: '관리자 계정을 확인해 주세요.' })
  if (id === req.user.id) return res.status(409).json({ error: '현재 로그인한 관리자 계정은 여기서 삭제할 수 없습니다.' })
  if ((await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get()).n <= 1) return res.status(409).json({ error: '관리자 계정은 최소 한 개 이상 유지해야 합니다.' })
  const result = await db.prepare("DELETE FROM users WHERE id = ? AND role = 'admin'").run(id)
  if (!result.changes) return res.status(404).json({ error: '관리자 계정을 찾을 수 없습니다.' })
  res.status(204).end()
})
app.put('/api/users/employee/:employeeId', requireAdmin, async (req, res) => {
  const employeeId = Number(req.params.employeeId)
  const username = String(req.body?.username ?? '').trim()
  const password = String(req.body?.password ?? '')
  if (!await db.prepare('SELECT 1 FROM employees WHERE id = ?').get(employeeId)) return res.status(404).json({ error: '직원을 찾을 수 없습니다.' })
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) return res.status(400).json({ error: '아이디는 영문, 숫자, 점, 밑줄, 하이픈으로 3~32자 입력해 주세요.' })
  if (password && password.length < 10) return res.status(400).json({ error: '새 비밀번호는 10자 이상 입력해 주세요.' })
  const existing = await db.prepare('SELECT id FROM users WHERE employee_id = ?').get(employeeId)
  try {
    if (existing) {
      await db.prepare(`UPDATE users SET username = ?, password_hash = CASE WHEN ? = '' THEN password_hash ELSE ? END WHERE employee_id = ?`)
        .run(username, password, password ? hashPassword(password) : '', employeeId)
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
app.delete('/api/users/employee/:employeeId', requireAdmin, async (req, res) => {
  await db.prepare("DELETE FROM users WHERE employee_id = ? AND role = 'employee'").run(Number(req.params.employeeId))
  res.status(204).end()
})

app.get('/api/settings', requireAdmin, async (_req, res) => res.json(await readSettings()))
app.get('/api/settings/download', requireAdmin, async (_req, res) => {
  const [settings, employees] = await Promise.all([readSettings(), activeEmployees()])
  res.attachment(`운영설정_${seoulDateKey()}.json`).type('json').send(JSON.stringify({ exportedAt: new Date().toISOString(), settings, employees }, null, 2))
})
app.post('/api/store-duties/assign', requireAdmin, async (req, res) => {
  const month = req.body?.month
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '당번을 배정할 월을 확인해 주세요.' })
  const dates = monthDates(month)
  const result = await runTransaction(async () => {
    await db.prepare("SELECT setting_key FROM app_settings WHERE setting_key = 'main' FOR UPDATE").get()
    const settings = await readSettings()
    const shifts = await db.prepare(`SELECT s.shift_date AS date, s.employee_id AS employeeId, s.code FROM shifts s
      JOIN employees e ON e.id = s.employee_id WHERE e.active = 1 AND s.shift_date BETWEEN ? AND ?`).all(dates[0], dates.at(-1))
    if (!shifts.some(shift => shift.code !== 'off')) return null
    const duties = assignStoreDuties(dates, shifts, settings.storeDutyGroups)
    Object.assign(settings.storeDuties, duties)
    await saveSettings(settings)
    return duties
  })
  if (!result) return res.status(400).json({ error: '근무표에 오픈·마감 또는 종일 근무를 먼저 배정해 주세요.' })
  res.json(result)
})
app.put('/api/store-duties/:date', requireAdmin, async (req, res) => {
  const { date } = req.params
  const { period, employeeId } = req.body ?? {}
  if (!validDate(date) || !dutyPeriods.includes(period)) return res.status(400).json({ error: '당번 날짜와 오전·오후를 확인해 주세요.' })
  const id = employeeId === null ? null : Number(employeeId)
  if (id !== null && (!Number.isInteger(id) || !await db.prepare('SELECT 1 FROM employees WHERE id = ? AND active = 1').get(id))) return res.status(400).json({ error: '재직 중인 직원을 선택해 주세요.' })
  let duty
  await db.transaction(async () => {
    await db.prepare('SELECT setting_key FROM app_settings WHERE setting_key = ? FOR UPDATE').get('main')
    const settings = await readSettings()
    if (id !== null) {
      const shift = await db.prepare('SELECT code FROM shifts WHERE employee_id = ? AND shift_date = ?').get(id, date)
      if (settings.storeDutyGroups.butcher.includes(id) || !eligibleStoreDuty(shift?.code, period)) return
    }
    duty = { morning: null, afternoon: null, ...settings.storeDuties[date], [period]: id }
    settings.storeDuties[date] = duty
    await saveSettings(settings)
  })()
  if (!duty) return res.status(400).json({ error: '해당 시간대에 근무하는 정육 담당 외 직원을 선택해 주세요.' })
  res.json(duty)
})
app.put('/api/settings', requireAdmin, async (req, res) => {
  const incoming = req.body ?? {}
  const settings = await readSettings()
  if (incoming.shiftTimes) {
    const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/
    const shiftTimes = structuredClone(settings.shiftTimes)
    for (const shift of ['open', 'close']) for (const type of ['regular', 'contract']) {
      const time = incoming.shiftTimes?.[shift]?.[type] ?? shiftTimes[shift][type]
      if (!timePattern.test(String(time?.start ?? '')) || !timePattern.test(String(time?.end ?? ''))) return res.status(400).json({ error: '근무시간을 확인해 주세요.' })
      shiftTimes[shift][type] = { start: time.start, end: time.end }
    }
    for (const kind of ['produceOpen', 'compose']) {
      const time = incoming.shiftTimes[kind] ?? shiftTimes[kind]
      if (!timePattern.test(String(time?.start ?? '')) || !timePattern.test(String(time?.end ?? ''))) return res.status(400).json({ error: '농산 오픈 또는 컴포즈 근무시간을 확인해 주세요.' })
      shiftTimes[kind] = { start: time.start, end: time.end }
    }
    settings.shiftTimes = shiftTimes
  }
  if (incoming.storeDutyGroups !== undefined) {
    const ids = new Set((await activeEmployees()).map(employee => employee.id))
    const groups = { ...settings.storeDutyGroups, ...incoming.storeDutyGroups }
    if (dutyGroups.some(group => !Array.isArray(groups[group]) || groups[group].some(id => !Number.isSafeInteger(id)))) return res.status(400).json({ error: '매장 당번 그룹의 직원을 확인해 주세요.' })
    settings.storeDutyGroups = Object.fromEntries(dutyGroups.map(group => [group, [...new Set(groups[group].filter(id => ids.has(id)))]]))
  }
  if (Array.isArray(incoming.daysOffPairs)) {
    const ids = new Set((await db.prepare('SELECT id FROM employees').all()).map(row => row.id))
    settings.daysOffPairs = incoming.daysOffPairs.filter(pair => Array.isArray(pair.employeeIds) && pair.employeeIds.length === 2 && pair.employeeIds.every(id => ids.has(Number(id))) && Number(pair.employeeIds[0]) !== Number(pair.employeeIds[1])).map(pair => ({ employeeIds: pair.employeeIds.map(Number) }))
  }
  if (Array.isArray(incoming.additionalHolidays)) {
    if (incoming.additionalHolidays.some(date => typeof date !== 'string' || !validDate(date))) return res.status(400).json({ error: '실제로 존재하는 공휴일 날짜를 입력해 주세요.' })
    settings.additionalHolidays = [...new Set(incoming.additionalHolidays)].sort()
  }
  if (Array.isArray(incoming.produceOpenExceptions)) {
    if (incoming.produceOpenExceptions.some(date => typeof date !== 'string' || !validDate(date))) return res.status(400).json({ error: '농산 오픈 예외 날짜를 확인해 주세요.' })
    settings.produceOpenExceptions = [...new Set(incoming.produceOpenExceptions)].sort()
  }
  if (Array.isArray(incoming.editablePastShiftDates)) {
    if (incoming.editablePastShiftDates.some(date => typeof date !== 'string' || !validDate(date))) return res.status(400).json({ error: '과거 근무 수정 허용 날짜를 확인해 주세요.' })
    settings.editablePastShiftDates = [...new Set(incoming.editablePastShiftDates)].sort()
  }
  if (incoming.operations !== undefined) {
    const operations = { ...settings.operations, ...incoming.operations }
    operations.rulePriorities = { ...defaultRulePriorities, ...settings.operations.rulePriorities, ...incoming.operations.rulePriorities }
    const ranges = {
      minimumEmployeesForGeneration: [0, 100],
      monthlyRestDays: [0, 31],
      weekdayTarget: [0, 100], weekendTarget: [0, 100], weekdayMinimum: [0, 100], weekendMinimum: [0, 100],
      weekdayOpenStaff: [1, 100], weekdayCloseStaff: [1, 100], weekendOpenStaff: [1, 100], weekendCloseStaff: [1, 100],
      weekdayRegularTarget: [0, 100], weekdayRegularMinimum: [0, 100], weekdayContractTarget: [0, 100], weekdayContractMinimum: [0, 100],
      weekendRegularTarget: [0, 100], weekendRegularMinimum: [0, 100], weekendContractTarget: [0, 100], weekendContractMinimum: [0, 100],
      functionalMinOnDuty: [0, 100], supportMaxOff: [0, 100], produceOpenCount: [0, 100],
      maxConsecutiveWorkDays: [0, 31], maxWishDaysPerEmployee: [0, 31], supportMaxRequestsPerDate: [0, 100], requestDueDay: [1, 31], publishDay: [1, 31],
      approvedWishWeight: [0, 100], pendingWishWeight: [0, 100], weeklyRestBalanceWeight: [0, 100], weekendRestFairnessWeight: [0, 100], shiftRotationWeight: [0, 100], openCloseBalanceWeight: [0, 100],
    }
    if (!operations || typeof operations !== 'object' || Array.isArray(operations) || typeof operations.capDailyStaffingAtTarget !== 'boolean' || typeof operations.requireRegularEachShift !== 'boolean' || typeof operations.weekendRegularFullShift !== 'boolean' || typeof operations.requireProduceOpener !== 'boolean' || typeof operations.preventSimultaneousProduceRest !== 'boolean' || typeof operations.noConsecutiveClose !== 'boolean' || typeof operations.noFullCloseAdjacent !== 'boolean' || typeof operations.allowFullShiftGeneration !== 'boolean' || !['combined', 'employmentType'].includes(operations.staffingMode) || !['weekendHolidayCount', 'fixed'].includes(operations.monthlyRestMode)) return res.status(400).json({ error: '운영 기준을 확인해 주세요.' })
    for (const [key, [min, max]] of Object.entries(ranges)) if (!Number.isInteger(operations[key]) || operations[key] < min || operations[key] > max) return res.status(400).json({ error: '운영 기준의 인원 수와 날짜를 확인해 주세요.' })
    if (!operations.rulePriorities || typeof operations.rulePriorities !== 'object' || Array.isArray(operations.rulePriorities) || Object.keys(operations.rulePriorities).some(key => !(key in defaultRulePriorities)) || Object.keys(defaultRulePriorities).some(key => !Number.isInteger(operations.rulePriorities[key]) || operations.rulePriorities[key] < 1 || operations.rulePriorities[key] > 19)) return res.status(400).json({ error: '자동 편성 우선순위는 1~19 사이 정수로 설정해 주세요.' })
    if (operations.weekdayMinimum > operations.weekdayTarget || operations.weekendMinimum > operations.weekendTarget) return res.status(400).json({ error: '최소 근무인원은 목표 인원보다 클 수 없습니다.' })
    for (const prefix of ['weekday', 'weekend']) for (const type of ['Regular', 'Contract']) if (operations[`${prefix}${type}Minimum`] > operations[`${prefix}${type}Target`]) return res.status(400).json({ error: '담당 직무별 최소 인원은 해당 목표 인원보다 클 수 없습니다.' })
    settings.operations = { ...settings.operations, ...Object.fromEntries(Object.keys(ranges).map(key => [key, operations[key]])), staffingMode: operations.staffingMode, monthlyRestMode: operations.monthlyRestMode, requireRegularEachShift: operations.requireRegularEachShift, weekendRegularFullShift: operations.weekendRegularFullShift, requireProduceOpener: operations.requireProduceOpener, preventSimultaneousProduceRest: operations.preventSimultaneousProduceRest, noConsecutiveClose: operations.noConsecutiveClose, noFullCloseAdjacent: operations.noFullCloseAdjacent, allowFullShiftGeneration: operations.allowFullShiftGeneration, rulePriorities: { ...defaultRulePriorities, ...operations.rulePriorities } }
    if (typeof operations.fixShiftStaffing !== 'boolean') return res.status(400).json({ error: '조별 인원 고정 설정을 확인해 주세요.' })
    if (operations.preventSimultaneousRegularRest !== undefined) {
      if (typeof operations.preventSimultaneousRegularRest !== 'boolean') return res.status(400).json({ error: '정규직 동시휴무 제한 설정을 확인해 주세요.' })
      settings.operations.preventSimultaneousRegularRest = operations.preventSimultaneousRegularRest
    }
    settings.operations.capDailyStaffingAtTarget = operations.capDailyStaffingAtTarget
    settings.operations.fixShiftStaffing = operations.fixShiftStaffing
  }
  // A settings update can never mark a month confirmed; only the validated endpoint can.
  await runTransaction(async () => {
    await db.prepare("SELECT setting_key FROM app_settings WHERE setting_key = 'main' FOR UPDATE").get()
    const previous = await readSettings()
    settings.storeDuties = previous.storeDuties
    settings.confirmedMonths = JSON.stringify({ ...settings, confirmedMonths: [] }) === JSON.stringify({ ...previous, confirmedMonths: [] }) ? previous.confirmedMonths : []
    await saveSettings(settings)
  })
  res.json(settings)
})

app.get('/api/holidays', async (req, res) => {
  const year = Number(req.query.year)
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return res.status(400).json({ error: '연도를 확인해 주세요.' })
  res.json(holidaysFor(year, await readSettings()))
})
app.get('/api/export/months', async (req, res) => {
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
    const planned = await db.prepare('SELECT employee_id AS employeeId, shift_date AS date, code FROM shifts WHERE shift_date >= ? AND shift_date < ? ORDER BY shift_date, employee_id').all(`${month}-01`, `${nextMonth(month)}-01`)
    const shifts = (actual ? applyActualShifts(planned, await readActualShifts(`${month}-01`, monthDates(month).at(-1))) : planned)
      .filter(shift => activeIds.has(shift.employeeId))
    const holidays = holidaysFor(Number(month.slice(0, 4)), settings).filter(item => item.date.startsWith(`${month}-`))
    const storeDuties = Object.fromEntries(Object.entries(settings.storeDuties ?? {}).filter(([date]) => date.startsWith(`${month}-`)))
    data.push({ month, employees, shifts, holidays, storeDuties, actual, restTarget: restTarget(monthDates(month), holidays.map(item => item.date), settings.operations) })
  }
  const times = settings.shiftTimes
  const timeRows = [
    { label: '오픈(정규직)', ...times.open.regular }, { label: '오픈(계약직)', ...times.open.contract },
    { label: '마감(정규직)', ...times.close.regular }, { label: '마감(계약직)', ...times.close.contract },
    { label: '농산 오픈', ...times.produceOpen },
    ...(settings.storeDutyGroups.compose.length ? [{ label: '컴포즈', ...times.compose }] : []),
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
app.get('/api/export/schedule.xlsx', async (req, res, next) => {
  if (req.query.basis === 'actual' && req.user.role !== 'admin') return res.status(403).json({ error: '관리자만 실근무표를 내보낼 수 있습니다.' })
  try {
    const payload = await exportPayload(req)
    if (payload.error) return res.status(400).json({ error: payload.error })
    sendDownload(res, await buildScheduleWorkbook(payload), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `${payload.base}.xlsx`)
  } catch (error) { next(error) }
})
app.get('/api/export/schedule.pdf', async (req, res, next) => {
  if (req.query.basis === 'actual' && req.user.role !== 'admin') return res.status(403).json({ error: '관리자만 실근무표를 내보낼 수 있습니다.' })
  try {
    const payload = await exportPayload(req)
    if (payload.error) return res.status(400).json({ error: payload.error })
    sendDownload(res, await buildSchedulePdf(payload), 'application/pdf', `${payload.base}.pdf`)
  } catch (error) { next(error) }
})
app.get('/api/shifts', async (req, res) => {
  const month = String(req.query.month ?? '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '월 형식은 YYYY-MM이어야 합니다.' })
  const rows = await db.prepare(`SELECT s.employee_id AS employeeId, s.shift_date AS date, s.code, e.name AS employeeName, e.employment_type AS employmentType, e.produce_qualified AS produceQualified, e.produce_backup AS produceBackup, CASE WHEN l.employee_id IS NULL THEN 0 ELSE 1 END AS locked
    FROM shifts s JOIN employees e ON e.id = s.employee_id LEFT JOIN shift_locks l ON l.employee_id = s.employee_id AND l.shift_date = s.shift_date WHERE s.shift_date >= ? AND s.shift_date < ? ORDER BY s.shift_date, e.sort_order, e.id`)
    .all(`${month}-01`, `${nextMonth(month)}-01`)
  if (req.user.role === 'admin') return res.json(rows.map(row => ({ ...row, locked: Boolean(row.locked) })))
  const settings = await readSettings()
  res.json(rows.map(({ employmentType, produceQualified, produceBackup, locked, ...row }) => {
    const times = row.code === 'off' ? null : shiftTimesForEmployee(employmentType, row.code, settings, Boolean(produceQualified), Boolean(produceBackup), row.employeeId)
    return { ...row, locked: Boolean(locked), start: times?.start ?? null, end: times?.end ?? null }
  }))
})
app.get('/api/shifts/history', requireAdmin, async (req, res) => {
  const month = String(req.query.month ?? '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '월 형식은 YYYY-MM이어야 합니다.' })
  const rows = await db.prepare('SELECT id, month, username, action, created_at AS createdAt, snapshot FROM schedule_history WHERE month = ? ORDER BY id DESC LIMIT 100').all(month)
  res.json(rows.map(({ snapshot, ...row }) => ({ ...row, shiftCount: JSON.parse(snapshot).shifts?.length ?? 0 })))
})
app.post('/api/shifts/history/:id/restore', requireAdmin, async (req, res, next) => {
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
    await runTransaction(async () => {
      await recordScheduleHistory(month, user, action)
      for (const date of dates) {
        await db.prepare('DELETE FROM shifts WHERE shift_date = ?').run(date)
        await db.prepare('DELETE FROM shift_locks WHERE shift_date = ?').run(date)
      }
      const addShift = db.prepare('INSERT INTO shifts (employee_id, shift_date, code) VALUES (?, ?, ?)')
      const addLock = db.prepare('INSERT INTO shift_locks (employee_id, shift_date, code) VALUES (?, ?, ?)')
      for (const item of shifts) await addShift.run(Number(item.employeeId), item.date, item.code)
      for (const item of locks) await addLock.run(Number(item.employeeId), item.date, item.code)
      const keepsLocks = await db.prepare(countRemainingLocks).get(from, until)
      if (lockedMonth || keepsLocks) await db.prepare('INSERT INTO locked_months (month) VALUES (?) ON CONFLICT(month) DO NOTHING').run(month)
      else await db.prepare('DELETE FROM locked_months WHERE month = ?').run(month)
    }, () => {
      recordScheduleHistorySync(month, user, action)
      for (const date of dates) {
        db.prepare('DELETE FROM shifts WHERE shift_date = ?').run(date)
        db.prepare('DELETE FROM shift_locks WHERE shift_date = ?').run(date)
      }
      const addShift = db.prepare('INSERT INTO shifts (employee_id, shift_date, code) VALUES (?, ?, ?)')
      const addLock = db.prepare('INSERT INTO shift_locks (employee_id, shift_date, code) VALUES (?, ?, ?)')
      for (const item of shifts) addShift.run(Number(item.employeeId), item.date, item.code)
      for (const item of locks) addLock.run(Number(item.employeeId), item.date, item.code)
      const keepsLocks = db.prepare(countRemainingLocks).get(from, until)
      if (lockedMonth || keepsLocks) db.prepare('INSERT INTO locked_months (month) VALUES (?) ON CONFLICT(month) DO NOTHING').run(month)
      else db.prepare('DELETE FROM locked_months WHERE month = ?').run(month)
    })
    await invalidateConfirmed()
    const omittedEmployees = snapshot.shifts.filter(item => !employees.has(Number(item.employeeId))).length
    const keptPastDates = frozenCurrentCount
    res.json({ ok: true, month, restored: shifts.length, omittedEmployees, keptPastDates })
  } catch (error) { next(error) }
})
app.put('/api/shifts', requireAdmin, async (req, res) => {
  const { employeeId, date, code } = req.body ?? {}
  if (!Number.isInteger(Number(employeeId)) || !validDate(String(date ?? '')) || !['open', 'close', 'full', 'off', ''].includes(code)) return res.status(400).json({ error: '근무표 입력을 확인해 주세요.' })
  const settings = await readSettings()
  const explicitPastEdit = date < seoulDateKey() && settings.editablePastShiftDates.includes(date)
  if (date < seoulDateKey() && !explicitPastEdit) return res.status(409).json({ error: `${date}는 지난 날짜라 고정되어 수정할 수 없습니다.` })
  const employeeRecord = await db.prepare('SELECT id, employment_type AS employmentType, work_rules FROM employees WHERE id = ? AND active = 1').get(Number(employeeId))
  if (!employeeRecord) return res.status(404).json({ error: '재직 직원을 찾을 수 없습니다.' })
  const employee = Number(employeeId)
  if (code === 'full' && !canWorkFullShift({ workRules: JSON.parse(employeeRecord.work_rules) })) {
    const isWeekend = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay())
    if (employeeRecord.employmentType !== '정규직' || !settings.operations.weekendRegularFullShift || !isWeekend) return res.status(422).json({ error: '종일근무는 주말 정규직만 배정할 수 있습니다.' })
    const [weekStart, , , , , , weekEnd] = weekDates(date)
    if (await db.prepare("SELECT 1 FROM shifts WHERE employee_id = ? AND code = 'full' AND shift_date >= ? AND shift_date <= ? AND shift_date != ?").get(employee, weekStart, weekEnd, date)) return res.status(422).json({ error: '정규직 한 명은 한 주에 종일근무를 한 번만 할 수 있습니다.' })
    const othersOnFull = await db.prepare("SELECT e.work_rules FROM shifts s JOIN employees e ON e.id = s.employee_id WHERE s.shift_date = ? AND s.code = 'full' AND s.employee_id != ?").all(date, employee)
    if (othersOnFull.some(other => !canWorkFullShift({ workRules: JSON.parse(other.work_rules) }))) return res.status(422).json({ error: '주말 하루에는 정규직 한 명만 종일근무할 수 있습니다.' })
  }
  if (!explicitPastEdit && await db.prepare('SELECT 1 FROM shift_locks WHERE employee_id = ? AND shift_date = ?').get(employee, date)) return res.status(409).json({ error: `${date}에 이미 입력한 근무는 확정되어 수정할 수 없습니다. 빈칸만 편집해 주세요.` })
  const previous = await db.prepare('SELECT code FROM shifts WHERE employee_id = ? AND shift_date = ?').get(employee, date)
  if ((previous?.code ?? '') === code) return res.json({ ok: true })
  const month = date.slice(0, 7)
  await runTransaction(async () => {
    await recordScheduleHistory(month, req.user.username, `${date} 근무 수정`)
    if (explicitPastEdit) {
      await db.prepare('DELETE FROM shift_locks WHERE employee_id = ? AND shift_date = ?').run(employee, date)
      const remaining = await db.prepare('SELECT 1 FROM shift_locks WHERE shift_date >= ? AND shift_date < ? LIMIT 1').get(`${month}-01`, `${nextMonth(month)}-01`)
      if (!remaining) await db.prepare('DELETE FROM locked_months WHERE month = ?').run(month)
    }
    if (code === '') await db.prepare('DELETE FROM shifts WHERE employee_id = ? AND shift_date = ?').run(employee, date)
    else await db.prepare(`INSERT INTO shifts (employee_id, shift_date, code) VALUES (?, ?, ?) ON CONFLICT(employee_id, shift_date) DO UPDATE SET code = excluded.code, updated_at = CURRENT_TIMESTAMP`).run(employee, date, code)
  }, () => {
    recordScheduleHistorySync(month, req.user.username, `${date} 근무 수정`)
    if (explicitPastEdit) {
      db.prepare('DELETE FROM shift_locks WHERE employee_id = ? AND shift_date = ?').run(employee, date)
      const remaining = db.prepare('SELECT 1 FROM shift_locks WHERE shift_date >= ? AND shift_date < ? LIMIT 1').get(`${month}-01`, `${nextMonth(month)}-01`)
      if (!remaining) db.prepare('DELETE FROM locked_months WHERE month = ?').run(month)
    }
    if (code === '') db.prepare('DELETE FROM shifts WHERE employee_id = ? AND shift_date = ?').run(employee, date)
    else db.prepare(`INSERT INTO shifts (employee_id, shift_date, code) VALUES (?, ?, ?) ON CONFLICT(employee_id, shift_date) DO UPDATE SET code = excluded.code, updated_at = CURRENT_TIMESTAMP`).run(employee, date, code)
  })
  await invalidateConfirmed()
  res.json({ ok: true })
})
app.get('/api/requests', async (req, res) => {
  const month = String(req.query.month ?? '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '월 형식은 YYYY-MM이어야 합니다.' })
  let query = `SELECT r.id, r.employee_id AS employeeId, e.name AS employeeName, r.request_date AS date, r.status
    FROM requests r JOIN employees e ON e.id = r.employee_id WHERE r.request_date >= ? AND r.request_date < ?`
  const params = [`${month}-01`, `${nextMonth(month)}-01`]
  if (req.user.role === 'employee') { query += ' AND r.employee_id = ?'; params.push(req.user.employee_id) }
  query += ' ORDER BY r.request_date, e.sort_order, e.id'
  res.json(await db.prepare(query).all(...params))
})
app.post('/api/requests', async (req, res) => {
  const employeeId = req.user.role === 'employee' ? req.user.employee_id : Number(req.body?.employeeId)
  const dates = req.body?.dates
  if (!employeeId || !Array.isArray(dates) || !dates.length || dates.length > 31 || dates.some(date => typeof date !== 'string' || !validDate(date))) return res.status(400).json({ error: '희망휴무 날짜를 확인해 주세요.' })
  const employee = await db.prepare('SELECT id, duty_type AS dutyType FROM employees WHERE id = ? AND active = 1').get(employeeId)
  if (!employee) return res.status(404).json({ error: '재직 중인 직원을 찾을 수 없습니다.' })
  const uniqueDates = [...new Set(dates)]
  const operations = (await readSettings()).operations
  const maxPerMonth = operations.maxWishDaysPerEmployee
  if (employee.dutyType === 'support' && operations.supportMaxRequestsPerDate > 0) {
    for (const date of uniqueDates) {
      const existing = (await db.prepare("SELECT COUNT(*) AS n FROM requests r JOIN employees e ON e.id = r.employee_id WHERE r.request_date = ? AND r.status != 'rejected' AND e.active = 1 AND e.duty_type = 'support' AND r.employee_id != ?").get(date, employeeId)).n
      if (existing >= operations.supportMaxRequestsPerDate) return res.status(400).json({ error: `${date}: 계약직 희망휴무는 같은 날 최대 ${operations.supportMaxRequestsPerDate}명까지 신청할 수 있습니다.` })
    }
  }
  if (maxPerMonth > 0) {
    const byMonth = Map.groupBy(uniqueDates, date => date.slice(0, 7))
    for (const [month, selected] of byMonth) {
      const existing = await db.prepare("SELECT request_date AS date FROM requests WHERE employee_id = ? AND request_date >= ? AND request_date < ? AND status != 'rejected'").all(employeeId, `${month}-01`, `${nextMonth(month)}-01`)
      const pendingDates = new Set(existing.map(row => row.date))
      const additional = selected.filter(date => !pendingDates.has(date)).length
      if (pendingDates.size + additional > maxPerMonth) return res.status(400).json({ error: `한 달 희망휴무는 최대 ${maxPerMonth}일까지 신청할 수 있습니다.` })
    }
  }
  const insert = db.prepare("INSERT INTO requests (employee_id, request_date) VALUES (?, ?) ON CONFLICT(employee_id, request_date) DO UPDATE SET status = 'pending' WHERE requests.status = 'rejected'")
  await runTransaction(async () => { for (const date of uniqueDates) await insert.run(employeeId, date) })
  res.status(201).json({ ok: true })
})
app.patch('/api/requests/:id', requireAdmin, async (req, res) => {
  const status = req.body?.status
  if (!['pending', 'approved', 'rejected'].includes(status)) return res.status(400).json({ error: '신청 상태를 확인해 주세요.' })
  const request = await db.prepare('SELECT employee_id AS employeeId, request_date AS date, status FROM requests WHERE id = ?').get(Number(req.params.id))
  if (!request) return res.status(404).json({ error: '신청을 찾을 수 없습니다.' })
  if (status === 'approved') {
    const month = request.date.slice(0, 7)
    await runTransaction(async () => {
      await recordScheduleHistory(month, req.user.username, `${request.date} 희망휴무 승인 및 고정`)
      await db.prepare('UPDATE requests SET status = ? WHERE id = ?').run(status, Number(req.params.id))
      await db.prepare(`INSERT INTO shifts (employee_id, shift_date, code) VALUES (?, ?, 'off')
        ON CONFLICT(employee_id, shift_date) DO UPDATE SET code = 'off', updated_at = CURRENT_TIMESTAMP`).run(request.employeeId, request.date)
      await db.prepare(`INSERT INTO shift_locks (employee_id, shift_date, code) VALUES (?, ?, 'off')
        ON CONFLICT(employee_id, shift_date) DO UPDATE SET code = 'off'`).run(request.employeeId, request.date)
      await db.prepare('INSERT INTO locked_months (month) VALUES (?) ON CONFLICT(month) DO NOTHING').run(month)
    })
    await invalidateConfirmed()
  } else {
    await db.prepare('UPDATE requests SET status = ? WHERE id = ?').run(status, Number(req.params.id))
  }
  res.json({ ok: true })
})
app.delete('/api/requests/:id', async (req, res) => {
  const result = req.user.role === 'admin'
    ? await db.prepare('DELETE FROM requests WHERE id = ?').run(Number(req.params.id))
    : await db.prepare('DELETE FROM requests WHERE id = ? AND employee_id = ? AND status = ?').run(Number(req.params.id), req.user.employee_id, 'pending')
  if (!result.changes) return res.status(404).json({ error: '취소할 수 있는 신청을 찾을 수 없습니다.' })
  res.status(204).end()
})

app.get('/api/shifts/validation', requireAdmin, async (req, res) => {
  const month = String(req.query.month ?? '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '월 형식을 확인해 주세요.' })
  const input = await planningInput(month)
  const actualShifts = await readActualShifts(`${month}-01`, monthDates(month).at(-1))
  res.json({ ...validateSchedule({ ...input, shifts: input.existingShifts }), actualShifts })
})
app.post('/api/shifts/lock-existing', requireAdmin, async (req, res) => {
  const month = String(req.body?.month ?? '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '고정할 월 형식을 확인해 주세요.' })
  const alreadyLocked = await db.prepare('SELECT month FROM locked_months WHERE month = ?').get(month)
  if (alreadyLocked) {
    const count = (await db.prepare('SELECT COUNT(*) AS n FROM shift_locks WHERE shift_date >= ? AND shift_date < ?').get(`${month}-01`, `${nextMonth(month)}-01`)).n
    return res.json({ ok: true, month, locked: count, alreadyLocked: true })
  }
  const count = await runTransaction(async () => {
    await recordScheduleHistory(month, req.user.username, '기존 입력 고정')
    await db.prepare(`INSERT INTO shift_locks (employee_id, shift_date, code)
      SELECT employee_id, shift_date, code FROM shifts WHERE shift_date >= ? AND shift_date < ?`).run(`${month}-01`, `${nextMonth(month)}-01`)
    await db.prepare('INSERT INTO locked_months (month) VALUES (?)').run(month)
    return (await db.prepare('SELECT COUNT(*) AS n FROM shift_locks WHERE shift_date >= ? AND shift_date < ?').get(`${month}-01`, `${nextMonth(month)}-01`)).n
  }, () => {
    recordScheduleHistorySync(month, req.user.username, '기존 입력 고정')
    db.prepare(`INSERT INTO shift_locks (employee_id, shift_date, code)
      SELECT employee_id, shift_date, code FROM shifts WHERE shift_date >= ? AND shift_date < ?`).run(`${month}-01`, `${nextMonth(month)}-01`)
    db.prepare('INSERT INTO locked_months (month) VALUES (?)').run(month)
    return db.prepare('SELECT COUNT(*) AS n FROM shift_locks WHERE shift_date >= ? AND shift_date < ?').get(`${month}-01`, `${nextMonth(month)}-01`).n
  })
  res.json({ ok: true, month, locked: count, alreadyLocked: false })
})
app.post('/api/shifts/lock-cell', requireAdmin, async (req, res) => {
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
  await runTransaction(async () => {
    await recordScheduleHistory(month, req.user.username, `${date} 근무 ${lock ? '고정' : '고정 해제'}`)
    if (lock) {
      await db.prepare('INSERT INTO shift_locks (employee_id, shift_date, code) VALUES (?, ?, ?) ON CONFLICT(employee_id, shift_date) DO UPDATE SET code = excluded.code').run(employeeId, date, shift.code)
      await db.prepare('INSERT INTO locked_months (month) VALUES (?) ON CONFLICT(month) DO NOTHING').run(date.slice(0, 7))
    } else {
      await db.prepare('DELETE FROM shift_locks WHERE employee_id = ? AND shift_date = ?').run(employeeId, date)
      const remaining = await db.prepare('SELECT 1 FROM shift_locks WHERE shift_date >= ? AND shift_date < ? LIMIT 1').get(`${month}-01`, `${nextMonth(month)}-01`)
      if (!remaining) await db.prepare('DELETE FROM locked_months WHERE month = ?').run(month)
    }
  }, () => {
    recordScheduleHistorySync(month, req.user.username, `${date} 근무 ${lock ? '고정' : '고정 해제'}`)
    if (lock) {
      db.prepare('INSERT INTO shift_locks (employee_id, shift_date, code) VALUES (?, ?, ?) ON CONFLICT(employee_id, shift_date) DO UPDATE SET code = excluded.code').run(employeeId, date, shift.code)
      db.prepare('INSERT INTO locked_months (month) VALUES (?) ON CONFLICT(month) DO NOTHING').run(date.slice(0, 7))
    } else {
      db.prepare('DELETE FROM shift_locks WHERE employee_id = ? AND shift_date = ?').run(employeeId, date)
      const remaining = db.prepare('SELECT 1 FROM shift_locks WHERE shift_date >= ? AND shift_date < ? LIMIT 1').get(`${month}-01`, `${nextMonth(month)}-01`)
      if (!remaining) db.prepare('DELETE FROM locked_months WHERE month = ?').run(month)
    }
  })
  res.json({ ok: true, locked: lock })
})
app.post('/api/shifts/confirm', requireAdmin, async (req, res) => {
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
  const settings = await readSettings()
  settings.confirmedMonths = [...new Set([...settings.confirmedMonths, month])]
  await saveSettings(settings)
  res.json({ ok: true })
})
app.post('/api/shifts/reset', requireAdmin, async (req, res, next) => {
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
    const result = await runTransaction(async () => {
      await recordScheduleHistory(month, req.user.username, '월간 근무표 초기화')
      return (await db.prepare(`DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ?
        AND NOT EXISTS (SELECT 1 FROM shift_locks l WHERE l.employee_id = shifts.employee_id AND l.shift_date = shifts.shift_date)`).run(lockedThroughDate, `${month}-01`, `${nextMonth(month)}-01`)).changes
    }, () => {
      recordScheduleHistorySync(month, req.user.username, '월간 근무표 초기화')
      return db.prepare(`DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ?
        AND NOT EXISTS (SELECT 1 FROM shift_locks l WHERE l.employee_id = shifts.employee_id AND l.shift_date = shifts.shift_date)`).run(lockedThroughDate, `${month}-01`, `${nextMonth(month)}-01`).changes
    })
    await invalidateConfirmed()
    res.json({ ok: true, month, deleted: result, preservedThrough: lockedThroughDate, backup: backupPath })
  } catch (error) { next(error) }
})
let generating = false
function solveInWorker(input, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    let received = false
    const worker = new Worker(new URL('./planner-worker.js', import.meta.url), { workerData: input })
    const timer = setTimeout(() => { void worker.terminate(); reject(new Error('자동편성 시간이 초과되었습니다.')) }, timeoutMs)
    worker.once('message', value => { received = true; clearTimeout(timer); resolve(value) })
    worker.once('error', error => { clearTimeout(timer); reject(error) })
    worker.once('exit', code => { clearTimeout(timer); if (!received || code !== 0) reject(new Error('자동편성 작업이 종료되었습니다.')) })
  })
}
app.post('/api/shifts/options', requireAdmin, async (req, res, next) => {
  const month = String(req.body?.month ?? '')
  const mode = req.body?.mode ?? 'replace'
  const offset = Number(req.body?.offset ?? 0)
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !['replace', 'fill', 'rebalance'].includes(mode)) return res.status(400).json({ error: '월과 자동편성 방식을 확인해 주세요.' })
  if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) return res.status(400).json({ error: '추가 탐색 값을 확인해 주세요.' })
  if (mode === 'replace' && await db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month)) return res.status(409).json({ error: `${month}은 기존에 입력한 근무가 확정되어 있습니다. 빈칸 채우기를 사용해 주세요.` })
  if (mode === 'rebalance' && !await db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month)) return res.status(409).json({ error: '먼저 ‘입력된 칸 고정’으로 직접 입력한 근무를 보호해 주세요.' })
  if (generating) return res.status(409).json({ error: '자동편성 중입니다. 잠시 후 다시 실행해 주세요.' })
  generating = true
  const revision = await currentDataRevision()
  try {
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
app.post('/api/shifts/apply-option', requireAdmin, async (req, res, next) => {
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
    if (shifts.length !== dates.size * employeeIds.size || shifts.some(item => !employeeIds.has(Number(item.employeeId)) || !dates.has(item.date) || !['open', 'close', 'full', 'off'].includes(item.code))) return res.status(400).json({ error: '편성안의 직원·날짜·근무 항목이 올바르지 않습니다.' })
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
    const existingCells = new Set(input.existingShifts.map(entry => `${entry.employeeId}:${entry.date}`))
    await runTransaction(async () => {
      await recordScheduleHistory(month, req.user.username, '자동 편성안 적용')
      if (mode === 'replace') await db.prepare('DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ?').run(input.lockedThroughDate, `${month}-01`, `${nextMonth(month)}-01`)
      if (mode === 'rebalance') await db.prepare(`DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ? AND NOT EXISTS (SELECT 1 FROM shift_locks l WHERE l.employee_id = shifts.employee_id AND l.shift_date = shifts.shift_date)`).run(input.lockedThroughDate, `${month}-01`, `${nextMonth(month)}-01`)
      const insert = db.prepare('INSERT INTO shifts (employee_id, shift_date, code) VALUES (?, ?, ?) ON CONFLICT(employee_id, shift_date) DO NOTHING')
      for (const entry of shifts) if (entry.date > input.lockedThroughDate || existingCells.has(`${entry.employeeId}:${entry.date}`)) await insert.run(entry.employeeId, entry.date, entry.code)
    }, () => {
      recordScheduleHistorySync(month, req.user.username, '자동 편성안 적용')
      if (mode === 'replace') db.prepare('DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ?').run(input.lockedThroughDate, `${month}-01`, `${nextMonth(month)}-01`)
      if (mode === 'rebalance') db.prepare(`DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ? AND NOT EXISTS (SELECT 1 FROM shift_locks l WHERE l.employee_id = shifts.employee_id AND l.shift_date = shifts.shift_date)`).run(input.lockedThroughDate, `${month}-01`, `${nextMonth(month)}-01`)
      const insert = db.prepare('INSERT INTO shifts (employee_id, shift_date, code) VALUES (?, ?, ?) ON CONFLICT(employee_id, shift_date) DO NOTHING')
      for (const entry of shifts) if (entry.date > input.lockedThroughDate || existingCells.has(`${entry.employeeId}:${entry.date}`)) insert.run(entry.employeeId, entry.date, entry.code)
    })
    await invalidateConfirmed()
    res.json({ ok: true })
  } catch (error) { next(error) }
})
app.post('/api/shifts/generate', requireAdmin, async (req, res, next) => {
  const month = String(req.body?.month ?? '')
  const mode = req.body?.mode ?? 'replace'
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !['replace', 'fill', 'rebalance'].includes(mode)) return res.status(400).json({ error: '월과 자동편성 방식을 확인해 주세요.' })
  if (mode === 'replace' && await db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month)) return res.status(409).json({ error: `${month}은 기존에 입력한 근무가 확정되어 있습니다. 기존 입력을 유지하려면 ‘빈칸 채우기’를 사용해 주세요.` })
  if (mode === 'rebalance' && !await db.prepare('SELECT 1 FROM locked_months WHERE month = ?').get(month)) return res.status(409).json({ error: '먼저 ‘입력된 칸 고정’으로 직접 입력한 근무를 보호해 주세요.' })
  if (generating) return res.status(409).json({ error: '자동편성 중입니다. 잠시 후 다시 실행해 주세요.' })
  generating = true
  const revision = await currentDataRevision()
  try {
    const lockedThroughDate = seoulDateKey()
    const preferredDates = Array.isArray(req.body?.prioritizeRegularCoverageDates)
      ? [...new Set(req.body.prioritizeRegularCoverageDates.map(String).filter(date => validDate(date) && date.startsWith(`${month}-`)))]
      : []
    const rawGapPreference = req.body?.preferEmployeeOffOnRegularGap
    const gapEmployeeId = Number(rawGapPreference?.employeeId)
    const preferEmployeeOffOnRegularGap = Number.isInteger(gapEmployeeId) && (await planningInput(month)).employees.some(employee => employee.id === gapEmployeeId && employee.employmentType === '정규직')
      ? { employeeId: gapEmployeeId, excludedDates: Array.isArray(rawGapPreference?.excludedDates) ? [...new Set(rawGapPreference.excludedDates.map(String).filter(date => validDate(date) && date.startsWith(`${month}-`)))] : [] }
      : undefined
    const input = { ...await planningInput(month), mode, lockedThroughDate, prioritizeRegularCoverageDates: preferredDates, preferEmployeeOffOnRegularGap }
    const result = await new Promise((resolve, reject) => {
      let received = false
      const worker = new Worker(new URL('./planner-worker.js', import.meta.url), { workerData: input })
      const timer = setTimeout(() => { void worker.terminate(); reject(new Error('자동편성 시간이 초과되었습니다. 조건을 확인해 주세요.')) }, 55000)
      worker.once('message', value => { received = true; clearTimeout(timer); resolve(value) })
      worker.once('error', error => { clearTimeout(timer); reject(error) })
      worker.once('exit', code => { clearTimeout(timer); if (!received || code !== 0) reject(new Error('자동편성 작업이 종료되었습니다.')) })
    })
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
    await runTransaction(async () => {
      await recordScheduleHistory(month, req.user.username, `자동 편성 (${mode})`)
      if (mode === 'replace') await db.prepare('DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ?').run(lockedThroughDate, month + '-01', nextMonth(month) + '-01')
      if (mode === 'rebalance') await db.prepare(`DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ?
        AND NOT EXISTS (SELECT 1 FROM shift_locks l WHERE l.employee_id = shifts.employee_id AND l.shift_date = shifts.shift_date)`).run(lockedThroughDate, month + '-01', nextMonth(month) + '-01')
      const insert = db.prepare('INSERT INTO shifts (employee_id, shift_date, code) VALUES (?, ?, ?) ON CONFLICT(employee_id, shift_date) DO NOTHING')
      for (const entry of result.shifts) if (entry.date > lockedThroughDate || existingCells.has(`${entry.employeeId}:${entry.date}`)) await insert.run(entry.employeeId, entry.date, entry.code)
    }, () => {
      recordScheduleHistorySync(month, req.user.username, `자동 편성 (${mode})`)
      if (mode === 'replace') db.prepare('DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ?').run(lockedThroughDate, month + '-01', nextMonth(month) + '-01')
      if (mode === 'rebalance') db.prepare(`DELETE FROM shifts WHERE shift_date > ? AND shift_date >= ? AND shift_date < ?
        AND NOT EXISTS (SELECT 1 FROM shift_locks l WHERE l.employee_id = shifts.employee_id AND l.shift_date = shifts.shift_date)`).run(lockedThroughDate, month + '-01', nextMonth(month) + '-01')
      const insert = db.prepare('INSERT INTO shifts (employee_id, shift_date, code) VALUES (?, ?, ?) ON CONFLICT(employee_id, shift_date) DO NOTHING')
      for (const entry of result.shifts) if (entry.date > lockedThroughDate || existingCells.has(`${entry.employeeId}:${entry.date}`)) insert.run(entry.employeeId, entry.date, entry.code)
    })
    await invalidateConfirmed()
    res.json({ ok: true, targetRestDays: result.targetRestDays, assignments: result.shifts.length - skippedLockedBlanks.length, warnings, optimal: result.optimal, backup: backupPath })
  } catch (error) { next(error) }
  finally { generating = false }
})

function nextMonth(month) {
  const [year, number] = month.split('-').map(Number)
  const date = new Date(Date.UTC(year, number, 1))
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

const dist = path.join(root, 'dist')
if (!isHosted && existsSync(dist)) {
  app.use(express.static(dist))
  app.get('*path', (_req, res) => res.sendFile(path.join(dist, 'index.html')))
}
app.use((error, _req, res, _next) => {
  console.error(error)
  res.status(500).json({ error: '요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.' })
})

const port = Number(process.env.PORT ?? 3001)
const host = process.env.HOST ?? '0.0.0.0'
const server = createServer(app)
if (!isHosted) server.listen(port, host, () => {
  const actualPort = server.address().port
  console.log(`왕궁농협 하나로마트 근무표 서버가 http://${host}:${actualPort} 에서 실행 중입니다.`)
  if (process.send) process.send({ type: 'ready', port: actualPort })
})

export { app }
