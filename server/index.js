import express from 'express'
import { existsSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import { initializePostgres } from './postgres.js'
import { loadUser, requireUser } from './lib/auth.js'
import { dataDir, isHosted, root } from './lib/env.js'
import { trackRevision } from './lib/revision.js'
import { seedDatabase } from './lib/seed.js'
import { router as auth } from './routes/auth.js'
import { router as attendance } from './routes/attendance.js'
import { router as employees } from './routes/employees.js'
import { router as exportsRouter } from './routes/exports.js'
import { router as feedback } from './routes/feedback.js'
import { router as planning } from './routes/planning.js'
import { router as reference } from './routes/reference.js'
import { router as requests } from './routes/requests.js'
import { router as settings } from './routes/settings.js'
import { router as shifts } from './routes/shifts.js'
import { router as users } from './routes/users.js'

if (!process.env.DATABASE_URL) throw new Error('Neon 연결을 위해 DATABASE_URL 환경변수를 설정해 주세요.')
if (!isHosted) mkdirSync(dataDir, { recursive: true })
await initializePostgres()
await seedDatabase()

const app = express()
app.disable('x-powered-by')
app.use('/api', trackRevision)
app.use(express.json({ limit: '100kb' }))
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader('Cache-Control', 'no-store')
  next()
})
app.use(loadUser)

app.get('/api/health', (_req, res) => res.json({ ok: true }))
app.use(auth)
// 여기부터는 로그인이 필요하다.
app.use('/api', requireUser)
app.use(employees, users, settings, reference, shifts, planning, requests, attendance, exportsRouter, feedback)
app.use('/api', (_req, res) => res.status(404).json({ error: '요청한 기능을 찾을 수 없습니다.' }))

const dist = path.join(root, 'dist')
if (!isHosted && existsSync(dist)) {
  app.use(express.static(dist))
  app.get('*path', (_req, res) => res.sendFile(path.join(dist, 'index.html')))
}
app.use((error, _req, res, _next) => {
  const status = error?.status ?? error?.statusCode
  if (status >= 400 && status < 500) return res.status(status).json({ error: status === 413 ? '보내는 내용이 너무 큽니다.' : '요청 형식을 확인해 주세요.' })
  console.error(error)
  res.status(500).json({ error: '요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.' })
})

const port = Number(process.env.PORT ?? 3001)
const host = process.env.HOST ?? '0.0.0.0'
const server = createServer(app)
if (!isHosted) server.listen(port, host, () => {
  console.log(`왕궁농협 하나로마트 근무표 서버가 http://${host}:${server.address().port} 에서 실행 중입니다.`)
})

export { app }
