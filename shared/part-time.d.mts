export type PartTimeSchedule = {
  start: string
  end: string
  breakMinutes: number
  weekdays: number[]
  excludeHolidays: boolean
}

export const defaultPartTimeSchedule: PartTimeSchedule
export function formatPartTimeSchedule(schedule: PartTimeSchedule | null | undefined): string
export function expandPartTimeFixedShifts<T extends { employeeId: number; date: string; code: string }>(input: {
  employees: Array<{
    id: number
    name?: string
    employmentType?: string
    dutyType?: string
    produceQualified?: boolean
    produceBackup?: boolean
    active?: number | boolean
    resignedDate?: string | null
    partTimeSchedule?: PartTimeSchedule | null
    workRules?: { partTimeSchedule?: PartTimeSchedule | null }
  }>
  shifts: T[]
  dates: string[]
  holidays?: Array<string | { date: string }>
}): Array<T & { fixed?: boolean }>
