import { useState, type ReactNode } from 'react'

export function Icon({ name, size = 18 }: { name: 'calendar' | 'users' | 'heart' | 'settings' | 'logout' | 'arrow' | 'plus' | 'clock' | 'check' | 'print' | 'spark' | 'menu' | 'key' | 'download' | 'message' | 'left' | 'right' | 'down' | 'close' | 'flag' | 'pin' | 'alert' | 'info'; size?: number }) {
  const paths: Record<typeof name, ReactNode> = {
    left: <path d="m15 5-7 7 7 7"/>, right: <path d="m9 5 7 7-7 7"/>, down: <path d="m6 9 6 6 6-6"/>, close: <path d="M6 6l12 12M18 6 6 18"/>,
    flag: <path d="M5 21V4h11l-1.5 4L16 12H5"/>, pin: <path d="M9 4h6l-1 6 3 3v2H7v-2l3-3-1-6ZM12 15v6"/>,
    alert: <path d="M12 7v6M12 17h.01"/>, info: <path d="M12 11v6M12 7h.01"/>,
    calendar: <><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/></>,
    users: <><path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="10" cy="7" r="4"/><path d="M20 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></>,
    heart: <><path d="M20.8 8.6c0 5.2-8.8 10.2-8.8 10.2S3.2 13.8 3.2 8.6a4.6 4.6 0 0 1 8.8-1.9 4.6 4.6 0 0 1 8.8 1.9Z"/></>,
    settings: <><circle cx="12" cy="12" r="3"/><path d="m19.4 15 .1.1 1.4 1.1-1.4 2.4-1.7-.6a8 8 0 0 1-1.6.9l-.3 1.8h-2.8l-.3-1.8a8 8 0 0 1-1.6-.9l-1.7.6-1.4-2.4 1.4-1.1a7 7 0 0 1 0-1.9l-1.4-1.1 1.4-2.4 1.7.6a8 8 0 0 1 1.6-.9l.3-1.8h2.8l.3 1.8a8 8 0 0 1 1.6.9l1.7-.6 1.4 2.4-1.4 1.1a7 7 0 0 1-.1 1.8Z" transform="translate(-2 -2)"/></>,
    logout: <><path d="M10 17l5-5-5-5M15 12H3"/><path d="M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6"/></>,
    download: <><path d="M12 4v11M7 11l5 5 5-5"/><path d="M4 20h16"/></>,
    arrow: <><path d="M5 12h14M13 6l6 6-6 6"/></>, plus: <path d="M12 5v14M5 12h14"/>,
    clock: <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>, message: <><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 2 1.3-4.2A7.5 7.5 0 1 1 20 11.5Z"/><path d="M8 11h.01M12 11h.01M16 11h.01"/></>,
    check: <path d="m5 12 4 4L19 6"/>, print: <><path d="M7 8V3h10v5M7 17H5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><path d="M7 14h10v7H7z"/></>, spark: <><path d="m12 3 1.8 6.2L20 11l-6.2 1.8L12 19l-1.8-6.2L4 11l6.2-1.8L12 3Z"/><path d="m19 16 .7 2.3L22 19l-2.3.7L19 22l-.7-2.3L16 19l2.3-.7L19 16Z"/></>, menu: <><path d="M4 6h16M4 12h16M4 18h16"/></>, key: <><circle cx="8" cy="15" r="4"/><path d="m10.8 12.2 8.7-8.7 2 2-2 2 1.5 1.5-2 2-1.5-1.5-3.9 3.9"/></>,
  }
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>
}

export function BrandMark() {
  const [unavailable, setUnavailable] = useState(false)
  return <div className="brand-mark" aria-label="농협">{!unavailable ? <img src="/nonghyup-symbol.svg" alt="농협 심벌" onError={() => setUnavailable(true)}/> : <span>NH</span>}</div>
}
