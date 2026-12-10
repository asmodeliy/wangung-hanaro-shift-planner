import { useState } from 'react'
import type { AppState } from '../hooks/useApp'
import type { DayRequest } from '../types'
import { api, messageOf } from '../lib/api'
import { askConfirm, toast, toastError } from '../lib/ui'
import { dateKey, getTodayKey, monthKey, requestStatusText, weekdays } from '../lib/schedule'
import { Icon } from '../components/Icon'
import { PageHead } from '../components/PageHead'
import { MonthStepper } from '../components/MonthStepper'

export function RequestsPage({ app }: { app: AppState }) {
  const { isAdmin, month, changeMonth, calendarLead, monthSlots, holidayMap, requests, activeEmployees, pendingCount, settings, load, loading } = app
  const [employeeId, setEmployeeId] = useState<number | ''>('')
  const [picked, setPicked] = useState<{ key: string; dates: string[] }>({ key: '', dates: [] })
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState<'all' | 'pending'>('all')
  const targetId = isAdmin ? Number(activeEmployees.some(employee => employee.id === employeeId) ? employeeId : activeEmployees[0]?.id ?? 0) : null
  // 달이나 직원을 바꾸면 이전에 고른 날짜는 버린다.
  const pickKey = `${monthKey(month)}:${targetId ?? 'me'}`
  const chosen = picked.key === pickKey ? picked.dates : []
  const toggle = (date: string) => setPicked(current => {
    const dates = current.key === pickKey ? current.dates : []
    return { key: pickKey, dates: dates.includes(date) ? dates.filter(item => item !== date) : [...dates, date].sort() }
  })
  const today = getTodayKey()
  const rules = settings.operations
  const shown = filter === 'pending' ? requests.filter(item => item.status === 'pending') : requests

  const run = async (task: () => Promise<unknown>, success: string, failure: string) => {
    setBusy(true)
    try { await task(); await load(); toast(success) }
    catch (error) { toastError(messageOf(error, failure)); await load() }
    finally { setBusy(false) }
  }
  const submit = () => run(async () => {
    await api('/api/requests', { method: 'POST', body: JSON.stringify({ ...(isAdmin ? { employeeId: targetId } : {}), dates: chosen }) })
    setPicked({ key: '', dates: [] })
  }, '희망휴무 신청을 보냈습니다.', '희망휴무를 신청하지 못했습니다.')

  const setStatus = async (item: DayRequest, status: DayRequest['status']) => {
    if (item.status === 'approved' && !await askConfirm({ title: '승인을 취소할까요?', message: `${item.employeeName}님의 ${item.date} 휴무가 근무표에서도 비워집니다.`, confirmLabel: '승인 취소', tone: 'danger' })) return
    await run(() => api(`/api/requests/${item.id}`, { method: 'PATCH', body: JSON.stringify({ status }) }), status === 'approved' ? '승인했습니다. 근무표에 휴무로 고정됩니다.' : status === 'rejected' ? '반려했습니다.' : '대기 상태로 돌렸습니다.', '신청을 변경하지 못했습니다.')
  }
  const cancel = async (item: DayRequest) => {
    if (!await askConfirm({ title: '신청을 취소할까요?', message: `${item.date} 희망휴무 신청을 삭제합니다.`, confirmLabel: '신청 취소', cancelLabel: '닫기', tone: 'danger' })) return
    await run(() => api(`/api/requests/${item.id}`, { method: 'DELETE' }), '신청을 취소했습니다.', '신청을 취소하지 못했습니다.')
  }

  return <>
    <PageHead title={isAdmin ? '희망휴무 현황' : '희망휴무 신청'} description={isAdmin ? '직원들의 신청을 확인하고 근무 편성에 반영하세요.' : '원하는 날짜를 골라 관리자에게 휴무를 신청하세요.'}/>
    <div className="split">
      <section className="panel pad">
        <h2>{isAdmin ? '직원 대신 신청' : '휴무 희망일 선택'}</h2>
        {isAdmin && <label className="field">직원
          <select value={targetId ?? ''} onChange={event => setEmployeeId(Number(event.target.value))}>
            {activeEmployees.map(employee => <option key={employee.id} value={employee.id}>{employee.name}</option>)}
          </select>
        </label>}
        <MonthStepper month={month} onChange={changeMonth}/>
        <div className="datepick">
          {weekdays.map((day, index) => <span key={day} className={index === 0 ? 'is-sun' : index === 6 ? 'is-sat' : ''}>{day}</span>)}
          {Array.from({ length: calendarLead }, (_, index) => <i key={`blank-${index}`}/>)}
          {monthSlots.map(slot => {
            const date = dateKey(slot.d)
            const existing = requests.some(item => item.date === date && item.status !== 'rejected' && (!isAdmin || item.employeeId === targetId))
            const past = date < today
            const selected = chosen.includes(date)
            return <button key={date} type="button" aria-pressed={selected} title={holidayMap.get(date) ?? (past ? '지난 날짜' : '')}
              disabled={existing || past || loading} aria-label={`${slot.day}일${existing ? ', 이미 신청함' : past ? ', 지난 날짜' : ''}`}
              className={[selected && 'is-selected', existing && 'is-requested', holidayMap.has(date) && 'is-holiday'].filter(Boolean).join(' ')}
              onClick={() => toggle(date)}>{slot.day}</button>
          })}
        </div>
        <p className="legend-line"><span><i className="swatch swatch-selected"/>선택</span><span><i className="swatch swatch-requested"/>신청됨</span></p>
        <button type="button" className="btn btn-primary btn-block" disabled={!chosen.length || busy || (isAdmin && !targetId)} onClick={() => void submit()}>
          {busy ? '처리 중…' : `신청 보내기${chosen.length ? ` · ${chosen.length}일` : ''}`}
        </button>
        <p className="muted small">{isAdmin
          ? `매월 ${rules.requestDueDay}일 전후 다음 달 희망휴무를 모으고 ${rules.publishDay}일 전후 근무표를 공유하세요.`
          : `매월 ${rules.requestDueDay}일까지 다음 달 희망일을 신청해 주세요.${rules.maxWishDaysPerEmployee > 0 ? ` 한 달 최대 ${rules.maxWishDaysPerEmployee}일입니다.` : ''}`}</p>
      </section>

      <section className="panel pad">
        <div className="section-head">
          <div><h2>신청 내역 <span className="count">{requests.length}</span></h2>{isAdmin && <p className="muted small">승인하면 근무표에 휴무로 고정됩니다.</p>}</div>
          {isAdmin && <div className="tabs" role="group" aria-label="신청 필터">
            <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>전체</button>
            <button type="button" aria-pressed={filter === 'pending'} onClick={() => setFilter('pending')}>대기 {pendingCount}</button>
          </div>}
        </div>
        {loading ? <div className="state"><i className="spinner"/>불러오는 중입니다.</div>
          : shown.length === 0
            ? <div className="empty"><Icon name="calendar" size={28}/><b>{filter === 'pending' ? '대기 중인 신청이 없습니다' : '신청 내역이 없습니다'}</b><span>{isAdmin ? '직원이 신청하면 이곳에 나타납니다.' : '달력에서 날짜를 골라 신청해 주세요.'}</span></div>
            : <ul className="request-list">{shown.map(item => {
              const date = new Date(`${item.date}T12:00:00`)
              const past = item.date < today
              return <li key={item.id}>
                <span className="request-day"><b>{date.getDate()}</b><small>{weekdays[date.getDay()]}</small></span>
                <span className="request-who"><b>{item.employeeName}</b><small>{date.getMonth() + 1}월 {date.getDate()}일 휴무 희망</small></span>
                <span className={`status status-${item.status}`}>{requestStatusText[item.status]}</span>
                <span className="request-actions">
                  {isAdmin ? <>
                    {item.status !== 'approved' && <button type="button" className="btn btn-sm" disabled={busy || past} title={past ? '지난 날짜는 승인할 수 없습니다' : undefined} onClick={() => void setStatus(item, 'approved')}>승인</button>}
                    {item.status !== 'rejected' && <button type="button" className="btn btn-sm btn-danger-ghost" disabled={busy} onClick={() => void setStatus(item, 'rejected')}>{item.status === 'approved' ? '승인 취소' : '반려'}</button>}
                  </> : item.status === 'pending' && <button type="button" className="btn btn-sm btn-danger-ghost" disabled={busy} onClick={() => void cancel(item)}>취소</button>}
                </span>
              </li>
            })}</ul>}
      </section>
    </div>
  </>
}
