// 화면 어디서든 부를 수 있는 알림(toast)과 확인창. <Overlays/>가 그려 준다.
export type Toast = { id: number; text: string; tone: 'ok' | 'error' | 'info' }
export type ConfirmRequest = {
  title: string
  message?: string
  items?: string[]
  confirmLabel?: string
  cancelLabel?: string
  tone?: 'primary' | 'danger'
}
type State = { toasts: Toast[]; confirm: (ConfirmRequest & { resolve: (ok: boolean) => void }) | null; hosts: HTMLElement[] }

let state: State = { toasts: [], confirm: null, hosts: [] }
let nextId = 1
const listeners = new Set<() => void>()
const update = (next: Partial<State>) => { state = { ...state, ...next }; listeners.forEach(listener => listener()) }

export const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export const snapshot = () => state

/** 열린 대화상자를 등록한다. 알림은 가장 나중에 열린 곳에 그려진다. */
export function addToastHost(element: HTMLElement) {
  update({ hosts: [...state.hosts, element] })
  return () => update({ hosts: state.hosts.filter(item => item !== element) })
}

export const dismissToast = (id: number) => update({ toasts: state.toasts.filter(item => item.id !== id) })

export function toast(text: string, tone: Toast['tone'] = 'ok') {
  const id = nextId++
  // 같은 문구가 쌓이지 않게 하고, 한 번에 3개까지만 보여 준다.
  update({ toasts: [...state.toasts.filter(item => item.text !== text), { id, text, tone }].slice(-3) })
  // 오류와 긴 안내는 사용자가 닫을 때까지 남긴다.
  if (tone === 'ok') window.setTimeout(() => dismissToast(id), 3200)
}
export const toastError = (text: string) => toast(text, 'error')
export const clearToasts = () => update({ toasts: [] })

export function askConfirm(request: ConfirmRequest): Promise<boolean> {
  state.confirm?.resolve(false)
  return new Promise(resolve => update({ confirm: { ...request, resolve } }))
}
export function answerConfirm(ok: boolean) {
  const current = state.confirm
  update({ confirm: null })
  current?.resolve(ok)
}
