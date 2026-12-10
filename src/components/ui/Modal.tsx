import { useEffect, useId, useRef, type FormEvent, type ReactNode } from 'react'
import { addToastHost } from '../../lib/ui'
import { Icon } from '../Icon'

type Props = {
  title: string
  description?: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  size?: 'sm' | 'md' | 'lg'
  onSubmit?: (event: FormEvent) => void
  /** 처리 중에는 닫기를 막는다. */
  busy?: boolean
}

/**
 * 브라우저 기본 <dialog>를 사용한다. 포커스 가두기·복원, Escape, 겹친 창의 순서를 브라우저가 처리한다.
 * 입력 양식(onSubmit)은 바깥을 잘못 눌러 내용이 사라지지 않도록 배경 클릭으로 닫지 않는다.
 */
export function Modal({ title, description, onClose, children, footer, size = 'md', onSubmit, busy = false }: Props) {
  const titleId = useId()
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    const opener = document.activeElement as HTMLElement | null
    if (!dialog.open) dialog.showModal()
    const removeHost = addToastHost(dialog)
    return () => { removeHost(); dialog.close(); opener?.focus?.() }
  }, [])
  const close = () => { if (!busy) onClose() }
  const content = <>
    <header className="modal-head">
      <div><h2 id={titleId}>{title}</h2>{description && <p>{description}</p>}</div>
      <button type="button" className="icon-btn" onClick={close} disabled={busy} aria-label="닫기"><Icon name="close"/></button>
    </header>
    <div className="modal-body">{children}</div>
    {footer && <footer className="modal-foot">{footer}</footer>}
  </>
  return <dialog ref={ref} className={`modal modal-${size}`} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); close() }}
    onMouseDown={event => { if (!onSubmit && event.target === event.currentTarget) close() }}>
    {onSubmit
      ? <form className="modal-box" onSubmit={event => { event.preventDefault(); if (!busy) onSubmit(event) }}>{content}</form>
      : <div className="modal-box">{content}</div>}
  </dialog>
}
