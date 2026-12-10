import { useEffect, useState } from 'react'
import type { AppState } from '../hooks/useApp'
import type { Employee, NumericOperation, Operations, RulePriorityKey, Settings, Times } from '../types'
import { monthKey, monthLabel, shiftTime, shiftTimeGroup } from '../lib/schedule'
import { api, messageOf } from '../lib/api'
import { toast, toastError } from '../lib/ui'
import { AdminAccountsPanel } from '../components/AdminAccountsPanel'
import { MonthStepper } from '../components/MonthStepper'
import { PageHead } from '../components/PageHead'
import { NumberInput } from '../components/ui/NumberInput'

const combinedFields: [NumericOperation, string][] = [
  ['weekdayTarget', '평일 목표 출근'], ['weekdayMinimum', '평일 최소 출근'],
  ['weekendTarget', '주말·공휴일 목표 출근'], ['weekendMinimum', '주말·공휴일 최소 출근'],
]
const splitFields: [NumericOperation, string][] = [
  ['weekdayRegularTarget', '평일 일반직 업무 목표'], ['weekdayRegularMinimum', '평일 일반직 업무 최소'],
  ['weekdayContractTarget', '평일 계약직 업무 목표'], ['weekdayContractMinimum', '평일 계약직 업무 최소'],
  ['weekendRegularTarget', '주말 일반직 업무 목표'], ['weekendRegularMinimum', '주말 일반직 업무 최소'],
  ['weekendContractTarget', '주말 계약직 업무 목표'], ['weekendContractMinimum', '주말 계약직 업무 최소'],
]
const ruleFields: [NumericOperation, string, string][] = [
  ['minimumEmployeesForGeneration', '자동 편성 최소 재직 인원', '명'],
  ['monthlyRestDays', '월 고정 기준 휴무', '일'],
  ['functionalMinOnDuty', '일반직 최소 출근', '명'],
  ['supportMaxOff', '계약직 최대 휴무', '명'],
  ['supportMaxRequestsPerDate', '계약직 날짜별 희망휴무 한도', '명'],
  ['produceOpenCount', '농산 오픈 최소 인원(담당·대직)', '명'],
  ['maxConsecutiveWorkDays', '최대 연속근무 (0은 제한 없음)', '일'],
  ['maxWishDaysPerEmployee', '월 희망휴무 한도 (0은 제한 없음)', '일'],
  ['requestDueDay', '희망휴무 취합일', '일'],
  ['publishDay', '근무표 공유일', '일'],
]
const priorityFields: [NumericOperation, string][] = [
  ['approvedWishWeight', '승인 희망휴무 우선도'], ['pendingWishWeight', '대기 희망휴무 우선도'],
  ['weeklyRestBalanceWeight', '주간 휴무 분산'], ['weekendRestFairnessWeight', '주말·공휴일 휴무 형평성'],
  ['shiftRotationWeight', '전월 연계 오픈·마감 순환'], ['openCloseBalanceWeight', '일별 오픈·마감 인원 균형'],
]
const priorityRows: { key: RulePriorityKey; title: string; status: (operations: Operations, settings: Settings, activeCount: number, contractCount: number) => string; detail: (operations: Operations, settings: Settings) => string }[] = [
  { key: 'minimumStaffing', title: '일일 최소 인원', status: (o) => (o.fixShiftStaffing || (o.staffingMode === 'combined' ? o.weekdayMinimum > 0 || o.weekendMinimum > 0 : o.weekdayRegularMinimum + o.weekdayContractMinimum + o.weekendRegularMinimum + o.weekendContractMinimum > 0)) ? '켜짐' : '꺼짐', detail: o => o.fixShiftStaffing ? '오픈·마감 고정 인원 적용 (항상 필수)' : o.staffingMode === 'combined' ?`평일 ${o.weekdayMinimum}명 · 주말 ${o.weekendMinimum}명` : '담당 직무별 기준 적용' },
  { key: 'regularCoverage', title: '정규직 오픈·마감 배치', status: o => o.requireRegularEachShift ? '켜짐' : '꺼짐', detail: () => '하루 정규직 1명 이상 근무 · 오픈·마감은 가능한 범위' },
  { key: 'weekendRegularFullShift', title: '주말 정규직 종일근무', status: o => o.weekendRegularFullShift ? '켜짐' : '꺼짐', detail: () => '선택 배정 · 하루 최대 1명 · 직원별 주 1회 · 평일 종일 금지' },
  { key: 'monthlyRest', title: '월 기준 휴무 일수', status: () => '켜짐', detail: o => o.monthlyRestMode === 'fixed' ? `매월 ${o.monthlyRestDays}일` : '주말·공휴일 수에 맞춤' },
  { key: 'employeeRules', title: '직원별 고정 휴무·가능 근무', status: (_o, _s, count) => count ? `켜짐 · 직원 ${count}명` : '꺼짐', detail: () => '직원별 근무 가능 유형과 반복 휴무' },
  { key: 'daysOffPairs', title: '동시 휴무 제한', status: (_o, s) => s.daysOffPairs.length ? `켜짐 · ${s.daysOffPairs.length}쌍` : '꺼짐', detail: () => '지정한 직원 조합은 같은 날 휴무 금지' },
  { key: 'produceOpening', title: '농산 담당자 또는 대직자 오픈', status: o => o.requireProduceOpener ? '켜짐' : '꺼짐', detail: o => `담당자·대직자 중 1명 배치${o.produceOpenCount ? ` · 담당·대직 오픈 최소 ${o.produceOpenCount}명은 별도 적용` : ''}` },
  { key: 'produceCoverage', title: '농산 담당·대직자 동시 휴무 제한', status: o => o.preventSimultaneousProduceRest ? '켜짐' : '꺼짐', detail: () => '농산 담당·대직자가 2명 이상일 때 매일 1명 이상 출근' },
  { key: 'functionalMinimum', title: '일반직 최소 출근', status: o => o.functionalMinOnDuty > 0 ? '켜짐' : '꺼짐', detail: o => `하루 ${o.functionalMinOnDuty}명 · 종일근무 시 충족` },
  { key: 'supportRestLimit', title: '계약직 동시 휴무 상한', status: (o, _s, _count, contracts) => contracts > 0 && o.supportMaxOff < contracts ? '켜짐' : '꺼짐', detail: o => `하루 최대 ${o.supportMaxOff}명 휴무` },
  { key: 'approvedRequests', title: '승인 희망휴무', status: o => o.approvedWishWeight > 0 ? '켜짐' : '꺼짐', detail: o => `선호 점수 ${o.approvedWishWeight}` },
  { key: 'pendingRequests', title: '대기 희망휴무', status: o => o.pendingWishWeight > 0 ? '켜짐' : '꺼짐', detail: o => `선호 점수 ${o.pendingWishWeight}` },
  { key: 'consecutiveClose', title: '마감 연속 제한', status: o => o.noConsecutiveClose ? '켜짐' : '꺼짐', detail: () => '정규직 마감 다음 날 마감 금지' },
  { key: 'fullCloseAdjacent', title: '종일·마감 연속 제한', status: o => o.noFullCloseAdjacent ? '켜짐' : '꺼짐', detail: () => '정규직 종일과 마감 연속 금지' },
  { key: 'maxConsecutiveWork', title: '최대 연속 근무', status: o => o.maxConsecutiveWorkDays > 0 ? '켜짐' : '꺼짐', detail: o => o.maxConsecutiveWorkDays > 0 ? `${o.maxConsecutiveWorkDays}일` : '제한 없음' },
  { key: 'weeklyRestBalance', title: '주간 휴무 분산', status: o => o.weeklyRestBalanceWeight > 0 ? '켜짐' : '꺼짐', detail: o => `선호 점수 ${o.weeklyRestBalanceWeight}` },
  { key: 'weekendRestFairness', title: '주말·공휴일 휴무 형평성', status: o => o.weekendRestFairnessWeight > 0 ? '켜짐' : '꺼짐', detail: o => `선호 점수 ${o.weekendRestFairnessWeight}` },
  { key: 'shiftRotation', title: '전월 연계 오픈·마감 순환', status: o => o.shiftRotationWeight > 0 ? '켜짐' : '꺼짐', detail: o => `선호 점수 ${o.shiftRotationWeight}` },
  { key: 'openCloseBalance', title: '일별 오픈·마감 인원 균형', status: o => o.openCloseBalanceWeight > 0 ? '켜짐' : '꺼짐', detail: o => `선호 점수 ${o.openCloseBalanceWeight}` },
]
const ruleSwitches = {
  regularCoverage: 'requireRegularEachShift',
  weekendRegularFullShift: 'weekendRegularFullShift',
  produceOpening: 'requireProduceOpener',
  produceCoverage: 'preventSimultaneousProduceRest',
  consecutiveClose: 'noConsecutiveClose',
  fullCloseAdjacent: 'noFullCloseAdjacent',
} as const satisfies Partial<Record<RulePriorityKey, keyof Operations>>
const regularRestRuleTitle = '정규직 동시휴무 제한'

