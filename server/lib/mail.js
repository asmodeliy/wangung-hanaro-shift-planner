import nodemailer from 'nodemailer'

const agentMailBase = 'https://api.agentmail.to/v0'
const dryRun = () => process.env.MAIL_DRY_RUN === '1' // 테스트용: 보내지 않고 성공 처리
const useAgentMail = () => Boolean(process.env.AGENTMAIL_API_KEY && process.env.AGENTMAIL_INBOX_ID)

export const mailSender = () => process.env.GMAIL_USER || 'rillerosion@gmail.com'
export const mailConfigured = () => dryRun() || useAgentMail() || Boolean(process.env.GMAIL_APP_PASSWORD)

/** AgentMail 설정이 있으면 AgentMail로, 없으면 Gmail로 보낸다. */
export async function sendMail({ to, bcc, replyTo, subject, text, html, attachments = [] }) {
  if (!dryRun() && useAgentMail()) {
    const response = await fetch(`${agentMailBase}/inboxes/${encodeURIComponent(process.env.AGENTMAIL_INBOX_ID)}/messages/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.AGENTMAIL_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to, subject, text, html,
        ...(bcc ? { bcc: [bcc] } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...(attachments.length ? { attachments: attachments.map(file => ({ filename: file.filename, content_type: file.contentType, content: file.content.toString('base64') })) } : {}),
      }),
      signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok) throw Object.assign(new Error(`AgentMail ${response.status}`), { provider: 'agentmail', responseCode: response.status })
    return
  }
  const transport = dryRun()
    ? { jsonTransport: true }
    : {
        service: 'gmail',
        auth: { user: mailSender(), pass: process.env.GMAIL_APP_PASSWORD?.replace(/\s/g, '') },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
        disableFileAccess: true,
        disableUrlAccess: true,
      }
  await nodemailer.createTransport(transport).sendMail({ from: `왕궁농협 하나로마트 근무표 <${mailSender()}>`, to, bcc, replyTo, subject, text, html, attachments })
}

/** 사용자에게 보여 줄 발송 실패 사유. 자세한 내용은 서버 로그에만 남긴다. */
export function describeMailError(error) {
  const message = error instanceof Error ? error.message : ''
  if (error?.provider === 'agentmail') {
    console.error('Email delivery failed', message)
    return [401, 403].includes(error.responseCode)
      ? 'AgentMail 인증이 거부되었습니다. AGENTMAIL_API_KEY와 AGENTMAIL_INBOX_ID를 확인해 주세요.'
      : '메일을 보내지 못했습니다. 잠시 후 다시 시도해 주세요.'
  }
  const rejected = error?.code === 'EAUTH' || error?.responseCode === 535 || /535-5\.7\.8|BadCredentials/i.test(message)
  console.error('Email delivery failed', rejected ? 'Gmail rejected the configured sender credentials' : message || 'unknown error')
  return rejected
    ? `Gmail 인증이 거부되었습니다. GMAIL_APP_PASSWORD가 ${mailSender()} 계정에서 발급한 앱 비밀번호인지 확인해 주세요.`
    : '메일을 보내지 못했습니다. 잠시 후 다시 시도해 주세요.'
}
