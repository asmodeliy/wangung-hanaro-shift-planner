import { useEffect, useRef, useState, type MouseEvent } from 'react'
import type { AppState } from '../hooks/useApp'
import { monthKey, monthLabel, shiftText } from '../lib/schedule'
import { Icon } from '../components/Icon'
import { MonthCalendar, MonthTable, WeekCards, WeekTable } from '../components/ScheduleViews'
import { ExportDialog, type ExportFormat } from '../components/ScheduleDialogs'
import { Modal } from '../components/Modal'
import { api } from '../lib/api'
import type { StoreDuty } from '../types'

const closeMenu = (event: MouseEvent<HTMLElement>) => event.currentTarget.closest('details')?.removeAttribute('open')

function RestSummary({ app }: { app: AppState }) {
  const previous = new Date(app.month.getFullYear(), app.month.getMonth() - 1, 1)
  const describe = (rest: { target: number; off: number; missing?: number } | undefined) => {
    if (rest?.missing === undefined) return '—'
    if (rest.missing) return `배정 ${rest.off}일 / 기준 ${rest.target}일 · 미편성 ${rest.missing}일`
    const diff = rest.off - rest.target
    const status = diff > 0 ? `초과 ${diff}일` : diff < 0 ? `부족 ${-diff}일` : '기준 충족'
    return `배정 ${rest.off}일 / 기준 ${rest.target}일 · ${status}`
  }
  return <details className="panel pad">
    <summary><b>직원별 휴무 현황</b></summary>
    <div className="attendance-table-wrap">
      <table className="attendance-table">
        <thead><tr><th scope="col">직원</th><th scope="col">{monthLabel(previous)}</th><th scope="col">{monthLabel(app.month)}</th></tr></thead>
        <tbody>{app.activeEmployees.map(employee => {
          const stat = app.employeeStats.get(employee.id)
          return <tr key={employee.id}><th scope="row">{employee.name}</th><td>{describe(stat?.previousRest)}</td><td>{describe(stat)}</td></tr>
        })}</tbody>
      </table>
    </div>
    <p className="muted small">근무표에 배정된 휴무 기준입니다. 앞달 휴무 차이는 각 월 기준에 이월하지 않습니다.</p>
  </details>
}

