import { useContext } from 'react'
import { formatWorkMinutes, netWorkMinutes } from '../../shared/work-time.mjs'
import type { AppState } from '../hooks/useApp'
import { MarkContext, markKey } from '../lib/marks'
import { Icon } from './Icon'
import type { Employee } from '../types'
import { employmentLabel, getTodayKey, shiftText, weekdays } from '../lib/schedule'
import { PinButton, ShiftCell, cellState } from './ShiftCell'

const dayTone = (weekday: number, holiday: boolean) => weekday === 0 || holiday ? 'is-sun' : weekday === 6 ? 'is-sat' : ''
const isOwn = (app: AppState, employee: Employee) => app.user?.role === 'employee' && employee.id === app.user.employeeId

function StaffName({ employee, own }: { employee: Employee; own: boolean }) {
  const partTimeSchedule = employee.workRules?.partTimeSchedule ?? employee.partTimeSchedule
  return <span className={`staff ${employee.employmentType === '계약직' ? 'is-contract' : ''}`} title={employee.employmentType ? `${employee.name} · ${employmentLabel(employee)}` : employee.name}>
    <span className="staff-name"><b>{employee.name}</b>{own && <em>나</em>}</span>
    <span className="staff-meta">
      {employee.dutyType === 'partTime'
        ? <small>{partTimeSchedule ? `파트타이머 · ${partTimeSchedule.start}–${partTimeSchedule.end}` : '파트타이머'}</small>
        : employee.employmentType && <small>{employmentLabel(employee)}</small>}
      {employee.produceQualified && <i>농산</i>}
      {employee.produceBackup && <i>대직</i>}
    </span>
  </span>
}

function totalsFor(app: AppState, employee: Employee) {
  const row = { rest: 0, open: 0, close: 0, minutes: 0 }
  for (const shift of app.shifts) {
    if (shift.employeeId !== employee.id) continue
    if (shift.code === 'partTime') row.minutes += netWorkMinutes(shift.start, shift.end, shift.breakMinutes) ?? 0
    if (shift.code === 'off') row.rest++
    if (shift.code === 'open' || shift.code === 'full') row.open++
    if (shift.code === 'close' || shift.code === 'full') row.close++
  }
  return row
}

function TotalsCell({ app, employee }: { app: AppState; employee: Employee }) {
  const stat = app.employeeStats.get(employee.id)
  const row = totalsFor(app, employee)
  if (employee.dutyType === 'partTime') return <td className="grid-total totals" title="점심·휴게시간을 뺀 월 실근로 합계"><b>{formatWorkMinutes(row.minutes)}</b></td>
  const mismatch = app.isAdmin && row.rest !== app.restTarget
  const detail = `휴무 ${row.rest}일${app.isAdmin ? ` (기준 ${app.restTarget}일)` : ''} · 오픈 ${row.open} · 마감 ${row.close}${app.isAdmin ? ` · 주말 근무 ${stat?.weekendWork ?? 0}회 · 최장 ${stat?.longestConsecutive ?? 0}일 연속` : ''}`
  return <td className={`grid-total totals ${mismatch ? 'is-mismatch' : ''}`} title={detail}>
    <b>휴 {row.rest}{app.isAdmin && <small>/{app.restTarget}</small>}</b><span>오 {row.open} · 마 {row.close}</span>
  </td>
}

/** 오전·오후 매장 당번과 컴포즈 교대자. 당일 해당 시간대에 일하는 직원만 고를 수 있다. */
function DutyRows({ app, date, day }: { app: AppState; date: string; day: number }) {
  // 당번 데이터는 관리자에게만 내려온다. 직원에게 '미정'으로 잘못 보이지 않게 숨긴다.
  if (!app.isAdmin) return null
  const duty = app.settings.storeDuties[date] ?? { morning: null, afternoon: null }
  return <div className="duty" aria-label={`${day}일 매장 당번`}>
    {(['morning', 'afternoon', 'composeRelief'] as const).map(period => {
      const relief = period === 'composeRelief'
      const label = relief ? '컴포즈' : period === 'morning' ? '오전' : '오후'
      const selected = app.activeEmployees.find(employee => employee.id === duty[period])
      const options = app.activeEmployees.filter(employee => {
        const code = app.shiftMap.get(`${employee.id}:${date}`)?.code
        if (relief) return Boolean(code && code !== 'off')
        return !app.settings.storeDutyGroups.butcher.includes(employee.id) && (code === 'full' || code === (period === 'morning' ? 'open' : 'close'))
      })
      return <label className={relief ? 'duty-row compose-relief' : 'duty-row'} key={period}>
        <span>{label}</span>
        {app.isAdmin ? <select aria-label={`${day}일 ${label} ${relief ? '교대자' : '매장 당번'}`} value={duty[period] ?? ''} onChange={event => void app.saveStoreDuty(date, period, event.target.value ? Number(event.target.value) : null)}>
          <option value="">미정</option>
          {duty[period] && !selected && <option disabled value={duty[period]}>재배정 필요</option>}
          {selected && !options.includes(selected) && <option value={selected.id} disabled>{selected.name} (재배정 필요)</option>}
          {options.map(employee => <option value={employee.id} key={employee.id}>{employee.name}</option>)}
        </select> : <strong>{selected?.name ?? '미정'}</strong>}
      </label>
    })}
  </div>
}

