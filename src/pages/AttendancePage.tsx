import { useEffect, useMemo, useRef, useState } from 'react'
import { api, messageOf, request } from '../lib/api'
import { askConfirm, toast } from '../lib/ui'
import { getTodayKey } from '../lib/schedule'
import { defaultPayPeriod } from '../../shared/pay-period.mjs'
import { formatWorkMinutes } from '../../shared/work-time.mjs'
import type { ShiftCode } from '../types'
import { PageHead } from '../components/PageHead'

type EmploymentFilter = 'all' | '정규직' | '계약직'
type AttendanceRow = {
  employeeId: number | null
  employeeName: string
  employmentType?: '정규직' | '계약직' | null
  date: string
  scheduledCode: ShiftCode | null
  plannedCode?: ShiftCode | null
  actualShiftEdited?: boolean
  expectedStart: string | null
  expectedEnd: string | null
  actualStart: string | null
  actualEnd: string | null
  actualEndNextDay?: boolean
  actualOvertimeMinutes?: number
  partTimeEmployee?: boolean
  breakMinutes?: number
  plannedWorkMinutes?: number | null
  actualWorkMinutes?: number | null
  status: string
  overtimeMinutes: number
  severity: 'ok' | 'info' | 'warning' | 'critical'
}
type OvertimeRow = { employeeId: number | null; employeeName: string; employmentType?: '정규직' | '계약직' | null; date: string; scheduledCode: AttendanceRow['scheduledCode']; expectedEnd: string | null; actualEnd: string | null; actualEndNextDay?: boolean; minutes: number }
type ActualShift = { employeeId: number; date: string; code: NonNullable<AttendanceRow['scheduledCode']> }
type SavedReport = { id: number; fileName: string; createdAt: string; fromDate: string; toDate: string; importedRows: number }
type AttendanceResult = {
  reportId?: number
  fileName?: string
  mode?: 'query'
  employmentType?: EmploymentFilter
  missingDates?: string[]
  from: string
  to: string
  importedRows: number
  graceMinutes?: number
  overtimeThresholdMinutes: number
  overtimeRoundMinutes?: number
  counts: { compared: number; normal: number; needsReview: number; inProgress: number; unexpectedWork: number; unmatched: number; overtime: number; overtimeMinutes: number }
  rows: AttendanceRow[]
  overtime: OvertimeRow[]
  actualShifts?: ActualShift[]
  unmatched: { name: string; date: string; checkIn: string | null; checkOut: string | null; reason: string }[]
}

const shiftNames: Record<NonNullable<AttendanceRow['scheduledCode']>, string> = { open: '오픈', close: '마감', full: '종일', off: '휴무', partTime: '파트타임' }
const dateLabel = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' })
const pendingUploadKey = 'pending'

function openPendingUploadDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('attendance-upload-cache', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('uploads')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('근태 파일 저장소를 열지 못했습니다.'))
  })
}

async function storePendingUpload(file: File | null): Promise<void> {
  const database = await openPendingUploadDb()
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction('uploads', 'readwrite')
    const store = transaction.objectStore('uploads')
    if (!file) store.delete(pendingUploadKey)
    else store.put({ name: file.name, type: file.type, lastModified: file.lastModified, blob: file }, pendingUploadKey)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error ?? new Error('근태 파일을 저장하지 못했습니다.'))
    transaction.onabort = () => reject(transaction.error ?? new Error('근태 파일 저장이 취소됐습니다.'))
  }).finally(() => database.close())
}

async function readPendingUpload(): Promise<File | null> {
  const database = await openPendingUploadDb()
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('uploads', 'readonly')
    const request = transaction.objectStore('uploads').get(pendingUploadKey)
    request.onsuccess = () => {
      const saved = request.result as { name?: string; type?: string; lastModified?: number; blob?: Blob } | undefined
      resolve(saved?.blob instanceof Blob && saved.name
        ? new File([saved.blob], saved.name, { type: saved.type ?? '', lastModified: saved.lastModified ?? Date.now() })
        : null)
    }
    request.onerror = () => reject(request.error ?? new Error('저장된 근태 파일을 읽지 못했습니다.'))
    transaction.oncomplete = () => database.close()
    transaction.onerror = () => { database.close(); reject(transaction.error ?? new Error('저장된 근태 파일을 읽지 못했습니다.')) }
  })
}

