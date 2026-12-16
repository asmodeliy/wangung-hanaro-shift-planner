export function defaultPayPeriod(month, employmentType) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { from: '', to: '' }
  const [year, number] = month.split('-').map(Number)
  const last = new Date(Date.UTC(year, number - 1, 0)).toISOString().slice(0, 10)
  const previous = last.slice(0, 7)
  return employmentType === '계약직'
    ? { from: `${previous}-20`, to: `${month}-20` }
    : { from: `${previous}-01`, to: last }
}