/** 월 표 아래에 두는 날짜별 매장 당번. */
export function StoreDutyMonth({ app }: { app: AppState }) {
  // 당번 데이터는 관리자에게만 내려온다. 직원에게 '미정'으로 잘못 보이지 않게 숨긴다.
  if (!app.isAdmin) return null
  const assigned = app.monthSlots.reduce((total, slot) => {
    const duty = app.settings.storeDuties[slot.date]
    return total + Number(Boolean(duty?.morning)) + Number(Boolean(duty?.afternoon))
  }, 0)
  const reliefCount = app.monthSlots.filter(({ date }) => {
    const id = app.settings.storeDuties[date]?.composeRelief
    const shift = app.shiftMap.get(`${id}:${date}`)
    return shift && shift.code !== 'off' && app.activeEmployees.some(person => person.id === id)
  }).length
  return <details className="duty-month">
    <summary><b>매장 당번 · 컴포즈 교대자</b><span>오전·오후 {assigned}/{app.dayCount * 2}칸 · 컴포즈 {reliefCount}일</span></summary>
    <div className="duty-month-scroll"><div className="duty-month-grid">
      {weekdays.map((weekday, index) => <b className={dayTone(index, false)} key={weekday}>{weekday}</b>)}
      {Array.from({ length: app.calendarLead }, (_, index) => <span key={`blank-${index}`}/>)}
      {app.monthSlots.map(slot => <article key={slot.date}>
        <b>{slot.day}일</b>
        <DutyRows app={app} date={slot.date} day={slot.day}/>
      </article>)}
    </div></div>
  </details>
}

/** 날짜 머리글. 표시 모드에서는 눌러서 날짜 전체를 찍는다. */
function DayHead({ date, label, children }: { date: string; label: string; children: React.ReactNode }) {
  const { marking, picked, toggle, reported } = useContext(MarkContext)
  const key = markKey(null, date)
  const flags = [picked.has(key) && 'is-marked', reported.has(key) && 'is-reported'].filter(Boolean).join(' ')
  if (!marking) return <span className={`day-head ${flags}`} title={reported.get(key)?.join(', ')}>{children}</span>
  return <button type="button" className={`day-head is-markable ${flags}`} aria-pressed={picked.has(key)} aria-label={`${label} 날짜 전체 표시`} onClick={() => toggle(null, date)}>{children}</button>
}

/** 한 달 전체: 직원이 행, 날짜가 열. */
export function MonthTable({ app }: { app: AppState }) {
  const today = getTodayKey()
  const columnClass = (slot: AppState['monthSlots'][number]) => [
    dayTone(slot.d.getDay(), app.holidayMap.has(slot.date)), slot.date === today && 'is-today', slot.d.getDay() === 1 && 'is-week-start', app.noticeDates.has(slot.date) && 'has-warning',
  ].filter(Boolean).join(' ')
  return <div className="grid-scroll" tabIndex={0} role="region" aria-label="월간 근무표">
    <table className="grid grid-month">
      <thead><tr>
        <th className="grid-staff" scope="col">직원</th>
        {app.monthSlots.map(slot => <th key={slot.date} scope="col" className={`grid-day ${columnClass(slot)}`} title={app.holidayMap.get(slot.date)}>
          <DayHead date={slot.date} label={`${slot.day}일`}><span>{weekdays[slot.d.getDay()]}</span><b>{slot.day}</b></DayHead>
        </th>)}
        <th className="grid-total" scope="col">합계</th>
      </tr></thead>
      <tbody>{app.activeEmployees.map(employee => {
        const own = isOwn(app, employee)
        return <tr key={employee.id} className={own ? 'is-own' : ''}>
          <th className="grid-staff" scope="row"><StaffName employee={employee} own={own}/></th>
          {app.monthSlots.map(slot => <td key={slot.date} className={`grid-cell ${columnClass(slot)}`}>
            <ShiftCell app={app} employee={employee} date={slot.date} compact/>
          </td>)}
          <TotalsCell app={app} employee={employee}/>
        </tr>
      })}</tbody>
    </table>
  </div>
}

