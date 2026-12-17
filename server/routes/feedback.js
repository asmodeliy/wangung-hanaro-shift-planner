import path from 'node:path'
import { Router } from 'express'
import multer from 'multer'
import db from '../postgres.js'
import { requireAdmin } from '../lib/auth.js'
import { validDate } from '../planner.js'
import { signFeedback } from '../lib/feedback-signature.js'
import { positiveId } from '../lib/http.js'
import { describeMailError, mailConfigured, mailSender, sendMail } from '../lib/mail.js'

const pages = { schedule: '월간 근무표', requests: '희망휴무', attendance: '근태 모니터링', employees: '직원 관리', settings: '운영 설정', common: '공통·로그인' }
const emailPattern = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/
const dailyLimit = 30
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024, files: 3, fields: 9, parts: 12 },
  fileFilter: (_req, file, callback) => ['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype)
    ? callback(null, true)
    : callback(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname)),
}).array('photos', 3)
const readUpload = (req, res, next) => upload(req, res, error => {
  if (error) return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? '사진 한 장은 1MB 이하로 올려 주세요.' : error.code === 'LIMIT_FILE_COUNT' ? '사진은 최대 3장까지 첨부할 수 있습니다.' : '첨부 파일을 확인해 주세요.' })
  next()
})

const htmlEscape = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character])
const htmlLines = value => htmlEscape(value).replace(/\n/g, '<br>')
// 메일 제목의 [버그 신고]·[사용성 피드백] 표시는 work_shift/pipeline이 찾는 값이라 바꾸지 않는다.
const typeName = category => category === 'bug' ? '버그 신고' : '사용성 피드백'
const safeFileName = value => path.win32.basename(path.basename(value)).split('').filter(character => character.charCodeAt(0) >= 32).join('').slice(0, 150) || 'feedback-image'

function validImage(file) {
  const bytes = file.buffer
  if (file.mimetype === 'image/png') return bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  if (file.mimetype === 'image/jpeg') return bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
  if (file.mimetype === 'image/webp') return bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  return false
}

const columns = `id, username, reply_email AS replyEmail, category, page, area, detail, title, description, status, reply,
  replied_at AS repliedAt, created_at AS createdAt, marks`
const toItem = ({ marks, ...row }) => ({ ...row, marks: JSON.parse(marks || '[]') })
const shiftNames = { open: '오픈', close: '마감', full: '종일', off: '휴무' }
const maxMarks = 60

/** 화면이 보낸 칸 목록을 확인하고, 이름과 현재 근무는 DB에서 채운다. employeeId가 없으면 날짜 전체다. */
async function resolveMarks(raw) {
  if (!raw) return []
  let list
  try { list = JSON.parse(raw) } catch { return null }
  if (!Array.isArray(list) || list.length > maxMarks) return null
  const names = new Map((await db.prepare('SELECT id, name FROM employees').all()).map(row => [Number(row.id), row.name]))
  const marks = []
  for (const entry of list) {
    const date = entry?.date
    const employeeId = entry?.employeeId ?? null
    if (!validDate(date) || (employeeId !== null && !names.has(employeeId))) return null
    const rows = await db.prepare('SELECT employee_id AS employeeId, code FROM shifts WHERE shift_date = ?').all(date)
    const day = rows.flatMap(row => names.has(Number(row.employeeId)) ? [`${names.get(Number(row.employeeId))} ${shiftNames[row.code] ?? row.code}`] : [])
    const code = employeeId === null ? '' : rows.find(row => Number(row.employeeId) === employeeId)?.code ?? ''
    marks.push({ employeeId, date, name: employeeId === null ? '전체' : names.get(employeeId), code, day: day.join(', ') })
  }
  return marks
}
const markLine = mark => `${mark.date} ${mark.name}${mark.employeeId === null ? '' : ` (현재 ${shiftNames[mark.code] ?? '미정'})`}`
const markReport = marks => marks.length === 0 ? [] : [
  '', '[근무표에서 표시한 곳]', ...marks.map(markLine),
  '', '[해당 날짜의 접수 시점 근무]', ...[...new Map(marks.map(mark => [mark.date, mark.day])).entries()].map(([date, day]) => `${date}: ${day || '배정 없음'}`),
]

