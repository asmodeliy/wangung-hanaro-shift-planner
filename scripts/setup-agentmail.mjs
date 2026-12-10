// AgentMail 연결: 수신함 선택 → 실제 송수신 시험 → Vercel(Production) 환경 변수 등록.
// 사용: 프로젝트의 .env에 AGENTMAIL_API_KEY를 적고 `npm run setup:agentmail`. (.env에 없으면 물어봅니다.)
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { readSignedFeedback, signFeedback } from '../server/lib/feedback-signature.js'
import { localEnvFile } from './feedback-env.mjs'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))

let muted = false
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY })
rl._writeToOutput = text => { if (!muted) process.stdout.write(text) }
const lines = rl[Symbol.asyncIterator]()
async function ask(question, { hidden = false } = {}) {
  process.stdout.write(question)
  muted = hidden
  const { value = '' } = await lines.next()
  muted = false
  if (hidden) process.stdout.write('\n')
  return value.trim()
}
const fail = message => { console.error(`\n중단: ${message}`); process.exit(1) }

const readEnv = file => existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {}
const saved = readEnv(localEnvFile)
const dotenv = readEnv('.env')
const key = dotenv.AGENTMAIL_API_KEY || saved.AGENTMAIL_API_KEY || await ask('AgentMail API 키를 붙여넣고 Enter: ', { hidden: true })
if (!key) fail('API 키가 없습니다.')

async function api(path, body) {
  const response = await fetch(`https://api.agentmail.to/v0${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) fail(`AgentMail ${response.status} (${path.split('?')[0]}). API 키와 계정 상태를 확인해 주세요.`)
  return response.json()
}

// 1. 수신함
const { inboxes = [] } = await api('/inboxes?limit=20')
const wanted = dotenv.AGENTMAIL_INBOX_ID
let inbox = wanted ? inboxes.find(item => item.inbox_id === wanted || item.email === wanted) : inboxes.length === 1 ? inboxes[0] : null
if (wanted && !inbox) fail('.env의 AGENTMAIL_INBOX_ID와 같은 수신함이 계정에 없습니다.')
if (!inbox) {
  inboxes.forEach((item, index) => console.log(`  ${index + 1}. ${item.email}`))
  const choice = Number(await ask(inboxes.length ? '사용할 수신함 번호 (새로 만들려면 0): ' : '수신함이 없습니다. 새로 만들려면 0: '))
  inbox = choice === 0 ? await api('/inboxes', { display_name: '왕궁농협 하나로마트 근무표' }) : inboxes[choice - 1]
  if (!inbox) fail('번호를 확인해 주세요.')
}
console.log(`수신함: ${inbox.email}`)

// 2. 앱과 같은 방식으로 보내고 다시 읽어 서명이 확인되는지 시험
const secret = dotenv.FEEDBACK_SIGNING_SECRET || saved.FEEDBACK_SIGNING_SECRET || randomBytes(32).toString('hex')
const testId = `setup-${Date.now()}`
const messagesPath = `/inboxes/${encodeURIComponent(inbox.inbox_id)}/messages`
await api(`${messagesPath}/send`, { to: inbox.email, subject: '[연결 시험] 근무표 의견 접수', text: `연결 시험입니다.\n\n${signFeedback({ id: testId, title: '연결 시험' }, secret)}` })
process.stdout.write('시험 메일 확인 중')
let received = false
for (let attempt = 0; attempt < 12 && !received; attempt++) {
  await new Promise(resolve => setTimeout(resolve, 2500))
  process.stdout.write('.')
  const { messages = [] } = await api(`${messagesPath}?limit=10`)
  for (const message of messages.filter(item => item.subject?.startsWith('[연결 시험]'))) {
    const full = await api(`${messagesPath}/${encodeURIComponent(message.message_id)}`)
    if (readSignedFeedback(full.text, secret)?.id === testId) { received = true; break }
  }
}
console.log('')
if (!received) fail('보낸 시험 메일을 수신함에서 확인하지 못했습니다. Vercel에는 아무것도 등록하지 않았습니다.')
console.log('송수신과 서명 확인 완료')

const testTo = 'REPLY_TEST_EMAIL' in dotenv ? dotenv.REPLY_TEST_EMAIL : await ask('답장 도착을 시험할 농협 메일 주소 (건너뛰려면 Enter): ')
if (testTo) {
  await api(`${messagesPath}/send`, { to: testTo, subject: '[왕궁농협 근무표] 답변 메일 도착 시험', text: '이 메일이 보이면 근무표 의견의 답변을 받을 수 있습니다.' })
  console.log('보냈습니다. 받은편지함과 스팸함을 확인해 주세요.')
}

// 3. 이 컴퓨터에 저장 (npm run feedback:inbox 용, 본인만 읽기)
mkdirSync(dirname(localEnvFile), { recursive: true, mode: 0o700 })
writeFileSync(localEnvFile, `AGENTMAIL_API_KEY=${key}\nAGENTMAIL_INBOX_ID=${inbox.inbox_id}\nFEEDBACK_SIGNING_SECRET=${secret}\n`, { mode: 0o600 })
chmodSync(localEnvFile, 0o600)

// 4. Vercel Production (질문이 끝났으니 터미널을 vercel에 넘긴다)
rl.close()
const vercel = (args, options) => spawnSync('npx', ['--yes', 'vercel@latest', ...args], options)
if (vercel(['whoami'], { stdio: 'ignore' }).status !== 0) {
  console.log('Vercel 로그인이 필요합니다.')
  if (vercel(['login'], { stdio: 'inherit' }).status !== 0) fail('Vercel 로그인에 실패했습니다.')
}
if (!existsSync('.vercel/project.json') && !existsSync('.vercel/repo.json')) {
  console.log('근무표 앱의 Vercel 프로젝트를 선택해 주세요.')
  if (vercel(['link'], { stdio: 'inherit' }).status !== 0) fail('프로젝트 연결에 실패했습니다.')
}
const variables = [
  ['AGENTMAIL_API_KEY', key, '--sensitive'],
  ['AGENTMAIL_INBOX_ID', inbox.inbox_id, '--no-sensitive'],
  ['FEEDBACK_TO_EMAIL', inbox.email, '--no-sensitive'],
  ['FEEDBACK_SIGNING_SECRET', secret, '--sensitive'],
]
for (const [name, value, type] of variables) {
  const result = vercel(['env', 'add', name, 'production', type, '--force'], { input: value, stdio: ['pipe', 'ignore', 'inherit'] })
  if (result.status !== 0) fail(`${name} 등록에 실패했습니다. 다시 실행해도 안전합니다.`)
  console.log(`  Vercel 등록: ${name}`)
}
console.log('\n완료. 새 코드를 배포하면 적용됩니다.')
