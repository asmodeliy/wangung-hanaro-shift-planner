export function nextMonth(month) {
  const [year, number] = month.split('-').map(Number)
  const date = new Date(Date.UTC(year, number, 1))
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}
