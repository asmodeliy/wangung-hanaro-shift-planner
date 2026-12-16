const weekdayNames = ['일', '월', '화', '수', '목', '금', '토']

export const defaultPartTimeSchedule = {
  start: '09:30',
  end: '17:30',
  breakMinutes: 60,
  weekdays: [1, 2, 3, 4, 5],
  excludeHolidays: true,
}

export function formatPartTimeSchedule(schedule) {
  if (!schedule) return ''
  const days = [...schedule.weekdays].sort((a, b) => a - b)
  const dayText = days.length === 5 && days.every((day, index) => day === index + 1)
    ? '평일'
    : days.length === 7
      ? '매일'
      : days.map(day => weekdayNames[day]).join('·')
  const holidayText = schedule.excludeHolidays !== false ? '' : ' · 공휴일 포함'
  return `${dayText} ${schedule.start}–${schedule.end} (휴게 ${schedule.breakMinutes}분${holidayText})`
}

export function expandPartTimeFixedShifts({ employees, shifts, dates, holidays = [] }) {
  const partTimers = employees.filter(employee => employee.dutyType === 'partTime' && (employee.workRules?.partTimeSchedule ?? employee.partTimeSchedule))
  if (!partTimers.length || !dates.length) return shifts
  const holidaySet = new Set(holidays.map(item => typeof item === 'string' ? item : item.date))
  const cellSet = new Set(shifts.map(shift => `${shift.employeeId}:${shift.date}`))
  const expanded = [...shifts]
  for (const employee of partTimers) {
    const schedule = employee.workRules?.partTimeSchedule ?? employee.partTimeSchedule
    const weekdaySet = new Set(schedule.weekdays ?? [])
    const active = employee.active === true || employee.active === 1
    for (const date of dates) {
      if (!active && !(employee.resignedDate && date <= employee.resignedDate)) continue
      if (employee.resignedDate && date > employee.resignedDate) continue
      const key = `${employee.id}:${date}`
      if (cellSet.has(key)) continue
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay()
      if (!weekdaySet.has(weekday)) continue
      if (schedule.excludeHolidays !== false && holidaySet.has(date)) continue
      cellSet.add(key)
      expanded.push({
        employeeId: employee.id,
        employeeName: employee.name,
        employmentType: employee.employmentType,
        produceQualified: employee.produceQualified,
        produceBackup: employee.produceBackup,
        date,
        code: 'partTime',
        start: schedule.start,
        end: schedule.end,
        breakMinutes: schedule.breakMinutes,
        locked: false,
        fixed: true,
      })
    }
  }
  return expanded
}