function TimeRow({ label, kind, value, onChange }: { label: string; kind: string; value: Times; onChange: (next: Times) => void }) {
  return <tr>
    <th scope="row">{label}</th><td>{kind}</td>
    <td><input type="time" aria-label={`${label} ${kind} 시작`} value={value.start} onChange={event => onChange({ ...value, start: event.target.value })}/></td>
    <td><input type="time" aria-label={`${label} ${kind} 종료`} value={value.end} onChange={event => onChange({ ...value, end: event.target.value })}/></td>
  </tr>
}

function DateList({ dates, emptyText, onRemove, suffix }: { dates: string[]; emptyText: string; onRemove: (date: string) => void; suffix: string }) {
  if (!dates.length) return <p className="muted small">{emptyText}</p>
  return <ul className="date-chips">{dates.map(date => <li key={date}><button type="button" onClick={() => onRemove(date)} title={suffix}>{date} <span aria-hidden="true">×</span></button></li>)}</ul>
}

function PairAdder({ employees, onAdd, existing }: { employees: Employee[]; onAdd: (pair: number[]) => void; existing: { employeeIds: number[] }[] }) {
  const [one, setOne] = useState('')
  const [two, setTwo] = useState('')
  const pair = [Number(one), Number(two)]
  const duplicate = Boolean(one && two) && existing.some(item => item.employeeIds.every(id => pair.includes(id)))
  return <div className="inline">
    <select aria-label="첫 번째 직원" value={one} onChange={event => setOne(event.target.value)}><option value="">직원 선택</option>{employees.map(employee => <option key={employee.id} value={employee.id}>{employee.name}</option>)}</select>
    <span aria-hidden="true">↔</span>
    <select aria-label="두 번째 직원" value={two} onChange={event => setTwo(event.target.value)}><option value="">직원 선택</option>{employees.filter(employee => String(employee.id) !== one).map(employee => <option key={employee.id} value={employee.id}>{employee.name}</option>)}</select>
    <button type="button" className="btn btn-sm" disabled={!one || !two || one === two || duplicate} onClick={() => { onAdd(pair); setOne(''); setTwo('') }}>{duplicate ? '이미 있음' : '추가'}</button>
  </div>
}

