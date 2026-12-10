// AgentMail 받은편지함에서 "앱이 서명한" 접수 건만 JSON으로 출력한다. 코드 수정·배포는 하지 않는다.
// 사용: `npm run setup:agentmail`을 한 번 실행한 뒤 `npm run feedback:inbox`
import { existsSync } from 'node:fs'
import { readSignedFeedback } from '../server/lib/feedback-signature.js'
import { localEnvFile } from './feedback-env.mjs'

if (existsSync(localEnvFile)) process.loadEnvFile(localEnvFile)

const { AGENTMAIL_API_KEY: key, AGENTMAIL_INBOX_ID: inbox, FEEDBACK_SIGNING_SECRET: secret } = process.env
if (!key || !inbox || !secret) {
  console.error('먼저 `npm run setup:agentmail`을 실행해 주세요.')
  process.exit(1)
}
const base = `https://api.agentmail.to/v0/inboxes/${encodeURIComponent(inbox)}/messages`
const get = async url => {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`AgentMail ${response.status}`)
  return response.json()
}

const { messages = [] } = await get(`${base}?limit=30`)
const items = new Map()
for (const summary of messages) {
  const message = await get(`${base}/${encodeURIComponent(summary.message_id)}`)
  const payload = readSignedFeedback(message.text, secret)
  if (payload && !String(payload.id).startsWith('setup-') && !items.has(payload.id)) items.set(payload.id, payload)
}
console.log(JSON.stringify([...items.values()], null, 2))