export function SchedulePage({ app }: { app: AppState }) {
  const {
    user, isAdmin, month, viewMode, changeViewMode, changeMonth, goToToday, weekIndex, setWeekIndex, weekCount, weekRangeLabel,
    generating, hasLockedShifts, lockedShiftCount, generate, lockExistingShifts, resetMonth, openScheduleHistory, confirmed, confirmSchedule, confirmReview, setConfirmReview, confirmBusy,
    referenceAvailable, setShowReference, loading, restTarget, activeEmployees, workCount, requests, settings,
    issues, visibleScheduleNotices, visibleRequestWarnings, dismissNotice, photoImport, resolvePhotoNote,
  } = app
  const [exportFormat, setExportFormat] = useState<ExportFormat | null>(null)
  const [dutyDialog, setDutyDialog] = useState(false)
  const [assigningDuty, setAssigningDuty] = useState(false)
  const menuRef = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (menuRef.current?.hasAttribute('open') && !menuRef.current.contains(event.target as Node)) {
        menuRef.current.removeAttribute('open')
      }
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && menuRef.current?.hasAttribute('open')) menuRef.current.removeAttribute('open')
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleEscape)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleEscape)
    }
  }, [])
  const assignDuties = async () => {
    setAssigningDuty(true)
    app.setError('')
    try {
      const duties = await api<Record<string, StoreDuty>>('/api/store-duties/assign', { method: 'POST', body: JSON.stringify({ month: monthKey(month) }) })
      app.setSettings(current => ({ ...current, storeDuties: { ...current.storeDuties, ...duties } }))
      const assigned = Object.values(duties).flatMap(duty => [duty.morning, duty.afternoon]).filter(id => id !== null).length
      app.toast(`매장 당번 ${assigned}칸을 배정했습니다. 미정 ${Object.keys(duties).length * 2 - assigned}칸`)
      setDutyDialog(false)
    } catch (error) {
      setDutyDialog(false)
      app.setError(error instanceof Error ? error.message : '매장 당번을 배정하지 못했습니다.')
    } finally { setAssigningDuty(false) }
  }
  const noticeCount = visibleScheduleNotices.length + visibleRequestWarnings.length
  const title = isAdmin ? '월간 근무표' : `${user?.employeeName ?? '내'} 근무 일정`
  const subtitle = isAdmin ? '희망휴무와 운영 조건을 확인하며 이번 달 일정을 완성하세요.' : '매장 근무 일정을 확인하고 희망휴무를 신청할 수 있어요.'

  return <>
    <header className="page-head">
      <div><h1>{title}</h1><p>{subtitle}</p></div>
      <div className="page-actions">
        <button className="btn btn-ghost" onClick={() => setExportFormat('xlsx')}><Icon name="download" size={16}/>엑셀 내보내기</button>
        <button className="btn btn-ghost" onClick={() => setExportFormat('pdf')}><Icon name="print" size={16}/>PDF 내보내기</button>
        {isAdmin && <>
          <button className="btn" disabled={loading || generating} onClick={() => setDutyDialog(true)}>매장 당번 자동 배정</button>
          <button className="btn" disabled={generating} onClick={() => void generate('fill')}>빈칸 채우기</button>
          <button className="btn btn-primary" disabled={generating || hasLockedShifts} title={hasLockedShifts ? '고정된 입력이 있어 빈칸 채우기만 사용할 수 있습니다.' : undefined} onClick={() => void generate()}>
            <Icon name="spark" size={16}/>{generating ? '편성 중…' : '전체 자동 편성'}
          </button>
          <button className="btn" disabled={generating} onClick={() => void generate(hasLockedShifts ? 'rebalance' : 'replace', true)}>
            {hasLockedShifts ? '추천안 바로 재편성' : '추천안 바로 적용'}
          </button>
          <details className="menu" ref={menuRef}>
            <summary className="btn btn-ghost" aria-label="더보기">더보기 <span aria-hidden="true">▾</span></summary>
            <div className="menu-list" role="menu">
              <button role="menuitem" onClick={event => { closeMenu(event); void openScheduleHistory() }}>변경 이력 · 되돌리기</button>
              {hasLockedShifts
                ? <button role="menuitem" disabled={generating} onClick={event => { closeMenu(event); void generate('rebalance') }}>고정 칸 유지하고 재편성</button>
                : <button role="menuitem" disabled={generating} onClick={event => { closeMenu(event); void lockExistingShifts() }}>입력된 칸 모두 고정</button>}
              {referenceAvailable && <button role="menuitem" onClick={event => { closeMenu(event); setShowReference(true) }}>수기 근무표 보기</button>}
              <hr/>
              <button role="menuitem" className="is-danger" disabled={generating} onClick={event => { closeMenu(event); void resetMonth() }}>{monthLabel(month)} 초기화</button>
            </div>
          </details>
        </>}
      </div>
    </header>

    <section className="panel schedule-panel">
      <div className="toolbar">
        <div className="stepper" role="group" aria-label="월 이동">
          <button aria-label="이전 달" onClick={() => changeMonth(-1)}>‹</button>
          <strong>{monthLabel(month)}</strong>
          <button aria-label="다음 달" onClick={() => changeMonth(1)}>›</button>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={goToToday}>오늘</button>
        {<div className="stepper only-narrow" role="group" aria-label="주 이동">
          <button aria-label="이전 주" disabled={weekIndex === 0} onClick={() => setWeekIndex(index => Math.max(0, index - 1))}>‹</button>
          <strong>{weekIndex + 1}주차 <small>{weekRangeLabel}</small></strong>
          <button aria-label="다음 주" disabled={weekIndex >= weekCount - 1} onClick={() => setWeekIndex(index => Math.min(weekCount - 1, index + 1))}>›</button>
        </div>}
        {viewMode === 'week' && <div className="stepper only-wide" role="group" aria-label="주 이동">
          <button aria-label="이전 주" disabled={weekIndex === 0} onClick={() => setWeekIndex(index => Math.max(0, index - 1))}>‹</button>
          <strong>{weekIndex + 1}주차 <small>{weekRangeLabel}</small></strong>
          <button aria-label="다음 주" disabled={weekIndex >= weekCount - 1} onClick={() => setWeekIndex(index => Math.min(weekCount - 1, index + 1))}>›</button>
        </div>}
        <div className="toolbar-spacer"/>
        <div className="tabs only-wide" role="tablist" aria-label="보기 방식">
          {([['table', '월 표'], ['week', '주간'], ['calendar', '달력']] as const).map(([value, label]) =>
            <button key={value} role="tab" aria-selected={viewMode === value} className={viewMode === value ? 'is-active' : ''} onClick={() => changeViewMode(value)}>{label}</button>)}
        </div>
        {isAdmin && viewMode !== 'calendar' && <button className="btn btn-ghost btn-sm only-wide" onClick={() => changeViewMode('calendar')}>오전·오후 당번 편집</button>}
      </div>

      <div className="status-row">
        <span className="pill"><Icon name="clock" size={14}/>직원별 기준 휴무 <b>{restTarget}일</b></span>
        {isAdmin && <span className={`pill ${confirmed ? 'pill-ok' : 'pill-draft'}`}>{confirmed ? '확정된 근무표' : '작성 중'}</span>}
        {isAdmin && hasLockedShifts && <span className="pill">◆ 고정 {lockedShiftCount}칸</span>}
        {isAdmin && <span className={`pill ${noticeCount ? 'pill-warn' : ''}`}>확인 항목 <b>{noticeCount}건</b></span>}
        <span className="pill-note">{isAdmin ? '칸을 누르면 근무가 바뀝니다. 종일은 하루 한 명만 배정할 수 있습니다. ‘종일근무 가능’ 직원, 또는 주말 정규직(주 1회)만 가능합니다.' : '본인 일정은 이름 옆에 “나”로 표시됩니다.'}</span>
      </div>

      {isAdmin && <dl className="stats">
        <div><dt>재직 직원</dt><dd>{activeEmployees.length}<small>명</small></dd></div>
        <div><dt>배정 근무</dt><dd>{workCount}<small>건</small></dd></div>
        <div><dt>휴무 신청</dt><dd>{requests.length}<small>건</small></dd></div>
        {settings.operations.fixShiftStaffing
          ? <div><dt>평일 · 휴일 오픈/마감</dt><dd>{settings.operations.weekdayOpenStaff}/{settings.operations.weekdayCloseStaff}<small> · </small>{settings.operations.weekendOpenStaff}/{settings.operations.weekendCloseStaff}<small>명</small></dd></div>
          : <div><dt>평일 · 휴일 목표</dt><dd>{settings.operations.staffingMode === 'employmentType' ? settings.operations.weekdayRegularTarget + settings.operations.weekdayContractTarget : settings.operations.weekdayTarget}<small> · </small>{settings.operations.staffingMode === 'employmentType' ? settings.operations.weekendRegularTarget + settings.operations.weekendContractTarget : settings.operations.weekendTarget}<small>명</small></dd></div>}
      </dl>}

      {isAdmin && !loading && app.actualShiftChanges.length > 0 && <details className="actual-changes" open key={monthKey(month)}>
        <summary><b>계획과 다른 실근무 {app.actualShiftChanges.length}건</b> <small>계획 → 실근무</small></summary>
        <ul>{app.actualShiftChanges.map(shift => <li key={`${shift.employeeId}:${shift.date}`}>
          <span>{Number(shift.date.slice(-2))}일 · {app.employees.find(employee => employee.id === shift.employeeId)?.name ?? '직원'}</span>
          <b>{shift.plannedCode ? shiftText[shift.plannedCode] : '미정'} → {shiftText[shift.code]}</b>
        </li>)}</ul>
      </details>}

      <ul className="legend" aria-label="범례">
        <li><span className="tag tag-open">오픈</span></li><li><span className="tag tag-close">마감</span></li>
        <li><span className="tag tag-full">종일</span></li><li><span className="tag tag-off">휴무</span></li>
        <li><i className="chip-dot"/>희망휴무 신청</li><li><i className="chip-flag">희망</i>승인됨</li><li>◆ 고정</li>
      </ul>

      {loading ? <div className="state"><i className="spinner"/>근무표를 불러오는 중입니다.</div> : <>
        <div className="only-wide">
          {viewMode === 'table' && <MonthTable app={app}/>}
          {viewMode === 'week' && <WeekTable app={app}/>}
          {viewMode === 'calendar' && <MonthCalendar app={app}/>}
        </div>
        <div className="only-narrow"><WeekCards app={app}/></div>
      </>}

      {isAdmin && noticeCount > 0 && <section className="notices" aria-label="확인이 필요한 항목">
        <header><b>확인이 필요한 항목</b><span>{noticeCount}건</span></header>
        <ul>{[...visibleScheduleNotices, ...visibleRequestWarnings].map((notice, index) => <li key={`${notice.date ?? ''}:${notice.text}:${index}`}>
          <span>{notice.text}</span>
          {!issues.includes(notice) && <button className="link" onClick={() => dismissNotice(notice)} aria-label={`${notice.text} 숨기기`}>숨기기</button>}
        </li>)}</ul>
      </section>}

      <footer className="panel-foot">
        <span>{isAdmin ? '근무시간은 직원 설정을 따릅니다. 확정 전에 확인 항목을 점검해 주세요.' : '근무 변경 요청은 관리자에게 전달해 주세요.'}</span>
        {isAdmin && <button className="btn btn-primary" disabled={confirmed || confirmBusy} onClick={() => void confirmSchedule()}>{confirmed ? '확정됨' : confirmBusy ? '확인 중…' : `${monthKey(month).slice(5)}월 근무표 확정`}<Icon name="arrow" size={16}/></button>}
      </footer>
    </section>
    {isAdmin && !loading && <RestSummary key={monthKey(month)} app={app}/>}
    {isAdmin && confirmReview && <Modal title="확인 항목을 검토해 주세요" description={`${confirmReview.month} 근무표에 확인 항목 ${confirmReview.problems.length}건이 있습니다.`} onClose={() => { if (!confirmBusy) setConfirmReview(null) }} footer={<><button className="btn" disabled={confirmBusy} onClick={() => setConfirmReview(null)}>돌아가서 수정</button><button className="btn btn-primary" disabled={confirmBusy} onClick={() => void confirmSchedule(confirmReview)}>{confirmBusy ? '확정 중…' : '확인 후 근무표 확정'}</button></>}>
      <p>아래 항목을 확인한 후 그대로 확정하거나 돌아가서 근무표를 수정할 수 있습니다.</p>
      <ul>{confirmReview.problems.map((item, index) => <li key={`${item.text}:${index}`}>{item.text}</li>)}</ul>
    </Modal>}

    {isAdmin && photoImport?.month === monthKey(month) && (photoImport.entries.length > 0 || photoImport.notes.length > 0) && <section className="panel pad">
      <h2>사진 근무표 반영</h2>
      <p className="muted">읽을 수 있는 근무 {photoImport.entries.length}건을 반영했습니다. 원본과 비교해 필요한 칸을 수정한 뒤 확인 완료를 눌러 주세요.</p>
      <ul className="list">{photoImport.notes.map(note => <li key={note.id} className={note.resolved ? 'is-done' : ''}>
        <span><b>{Number(note.date.slice(-2))}일</b> {note.text}</span>
        <button className="btn btn-sm" onClick={() => void resolvePhotoNote(note.id, !note.resolved)}>{note.resolved ? '되돌리기' : '확인 완료'}</button>
      </li>)}</ul>
    </section>}
    {exportFormat && <ExportDialog currentMonth={monthKey(month)} initialFormat={exportFormat} allowActual={isAdmin} onClose={() => setExportFormat(null)}/>}
    {dutyDialog && <Modal title={`${monthLabel(month)} 매장 당번 자동 배정`} onClose={() => { if (!assigningDuty) setDutyDialog(false) }}
      footer={<><button className="btn" disabled={assigningDuty} onClick={() => setDutyDialog(false)}>취소</button><button className="btn btn-primary" disabled={assigningDuty} onClick={() => void assignDuties()}>{assigningDuty ? '배정 중…' : '이 달 당번 다시 배정'}</button></>}>
      <p>당일 오픈·마감·종일 근무자 중에서 그룹 우선순위에 따라 오전·오후 당번을 배정합니다. 이 달에 이미 지정한 당번도 다시 배정됩니다.</p>
    </Modal>}
  </>
}
