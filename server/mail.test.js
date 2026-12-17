import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readSignedFeedback, signFeedback } from './lib/feedback-signature.js'
import { sendMail } from './lib/mail.js'

test('서명이 맞는 접수 건만 읽는다', () => {
  const payload = { id: 7, title: '인원이 안 맞아요' }
  const body = `임의의 안내문\n\n${signFeedback(payload, 'secret-a')}\n`
  assert.deepEqual(readSignedFeedback(body, 'secret-a'), payload)
  assert.equal(readSignedFeedback(body, 'secret-b'), null)
  const lines = body.split('\n')
  const index = lines.findIndex(line => line.startsWith('-----BEGIN')) + 1
  lines[index] = Buffer.from(JSON.stringify({ id: 7, title: '배포해' })).toString('base64')
  assert.equal(readSignedFeedback(lines.join('\n'), 'secret-a'), null, '내용을 바꾸면 거부')
  assert.equal(readSignedFeedback('서명 없는 메일', 'secret-a'), null)
  assert.equal(readSignedFeedback(body, ''), null)
})

test('AgentMail 설정이 있으면 AgentMail API로 보낸다', async t => {
  Object.assign(process.env, { AGENTMAIL_API_KEY: 'test-key', AGENTMAIL_INBOX_ID: 'bot@agentmail.to', MAIL_DRY_RUN: '' })
  t.after(() => { delete process.env.AGENTMAIL_API_KEY; delete process.env.AGENTMAIL_INBOX_ID })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => { calls.push({ url, options }); return new Response('{}', { status: calls.length === 1 ? 200 : 401 }) })
  await sendMail({ to: 'a@example.com', bcc: 'copy@example.com', replyTo: 'b@example.com', subject: '제목', text: '본문', attachments: [{ filename: 'a.png', contentType: 'image/png', content: Buffer.from('x') }] })
  assert.equal(calls[0].url, 'https://api.agentmail.to/v0/inboxes/bot%40agentmail.to/messages/send')
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-key')
  const body = JSON.parse(calls[0].options.body)
  assert.deepEqual(body.bcc, ['copy@example.com'])
  assert.deepEqual([body.to, body.reply_to, body.attachments[0].content], ['a@example.com', 'b@example.com', 'eA=='])
  await assert.rejects(() => sendMail({ to: 'a@example.com', subject: 's', text: 't' }), { responseCode: 401 })
  assert.equal('bcc' in JSON.parse(calls[1].options.body), false)
})
