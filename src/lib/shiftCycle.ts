import type { Employee, Shift, ShiftCode } from '../types'

type Step = { code: ShiftCode | ''; occupiedBy?: string }

/** 종일 자격이 있는 직원에게만 같은 날짜의 기존 배정자를 안내한다. */
export function nextShift(employee: Employee, date: string, current: ShiftCode | undefined,
  shifts: Shift[], employees: Employee[], weekendRegularFullShift: boolean): Step {
  if (!current) return { code: 'open' }
  if (current === 'open') return { code: 'close' }
  if (current === 'off') return { code: '' }
  if (current !== 'close') return { code: 'off' }

  const personal = employee.workRules?.fullShift && employee.workRules.allowedShifts.includes('open')
    && employee.workRules.allowedShifts.includes('close')
  if (!personal) {
    const weekStart = (value: string) => {
      const day = new Date(`${value}T00:00:00Z`)
      day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7)
      return day.toISOString().slice(0, 10)
    }
    const weekend = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay())
    const eligible = employee.employmentType === '정규직' && weekendRegularFullShift && weekend
      && !shifts.some(item => item.code === 'full' && item.employeeId === employee.id && item.date !== date && weekStart(item.date) === weekStart(date))
    if (!eligible) return { code: 'off' }
  }
  const existing = shifts.find(item => item.date === date && item.code === 'full' && item.employeeId !== employee.id
    && employees.some(person => person.id === item.employeeId && person.active))
  return existing ? { code: 'off', occupiedBy: existing.employeeName } : { code: 'full' }
}
