import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Icon } from '../Icon'

export type MenuItem = { label: string; hint?: string; onSelect: () => void; disabled?: boolean; danger?: boolean } | 'divider' | false

/** 버튼을 누르면 열리는 동작 목록. 바깥 클릭·Escape로 닫힌다. */
export function Menu({ label, className = 'btn', items, disabled }: { label: ReactNode; className?: string; items: MenuItem[]; disabled?: boolean }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false) }
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); ref.current?.querySelector('button')?.focus() } }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('pointerdown', onPointer); document.removeEventListener('keydown', onKey) }
  }, [open])
  return <div className="menu" ref={ref}>
    <button type="button" className={className} disabled={disabled} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      {label}<span className="menu-caret"><Icon name="down" size={14}/></span>
    </button>
    {open && <div className="menu-list" role="menu">
      {items.map((item, index) => item === false ? null : item === 'divider' ? <hr key={index}/> :
        <button type="button" key={item.label} role="menuitem" className={item.danger ? 'is-danger' : ''} disabled={item.disabled} onClick={() => { setOpen(false); item.onSelect() }}>
          <b>{item.label}</b>{item.hint && <small>{item.hint}</small>}
        </button>)}
    </div>}
  </div>
}
