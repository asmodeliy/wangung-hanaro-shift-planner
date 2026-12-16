import db from '../postgres.js'

export async function currentDataRevision() {
  return Number((await db.prepare("SELECT meta_value FROM app_meta WHERE meta_key = 'data_revision'").get())?.meta_value ?? 0)
}

/** 데이터를 바꾼 요청이 성공하면 응답 전에 revision을 올린다. */
export function trackRevision(req, res, next) {
  const pathname = req.originalUrl.split('?')[0]
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
    && !pathname.startsWith('/api/auth/')
    && !pathname.startsWith('/api/users')
    && pathname !== '/api/shifts/options'
    && !['compare', 'payroll-overtime', 'overtime-sheet', 'overtime-hwpx'].some(action => pathname === `/api/attendance/${action}`)
    && !pathname.startsWith('/api/feedback')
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
}
