import { Router } from 'express'
import db from '../postgres.js'
import { requireAdmin } from '../lib/auth.js'
import { invalidateConfirmed } from '../lib/settings.js'
import { readDataJson, writeDataJson } from '../lib/schedule-store.js'

export const router = Router()

router.get('/api/reference-schedule', requireAdmin, async (_req, res) => {
  const image = await db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?').get('file:reference-schedule.png')
  if (!image) return res.status(404).json({ error: '등록된 참고 이미지가 없습니다.' })
  res.type('png').send(Buffer.from(image.setting_value, 'base64'))
})
router.get('/api/reference-schedule/status', requireAdmin, async (_req, res) => {
  const image = await db.prepare('SELECT 1 FROM app_settings WHERE setting_key = ?').get('file:reference-schedule.png')
  res.json({ available: Boolean(image) })
})
router.get('/api/reference-schedule/import', requireAdmin, async (_req, res) => {
  res.json(await readDataJson('reference-import.json'))
})
router.patch('/api/reference-schedule/import/:id', requireAdmin, async (req, res) => {
  const data = await readDataJson('reference-import.json')
  if (!data) return res.status(404).json({ error: '사진 반영 기록이 없습니다.' })
  const note = data.notes.find(note => note.id === Number(req.params.id))
  if (!note) return res.status(404).json({ error: '확인 항목이 없습니다.' })
  if (typeof req.body?.resolved !== 'boolean') return res.status(400).json({ error: '확인 상태를 확인해 주세요.' })
  note.resolved = req.body.resolved
  if (!note.resolved) await invalidateConfirmed(data.month)
  await writeDataJson('reference-import.json', data)
  res.json({ ok: true })
})
