import { useState } from 'react'
import { defaultPartTimeSchedule, type PartTimeSchedule } from '../../shared/part-time.mjs'
import { formatWorkMinutes, netWorkMinutes } from '../../shared/work-time.mjs'
import type { Account, DutyType, Employee, WorkRules } from '../types'
import { api, messageOf } from '../lib/api'
import { askConfirm, toast } from '../lib/ui'
import { isActive, weekdays } from '../lib/schedule'
import { Modal } from './ui/Modal'

export function EmployeeDialog({ employee, onClose, onSaved }: { employee: Employee | null; onClose: () => void; onSaved: () => Promise<void> }) {
  const [name, setName] = useState(employee?.name ?? '')
  const [employmentType, setEmploymentType] = useState<NonNullable<Employee['employmentType']>>(employee?.employmentType ?? '정규직')
  const [dutyType, setDutyType] = useState<DutyType>(employee?.dutyType ?? (employee?.employmentType === '계약직' ? 'support' : 'functional'))
  const [produce, setProduce] = useState<'none' | 'main' | 'backup'>(employee?.produceQualified ? 'main' : employee?.produceBackup ? 'backup' : 'none')
  const [active, setActive] = useState(employee ? isActive(employee) : true)
  const [resignedDate, setResignedDate] = useState(employee?.resignedDate ?? '')
  const [notes, setNotes] = useState(employee?.notes ?? '')
  const [workRules, setWorkRules] = useState<WorkRules>(employee?.workRules ?? { allowedShifts: ['open', 'close'], offRules: [] })
  const [partTimeSchedule, setPartTimeSchedule] = useState<PartTimeSchedule>(employee?.workRules?.partTimeSchedule ?? { ...defaultPartTimeSchedule })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const partTimeMinutes = netWorkMinutes(partTimeSchedule.start, partTimeSchedule.end, partTimeSchedule.breakMinutes)
  const togglePartTimeWeekday = (day: number) => setPartTimeSchedule(current => ({
    ...current,
    weekdays: current.weekdays.includes(day)
      ? current.weekdays.filter(value => value !== day)
      : [...current.weekdays, day].sort((a, b) => a - b),
  }))

  const toggleOff = (weekday: number, occurrence: number) => setWorkRules(value => {
    const selected = value.offRules.find(rule => rule.weekday === weekday)?.occurrences ?? []
    const occurrences = selected.includes(occurrence) ? selected.filter(n => n !== occurrence) : [...selected, occurrence].sort()
    return { ...value, offRules: [...value.offRules.filter(rule => rule.weekday !== weekday), ...(occurrences.length ? [{ weekday, occurrences }] : [])] }
  })
  const run = async (task: () => Promise<unknown>, success: string, failure: string) => {
    setBusy(true); setError('')
    try {
      await task()
      await onSaved()
      toast(success)
      onClose()
    } catch (cause) { setError(messageOf(cause, failure)); setBusy(false) }
  }
  const save = () => {
    if (!name.trim()) return setError('직원명을 입력해 주세요.')
    if (dutyType === 'partTime') {
      if (partTimeMinutes === null) return setError('출근·퇴근 시각과 휴게시간(분)을 확인해 주세요.')
      if (partTimeSchedule.weekdays.length === 0) return setError('파트타이머 근무 요일을 하나 이상 선택해 주세요.')
    }
    const nextWorkRules = dutyType === 'partTime'
      ? { allowedShifts: workRules.allowedShifts, offRules: [], partTimeSchedule }
      : { allowedShifts: workRules.allowedShifts, offRules: workRules.offRules, ...(workRules.fullShift ? { fullShift: true } : {}) }
    const body = { name: name.trim(), employmentType, dutyType, produceQualified: produce === 'main', produceBackup: produce === 'backup', active, resignedDate: active ? null : (resignedDate || null), notes, workRules: nextWorkRules }
    void run(() => api(employee ? `/api/employees/${employee.id}` : '/api/employees', { method: employee ? 'PUT' : 'POST', body: JSON.stringify(body) }), '직원 정보를 저장했습니다.', '직원 정보를 저장하지 못했습니다.')
  }
  const remove = async () => {
    if (!employee || !await askConfirm({ title: `${employee.name} 직원을 삭제할까요?`, message: '앞으로의 근무와 희망휴무 신청, 로그인 계정이 함께 삭제되며 되돌릴 수 없습니다.\n지난 근무 기록이 있는 직원은 삭제 대신 ‘퇴사’로 바꿔 주세요.', confirmLabel: '삭제', tone: 'danger' })) return
    void run(() => api(`/api/employees/${employee.id}`, { method: 'DELETE' }), '직원을 삭제했습니다.', '직원을 삭제하지 못했습니다.')
  }

  return <Modal title={employee ? '직원 정보 수정' : '새 직원 추가'} onClose={onClose} busy={busy} onSubmit={save} footer={<>
    {employee && <button type="button" className="btn btn-danger-ghost" disabled={busy} onClick={() => void remove()}>직원 삭제</button>}
    <span className="spacer"/>
    <button type="button" className="btn" disabled={busy} onClick={onClose}>취소</button>
    <button className="btn btn-primary" disabled={busy}>{busy ? '저장 중…' : '저장'}</button>
  </>}>
    {error && <div className="alert alert-error" role="alert"><p>{error}</p></div>}
    <label className="field">직원명<input autoFocus required maxLength={50} value={name} onChange={event => setName(event.target.value)} placeholder="이름 입력"/></label>
    <div className="field-row">
      <label className="field">채용 구분<select value={employmentType} onChange={event => setEmploymentType(event.target.value as typeof employmentType)}><option value="정규직">정규직</option><option value="계약직">계약직</option></select><small>고용 형태와 근무시간에 적용</small></label>
      <label className="field">담당 직무<select value={dutyType} onChange={event => {
        const duty = event.target.value as DutyType
        setDutyType(duty)
        if (duty === 'partTime') setEmploymentType('계약직')
      }}><option value="functional">일반직 업무</option><option value="support">계약직 업무</option><option value="other">기타</option><option value="partTime">파트타이머</option></select><small>{dutyType === 'partTime' ? '자동 편성에서 제외되며 아래 고정 근무시간으로 근무표에 표시' : '직무별 최소 인원 계산에 적용'}</small></label>
    </div>
    <div className="field-row">
      <label className="field">농산 담당<select value={produce} onChange={event => setProduce(event.target.value as typeof produce)}><option value="none">해당 없음</option><option value="main">농산 담당 직원</option><option value="backup">농산 대직자</option></select><small>대직자는 담당자 대신 오픈</small></label>
      <label className="field">재직 여부<select value={active ? 'yes' : 'no'} onChange={event => {
        const nextActive = event.target.value === 'yes'
        setActive(nextActive)
        if (nextActive) setResignedDate('')
      }}><option value="yes">재직</option><option value="no">퇴사</option></select><small>퇴사해도 지난 기록은 보존</small></label>
    </div>
    {!active && <label className="field">퇴사일 (마지막 근무일)<input type="date" value={resignedDate} onChange={event => setResignedDate(event.target.value)}/><small>이 날짜 다음 날부터 근태 비교·근무표에서 제외됩니다. 비워두면 출근 기록이 없는 날은 모두 제외됩니다.</small></label>}
    {dutyType === 'partTime' ? <fieldset className="recurring">
      <legend>고정 근무시간 · 파트타이머</legend>
      <div className="field-row part-time-times">
        <label className="field">출근 시각<input type="time" value={partTimeSchedule.start} onChange={event => setPartTimeSchedule(current => ({ ...current, start: event.target.value }))}/></label>
        <label className="field">퇴근 시각<input type="time" value={partTimeSchedule.end} onChange={event => setPartTimeSchedule(current => ({ ...current, end: event.target.value }))}/></label>
        <label className="field">휴게시간(분)<input type="number" min="0" step="1" value={partTimeSchedule.breakMinutes} onChange={event => setPartTimeSchedule(current => ({ ...current, breakMinutes: Math.max(0, Number(event.target.value) || 0) }))}/></label>
      </div>
      <div className="part-time-days" role="group" aria-label="근무 요일">
        {weekdays.map((weekday, day) => <label key={day}><input type="checkbox" checked={partTimeSchedule.weekdays.includes(day)} onChange={() => togglePartTimeWeekday(day)}/><span>{weekday}</span></label>)}
      </div>
      <label className="check"><input type="checkbox" checked={partTimeSchedule.excludeHolidays} onChange={event => setPartTimeSchedule(current => ({ ...current, excludeHolidays: event.target.checked }))}/><span>공휴일은 근무에서 제외</span></label>
      <small className="muted">{partTimeMinutes === null ? '출근·퇴근 시각과 휴게시간을 확인하세요.' : `휴게시간을 뺀 1일 실근로 ${formatWorkMinutes(partTimeMinutes)} · 근무표에서 특정 날짜만 바꾸거나 휴무로 지정할 수 있습니다.`}</small>
    </fieldset> : <>
      <label className="field">가능한 근무
        <select value={workRules.allowedShifts.length === 2 ? 'both' : workRules.allowedShifts[0]} onChange={event => setWorkRules(value => ({ ...value, allowedShifts: event.target.value === 'both' ? ['open', 'close'] : [event.target.value as 'open' | 'close'] }))}>
          <option value="both">오픈·마감 모두 가능</option><option value="open">오픈만 가능</option><option value="close">마감만 가능</option>
        </select>
      </label>
      {workRules.allowedShifts.length === 2 && <label className="check"><input type="checkbox" checked={Boolean(workRules.fullShift)} onChange={event => setWorkRules(value => ({ ...value, fullShift: event.target.checked }))}/><span>종일근무 가능<small>평일·주말 모두 배정할 수 있고, 하루에 한 명만 배정합니다. 자동 편성은 오픈·마감 인원을 고정했을 때 휴무일수를 맞추는 데 필요한 만큼만 사용합니다.</small></span></label>}
      <fieldset className="recurring">
        <legend>정기휴무 · 매월 몇 번째 요일</legend>
        {weekdays.map((weekday, day) => <div key={day}>
          <b>{weekday}</b>
          {[1, 2, 3, 4, 5].map(n => <label key={n}><input type="checkbox" aria-label={`${weekday}요일 ${n}번째 정기휴무`} checked={workRules.offRules.some(rule => rule.weekday === day && rule.occurrences.includes(n))} onChange={() => toggleOff(day, n)}/><span>{n}주</span></label>)}
        </div>)}
      </fieldset>
    </>}
    <label className="field">메모<textarea rows={3} maxLength={500} value={notes} onChange={event => setNotes(event.target.value)} placeholder="직원별 참고 사항"/></label>
  </Modal>
}

