import { PartTimeShiftDialog } from '../components/PartTimeShiftDialog'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { MarkContext, markKey, type Mark } from '../lib/marks'
import { MarkDock } from '../components/MarkDock'
import type { AppState } from '../hooks/useApp'
import { monthKey, monthLabel, shiftText } from '../lib/schedule'
import { api, messageOf } from '../lib/api'
import { toast, toastError } from '../lib/ui'
import { Icon } from '../components/Icon'
import { Menu } from '../components/ui/Menu'
import { Modal } from '../components/ui/Modal'
import { DayCards, MonthCalendar, MonthTable, StoreDutyMonth, WeekTable } from '../components/ScheduleViews'
import { ExportDialog, HistoryDialog, OptionsDialog, ReferenceDialog } from '../components/ScheduleDialogs'

function RestSummary({ app }: { app: AppState }) {
  const previous = new Date(app.month.getFullYear(), app.month.getMonth() - 1, 1)
  const describe = (rest: { target: number; off: number; missing?: number } | undefined) => {
    if (rest?.missing === undefined) return '—'
    if (rest.missing) return `${rest.off}일 / 기준 ${rest.target}일 · 미편성 ${rest.missing}일`
    const diff = rest.off - rest.target
    return `${rest.off}일 / 기준 ${rest.target}일 · ${diff > 0 ? `초과 ${diff}일` : diff < 0 ? `부족 ${-diff}일` : '충족'}`
  }
  return <details className="panel disclosure">
    <summary><b>직원별 휴무 현황</b><span>지난달과 이번 달 비교</span></summary>
    <div className="table-wrap">
      <table className="data-table">
        <thead><tr><th scope="col">직원</th><th scope="col">{monthLabel(previous)}</th><th scope="col">{monthLabel(app.month)}</th></tr></thead>
        <tbody>{app.activeEmployees.filter(employee => employee.dutyType !== 'partTime').map(employee => {
          const stat = app.employeeStats.get(employee.id)
          return <tr key={employee.id}><th scope="row">{employee.name}</th><td>{describe(stat?.previousRest)}</td><td>{describe(stat)}</td></tr>
        })}</tbody>
      </table>
    </div>
    <p className="muted small">근무표에 배정된 휴무 기준이며, 지난달의 차이는 이월하지 않습니다.</p>
  </details>
}

function WeekStepper({ app, className = '' }: { app: AppState; className?: string }) {
  const index = Math.min(app.weekIndex, app.weekCount - 1)
  return <div className={`stepper ${className}`} role="group" aria-label="주 이동">
    <button type="button" aria-label="이전 주" disabled={index <= 0} onClick={() => app.setWeekIndex(index - 1)}><Icon name="left" size={16}/></button>
    <strong>{index + 1}주차 <small>{app.weekRangeLabel}</small></strong>
    <button type="button" aria-label="다음 주" disabled={index >= app.weekCount - 1} onClick={() => app.setWeekIndex(index + 1)}><Icon name="right" size={16}/></button>
  </div>
}

function PhotoImportPanel({ app }: { app: AppState }) {
  const { photoImport, month, load } = app
  if (photoImport?.month !== monthKey(month) || (!photoImport.entries.length && !photoImport.notes.length)) return null
  const resolve = async (id: number, resolved: boolean) => {
    try { await api(`/api/reference-schedule/import/${id}`, { method: 'PATCH', body: JSON.stringify({ resolved }) }); await load(); toast('확인 상태를 저장했습니다.') }
    catch (error) { toastError(messageOf(error, '확인 상태를 저장하지 못했습니다.')) }
  }
  return <details className="panel disclosure">
    <summary><b>사진 근무표 반영</b><span>반영 {photoImport.entries.length}건 · 확인할 메모 {photoImport.notes.filter(note => !note.resolved).length}건</span></summary>
    <ul className="list">{photoImport.notes.map(note => <li key={note.id} className={note.resolved ? 'is-done' : ''}>
      <span><b>{Number(note.date.slice(-2))}일</b><small>{note.text}</small></span>
      <button type="button" className="btn btn-sm" onClick={() => void resolve(note.id, !note.resolved)}>{note.resolved ? '되돌리기' : '확인 완료'}</button>
    </li>)}</ul>
  </details>
}

