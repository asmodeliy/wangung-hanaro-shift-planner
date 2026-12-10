import { useCallback, useEffect, useState } from 'react'
import { useApp } from './hooks/useApp'
import type { Page } from './types'
import { askConfirm } from './lib/ui'
import { BrandMark, Icon } from './components/Icon'
import { AuthScreen } from './components/AuthScreen'
import { PasswordDialog } from './components/PasswordDialog'
import { Overlays } from './components/ui/Overlays'
import { Menu } from './components/ui/Menu'
import { SchedulePage } from './pages/SchedulePage'
import { RequestsPage } from './pages/RequestsPage'
import { EmployeesPage } from './pages/EmployeesPage'
import { SettingsPage } from './pages/SettingsPage'
import { AttendancePage } from './pages/AttendancePage'
import { FeedbackPage } from './pages/FeedbackPage'

const pageInfo: Record<Page, { title: string }> = {
  schedule: { title: '월간 근무표' }, requests: { title: '희망휴무' }, attendance: { title: '근태 모니터링' },
  employees: { title: '직원 관리' }, settings: { title: '운영 설정' }, feedback: { title: '의견 보내기' },
}
const adminPages: Page[] = ['schedule', 'requests', 'attendance', 'employees', 'settings', 'feedback']
const employeePages: Page[] = ['schedule', 'requests', 'feedback']
const storedPage = (): Page => { const value = sessionStorage.getItem('wangung-page'); return value && value in pageInfo ? value as Page : 'schedule' }

function Workspace({ app }: { app: ReturnType<typeof useApp> }) {
  const user = app.user!
  const pages = app.isAdmin ? adminPages : employeePages
  const [wanted, setPage] = useState<Page>(storedPage)
  const page = pages.includes(wanted) ? wanted : 'schedule'
  const [origin, setOrigin] = useState<Exclude<Page, 'feedback'>>('schedule')
  const [navOpen, setNavOpen] = useState(false)
  const [passwordOpen, setPasswordOpen] = useState(false)
  const [attendanceDirty, setAttendanceDirty] = useState(false)
  const [settingsDirty, setSettingsDirty] = useState(false)
  const onAttendanceDirty = useCallback((dirty: boolean) => setAttendanceDirty(dirty), [])
  const onSettingsDirty = useCallback((dirty: boolean) => setSettingsDirty(dirty), [])
  useEffect(() => {
    if (!navOpen) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setNavOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navOpen])
  useEffect(() => { document.title = `${pageInfo[page].title} · 왕궁농협 하나로마트` }, [page])

  const canLeave = async () => {
    const unsaved = page === 'attendance' && attendanceDirty ? '저장하지 않은 실근무 수정이 있습니다.' : page === 'settings' && settingsDirty ? '저장하지 않은 운영 설정 변경이 있습니다.' : ''
    return !unsaved || askConfirm({ title: '저장하지 않고 나갈까요?', message: unsaved, confirmLabel: '저장하지 않고 나가기', cancelLabel: '계속 편집', tone: 'danger' })
  }
  const go = async (next: Page) => {
    setNavOpen(false)
    if (next === page || !await canLeave()) return
    if (next === 'feedback' && page !== 'feedback') setOrigin(page)
    sessionStorage.setItem('wangung-page', next)
    setPage(next)
    window.scrollTo(0, 0)
    // 다른 관리자의 변경을 놓치지 않도록 화면을 옮길 때 다시 읽는다.
    void app.load()
  }

  const accountName = app.isAdmin ? '관리자' : user.employeeName ?? '직원'
  return <div className="shell">
    {navOpen && <div className="nav-backdrop" aria-hidden="true" onClick={() => setNavOpen(false)}/>}
    <header className="appbar">
      <button type="button" className="icon-btn nav-toggle" onClick={() => setNavOpen(true)} aria-label="메뉴 열기" aria-expanded={navOpen}><Icon name="menu" size={20}/></button>
      <div className="brand"><BrandMark/><strong>왕궁농협 <span>하나로마트</span></strong></div>
      <nav className={navOpen ? 'is-open' : ''} aria-label="주 메뉴">
        {pages.map(item => <button type="button" key={item} aria-current={page === item ? 'page' : undefined} onClick={() => void go(item)}>
          {pageInfo[item].title}
          {item === 'requests' && app.isAdmin && app.pendingCount > 0 && <b className="badge" title="승인 대기">{app.pendingCount}</b>}
        </button>)}
      </nav>
      <Menu label={accountName} className="btn btn-ghost account-button" items={[
        { label: '비밀번호 변경', hint: user.username, onSelect: () => setPasswordOpen(true) },
        { label: '로그아웃', onSelect: () => void canLeave().then(ok => { if (ok) { sessionStorage.removeItem('wangung-page'); void app.logout() } }) },
      ]}/>
    </header>

      <main className="content">
        {page === 'schedule' && <SchedulePage app={app}/>}
        {page === 'requests' && <RequestsPage app={app}/>}
        {page === 'employees' && <EmployeesPage app={app}/>}
        {page === 'settings' && <SettingsPage app={app} onDirtyChange={onSettingsDirty}/>}
        {page === 'attendance' && <AttendancePage onDirtyChange={onAttendanceDirty}/>}
        {page === 'feedback' && <FeedbackPage initialPage={origin} isAdmin={app.isAdmin}/>}
      </main>
    {passwordOpen && <PasswordDialog onClose={() => setPasswordOpen(false)}/>}
  </div>
}

function App() {
  const app = useApp()
  return <>
    {!app.authChecked ? <div className="boot"><BrandMark/><span>불러오는 중입니다…</span></div>
      : !app.user ? <AuthScreen setup={app.setupNeeded} setupKeyRequired={app.setupKeyRequired} message={app.authMessage} onSubmit={app.authenticate}/>
        : <Workspace key={app.user.id} app={app}/>}
    <Overlays/>
  </>
}

export default App