export const router = Router()

router.get('/api/feedback/status', async (req, res) => {
  const last = await db.prepare('SELECT reply_email AS replyEmail FROM feedback WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(req.user.id)
  res.json({ configured: mailConfigured(), replyEmail: last?.replyEmail ?? '' })
})

router.get('/api/feedback', async (req, res) => {
  const rows = req.user.role === 'admin'
    ? await db.prepare(`SELECT ${columns} FROM feedback ORDER BY id DESC LIMIT 100`).all()
    : await db.prepare(`SELECT ${columns} FROM feedback WHERE user_id = ? ORDER BY id DESC LIMIT 50`).all(req.user.id)
  res.json(rows.map(toItem))
})

router.post('/api/feedback', readUpload, async (req, res) => {
  const clean = key => typeof req.body?.[key] === 'string' ? req.body[key].trim() : ''
  const fields = Object.fromEntries(['category', 'page', 'area', 'detail', 'title', 'description', 'replyEmail'].map(key => [key, clean(key)]))
  if (!['bug', 'feedback'].includes(fields.category)) return res.status(400).json({ error: '피드백 종류를 선택해 주세요.' })
  if (!Object.hasOwn(pages, fields.page)) return res.status(400).json({ error: '화면 위치를 선택해 주세요.' })
  if (!fields.area || fields.area.length > 100 || fields.detail.length > 120) return res.status(400).json({ error: '수정 위치를 확인해 주세요.' })
  if (fields.title.length < 3 || fields.title.length > 120) return res.status(400).json({ error: '제목은 3~120자로 입력해 주세요.' })
  if (fields.description.length < 10 || fields.description.length > 5000) return res.status(400).json({ error: '내용은 10~5,000자로 입력해 주세요.' })
  if (fields.replyEmail.length > 254 || !emailPattern.test(fields.replyEmail)) return res.status(400).json({ error: '답변받을 왕궁농협 메일 주소를 확인해 주세요.' })
  const photos = req.files ?? []
  if (photos.some(file => !validImage(file))) return res.status(400).json({ error: 'PNG, JPEG, WebP 사진만 첨부할 수 있습니다.' })
  if (photos.reduce((total, file) => total + file.size, 0) > 3 * 1024 * 1024) return res.status(400).json({ error: '사진 전체 용량은 3MB 이하로 올려 주세요.' })
  const recent = await db.prepare("SELECT COUNT(*) AS n FROM feedback WHERE user_id = ? AND created_at > CURRENT_TIMESTAMP - INTERVAL '1 day'").get(req.user.id)
  if (Number(recent.n) >= dailyLimit) return res.status(429).json({ error: '하루에 보낼 수 있는 피드백 수를 넘었습니다. 내일 다시 보내 주세요.' })

  const marks = await resolveMarks(clean('marks'))
  if (!marks) return res.status(400).json({ error: '표시한 칸을 확인해 주세요.' })

  // 메일이 실패해도 내용이 사라지지 않도록 먼저 저장한다.
  const saved = await db.prepare(`INSERT INTO feedback (user_id, username, reply_email, category, page, area, detail, title, description, marks)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(req.user.id, req.user.username, fields.replyEmail, fields.category, fields.page, fields.area, fields.detail, fields.title, fields.description, JSON.stringify(marks))

  let mailed = false
  if (mailConfigured()) {
    const location = `${fields.area}${fields.detail ? ` · ${fields.detail}` : ''}`
    const author = `${req.user.username} (${req.user.role === 'admin' ? '관리자' : '직원'})`
    const report = markReport(marks)
    const signed = process.env.FEEDBACK_SIGNING_SECRET
      ? ['', signFeedback({ id: Number(saved.lastInsertRowid), category: fields.category, page: pages[fields.page], location, title: fields.title, description: fields.description, marks, author }, process.env.FEEDBACK_SIGNING_SECRET)]
      : []
    try {
      await sendMail({
        to: process.env.FEEDBACK_TO_EMAIL || mailSender(),
        bcc: process.env.FEEDBACK_BCC_EMAIL?.trim() || undefined,
        replyTo: fields.replyEmail,
        subject: `[${typeName(fields.category)}] ${fields.title}`,
        text: [`유형: ${typeName(fields.category)}`, `화면: ${pages[fields.page]}`, `위치: ${location}`, `작성자: ${author}`, `답변 메일: ${fields.replyEmail}`, '', fields.description, ...report, ...signed].join('\n'),
        html: `<h2>${htmlEscape(typeName(fields.category))}: ${htmlEscape(fields.title)}</h2><p><b>화면</b>: ${htmlEscape(pages[fields.page])}<br><b>위치</b>: ${htmlEscape(location)}<br><b>작성자</b>: ${htmlEscape(author)}<br><b>답변 메일</b>: ${htmlEscape(fields.replyEmail)}</p><hr><p>${htmlLines(fields.description)}</p>${report.length ? `<p>${htmlLines(report.join('\n'))}</p>` : ''}`,
        attachments: photos.map(file => ({ filename: safeFileName(file.originalname), content: file.buffer, contentType: file.mimetype })),
      })
      mailed = true
    } catch (error) { describeMailError(error) }
  }
  res.status(201).json({ id: Number(saved.lastInsertRowid), mailed, photosLost: !mailed && photos.length > 0 })
})

router.patch('/api/feedback/:id', requireAdmin, async (req, res) => {
  const id = positiveId(req.params.id)
  const status = req.body?.status
  const reply = typeof req.body?.reply === 'string' ? req.body.reply.trim() : ''
  const notify = req.body?.notify === true
  if (!id || !['open', 'done'].includes(status) || reply.length > 3000) return res.status(400).json({ error: '답변 내용과 상태를 확인해 주세요.' })
  if (notify && !reply) return res.status(400).json({ error: '메일로 보낼 답변을 입력해 주세요.' })
  const updated = await db.prepare('UPDATE feedback SET status = ?, reply = ? WHERE id = ?').run(status, reply, id)
  if (!updated.changes) return res.status(404).json({ error: '피드백을 찾을 수 없습니다.' })
  const item = toItem(await db.prepare(`SELECT ${columns} FROM feedback WHERE id = ?`).get(id))

  let mailed = false
  let mailError
  if (notify) {
    if (!mailConfigured()) mailError = '답변은 저장했지만 메일 발송이 연결되어 있지 않아 보내지 못했습니다.'
    else {
      const headline = status === 'done' ? '보내주신 의견을 반영했습니다' : '보내주신 의견에 답변드립니다'
      try {
        await sendMail({
          to: item.replyEmail,
          subject: `[왕궁농협 근무표] ${headline}: ${item.title}`,
          text: [headline, '', reply, '', `— 보내신 내용 (${typeName(item.category)})`, item.title, item.description].join('\n'),
          html: `<h2>${htmlEscape(headline)}</h2><p>${htmlLines(reply)}</p><hr><p style="color:#6c7f74"><b>보내신 내용 (${htmlEscape(typeName(item.category))})</b><br>${htmlEscape(item.title)}<br>${htmlLines(item.description)}</p>`,
        })
        await db.prepare('UPDATE feedback SET replied_at = CURRENT_TIMESTAMP WHERE id = ?').run(id)
        mailed = true
      } catch (error) { mailError = describeMailError(error) }
    }
  }
  res.json({ item: toItem(await db.prepare(`SELECT ${columns} FROM feedback WHERE id = ?`).get(id)), mailed, ...(mailError ? { mailError } : {}) })
})
