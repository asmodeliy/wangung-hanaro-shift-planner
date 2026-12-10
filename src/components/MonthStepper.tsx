import { monthLabel } from '../lib/schedule'
import { Icon } from './Icon'

export function MonthStepper({ month, onChange }: { month: Date; onChange: (delta: number) => void }) {
  return <div className="stepper" role="group" aria-label="월 이동">
    <button type="button" aria-label="이전 달" onClick={() => onChange(-1)}><Icon name="left" size={16}/></button>
    <strong aria-live="polite">{monthLabel(month)}</strong>
    <button type="button" aria-label="다음 달" onClick={() => onChange(1)}><Icon name="right" size={16}/></button>
  </div>
}
