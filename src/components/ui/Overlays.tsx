import { useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { answerConfirm, dismissToast, snapshot, subscribe } from '../../lib/ui'
import { Modal } from './Modal'
import { Icon } from '../Icon'

export function Overlays() {
  const { toasts, confirm, hosts } = useSyncExternalStore(subscribe, snapshot)
  // 모달 대화상자 밖의 요소는 가려지고 눌리지 않으므로, 열려 있으면 맨 위 대화상자 안에 알림을 그린다.
  const host = hosts.at(-1)
  const list = <div className="toasts" aria-live="polite">
      {toasts.map(item => <div key={item.id} className={`toast toast-${item.tone}`} role={item.tone === 'error' ? 'alert' : 'status'}>
        <span><Icon name={item.tone === 'ok' ? 'check' : item.tone === 'error' ? 'alert' : 'info'} size={14}/></span>
        <p>{item.text}</p>
        <button type="button" onClick={() => dismissToast(item.id)} aria-label="알림 닫기"><Icon name="close" size={16}/></button>
      </div>)}
    </div>
  return <>
    {host ? createPortal(list, host) : list}
    {confirm && <Modal key={confirm.title} size="sm" title={confirm.title} onClose={() => answerConfirm(false)}
      footer={<>
        <span className="spacer"/>
        <button type="button" className="btn" onClick={() => answerConfirm(false)}>{confirm.cancelLabel ?? '취소'}</button>
        <button type="button" autoFocus className={`btn ${confirm.tone === 'danger' ? 'btn-danger' : 'btn-primary'}`} onClick={() => answerConfirm(true)}>{confirm.confirmLabel ?? '확인'}</button>
      </>}>
      {confirm.message && <p className="pre-line">{confirm.message}</p>}
      {confirm.items && confirm.items.length > 0 && <ul className="bullet-list">{confirm.items.map((item, index) => <li key={index}>{item}</li>)}</ul>}
    </Modal>}
  </>
}