export function AccountDialog({ employee, account, onClose, onSaved }: { employee: Employee; account?: Account; onClose: () => void; onSaved: () => Promise<void> }) {
  const [username, setUsername] = useState(account?.username ?? '')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async () => {
    setBusy(true); setError('')
    try {
      await api(`/api/users/employee/${employee.id}`, { method: 'PUT', body: JSON.stringify({ username, password }) })
      await onSaved()
      toast('직원 계정을 저장했습니다.')
      onClose()
    } catch (cause) { setError(messageOf(cause, '직원 계정을 저장하지 못했습니다.')); setBusy(false) }
  }
  return <Modal title={`${employee.name} 로그인 계정`} description="직원은 이 계정으로 근무표를 보고 희망휴무를 신청합니다." size="sm" busy={busy} onClose={onClose} onSubmit={() => void save()}
    footer={<><span className="spacer"/><button type="button" className="btn" disabled={busy} onClick={onClose}>취소</button><button className="btn btn-primary" disabled={busy}>{busy ? '저장 중…' : '계정 저장'}</button></>}>
    {error && <div className="alert alert-error" role="alert"><p>{error}</p></div>}
    <label className="field">로그인 아이디<input autoFocus required autoCapitalize="none" minLength={3} maxLength={32} value={username} onChange={event => setUsername(event.target.value)} placeholder="영문 또는 숫자 3자 이상"/></label>
    <label className="field">{account ? '새 비밀번호 (바꿀 때만)' : '초기 비밀번호'}<input type="password" autoComplete="new-password" minLength={10} maxLength={128} required={!account} value={password} onChange={event => setPassword(event.target.value)} placeholder={account ? '바꾸지 않으면 비워 두세요' : '10자 이상'}/><small>비밀번호는 저장 후 다시 볼 수 없습니다.</small></label>
  </Modal>
}
