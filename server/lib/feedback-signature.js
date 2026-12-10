import { createHmac, timingSafeEqual } from 'node:crypto'

// 받은편지함에는 누구나 메일을 보낼 수 있다. 앱이 만든 접수 건만 에이전트에게 넘기도록
// 본문에 서명 블록을 넣고, 읽는 쪽은 서명이 맞는 블록의 내용만 사용한다.
const begin = '-----BEGIN WANGUNG FEEDBACK-----'
const end = '-----END WANGUNG FEEDBACK-----'
const mac = (data, secret) => createHmac('sha256', secret).update(data).digest('hex')

export function signFeedback(payload, secret) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64')
  return [begin, data, mac(data, secret), end].join('\n')
}

export function readSignedFeedback(text, secret) {
  if (!secret || typeof text !== 'string') return null
  const lines = text.split(/\r?\n/).map(line => line.trim())
  const start = lines.lastIndexOf(begin)
  if (start < 0 || lines[start + 3] !== end) return null
  const [data, signature] = [lines[start + 1], lines[start + 2]]
  const expected = Buffer.from(mac(data, secret))
  const given = Buffer.from(signature)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null
  try { return JSON.parse(Buffer.from(data, 'base64').toString('utf8')) } catch { return null }
}
