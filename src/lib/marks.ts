import { createContext } from 'react'

/** 근무표에서 "이상한 곳"으로 찍은 칸. employeeId가 null이면 그 날짜 전체. */
export type Mark = { employeeId: number | null; date: string }
export const markKey = (employeeId: number | null, date: string) => `${employeeId ?? '*'}:${date}`

export const MarkContext = createContext<{
  marking: boolean
  picked: Map<string, Mark>
  toggle: (employeeId: number | null, date: string) => void
  /** 아직 처리되지 않은 접수 건의 칸 → 제목 */
  reported: Map<string, string[]>
}>({ marking: false, picked: new Map(), toggle: () => {}, reported: new Map() })
