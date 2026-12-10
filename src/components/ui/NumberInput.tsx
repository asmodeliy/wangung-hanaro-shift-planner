import { useState } from 'react'

/** 입력 중에는 칸을 비울 수 있고, 벗어나면 허용 범위의 숫자로 정리한다. */
export function NumberInput({ value, onChange, min = 0, max = 100, step, unit, label }: { value: number; onChange: (next: number) => void; min?: number; max?: number; step?: number; unit?: string; label?: string }) {
  const [text, setText] = useState<string | null>(null)
  return <span className="unit">
    <input type="number" inputMode="numeric" aria-label={label} min={min} max={max} step={step} value={text ?? value}
      onChange={event => {
        setText(event.target.value)
        const next = Number(event.target.value)
        if (event.target.value !== '' && Number.isInteger(next) && next >= min && next <= max) onChange(next)
      }}
      onBlur={() => {
        if (text === null) return
        if (text !== '') onChange(Math.min(max, Math.max(min, Math.round(Number(text)) || 0)))
        setText(null)
      }}/>
    {unit}
  </span>
}