/** 한 주 보기: 근무시간과 날짜별 인원 현황. */
export function WeekTable({ app }: { app: AppState }) {
  const ops = app.settings.operations
  const scheduledStaff = new Set(app.activeEmployees.filter(person => person.dutyType !== 'partTime').map(person => person.id))
  return <div className="grid-scroll" tabIndex={0} role="region" aria-label="주간 근무표">
    <table className="grid grid-week">
      <thead><tr>
        <th className="grid-staff" scope="col">직원</th>
        {app.weekDates.map((slot, column) => {
          // 다른 달에 속한 칸도 요일은 보여 준다. (주는 월요일부터)
          if (!slot) return <th key={`blank-${column}`} className="grid-day is-blank"><span>{weekdays[(column + 1) % 7]}</span><small>다른 달</small></th>
          const holiday = slot.d.getDay() === 0 || slot.d.getDay() === 6 || app.holidayMap.has(slot.date)
          const onDay = app.shifts.filter(shift => shift.date === slot.date && scheduledStaff.has(shift.employeeId) && shift.code !== 'partTime')
          const partTimeCount = app.activeEmployees.filter(person => app.shiftMap.get(`${person.id}:${slot.date}`)?.code === 'partTime').length
          const count = (code: 'open' | 'close') => onDay.filter(shift => shift.code === code || shift.code === 'full').length
          const target = ops.staffingMode === 'employmentType'
            ? (holiday ? ops.weekendRegularTarget + ops.weekendContractTarget : ops.weekdayRegularTarget + ops.weekdayContractTarget)
            : (holiday ? ops.weekendTarget : ops.weekdayTarget)
          const assigned = onDay.filter(shift => shift.code !== 'off').length
          const fixed = [['오픈', count('open'), holiday ? ops.weekendOpenStaff : ops.weekdayOpenStaff], ['마감', count('close'), holiday ? ops.weekendCloseStaff : ops.weekdayCloseStaff]] as const
          return <th key={slot.date} scope="col" className={`grid-day ${dayTone(slot.d.getDay(), app.holidayMap.has(slot.date))}`}>
            <DayHead date={slot.date} label={`${slot.day}일`}><span>{weekdays[slot.d.getDay()]}</span><b>{slot.day}일</b></DayHead>
            {app.isAdmin && (ops.fixShiftStaffing
              ? fixed.map(([label, have, need]) => <small key={label} className={have !== need ? 'is-short' : ''}>{label} {have}/{need}</small>)
              : <small className={assigned < target ? 'is-short' : ''}>출근 {assigned}/{target}</small>)}
            {partTimeCount > 0 && <small>파트타임 {partTimeCount}명</small>}
          </th>
        })}
        <th className="grid-total" scope="col">월 합계</th>
      </tr></thead>
      <tbody>{app.activeEmployees.map(employee => {
        const own = isOwn(app, employee)
        return <tr key={employee.id} className={own ? 'is-own' : ''}>
          <th className="grid-staff" scope="row"><StaffName employee={employee} own={own}/></th>
          {app.weekDates.map((slot, column) => slot
            ? <td key={slot.date} className={`grid-cell ${dayTone(slot.d.getDay(), app.holidayMap.has(slot.date))} ${app.noticeDates.has(slot.date) ? 'has-warning' : ''}`}>
              <ShiftCell app={app} employee={employee} date={slot.date} showHours/>
            </td>
            : <td key={`blank-${column}`} className="grid-cell is-blank">—</td>)}
          <TotalsCell app={app} employee={employee}/>
        </tr>
      })}</tbody>
    </table>
  </div>
}