export function SettingsPage({ app, onDirtyChange }: { app: AppState; onDirtyChange: (dirty: boolean) => void }) {
  const { settings: saved, load, loading, employees, activeEmployees, accounts, user, month, changeMonth, restTarget, holidays } = app
  // 저장 전의 수정은 이 화면 안에서만 보관한다. 다른 화면이나 새로고침이 덮어쓰거나 가져가지 않는다.
  const [edit, setEdit] = useState<{ base: Settings; draft: Settings } | null>(null)
  const [saving, setSaving] = useState(false)
  const [holidayDate, setHolidayDate] = useState('')
  const [produceExceptionDate, setProduceExceptionDate] = useState('')
  const [pastEditDate, setPastEditDate] = useState('')
  const settings = edit?.draft ?? saved
  const dirty = edit !== null
  useEffect(() => {
    onDirtyChange(dirty)
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => { window.removeEventListener('beforeunload', warn); onDirtyChange(false) }
  }, [dirty, onDirtyChange])
  const update = (recipe: (value: Settings) => Settings) => setEdit(current => ({ base: current?.base ?? saved, draft: recipe(current?.draft ?? saved) }))
  const setOp = <K extends keyof Operations>(key: K, value: Operations[K]) => update(current => ({ ...current, operations: { ...current.operations, [key]: value } }))

  const put = async (patch: Partial<Settings>, success: string) => {
    setSaving(true)
    try { await api('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }); await load(); toast(success); return true }
    catch (error) { toastError(messageOf(error, '설정을 저장하지 못했습니다.')); return false }
    finally { setSaving(false) }
  }
  const save = async () => {
    if (!edit) return
    // 바꾼 항목만 보낸다.
    const keys = ['shiftTimes', 'storeDutyGroups', 'daysOffPairs', 'produceOpenExceptions', 'editablePastShiftDates', 'operations'] as const
    const patch = Object.fromEntries(keys.filter(key => JSON.stringify(edit.draft[key]) !== JSON.stringify(edit.base[key])).map(key => [key, edit.draft[key]]))
    if (await put(patch, '운영 설정을 저장했습니다.')) setEdit(null)
  }
  const saveHolidays = async (additionalHolidays: string[], success: string) => {
    if (await put({ additionalHolidays }, success)) setHolidayDate('')
  }
  const ops = settings.operations
  const key = monthKey(month)
  const monthHolidays = holidays.filter(item => item.date.startsWith(key))
  const monthExceptions = settings.produceOpenExceptions.filter(date => date.startsWith(`${key}-`))
  const fixedRuleEmployees = activeEmployees.filter(employee => Boolean(employee.workRules && ((employee.workRules.offRules?.length ?? 0) > 0 || employee.workRules.allowedShifts.length < 2))).length
  const activeContractEmployees = activeEmployees.filter(employee => employee.dutyType === 'support').length
  const sortedPriorityRows = [...priorityRows].sort((a, b) => ops.rulePriorities[a.key] - ops.rulePriorities[b.key] || a.title.localeCompare(b.title, 'ko'))
  const nameOf = (id: number) => employees.find(employee => employee.id === id)?.name ?? '직원'
  const ruleSwitch = (title: string, checked: boolean, onChange: (value: boolean) => void) =>
    <label className="check"><input type="checkbox" aria-label={title} checked={checked} onChange={event => onChange(event.target.checked)}/><span>{checked ? '켜짐' : '꺼짐'}</span></label>

  return <>
    <PageHead title="운영 설정" description="근무시간과 편성 조건을 관리합니다. 저장해야 적용됩니다.">
      <a className="btn" href="/api/settings/download" download>설정 내려받기</a>
      <button type="button" className="btn btn-primary" disabled={!dirty || saving} onClick={() => void save()}>{saving ? '저장 중…' : '설정 저장'}</button>
    </PageHead>

    {dirty && <div className="savebar" role="status">
      <span>저장하지 않은 변경이 있습니다.</span>
      <button type="button" className="btn btn-sm" disabled={saving} onClick={() => setEdit(null)}>되돌리기</button>
      <button type="button" className="btn btn-sm btn-primary" disabled={saving} onClick={() => void save()}>저장</button>
    </div>}

    <fieldset className="settings-grid" disabled={loading || saving}>
      <section className="panel pad settings-card-times">
        <h2>근무시간</h2>
        <table className="form-table">
          <thead><tr><th>구분</th><th>직원</th><th>시작</th><th>종료</th></tr></thead>
          <tbody>
            {(['open', 'close'] as const).flatMap(type => (['regular', 'contract'] as const).map(kind =>
              <TimeRow key={`${type}-${kind}`} label={type === 'open' ? '오픈' : '마감'} kind={kind === 'regular' ? '정규직' : '계약직'} value={shiftTime(settings, type, kind)}
                onChange={next => update(current => ({ ...current, shiftTimes: { ...current.shiftTimes, [type]: { ...shiftTimeGroup(current, type), [kind]: next } } }))}/>))}
            <TimeRow label="농산 오픈" kind="담당·대직" value={settings.shiftTimes.produceOpen}
              onChange={next => update(current => ({ ...current, shiftTimes: { ...current.shiftTimes, produceOpen: next } }))}/>
            <TimeRow label="컴포즈" kind="담당" value={settings.shiftTimes.compose}
              onChange={next => update(current => ({ ...current, shiftTimes: { ...current.shiftTimes, compose: next } }))}/>
          </tbody>
        </table>
        <p className="muted small">컴포즈 그룹의 근무일에는 컴포즈 시간이 적용됩니다. 농산 담당·대직자는 별도 오픈 시간을 사용합니다.</p>
      </section>

      <section className="panel pad settings-card-duties">
        <h2>매장 당번 그룹</h2>
        <p className="muted small">자동 배정은 사무실 외 직원, 컴포즈 외 직원 순으로 우선합니다. 정육 담당은 당번에서 제외합니다.</p>
        {([['office', '사무실'], ['compose', '컴포즈'], ['butcher', '정육']] as const).map(([group, label]) => <details key={group}>
          <summary>{label} 담당 · {activeEmployees.filter(employee => settings.storeDutyGroups[group].includes(employee.id)).length}명</summary>
          <div className="check-list">
            {activeEmployees.map(employee => <label className="check" key={employee.id}>
              <input type="checkbox" checked={settings.storeDutyGroups[group].includes(employee.id)} onChange={event => {
                const checked = event.target.checked
                update(current => ({ ...current, storeDutyGroups: { ...current.storeDutyGroups,
                  [group]: checked ? [...current.storeDutyGroups[group], employee.id] : current.storeDutyGroups[group].filter(id => id !== employee.id),
                } }))
              }}/><span>{employee.name}</span>
            </label>)}
          </div>
        </details>)}
      </section>

      <section className="panel pad settings-card-staffing">
        <h2>인원 기준</h2>
        <label className="check"><input type="checkbox" checked={ops.fixShiftStaffing} onChange={event => setOp('fixShiftStaffing', event.target.checked)}/><span>오픈·마감 인원 고정</span></label>
        {ops.fixShiftStaffing ? <>
          <div className="number-grid">
            {([['weekdayOpenStaff', '평일 오픈'], ['weekdayCloseStaff', '평일 마감'], ['weekendOpenStaff', '주말·공휴일 오픈'], ['weekendCloseStaff', '주말·공휴일 마감']] as const).map(([field, label]) => <label className="field" key={field}>{label}
              <NumberInput min={1} value={ops[field]} unit="명" onChange={value => setOp(field, value)}/>
            </label>)}
          </div>
          <p className="muted small">이 모드에서는 조별 인원을 기준으로 자동 편성합니다. 종일 근무는 오픈과 마감에 각각 한 명으로 계산합니다. 인원이 부족해 휴무를 못 맞추면 직원 관리에서 ‘종일근무 가능’을 켜 주세요.</p>
        </> : <>
        <label className="check"><input type="checkbox" checked={ops.capDailyStaffingAtTarget} onChange={event => setOp('capDailyStaffingAtTarget', event.target.checked)}/><span>자동 편성에서 일일 목표 인원을 상한으로 사용 <small className="muted">기존 고정 근무는 유지하며, 직원별 기준보다 휴무가 늘어날 수 있습니다.</small></span></label>
        <label className="field">인원 산정 방식
          <select value={ops.staffingMode} onChange={event => setOp('staffingMode', event.target.value as Operations['staffingMode'])}>
            <option value="combined">전체 직원 합산</option>
            <option value="employmentType">담당 직무별 별도 산정</option>
          </select>
        </label>
        <div className="number-grid">
          {(ops.staffingMode === 'combined' ? combinedFields : splitFields).map(([field, label]) => <label className="field" key={field}>{label}
            <NumberInput value={ops[field]} unit="명" onChange={value => setOp(field, value)}/>
          </label>)}
        </div>
        <p className="muted small">직무별 산정은 직원의 담당 직무를 기준으로 합니다. 계약직이라도 일반직 업무를 맡으면 일반직 업무 인원으로 산정하며, 기타 직무는 어느 쪽에도 포함하지 않습니다. 근무시간과 정규직 오픈·마감 및 종일근무 조건은 채용 구분을 따릅니다. 최소 인원은 같은 구분의 목표 인원보다 클 수 없습니다.</p>
        </>}
      </section>

      <section className="panel pad settings-card-rest">
        <h2>월 휴무 산정</h2>
        <label className="field">직원별 기준 휴무 산정 방식
          <select value={ops.monthlyRestMode} onChange={event => setOp('monthlyRestMode', event.target.value as Operations['monthlyRestMode'])}>
            <option value="weekendHolidayCount">월 주말·공휴일 수에 맞춤</option>
            <option value="fixed">매월 같은 일수</option>
          </select>
        </label>
        {ops.monthlyRestMode === 'fixed' && <p className="muted small">고정 일수는 편성 규칙에서 지정합니다.</p>}
        <hr/>
        <h3 className="settings-subhead">공휴일 · 기준 휴무</h3>
        <MonthStepper month={month} onChange={changeMonth}/>
        <p className="big-number">{restTarget}<small>일</small><span>직원별 기준 휴무</span></p>
        {monthHolidays.length === 0 ? <p className="muted small">이번 달 공휴일이 없습니다.</p> : <ul className="list">{monthHolidays.map(item => <li key={item.date}>
          <span><b>{item.date.slice(5).replace('-', '월 ')}일</b> {item.name}</span>
          {saved.additionalHolidays.includes(item.date) && <button type="button" className="btn btn-sm btn-danger-ghost" disabled={saving} onClick={() => void saveHolidays(saved.additionalHolidays.filter(date => date !== item.date), '임시 공휴일을 삭제했습니다.')}>삭제</button>}
        </li>)}</ul>}
        <span className="inline">
          <input type="date" value={holidayDate} onChange={event => setHolidayDate(event.target.value)} aria-label="추가 공휴일"/>
          <button type="button" className="btn btn-sm" disabled={!holidayDate || saving} onClick={() => void saveHolidays([...new Set([...saved.additionalHolidays, holidayDate])].sort(), '임시 공휴일을 추가했습니다.')}>임시 공휴일 추가</button>
        </span>
        <p className="muted small">임시 공휴일은 추가·삭제 즉시 저장됩니다.</p>
      </section>

      <section className="panel pad settings-card-rules">
        <h2>편성 규칙</h2>
        <div className="number-grid">
          {ruleFields.filter(([field]) => field !== 'monthlyRestDays' || ops.monthlyRestMode === 'fixed').map(([field, label, unit]) => <label className="field" key={field}>{label}
            <NumberInput min={field === 'requestDueDay' || field === 'publishDay' ? 1 : 0} max={['requestDueDay', 'publishDay', 'maxConsecutiveWorkDays', 'maxWishDaysPerEmployee', 'monthlyRestDays'].includes(field) ? 31 : 100}
              value={ops[field]} unit={unit} onChange={value => setOp(field, value)}/>
          </label>)}
        </div>
        <label className="check"><input type="checkbox" checked={ops.allowFullShiftGeneration} onChange={event => setOp('allowFullShiftGeneration', event.target.checked)}/><span>자동 편성에서 주말 종일근무 생성 허용 <small className="muted">정규직만 가능하며 한 주에 최대 1회입니다. 종일은 하루에 한 명만 배정합니다.</small></span></label>
      </section>

      <section className="panel pad rule-priority-panel settings-card-priority">
        <h2>자동 편성 룰 현황·우선순위</h2>
        <p className="muted small">상태 열에 체크박스가 있는 규칙은 여기서 켜고 끌 수 있습니다. 변경 후 설정 저장을 누르세요. 인원·휴무 일수·선호도 점수로 정하는 규칙은 해당 설정에서 변경합니다.</p>
        <p className="muted small">켜진 제약 중 1~3순위는 필수로 적용하고, 4~19순위는 충돌할 때 순위에 따라 점수를 반영합니다. 조별 인원을 고정한 경우 필수 조건 안에서 월 기준 휴무를 먼저 확보합니다. 지키지 못한 조건은 편성안의 확인 항목에 표시합니다.</p>
        <div className="rule-matrix-wrap"><table className="rule-matrix">
          <thead><tr><th scope="col">자동 편성 룰</th><th scope="col">상태</th><th scope="col">현재 설정</th><th scope="col">우선순위</th></tr></thead>
          <tbody><tr>
            <th scope="row">{regularRestRuleTitle}</th>
            <td>{ruleSwitch(regularRestRuleTitle, ops.preventSimultaneousRegularRest, value => setOp('preventSimultaneousRegularRest', value))}</td>
            <td>채용 구분이 정규직인 직원은 하루 최대 1명 휴무</td>
            <td>{ops.preventSimultaneousRegularRest ? '필수' : '—'}</td>
          </tr>{sortedPriorityRows.map(row => {
            const switchKey = ruleSwitches[row.key as keyof typeof ruleSwitches]
            const status = row.status(ops, settings, fixedRuleEmployees, activeContractEmployees)
            return <tr key={row.key}>
              <th scope="row">{row.title}</th>
              <td>{switchKey ? ruleSwitch(row.title, ops[switchKey], value => setOp(switchKey, value)) : <span className={`pill ${status.startsWith('켜짐') ? 'pill-ok' : 'pill-off'}`}>{status}</span>}</td>
              <td>{row.detail(ops, settings)}</td>
              <td><select aria-label={`${row.title} 우선순위`} value={ops.rulePriorities[row.key]} onChange={event => update(current => ({ ...current, operations: { ...current.operations, rulePriorities: { ...current.operations.rulePriorities, [row.key]: Number(event.target.value) } } }))}>{Array.from({ length: 19 }, (_, index) => index + 1).map(rank => <option key={rank} value={rank}>{rank}순위</option>)}</select></td>
            </tr>
          })}</tbody>
        </table></div>
        <h3>선호도 점수</h3>
        <p className="muted small">우선순위가 같은 조건끼리 후보를 고를 때 참고하는 선호 점수입니다. 0이면 선호하지 않습니다.</p>
        <div className="number-grid">
          {priorityFields.map(([field, label]) => <label className="field" key={field}>{label}
            <NumberInput value={ops[field]} unit="점" onChange={value => setOp(field, value)}/>
          </label>)}
        </div>
        <p className="muted small">기본값은 승인 희망휴무를 대기 신청보다 3배 선호합니다.</p>
      </section>

      <section className="panel pad settings-card-dates">
        <h2>날짜별 예외</h2>
        <div className="field">농산 오픈 예외 날짜 <small className="muted">({monthLabel(month)})</small>
          <span className="inline">
            <input type="date" min={`${key}-01`} max={`${key}-${String(new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()).padStart(2, '0')}`} value={produceExceptionDate} onChange={event => setProduceExceptionDate(event.target.value)}/>
            <button type="button" className="btn btn-sm" disabled={!produceExceptionDate || settings.produceOpenExceptions.includes(produceExceptionDate)}
              onClick={() => { update(current => ({ ...current, produceOpenExceptions: [...new Set([...current.produceOpenExceptions, produceExceptionDate])].sort() })); setProduceExceptionDate('') }}>추가</button>
          </span>
        </div>
        <DateList dates={monthExceptions} emptyText="선택한 달에 지정된 예외가 없습니다." suffix="예외 해제"
          onRemove={date => update(current => ({ ...current, produceOpenExceptions: current.produceOpenExceptions.filter(item => item !== date) }))}/>
        <hr/>
        <div className="field">과거 날짜 수정 허용
          <span className="inline">
            <input type="date" value={pastEditDate} onChange={event => setPastEditDate(event.target.value)}/>
            <button type="button" className="btn btn-sm" disabled={!pastEditDate || settings.editablePastShiftDates.includes(pastEditDate)}
              onClick={() => { update(current => ({ ...current, editablePastShiftDates: [...new Set([...current.editablePastShiftDates, pastEditDate])].sort() })); setPastEditDate('') }}>추가</button>
          </span>
        </div>
        <DateList dates={settings.editablePastShiftDates} emptyText="허용한 과거 날짜가 없습니다." suffix="허용 해제"
          onRemove={date => update(current => ({ ...current, editablePastShiftDates: current.editablePastShiftDates.filter(item => item !== date) }))}/>
        <p className="muted small">오늘 이전 일정은 기본적으로 수정할 수 없습니다. 날짜를 추가하면 그날 확정된 칸도 수정할 수 있습니다. 실제 근무 변경을 반영한 뒤 저장된 근태 이력에서 ‘현재 근무표로 재비교’를 누르세요.</p>
      </section>

      <section className="panel pad settings-card-pairs">
        <h2>동시 휴무 제한</h2>
        <p className="muted small">같은 날 함께 쉴 수 없는 직원 조합입니다.</p>
        {settings.daysOffPairs.length === 0 ? <p className="muted">등록된 제한이 없습니다.</p> : <ul className="list">{settings.daysOffPairs.map((pair, index) => <li key={index}>
          <span><b>{nameOf(pair.employeeIds[0])}</b> ↔ <b>{nameOf(pair.employeeIds[1])}</b></span>
          <button type="button" className="btn btn-sm btn-danger-ghost" onClick={() => update(current => ({ ...current, daysOffPairs: current.daysOffPairs.filter((_, i) => i !== index) }))}>삭제</button>
        </li>)}</ul>}
        <PairAdder employees={activeEmployees} existing={settings.daysOffPairs} onAdd={pair => update(current => ({ ...current, daysOffPairs: [...current.daysOffPairs, { employeeIds: pair }] }))}/>
      </section>

    </fieldset>

    {user && <AdminAccountsPanel accounts={accounts} currentUserId={user.id} onChanged={load}/>}
  </>
}