export function SchedulePage({ app }: { app: AppState }) {
  const {
    user, isAdmin, month, viewMode, changeViewMode, changeMonth, goToToday, loading, saving, generating, confirmed, confirmBusy, confirmReview, setConfirmReview,
    hasLockedShifts, lockedShiftCount, restTarget, activeEmployees, workCount, scheduledWorkCount, requests, pendingCount, notices, actualShiftChanges,
  } = app
  const [dialog, setDialog] = useState<'export' | 'history' | 'reference' | null>(null)
  const busy = loading || generating
  const blank = !loading && scheduledWorkCount === 0 && !hasLockedShifts
  const [marking, setMarking] = useState(false)
  const [picked, setPicked] = useState<Map<string, Mark>>(new Map())
  const [reports, setReports] = useState<{ status: string; title: string; marks: Mark[] }[]>([])
  const loadReports = useCallback(() => { void api<{ status: string; title: string; marks: Mark[] }[]>('/api/feedback').then(setReports).catch(() => {}) }, [])
  useEffect(loadReports, [loadReports])
  const reported = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const report of reports) if (report.status === 'open') for (const mark of report.marks) {
      const key = markKey(mark.employeeId, mark.date)
      map.set(key, [...map.get(key) ?? [], report.title])
    }
    return map
  }, [reports])
  const toggle = useCallback((employeeId: number | null, date: string) => setPicked(current => {
    const next = new Map(current)
    const key = markKey(employeeId, date)
    if (!next.delete(key)) next.set(key, { employeeId, date })
    return next
  }), [])
  const stopMarking = useCallback(() => { setMarking(false); setPicked(new Map()) }, [])
  const startMarking = () => { if (viewMode === 'calendar') changeViewMode('table'); setMarking(true) }

  return <MarkContext.Provider value={{ marking, picked, toggle, reported }}>
    <header className="schedule-head">
      <div className="schedule-title">
        <button type="button" className="icon-btn" aria-label="이전 달" onClick={() => changeMonth(-1)}><Icon name="left"/></button>
        <h1 aria-live="polite">{monthLabel(month)}</h1>
        <button type="button" className="icon-btn" aria-label="다음 달" onClick={() => changeMonth(1)}><Icon name="right"/></button>
        <button type="button" className="btn btn-sm" onClick={goToToday}>오늘</button>
        {!isAdmin && <span className="muted">{user?.employeeName ?? '내'} 근무 일정</span>}
      </div>
      <div className="page-actions">
        <button type="button" className={`btn btn-flag ${marking ? 'is-on' : ''}`} aria-pressed={marking} onClick={() => marking ? stopMarking() : startMarking()}><Icon name="flag" size={15}/>{marking ? '표시 끝내기' : '이상한 곳 알리기'}</button>
        <button type="button" className="btn" onClick={() => setDialog('export')}>내보내기</button>
        {isAdmin && <>
          <Menu label="더보기" items={[
            { label: '변경 이력 · 되돌리기', onSelect: () => setDialog('history') },
            { label: '입력된 칸 모두 고정', hint: '자동 편성이 바꾸지 않습니다', disabled: busy, onSelect: () => void app.lockExistingShifts() },
            { label: '매장 당번 자동 배정', disabled: busy, onSelect: () => void app.assignStoreDuties() },
            app.referenceAvailable && { label: '수기 근무표 보기', onSelect: () => setDialog('reference') },
            'divider',
            { label: `${monthLabel(month)} 초기화`, danger: true, disabled: busy, onSelect: () => void app.resetMonth() },
          ]}/>
          <Menu label={generating ? '편성 중' : '자동 편성'} disabled={busy} items={[
            hasLockedShifts
              ? { label: '대안 비교 후 재편성', hint: '고정 칸은 유지', onSelect: () => void app.generate('rebalance') }
              : { label: '대안 비교 후 편성', hint: '여러 안을 보고 고릅니다', onSelect: () => void app.generate('replace') },
            { label: '추천안 바로 적용', hint: hasLockedShifts ? '고정 칸은 유지' : '가장 나은 안을 바로 반영', onSelect: () => void app.generate(hasLockedShifts ? 'rebalance' : 'replace', true) },
            { label: '빈칸만 채우기', hint: '입력한 근무는 그대로', onSelect: () => void app.generate('fill') },
          ]}/>
          <button type="button" className="btn btn-primary" disabled={busy || confirmed || confirmBusy} onClick={() => void app.confirmSchedule()}>
            {confirmed ? <><Icon name="check" size={15}/>확정됨</> : confirmBusy ? '확인 중' : '근무표 확정'}
          </button>
        </>}
      </div>
    </header>

    <dl className="statusline">
      {isAdmin && <div><dt>상태</dt><dd className={confirmed ? 'is-ok' : 'is-draft'}>{confirmed ? '확정' : '작성 중'}</dd></div>}
      {isAdmin && <div><dt>재직</dt><dd>{activeEmployees.length}명</dd></div>}
      {isAdmin && <div><dt>기준 휴무</dt><dd>{restTarget}일</dd></div>}
      {isAdmin && <div><dt>배정 근무</dt><dd>{loading ? '–' : workCount}건</dd></div>}
      <div><dt>희망휴무</dt><dd>{loading ? '–' : requests.length}건{isAdmin && pendingCount > 0 && <span className="is-draft"> (대기 {pendingCount})</span>}</dd></div>
      {isAdmin && hasLockedShifts && <div><dt>고정</dt><dd>{lockedShiftCount}칸</dd></div>}
      {isAdmin && <div><dt>확인 항목</dt><dd className={blank ? '' : notices.length ? 'is-bad' : 'is-ok'}>{loading || blank ? '–' : notices.length ? <a href="#schedule-notices">{notices.length}건</a> : '없음'}</dd></div>}
    </dl>

    {generating && <div className="progress-banner" role="status"><i className="spinner"/><div><b>근무표를 계산하고 있습니다</b><span>조건에 따라 최대 1분 정도 걸립니다. 화면을 닫지 말아 주세요.</span></div></div>}

    {isAdmin && blank && !generating && activeEmployees.length > 0 && <p className="alert" role="status">{monthLabel(month)}은 아직 편성 전입니다. ‘자동 편성’으로 만들거나 칸을 눌러 직접 입력하세요.</p>}

    <section className={`panel schedule-panel ${blank ? 'is-unplanned' : ''}`}>
      <div className="toolbar">
        <div className="tabs only-wide" role="group" aria-label="보기 방식">
          {([['table', '월'], ['week', '주'], ['calendar', '달력']] as const).map(([value, label]) =>
            <button type="button" key={value} aria-pressed={viewMode === value} disabled={marking && value === 'calendar'} onClick={() => changeViewMode(value)}>{label}</button>)}
        </div>
        <WeekStepper app={app} className="only-narrow"/>
        {viewMode === 'week' && <WeekStepper app={app} className="only-wide"/>}
        <span className="save-state" role="status">{saving ? '저장 중' : ''}</span>
        <span className="spacer"/>
        <ul className="legend" aria-label="범례">
          <li><span className="swatch-shift chip-open">오</span>오픈</li><li><span className="swatch-shift chip-close">마</span>마감</li>
          <li><span className="swatch-shift chip-full">종</span>종일</li>{activeEmployees.some(employee => employee.dutyType === 'partTime') && <li><span className="swatch-shift chip-partTime">파</span>파트타임</li>}<li><span className="swatch-shift chip-off">휴</span>휴무</li>
          <li><i className="relief-key"/>컴포즈 교대</li><li><i className="chip-dot"/>희망휴무</li>{isAdmin && <li><Icon name="pin" size={12}/>고정</li>}
        </ul>
      </div>

      {isAdmin && !loading && actualShiftChanges.length > 0 && <details className="actual-changes" key={monthKey(month)}>
        <summary><b>계획과 다른 실근무 {actualShiftChanges.length}건</b></summary>
        <ul>{actualShiftChanges.map(shift => <li key={`${shift.employeeId}:${shift.date}`}>
          <span>{Number(shift.date.slice(-2))}일 · {app.employees.find(employee => employee.id === shift.employeeId)?.name ?? '직원'}</span>
          <b>{shift.plannedCode ? shiftText[shift.plannedCode] : '미정'} → {shiftText[shift.code]}</b>
        </li>)}</ul>
      </details>}

      {loading ? <div className="state"><i className="spinner"/>근무표를 불러오는 중입니다.</div>
        : activeEmployees.length === 0 ? <div className="empty"><b>등록된 직원이 없습니다</b><span>직원 관리에서 직원을 추가하면 근무표를 만들 수 있습니다.</span></div>
          : <>
            <div className="only-wide">
              {viewMode === 'table' && <><MonthTable app={app}/><StoreDutyMonth app={app}/></>}
              {viewMode === 'week' && <WeekTable app={app}/>}
              {viewMode === 'calendar' && <MonthCalendar app={app}/>}
            </div>
            <div className="only-narrow"><DayCards app={app}/></div>
          </>}
    </section>

    {isAdmin && !loading && !blank && notices.length > 0 && <section className="notices" id="schedule-notices" aria-label="확인이 필요한 항목">
      <header><b>확인이 필요한 항목</b><span>{notices.length}건</span></header>
      <ul>{notices.map((notice, index) => <li key={`${notice.date ?? ''}:${notice.text}:${index}`}>
        <span>{notice.text}</span>
        {notice.dismissible && <button type="button" className="link" onClick={() => app.dismissNotice(notice)} aria-label={`${notice.text} 숨기기`}>숨기기</button>}
      </li>)}</ul>
    </section>}

    {isAdmin && !loading && <RestSummary key={monthKey(month)} app={app}/>}
    {isAdmin && <PhotoImportPanel app={app}/>}

    {isAdmin && confirmReview && <Modal title="확인 항목을 검토해 주세요" description={`${confirmReview.month} 근무표에 확인 항목 ${confirmReview.problems.length}건이 있습니다.`} busy={confirmBusy} onClose={() => setConfirmReview(null)}
      footer={<><span className="spacer"/><button type="button" className="btn" disabled={confirmBusy} onClick={() => setConfirmReview(null)}>돌아가서 수정</button><button type="button" className="btn btn-primary" disabled={confirmBusy} onClick={() => void app.confirmSchedule(confirmReview)}>{confirmBusy ? '확정 중…' : '확인 후 확정'}</button></>}>
      <ul className="bullet-list">{confirmReview.problems.map((item, index) => <li key={`${item.text}:${index}`}>{item.text}</li>)}</ul>
    </Modal>}
    {isAdmin && <OptionsDialog app={app} key={app.scheduleOptions ? `${app.scheduleOptions.month}:${app.scheduleOptions.mode}` : 'none'}/>}
    {isAdmin && app.partTimeEdit?.date.startsWith(monthKey(month) + '-') && <PartTimeShiftDialog app={app} cell={app.partTimeEdit} key={`${app.partTimeEdit.employeeId}:${app.partTimeEdit.date}`}/>}
    {dialog === 'export' && <ExportDialog currentMonth={monthKey(month)} allowActual={isAdmin} onClose={() => setDialog(null)}/>}
    {dialog === 'history' && <HistoryDialog app={app} onClose={() => setDialog(null)}/>}
    {dialog === 'reference' && <ReferenceDialog onClose={() => setDialog(null)}/>}
    {marking && <><div className="mark-spacer"/><MarkDock app={app} marks={[...picked.values()]} onRemove={mark => toggle(mark.employeeId, mark.date)} onClose={stopMarking} onSent={() => { stopMarking(); loadReports() }}/></>}
  </MarkContext.Provider>
}