/** 달력 보기: 날짜별 당번과 오픈·마감·휴무자. */
export function MonthCalendar({ app }: { app: AppState }) {
  return <div className="calendar">
    <div className="calendar-head">{weekdays.map((weekday, index) => <span key={weekday} className={dayTone(index, false)}>{weekday}</span>)}</div>
    <div className="calendar-body">
      {Array.from({ length: app.calendarLead }, (_, index) => <div key={`blank-${index}`}/>)}
      {app.monthSlots.map(slot => {
        const holiday = app.holidayMap.get(slot.date)
        const count = app.notices.filter(item => item.date === slot.date).length
        const groups = (['open', 'close', 'full', 'partTime', 'off'] as const).filter(code => code === 'open' || code === 'close' || code === 'off' || app.activeEmployees.some(employee => app.shiftMap.get(`${employee.id}:${slot.date}`)?.code === code))
        return <article key={slot.date} className={`calendar-day ${count ? 'has-warning' : ''}`}>
          <header><b className={dayTone(slot.d.getDay(), Boolean(holiday))}>{slot.day}</b>{holiday && <span>{holiday}</span>}{count > 0 && <small>확인 {count}</small>}</header>
          <DutyRows app={app} date={slot.date} day={slot.day}/>
          {groups.map(code => {
            const people = app.activeEmployees.filter(employee => app.shiftMap.get(`${employee.id}:${slot.date}`)?.code === code)
            return <div className="calendar-group" key={code}>
              <span className={`tag tag-${code}`}>{shiftText[code]}</span>
              <div className="calendar-people">{people.length === 0 ? <small>—</small> : people.map(employee => {
                const state = cellState(app, employee, slot.date)
                return <span key={employee.id} className={state.frozen ? 'is-frozen' : ''} title={state.description}>
                  {employee.name}{state.relief && <i>컴포즈 교대</i>}{state.shift?.locked && <Icon name="pin" size={10}/>}{state.request?.status === 'approved' && <i>희망</i>}
                </span>
              })}</div>
            </div>
          })}
        </article>
      })}
    </div>
  </div>
}

/** 좁은 화면: 선택한 주를 날짜 카드로 보여 준다. */
export function DayCards({ app }: { app: AppState }) {
  const { marking, picked, toggle, reported } = useContext(MarkContext)
  return <div className="day-cards">
    {app.weekDates.flatMap(slot => slot ? [slot] : []).map(slot => {
      const holiday = app.holidayMap.get(slot.date)
      const count = app.notices.filter(item => item.date === slot.date).length
      return <article key={slot.date} className={`day-card ${count ? 'has-warning' : ''}`}>
        <header className={dayTone(slot.d.getDay(), Boolean(holiday))}>
          <DayHead date={slot.date} label={`${slot.day}일`}><b>{slot.day}일</b><span>{weekdays[slot.d.getDay()]}요일</span></DayHead>
          {holiday && <em>{holiday}</em>}{count > 0 && <small>확인 {count}건</small>}
        </header>
        <DutyRows app={app} date={slot.date} day={slot.day}/>
        <ul>{app.activeEmployees.map(employee => {
          const state = cellState(app, employee, slot.date)
          const own = isOwn(app, employee)
          const key = markKey(employee.id, slot.date)
          return <li key={employee.id} className={[own && 'is-own', picked.has(key) && 'is-marked', reported.has(key) && 'is-reported'].filter(Boolean).join(' ')}>
            <button type="button" className="day-row" disabled={!marking && (!app.isAdmin || state.frozen)} aria-pressed={marking ? picked.has(key) : undefined} aria-label={`${employee.name} ${slot.date} ${state.description}`}
              onClick={() => { if (marking) toggle(employee.id, slot.date); else app.editShift(employee.id, slot.date) }}>
              <span className="day-row-name">{employee.name}{state.relief && <em>컴포즈 교대</em>}{own && <em>나</em>}{state.request && <i className="chip-dot" title="희망휴무"/>}</span>
              {state.change && <small className="day-row-change">실근무 {shiftText[state.change.code]}</small>}
              <span className={`tag ${state.shift ? `tag-${state.shift.code}` : 'tag-empty'}`}>{state.label}{state.hours && <small>{state.hours.start}–{state.hours.end}{state.netMinutes !== null ? ` · ${formatWorkMinutes(state.netMinutes)}` : ''}</small>}</span>
            </button>
            <span className="day-pin"><PinButton app={app} employee={employee} date={slot.date}/></span>
          </li>
        })}</ul>
      </article>
    })}
  </div>
}
