const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/

export function netWorkMinutes(start, end, breakMinutes, { allowOvernight = false } = {}) {
  if (typeof start !== 'string' || typeof end !== 'string' || !timePattern.test(start) || !timePattern.test(end)) return null
  if (!Number.isSafeInteger(breakMinutes) || breakMinutes < 0) return null
  const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3))
  const startMinute = minutes(start)
  let endMinute = minutes(end)
  if (allowOvernight && endMinute < startMinute) endMinute += 1440
  const net = endMinute - startMinute - breakMinutes
  return net > 0 ? net : null
}

export function formatWorkMinutes(minutes) {
  if (minutes == null) return ''
  const hours = Math.floor(minutes / 60)
  const remainder = minutes % 60
  return [hours > 0 && `${hours}시간`, (remainder > 0 || hours === 0) && `${remainder}분`].filter(Boolean).join(' ')
}