export function AttendancePage({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) {
  const [file, setFile] = useState<File | null>(null)
  const [uploadSaved, setUploadSaved] = useState(false)
  const [graceMinutes, setGraceMinutes] = useState(5)
  const [overtimeThresholdMinutes, setOvertimeThresholdMinutes] = useState(30)
  const [overtimeRoundMinutes, setOvertimeRoundMinutes] = useState(30)
  const [uploadMonth, setUploadMonth] = useState('')
  const [employmentFilter, setEmploymentFilter] = useState<EmploymentFilter>('all')
  const [rangeFrom, setRangeFrom] = useState('')
  const [rangeTo, setRangeTo] = useState('')
  const [payMonth, setPayMonth] = useState(() => getTodayKey().slice(0, 7))
  const [actualDraft, setActualDraft] = useState<ActualShift[]>([])
  const [result, setResult] = useState<AttendanceResult | null>(null)
  const [reports, setReports] = useState<SavedReport[]>([])
  const [selectedReportId, setSelectedReportId] = useState('')
  const [loadingSaved, setLoadingSaved] = useState(true)
  const [busy, setBusy] = useState(false)
  const [recompareBusy, setRecompareBusy] = useState(false)
  const [queryBusy, setQueryBusy] = useState(false)
  const [exportBusy, setExportBusy] = useState(false)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState<'all' | 'review'>('all')
  const [dateFilter, setDateFilter] = useState('all')

  const scopedResult = useMemo(() => {
    if (!result) return null
    const from = rangeFrom && rangeFrom > result.from ? rangeFrom : result.from
    const to = rangeTo && rangeTo < result.to ? rangeTo : result.to
    const inRange = (date: string) => (!rangeFrom || date >= rangeFrom) && (!rangeTo || date <= rangeTo)
    const inGroup = (type?: '정규직' | '계약직' | null) => employmentFilter === 'all' || type === employmentFilter
    const rows = result.rows.filter(row => inRange(row.date) && inGroup(row.employmentType))
    const overtime = result.overtime.filter(row => inRange(row.date) && inGroup(row.employmentType))
    const unmatched = employmentFilter === 'all' ? result.unmatched.filter(row => inRange(row.date)) : []
    const counts = {
      compared: rows.filter(row => row.scheduledCode && row.scheduledCode !== 'off').length,
      normal: rows.filter(row => row.severity === 'ok').length,
      needsReview: rows.filter(row => ['warning', 'critical'].includes(row.severity)).length,
      inProgress: rows.filter(row => row.status.includes('근무 중')).length,
      unexpectedWork: rows.filter(row => row.status.includes('휴무일 출근') || row.status.includes('근무표 미편성')).length,
      unmatched: unmatched.length,
      overtime: overtime.length,
      overtimeMinutes: overtime.reduce((sum, row) => sum + row.minutes, 0),
    }
    return { ...result, from, to, rows, overtime, unmatched, counts }
  }, [result, rangeFrom, rangeTo, employmentFilter])
  useEffect(() => {
    setDateFilter('all')
    setActualDraft(result?.actualShifts ?? [])
    if (result) {
      setRangeFrom(result.from)
      setRangeTo(result.to)
      if (result.employmentType) setEmploymentFilter(result.employmentType)
    }
  }, [result])
  const actualByCell = useMemo(() => new Map(actualDraft.map(item => [`${item.employeeId}:${item.date}`, item.code])), [actualDraft])
  const sortActual = (items: ActualShift[]) => [...items].sort((a, b) => a.date.localeCompare(b.date) || a.employeeId - b.employeeId)
  const hasUnsavedActual = JSON.stringify(sortActual(actualDraft)) !== JSON.stringify(sortActual(result?.actualShifts ?? []))
  useEffect(() => {
    onDirtyChange(hasUnsavedActual)
    if (!hasUnsavedActual) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => { window.removeEventListener('beforeunload', warn); onDirtyChange(false) }
  }, [hasUnsavedActual, onDirtyChange])
  const dates = useMemo(() => [...new Set(scopedResult?.rows.map(row => row.date) ?? [])], [scopedResult])
  const overtimePeople = useMemo(() => {
    const people = new Map<number, { employeeId: number; employeeName: string; count: number }>()
    for (const row of scopedResult?.overtime ?? []) {
      if (row.employeeId === null) continue
      const person = people.get(row.employeeId) ?? { employeeId: row.employeeId, employeeName: row.employeeName, count: 0 }
      person.count++
      people.set(row.employeeId, person)
    }
    return [...people.values()]
  }, [scopedResult])
  const visibleRows = useMemo(() => (scopedResult?.rows ?? []).filter(row =>
    (filter === 'all' || ['warning', 'critical'].includes(row.severity) || (row.overtimeMinutes > 0 && row.overtimeMinutes >= (scopedResult?.overtimeThresholdMinutes ?? 30)))
    && (dateFilter === 'all' || row.date === dateFilter),
  ), [scopedResult, filter, dateFilter])

  // 이력을 빠르게 바꿔 고를 때 늦게 도착한 결과가 덮어쓰지 않게 한다.
  const reportTicket = useRef(0)
  const loadSavedReport = async (id?: number | string) => {
    const mine = ++reportTicket.current
    const savedReports = await api<SavedReport[]>('/api/attendance/reports')
    if (mine !== reportTicket.current) return
    setReports(savedReports)
    const targetId = id ? String(id) : String(savedReports[0]?.id ?? '')
    if (!targetId) { setSelectedReportId(''); setResult(null); return }
    const saved = await api<{ result: AttendanceResult }>(`/api/attendance/reports/${targetId}`)
    if (mine !== reportTicket.current) return
    setSelectedReportId(targetId)
    setResult(saved.result)
    if (saved.result.graceMinutes !== undefined) setGraceMinutes(saved.result.graceMinutes)
    if (saved.result.overtimeThresholdMinutes !== undefined) setOvertimeThresholdMinutes(saved.result.overtimeThresholdMinutes)
    if (saved.result.overtimeRoundMinutes !== undefined) setOvertimeRoundMinutes(saved.result.overtimeRoundMinutes)
    setDateFilter('all')
  }
  const openReport = async (id: string) => {
    if (hasUnsavedActual && !await askConfirm({ title: '저장하지 않은 실근무 수정이 있습니다', message: '다른 이력을 열면 수정한 내용이 사라집니다.', confirmLabel: '다른 이력 열기', tone: 'danger' })) return
    setLoadingSaved(true)
    setError('')
    try { await loadSavedReport(id) }
    catch (cause) { setError(messageOf(cause, '근태 이력을 불러오지 못했습니다.')) }
    finally { setLoadingSaved(false) }
  }

  const queryPeriod = async ({ from, to, employmentType, actualShifts }: { from: string; to: string; employmentType: EmploymentFilter; actualShifts?: ActualShift[] }) => {
    if (!from || !to || from > to || queryBusy || busy || loadingSaved || recompareBusy) return
    setQueryBusy(true)
    setError('')
    try {
      const comparison = await api<AttendanceResult>('/api/attendance/query', {
        method: 'POST',
        body: JSON.stringify({ from, to, employmentType, graceMinutes, overtimeThresholdMinutes, overtimeRoundMinutes, ...(actualShifts ? { actualShifts } : {}) }),
      })
      setEmploymentFilter(employmentType)
      setResult(comparison)
      toast(actualShifts ? '실제 근무를 저장하고 다시 계산했습니다.' : `${from} ~ ${to} 기간을 조회했습니다.`)
    } catch (cause) {
      setError(messageOf(cause, '기간 근태를 조회하지 못했습니다.'))
    } finally {
      setQueryBusy(false)
    }
  }

  const recompareSavedReport = async (actualShifts?: ActualShift[]) => {
    if (result?.mode === 'query') {
      await queryPeriod({ from: result.from, to: result.to, employmentType: employmentFilter, actualShifts })
      return
    }
    if (!selectedReportId || recompareBusy || busy || loadingSaved || queryBusy) return
    setRecompareBusy(true)
    setError('')
    try {
      const comparison = await api<AttendanceResult>(`/api/attendance/reports/${selectedReportId}/recompare`, {
        method: 'POST', body: JSON.stringify({ graceMinutes, overtimeThresholdMinutes, overtimeRoundMinutes, ...(actualShifts ? { actualShifts } : {}) }),
      })
      setSelectedReportId(String(comparison.reportId))
      setResult(comparison)
      await loadSavedReport(comparison.reportId)
      toast(actualShifts ? '실제 근무를 저장하고 다시 계산했습니다.' : '현재 근무표로 다시 비교했습니다.')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '근태 재비교 중 오류가 발생했습니다.')
    } finally {
      setRecompareBusy(false)
    }
  }

  useEffect(() => {
    let active = true
    void readPendingUpload()
      .then(savedFile => {
        if (active && savedFile) { setFile(savedFile); setUploadSaved(true) }
      })
      .catch(() => { if (active) setError('이 브라우저에 저장한 근태 파일을 불러오지 못했습니다. 파일을 다시 선택해 주세요.') })
    void api<SavedReport[]>('/api/attendance/reports')
      .then(async savedReports => {
        if (!active) return
        setReports(savedReports)
        const latestId = savedReports[0]?.id
        if (!latestId) return
        setSelectedReportId(String(latestId))
        const saved = await api<{ result: AttendanceResult }>(`/api/attendance/reports/${latestId}`)
        if (active) {
          setResult(saved.result)
          setGraceMinutes(saved.result.graceMinutes ?? 5)
          setOvertimeThresholdMinutes(saved.result.overtimeThresholdMinutes ?? 30)
          setOvertimeRoundMinutes(saved.result.overtimeRoundMinutes ?? 30)
        }
      })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '저장된 근태 이력을 불러오지 못했습니다.') })
      .finally(() => { if (active) setLoadingSaved(false) })
    return () => { active = false }
  }, [])

  const chooseFile = (next: File | null) => {
    setError('')
    if (!next) {
      setFile(null)
      setUploadSaved(false)
      void storePendingUpload(null).catch(() => setError('저장된 근태 파일을 지우지 못했습니다.'))
      return
    }
    if (!/\.xlsx?$/i.test(next.name)) { setFile(null); setError('.xls 또는 .xlsx 근태등록 파일을 선택해 주세요.'); return }
    if (next.size > 10 * 1024 * 1024) { setFile(null); setError('파일은 10MB 이하만 올릴 수 있습니다.'); return }
    setFile(next)
    setUploadSaved(false)
    void storePendingUpload(next)
      .then(() => setUploadSaved(true))
      .catch(() => setError('파일을 이 브라우저에 저장하지 못했습니다. 저장 공간을 확인하거나 다시 선택해 주세요.'))
  }

  const compare = async () => {
    if (!file || busy || recompareBusy || loadingSaved) return
    setBusy(true)
    setError('')
    try {
      const comparison = await api<AttendanceResult>(`/api/attendance/compare?graceMinutes=${graceMinutes}&overtimeThresholdMinutes=${overtimeThresholdMinutes}&overtimeRoundMinutes=${overtimeRoundMinutes}${uploadMonth ? `&month=${encodeURIComponent(uploadMonth)}` : ''}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
        body: file,
      })
      setSelectedReportId(String(comparison.reportId))
      setResult(comparison)
      setDateFilter('all')
      await storePendingUpload(null).catch(() => { /* 비교는 끝났으므로 임시 파일 정리 실패는 무시한다. */ })
      setFile(null)
      setUploadSaved(false)
      await loadSavedReport(comparison.reportId)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '근태 비교 중 오류가 발생했습니다.')
    } finally {
      setBusy(false)
    }
  }

  const downloadOvertimeSheet = async (employeeId?: number, format: 'xlsx' | 'hwpx' = 'xlsx') => {
    if (!scopedResult?.overtime.length || exportBusy || hasUnsavedActual) return
    setExportBusy(true)
    setError('')
    try {
      const response = await request(format === 'hwpx' ? '/api/attendance/overtime-hwpx' : '/api/attendance/overtime-sheet', {
        method: 'POST',
        body: JSON.stringify({ from: scopedResult.from, to: scopedResult.to, overtime: scopedResult.overtime, ...(employeeId === undefined ? {} : { employeeId }) }),
      })
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      const extension = format === 'xlsx' ? 'xlsx' : response.headers.get('content-type')?.includes('application/zip') ? 'zip' : 'hwpx'
      const groupPrefix = employmentFilter === 'all' ? '' : `${employmentFilter}_`
      anchor.download = `시간외근무명령부_${groupPrefix}${scopedResult.from}_${scopedResult.to}.${extension}`
      anchor.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '시간외 근무 기록부를 만들지 못했습니다.')
    } finally {
      setExportBusy(false)
    }
  }

  return <>
    <PageHead title="근태 모니터링" description="지문 근태 파일을 근무표와 비교해 확인할 항목을 찾습니다."/>

    <section className="panel pad attendance-upload">
      <div className="section-head"><div><h2>근태 파일 비교</h2><p className="muted small">구형 엑셀 .xls와 .xlsx를 지원합니다. 선택한 파일은 이 브라우저에 임시 저장되고, 비교 이력은 최근 24개까지 표시됩니다. 급여용 출퇴근 기록은 따로 보관됩니다.</p></div></div>
      <div className="attendance-controls">
        <label className="field attendance-file">근태등록 엑셀 파일
          <input type="file" disabled={busy || loadingSaved} accept=".xls,.xlsx,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={event => chooseFile(event.currentTarget.files?.[0] ?? null)}/>
        </label>
        <label className="field">비교할 월 <span className="muted small">선택</span>
          <input type="month" value={uploadMonth} onChange={event => setUploadMonth(event.target.value)}/>
        </label>
        <label className="field attendance-grace">지각·조기퇴근 허용
          <span className="unit"><input type="number" min={0} max={60} value={graceMinutes} onChange={event => setGraceMinutes(Math.max(0, Math.min(60, Number(event.target.value) || 0)))}/>분</span>
        </label>
        <label className="field attendance-overtime-threshold">시간외 근무표 기준
          <span className="unit"><input type="number" min={0} max={240} step={5} value={overtimeThresholdMinutes} onChange={event => setOvertimeThresholdMinutes(Math.max(0, Math.min(240, Number(event.target.value) || 0)))}/>분</span>
        </label>
        <label className="field">시간외 분 단위 버림
          <span className="unit"><input type="number" min={0} max={240} step={5} value={overtimeRoundMinutes} onChange={event => setOvertimeRoundMinutes(Math.max(0, Math.min(240, Number(event.target.value) || 0)))}/>분</span>
        </label>
        <button className="btn btn-primary attendance-submit" type="button" disabled={!file || busy || loadingSaved || recompareBusy || queryBusy || hasUnsavedActual} onClick={() => void compare()}>{busy ? '근무표와 비교 중…' : '근태 비교'}</button>
      </div>
      {file && <div className="attendance-selected"><span><b>{file.name}</b><small>{(file.size / 1024).toFixed(1)}KB{uploadSaved ? ' · 이 브라우저에 저장됨' : ''}</small></span><button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => chooseFile(null)}>파일 변경</button></div>}
      {reports.length > 0 && <label className="field attendance-history">저장된 비교 이력
        <select disabled={busy || loadingSaved || recompareBusy || queryBusy} value={selectedReportId} onChange={event => void openReport(event.target.value)}>
          {reports.map(report => <option key={report.id} value={report.id}>{report.fromDate} ~ {report.toDate} · {report.fileName} · {new Date(report.createdAt).toLocaleString('ko-KR')}</option>)}
        </select>
      </label>}
      {reports.length > 0 && <div className="attendance-selected"><span><b>선택한 출퇴근 기록 재비교</b><small>현재 계획표와 저장된 실제 근무 수정, 위의 기준으로 새 이력을 만듭니다.</small></span><button className="btn btn-sm" type="button" disabled={!selectedReportId || busy || loadingSaved || recompareBusy || queryBusy || hasUnsavedActual} onClick={() => void recompareSavedReport()}>{recompareBusy ? '현재 근무표로 다시 계산 중…' : '현재 근무표로 재비교'}</button></div>}
      {error && <div className="alert alert-error" role="alert"><p>{error}</p></div>}
      {loadingSaved && <p className="muted small attendance-note">저장된 근태 이력을 불러오는 중…</p>}
      <p className="muted small attendance-note">비교할 월을 선택하면 파일에 있는 해당 월의 첫날부터 마지막 날까지 비교합니다. 비워두면 파일의 전체 기간을 비교합니다. 파일에 없는 기간은 비교하지 않습니다. 선택한 파일은 새로고침 후에도 이 브라우저에서 이어서 사용할 수 있습니다. 시간외 분은 설정한 단위로 버림 처리하며 0분이면 원래 분을 유지합니다. 실제 일정이 과거 근무표와 다르면 운영 설정에서 해당 날짜를 수정 허용한 뒤 근무표를 고쳐 다시 비교하세요.</p>
    </section>

    {(result || reports.length > 0) && <section className="panel pad attendance-month-select">
      <div className="section-head"><div><h2>근태 비교 · 시간외 조회 조건</h2><p className="muted small">채용 구분과 기간을 고르면 아래 요약, 비교 결과, 시간외 내역과 다운로드에 바로 반영됩니다. 여러 번 올린 출퇴근 기록을 이어서 보려면 ‘저장된 기록으로 기간 조회’ 또는 급여기간 버튼을 누르세요.</p></div></div>
      <div className="attendance-controls">
        <label className="field">채용 구분
          <select value={employmentFilter} disabled={busy || queryBusy} onChange={event => {
            const next = event.target.value as EmploymentFilter
            setEmploymentFilter(next)
            if (result?.mode === 'query') void queryPeriod({ from: rangeFrom || result.from, to: rangeTo || result.to, employmentType: next })
          }}>
            <option value="all">전체 직원</option>
            <option value="정규직">정규직</option>
            <option value="계약직">계약직</option>
          </select>
        </label>
        <label className="field">기간 시작<input type="date" value={rangeFrom} disabled={busy || queryBusy} onChange={event => setRangeFrom(event.target.value)}/></label>
        <label className="field">기간 종료<input type="date" value={rangeTo} disabled={busy || queryBusy} min={rangeFrom} onChange={event => setRangeTo(event.target.value)}/></label>
        <button className="btn btn-primary attendance-submit" type="button" disabled={!rangeFrom || !rangeTo || rangeFrom > rangeTo || busy || loadingSaved || recompareBusy || queryBusy || hasUnsavedActual} onClick={() => void queryPeriod({ from: rangeFrom, to: rangeTo, employmentType: employmentFilter })}>{queryBusy ? '조회 중…' : '저장된 기록으로 기간 조회'}</button>
      </div>
      <div className="attendance-controls">
        <label className="field">급여 대상 월<input type="month" value={payMonth} disabled={busy || queryBusy} onChange={event => setPayMonth(event.target.value)}/></label>
        <button className="btn" type="button" disabled={!payMonth || busy || loadingSaved || recompareBusy || queryBusy || hasUnsavedActual} onClick={() => {
          const period = defaultPayPeriod(payMonth, '정규직')
          setRangeFrom(period.from); setRangeTo(period.to)
          void queryPeriod({ ...period, employmentType: '정규직' })
        }}>정규직 급여기간 조회 ({payMonth ? `${defaultPayPeriod(payMonth, '정규직').from.slice(5)}~${defaultPayPeriod(payMonth, '정규직').to.slice(5)}` : '전월'})</button>
        <button className="btn" type="button" disabled={!payMonth || busy || loadingSaved || recompareBusy || queryBusy || hasUnsavedActual} onClick={() => {
          const period = defaultPayPeriod(payMonth, '계약직')
          setRangeFrom(period.from); setRangeTo(period.to)
          void queryPeriod({ ...period, employmentType: '계약직' })
        }}>계약직 급여기간 조회 ({payMonth ? `${defaultPayPeriod(payMonth, '계약직').from.slice(5)}~${defaultPayPeriod(payMonth, '계약직').to.slice(5)}` : '전월20~당월20'})</button>
        {result?.mode === 'query' && selectedReportId && <button className="btn btn-ghost" type="button" disabled={busy || loadingSaved || recompareBusy || queryBusy || hasUnsavedActual} onClick={() => void openReport(selectedReportId)}>업로드 이력으로 돌아가기</button>}
      </div>
      {result?.mode === 'query' && (result.missingDates?.length ?? 0) > 0 && <details><summary className="muted small">선택한 기간 중 출퇴근 기록이 없는 날 {result.missingDates!.length}일</summary><p className="muted small">{result.missingDates!.join(', ')}</p></details>}
    </section>}

    {scopedResult && <>
      <section className="attendance-summary" aria-label="근태 비교 요약">
        <div className="panel attendance-stat"><span>비교 기간</span><strong>{scopedResult.from === scopedResult.to ? dateLabel(scopedResult.from) : `${scopedResult.from} ~ ${scopedResult.to}`}</strong><small>{employmentFilter === 'all' ? '전체' : employmentFilter} · 근무 예정 {scopedResult.counts.compared}건</small></div>
        <div className="panel attendance-stat"><span>정상</span><strong>{scopedResult.counts.normal}<small>건</small></strong></div>
        <div className={`panel attendance-stat ${scopedResult.counts.needsReview ? 'has-warning' : ''}`}><span>확인 필요</span><strong>{scopedResult.counts.needsReview}<small>건</small></strong></div>
        <div className="panel attendance-stat"><span>근무 중</span><strong>{scopedResult.counts.inProgress}<small>명</small></strong></div>
        <div className={`panel attendance-stat ${scopedResult.counts.unexpectedWork ? 'has-warning' : ''}`}><span>예정 외 출근</span><strong>{scopedResult.counts.unexpectedWork}<small>건</small></strong></div>
        <div className={`panel attendance-stat ${scopedResult.counts.unmatched ? 'has-warning' : ''}`}><span>직원 미매칭</span><strong>{scopedResult.counts.unmatched}<small>명</small></strong></div>
        <div className={`panel attendance-stat ${scopedResult.counts.overtime ? 'has-warning' : ''}`}><span>시간외 근무</span><strong>{scopedResult.counts.overtime}<small>건</small></strong><small>총 {scopedResult.counts.overtimeMinutes}분</small></div>
      </section>

      <section className="panel attendance-results">
        <div className="section-head attendance-result-head">
          <div><h2>근태 비교 결과 <span className="count">{visibleRows.length}</span></h2><p className="muted small">계획과 실제 근무가 다르면 실제 근무를 선택하고 저장하세요. 저장하면 시간외를 다시 계산하며 계획표는 유지됩니다. 휴무일 출근은 시간외 자동 산정 대상이 아니므로 별도 확인이 필요합니다.</p></div>
          <p className="muted small" role="status">{hasUnsavedActual
            ? '저장하지 않은 실근무 수정이 있습니다. 저장하면 월간 근무표와 내보내기에 반영됩니다.'
            : `이 비교 결과에 실근무 수정 ${(scopedResult.actualShifts ?? []).filter(shift => shift.date >= scopedResult.from && shift.date <= scopedResult.to).length}건 반영`}</p>
          {hasUnsavedActual && <button className="btn btn-primary btn-sm" type="button" disabled={busy || loadingSaved || recompareBusy || queryBusy} onClick={() => void recompareSavedReport(actualDraft)}>{recompareBusy || queryBusy ? '저장 및 재계산 중…' : '실제 근무 저장 및 재계산'}</button>}
          {scopedResult.overtime.length > 0 && <button className="btn btn-primary btn-sm" type="button" disabled={exportBusy || hasUnsavedActual} onClick={() => void downloadOvertimeSheet()}>{exportBusy ? '기록부 만드는 중…' : `시간외 근무 기록부 엑셀 다운로드 (${scopedResult.overtime.length}건)`}</button>}
          {scopedResult.overtime.length > 0 && <button className="btn btn-sm" type="button" disabled={exportBusy || hasUnsavedActual} onClick={() => void downloadOvertimeSheet(undefined, 'hwpx')}>시간외근무명령부 한글 다운로드</button>}
          <div className="attendance-filters">
            <label className="field">결과 보기<select value={filter} onChange={event => setFilter(event.target.value as typeof filter)}><option value="all">전체 결과</option><option value="review">확인 필요</option></select></label>
            {dates.length > 1 && <label className="field">날짜<select value={dateFilter} onChange={event => setDateFilter(event.target.value)}><option value="all">전체 기간</option>{dates.map(date => <option key={date} value={date}>{dateLabel(date)}</option>)}</select></label>}
          </div>
        </div>
        {visibleRows.length ? <div className="table-wrap"><table className="data-table attendance-table">
          <thead><tr><th scope="col">날짜</th><th scope="col">직원</th><th scope="col">근무 계획</th><th scope="col">실제 근무</th><th scope="col">지문 기록</th><th scope="col">판정</th></tr></thead>
          <tbody>{visibleRows.map((row, index) => <tr key={`${row.date}:${row.employeeId ?? row.employeeName}:${index}`}>
            <td>{dateLabel(row.date)}</td><th scope="row">{row.employeeName}</th>
            <td>{(row.plannedCode === undefined ? row.scheduledCode : row.plannedCode) ? shiftNames[(row.plannedCode === undefined ? row.scheduledCode : row.plannedCode)!] : '근무표 없음'}</td>
            <td>{row.employeeId !== null ? <><select aria-label={`${row.employeeName} ${row.date} 실제 근무`} value={actualByCell.get(`${row.employeeId}:${row.date}`) ?? 'planned'} disabled={busy || loadingSaved || recompareBusy || queryBusy} onChange={event => { const value = event.target.value; setActualDraft(current => { const other = current.filter(item => item.employeeId !== row.employeeId || item.date !== row.date); return value === 'planned' ? other : [...other, { employeeId: row.employeeId!, date: row.date, code: value as ActualShift['code'] }] }) }}><option value="planned">계획대로</option>{!row.partTimeEmployee && row.plannedCode !== 'partTime' && row.scheduledCode !== 'partTime' && <><option value="open">오픈</option><option value="close">마감</option><option value="full">종일</option></>}<option value="off">휴무</option></select><small>{row.actualShiftEdited ? '저장된 실제 근무' : '계획 기준'}{row.expectedStart && row.expectedEnd ? ` · ${row.expectedStart}–${row.expectedEnd}` : ''}</small>{row.breakMinutes != null && <small>휴게 {row.breakMinutes}분{row.actualWorkMinutes != null ? ` · 실근로 ${formatWorkMinutes(row.actualWorkMinutes)}` : row.plannedWorkMinutes != null ? ` · 계획 ${formatWorkMinutes(row.plannedWorkMinutes)}` : ''}</small>}</> : '직원 확인 필요'}</td>
            <td><span>출근 {row.actualStart ?? '—'}</span><small>퇴근 {row.actualEnd ? `${row.actualEndNextDay ? '익일 ' : ''}${row.actualEnd}` : '—'}</small></td>
            <td><span className={`attendance-status status-${row.severity}`}>{row.status}</span>{(row.actualOvertimeMinutes ?? row.overtimeMinutes) > row.overtimeMinutes && <small>실제 초과 {(row.actualOvertimeMinutes ?? row.overtimeMinutes)}분 · 반영 {row.overtimeMinutes}분</small>}</td>
          </tr>)}</tbody>
        </table></div> : <p className="attendance-empty">{filter === 'review' ? '선택한 조건에 확인할 항목이 없습니다.' : '표시할 근태 비교 결과가 없습니다.'}</p>}
      </section>

      {scopedResult.overtime.length > 0 && <section className="panel pad attendance-overtime-people">
        <h2>개인별 시간외 근무 기록부</h2>
        <ul>{overtimePeople.map(person => <li key={person.employeeId}><span><b>{person.employeeName}</b><small>{person.count}건</small></span><button className="btn btn-sm" type="button" disabled={exportBusy || hasUnsavedActual} onClick={() => void downloadOvertimeSheet(person.employeeId)}>{person.employeeName} 엑셀</button><button className="btn btn-sm" type="button" disabled={exportBusy || hasUnsavedActual} onClick={() => void downloadOvertimeSheet(person.employeeId, 'hwpx')}>{person.employeeName} 한글</button></li>)}</ul>
      </section>}

      {scopedResult.unmatched.length > 0 && <section className="panel pad attendance-unmatched">
        <h2>직원 이름 확인 <span className="count">{scopedResult.unmatched.length}</span></h2>
        <p className="muted small">근무표 직원과 이름이 일치하지 않는 지문 기록입니다. 직원 이름이 같거나 다른 경우 직원 목록과 원본 파일을 확인해 주세요.</p>
        <ul>{scopedResult.unmatched.map((row, index) => <li key={`${row.date}:${row.name}:${index}`}><b>{row.name}</b><span>{dateLabel(row.date)} · 출근 {row.checkIn ?? '—'} · 퇴근 {row.checkOut ?? '—'}</span><small>{row.reason}</small></li>)}</ul>
      </section>}
    </>}
  </>
}
