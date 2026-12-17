import './test-clock.js'
import { after, before, test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import * as XLSX from '@e965/xlsx'

let child, folder, baseUrl, cookie
const test = (name, fn) => nodeTest(name, { skip: !process.env.TEST_DATABASE_URL }, fn)
const systemNode = process.platform === 'win32' ? path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe') : process.execPath
async function call(url, method = 'GET', body, auth = true) {
  const response = await fetch(baseUrl + url, { method, headers: { 'Content-Type': 'application/json', ...(auth && cookie ? { Cookie: cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, data: response.status === 204 ? null : await response.json(), cookie: response.headers.getSetCookie().at(-1)?.split(';')[0] }
}
async function callRaw(url, method, body, headers = {}, auth = true) {
  const response = await fetch(baseUrl + url, { method, headers: { ...(auth && cookie ? { Cookie: cookie } : {}), ...headers }, ...(method === 'GET' ? {} : { body }) })
  return { status: response.status, data: response.status === 204 ? null : await response.json(), cookie: response.headers.getSetCookie().at(-1)?.split(';')[0] }
}
before(async () => {
  if (!process.env.TEST_DATABASE_URL) return
  folder = await mkdtemp(path.join(os.tmpdir(), 'shift-planner-api-test-'))
  const employees = Array.from({ length: 7 }, (_, index) => ({ name: `테스트 직원${index + 1}`, employmentType: index < 3 ? '정규직' : '계약직' }))
  await writeFile(path.join(folder, 'initial-employees.json'), JSON.stringify(employees))
  child = spawn(existsSync(systemNode) ? systemNode : process.execPath, ['--import', './server/test-clock.js', 'server/index.js'], { env: { ...process.env, MAIL_DRY_RUN: '1', PLANNER_POLISH_SECONDS: '8', DATABASE_URL: process.env.TEST_DATABASE_URL, DATA_DIR: folder, PORT: '0', HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Test server did not start')), 30000)
    child.stdout.on('data', buffer => { const match = buffer.toString().match(/http:\/\/127\.0\.0\.1:(\d+)/); if (match) { baseUrl = `http://127.0.0.1:${match[1]}`; clearTimeout(timer); resolve() } })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Test server exited: ${code}`)) })
    child.once('error', error => { clearTimeout(timer); reject(error) })
  })
  const result = await call('/api/auth/setup', 'POST', { username: 'testadmin', password: 'test-password-only-admin' }, false)
  assert.equal(result.status, 201, result.data.error)
  cookie = result.cookie
})
after(async () => {
  if (child?.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited }
  if (folder?.startsWith(path.join(os.tmpdir(), 'shift-planner-api-test-'))) await rm(folder, { recursive: true, force: true })
})
test('invalid calendar dates return 400', async () => {
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date: '2026-02-30', code: 'off' })).status, 400)
  assert.equal((await call('/api/requests', 'POST', { employeeId: 1, dates: ['2026-02-30'] })).status, 400)
})
test('관리자는 확인 항목을 검토한 뒤에만 근무표를 확정할 수 있다', async () => {
  const month = '2099-12'
  const first = await call('/api/shifts/confirm', 'POST', { month })
  assert.equal(first.status, 409)
  assert.ok(first.data.problems.length)
  assert.equal((await call('/api/shifts/confirm', 'POST', { month, acknowledgement: 'invalid' })).status, 409)
  assert.equal((await call('/api/shifts/confirm', 'POST', { month, acknowledgement: first.data.acknowledgement })).status, 200)
  assert.ok((await call('/api/settings')).data.confirmedMonths.includes(month))
})
test('store duties are saved by date and split into morning and afternoon', async () => {
  const date = '2098-11-03'
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'open' })).status, 200)
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 2, date, code: 'close' })).status, 200)
  assert.equal((await call(`/api/store-duties/${date}`, 'PUT', { period: 'afternoon', employeeId: 1 })).status, 400)
  const morning = await call(`/api/store-duties/${date}`, 'PUT', { period: 'morning', employeeId: 1 })
  assert.equal(morning.status, 200)
  assert.equal(morning.data.morning, 1)
  assert.equal(morning.data.afternoon, null)
  const afternoon = await call(`/api/store-duties/${date}`, 'PUT', { period: 'afternoon', employeeId: 2 })
  assert.equal(afternoon.status, 200)
  assert.deepEqual(afternoon.data, { morning: 1, afternoon: 2 })
  assert.equal((await call('/api/settings')).data.storeDuties[date].afternoon, 2)
  const assigned = await call('/api/store-duties/assign', 'POST', { month: date.slice(0, 7) })
  assert.equal(assigned.status, 200)
  assert.deepEqual(assigned.data[date], { morning: 1, afternoon: 2 })
  assert.deepEqual(assigned.data['2098-11-04'], { morning: null, afternoon: null })
  assert.equal((await call(`/api/store-duties/2026-02-30`, 'PUT', { period: 'morning', employeeId: 1 })).status, 400)
})
test('attendance comparisons are saved and can be reopened after a page reload', async () => {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ['이름', '근무일자', '출근', '퇴근'],
    ['테스트 직원1', '2026-10-21', '08:00', '17:45'],
  ]), '근태')
  const bytes = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' })
  const comparison = await callRaw('/api/attendance/compare?graceMinutes=5&overtimeThresholdMinutes=30', 'POST', bytes, {
    'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('10월 근태.xlsx'),
  })
  assert.equal(comparison.status, 200)
  assert.equal(comparison.data.fileName, '10월 근태.xlsx')
  assert.ok(comparison.data.reportId)
  const reports = await call('/api/attendance/reports')
  assert.ok(reports.data.some(report => report.id === comparison.data.reportId && report.fileName === '10월 근태.xlsx'))
  const restored = await call(`/api/attendance/reports/${comparison.data.reportId}`)
  assert.equal(restored.status, 200)
  assert.deepEqual(restored.data.result, Object.fromEntries(Object.entries(comparison.data).filter(([key]) => !['reportId', 'fileName'].includes(key))))
  const revised = await call(`/api/attendance/reports/${comparison.data.reportId}/recompare`, 'POST', { actualShifts: [{ employeeId: 1, date: '2026-10-21', code: 'close' }] })
  assert.equal(revised.status, 200)
  assert.equal(revised.data.rows.find(row => row.employeeId === 1).scheduledCode, 'close')
  assert.deepEqual(revised.data.actualShifts, [{ employeeId: 1, date: '2026-10-21', code: 'close' }])
  const reopened = await call(`/api/attendance/reports/${revised.data.reportId}`)
  assert.deepEqual(reopened.data.result.actualShifts, revised.data.actualShifts)
  const extendedWorkbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(extendedWorkbook, XLSX.utils.aoa_to_sheet([
    ['이름', '근무일자', '출근', '퇴근'],
    ['테스트 직원1', '2026-10-21', '11:00', '20:45'],
    ['테스트 직원1', '2026-10-22', '08:00', '17:45'],
  ]), '근태')
  const extended = await callRaw('/api/attendance/compare', 'POST', XLSX.write(extendedWorkbook, { type: 'buffer', bookType: 'xlsx' }), { 'Content-Type': 'application/octet-stream' })
  assert.equal(extended.status, 200)
  assert.equal(extended.data.rows.find(row => row.employeeId === 1 && row.date === '2026-10-21').scheduledCode, 'close')
  assert.deepEqual(extended.data.actualShifts, revised.data.actualShifts)
  const { default: ExcelJS } = await import('exceljs')
  const exported = await fetch(`${baseUrl}/api/export/schedule.xlsx?months=2026-10&basis=actual`, { headers: { Cookie: cookie } })
  assert.equal(exported.status, 200)
  const actualWorkbook = new ExcelJS.Workbook()
  await actualWorkbook.xlsx.load(Buffer.from(await exported.arrayBuffer()))
  const actualSheet = actualWorkbook.worksheets[0]
  assert.match(actualSheet.getCell('A1').value, /실근무 반영/)
  assert.equal(actualSheet.getCell(5, 23).value, '마')
  assert.equal((await call(`/api/attendance/reports/${comparison.data.reportId}/recompare`, 'POST', { actualShifts: [{ employeeId: 99999, date: '2026-10-21', code: 'open' }] })).status, 400)
  const invalidRecompare = await call(`/api/attendance/reports/${comparison.data.reportId}/recompare`, 'POST', { overtimeRoundMinutes: 241 })
  assert.equal(invalidRecompare.status, 400)
  const recompare = await call(`/api/attendance/reports/${comparison.data.reportId}/recompare`, 'POST', { graceMinutes: 0, overtimeThresholdMinutes: 0, overtimeRoundMinutes: 30 })
  assert.equal(recompare.status, 200)
  assert.notEqual(recompare.data.reportId, comparison.data.reportId)
  assert.match(recompare.data.fileName, /재비교/)
  assert.equal(recompare.data.graceMinutes, 0)
  assert.equal(recompare.data.overtimeRoundMinutes, 30)
  const recompareSaved = await call(`/api/attendance/reports/${recompare.data.reportId}`)
  assert.equal(recompareSaved.status, 200)
  assert.deepEqual(recompareSaved.data.result, Object.fromEntries(Object.entries(recompare.data).filter(([key]) => !['reportId', 'fileName'].includes(key))))
  assert.equal((await call(`/api/attendance/reports/${comparison.data.reportId}`)).status, 200)
})
test('full-day manual assignments are accepted and returned without losing the full code', async () => {
  const date = '2026-10-25'
  const saved = await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'full' })
  assert.equal(saved.status, 200)
  const rows = await call('/api/shifts?month=2026-10')
  assert.ok(rows.data.some(row => row.employeeId === 1 && row.employeeName === '테스트 직원1' && row.employmentType === '정규직' && row.date === date && row.code === 'full'), JSON.stringify(rows.data))
})
test('manual full shifts reject weekdays, contract staff and a second weekly shift', async () => {
  const firstSunday = '2026-11-01'
  const secondSunday = '2026-11-08'
  const weekday = await call('/api/shifts', 'PUT', { employeeId: 1, date: '2026-11-02', code: 'full' })
  assert.equal(weekday.status, 422)
  assert.match(weekday.data.error, /주말 정규직만/)
  const contract = await call('/api/shifts', 'PUT', { employeeId: 4, date: firstSunday, code: 'full' })
  assert.equal(contract.status, 422)
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date: firstSunday, code: 'full' })).status, 200)
  const repeated = await call('/api/shifts', 'PUT', { employeeId: 1, date: '2026-10-31', code: 'full' })
  assert.equal(repeated.status, 422)
  assert.match(repeated.data.error, /한 주에 종일근무를 한 번만/)
  await call('/api/shifts', 'PUT', { employeeId: 1, date: firstSunday, code: '' })
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date: secondSunday, code: 'full' })).status, 200, 'the weekly limit resets on Monday')
  await call('/api/shifts', 'PUT', { employeeId: 1, date: secondSunday, code: '' })
})
test('past dates are frozen unless the manager explicitly allows them in settings', async () => {
  const date = '2026-01-07'
  const blocked = await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'off' })
  assert.equal(blocked.status, 409)
  const settings = (await call('/api/settings')).data
  assert.equal((await call('/api/settings', 'PUT', { ...settings, editablePastShiftDates: [date] })).status, 200)
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'off' })).status, 200)
  assert.equal((await call('/api/shifts/lock-cell', 'POST', { employeeId: 1, date, locked: true })).status, 200)
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'open' })).status, 200, 'explicit past-date permission overrides the cell lock')
  assert.ok((await call('/api/shifts?month=2026-01')).data.some(row => row.employeeId === 1 && row.date === date && row.code === 'open' && !row.locked))
  assert.equal((await call('/api/settings', 'PUT', { ...settings, editablePastShiftDates: [] })).status, 200)
})
test('history restore brings back earlier shifts but never rewrites frozen past dates', async () => {
  const month = '2026-12'
  const date = '2026-12-14'
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'open' })).status, 200)
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'close' })).status, 200)
  const history = (await call(`/api/shifts/history?month=${month}`)).data
  const before = history.find(item => item.action.includes(date))
  assert.ok(before, 'edit should be recorded in history')
  assert.ok(before.createdAt, 'history should expose its createdAt API field')
  const oldest = history.at(-1)
  assert.equal((await call(`/api/shifts/history/${oldest.id}/restore`, 'POST')).status, 200)
  const rows = (await call(`/api/shifts?month=${month}`)).data
  assert.ok(!rows.some(row => row.employeeId === 1 && row.date === date), 'restoring the oldest snapshot clears the cell')
  assert.ok((await call(`/api/shifts/history?month=${month}`)).data.some(item => item.action.startsWith('복원 전 상태')), 'restore itself is recorded')
})
test('history restore keeps frozen past dates untouched', async () => {
  const month = '2026-01'
  const date = '2026-01-12'
  const settings = (await call('/api/settings')).data
  await call('/api/settings', 'PUT', { ...settings, editablePastShiftDates: [date] })
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'open' })).status, 200)
  await call('/api/settings', 'PUT', { ...settings, editablePastShiftDates: [] })
  const target = (await call(`/api/shifts/history?month=${month}`)).data.at(-1)
  const result = await call(`/api/shifts/history/${target.id}/restore`, 'POST')
  assert.equal(result.status, 200)
  assert.ok(result.data.keptPastDates >= 1)
  assert.ok((await call(`/api/shifts?month=${month}`)).data.some(row => row.employeeId === 1 && row.date === date && row.code === 'open'))
})
test('holiday endpoint includes stored custom holidays', async () => {
  const settings = (await call('/api/settings')).data
  assert.equal((await call('/api/settings', 'PUT', { ...settings, additionalHolidays: ['2026-12-31'] })).status, 200)
  const response = await call('/api/holidays?year=2026')
  assert.equal(response.status, 200)
  assert.ok(response.data.some(holiday => holiday.date === '2026-12-31' && holiday.name === '추가 공휴일'))
})
test('employee can submit a request and resubmitting cannot revoke manager approval', async () => {
  const date = '2026-11-18'
  assert.equal((await call('/api/users/employee/1', 'PUT', { username: 'requeststaff', password: 'request-staff-test-pass' })).status, 200)
  const adminCookie = cookie
  const login = await call('/api/auth/login', 'POST', { username: 'requeststaff', password: 'request-staff-test-pass' }, false)
  assert.equal(login.status, 200)
  cookie = login.cookie
  assert.equal((await call('/api/requests', 'POST', { dates: [date] })).status, 201)
  const request = (await call('/api/requests?month=2026-11')).data[0]
  assert.deepEqual({ employeeId: request.employeeId, employeeName: request.employeeName, date: request.date, status: request.status }, { employeeId: 1, employeeName: '테스트 직원1', date, status: 'pending' })

  cookie = adminCookie
  assert.equal((await call(`/api/requests/${request.id}`, 'PATCH', { status: 'approved' })).status, 200)
  cookie = login.cookie
  assert.equal((await call('/api/requests', 'POST', { dates: [date] })).status, 201)
  cookie = adminCookie
  assert.equal((await call('/api/requests?month=2026-11')).data[0].status, 'approved')
})
test('manual assignments below three workers are saved and reported as a validation issue', async () => {
  const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10)
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'open' })).status, 200)
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 2, date, code: 'close' })).status, 200)
  for (const employeeId of [3, 4, 5, 6]) assert.equal((await call('/api/shifts', 'PUT', { employeeId, date, code: 'off' })).status, 200)
  const saved = await call('/api/shifts', 'PUT', { employeeId: 7, date, code: 'off' })
  assert.equal(saved.status, 200)
  const validation = await call(`/api/shifts/validation?month=${date.slice(0, 7)}`)
  assert.ok(validation.data.issues.some(issue => issue.date === date && issue.text.startsWith(`${date} 최소 근무인원 미충족 (`)))
})
test('settings cannot mark an invalid schedule confirmed', async () => {
  await call('/api/settings', 'PUT', { confirmedMonths: ['2026-10'] })
  const settings = await call('/api/settings')
  assert.deepEqual(settings.data.confirmedMonths, [])
  assert.equal((await call('/api/shifts/confirm', 'POST', { month: '2026-10' })).status, 409)
})
test('manager can save date-level produce open exceptions', async () => {
  const settings = (await call('/api/settings')).data
  const date = '2026-11-19'
  assert.equal((await call('/api/settings', 'PUT', { ...settings, produceOpenExceptions: [date] })).status, 200)
  assert.ok((await call('/api/settings')).data.produceOpenExceptions.includes(date))
  assert.equal((await call('/api/settings', 'PUT', { ...settings, produceOpenExceptions: ['2026-11-31'] })).status, 400)
})
test('generation with fewer than three active staff preserves existing assignments', async () => {
  const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10)
  const originals = (await call('/api/employees')).data.filter(employee => [3, 4, 5, 6, 7].includes(employee.id))
  await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'open' })
  for (const employee of originals) await call(`/api/employees/${employee.id}`, 'PUT', { ...employee, employmentType: '계약직', active: false })
  const beforeRows = (await call('/api/shifts?month=2026-10')).data
  try {
    const options = await call('/api/shifts/options', 'POST', { month: '2026-10', mode: 'replace' })
    assert.equal(options.status, 422)
    assert.match(options.data.error, /재직 직원 3명 이상/)
    assert.deepEqual((await call('/api/shifts?month=2026-10')).data, beforeRows)
    const result = await call('/api/shifts/generate', 'POST', { month: '2026-10', mode: 'replace' })
    assert.equal(result.status, 422)
    assert.deepEqual((await call('/api/shifts?month=2026-10')).data, beforeRows)
  } finally {
    for (const employee of originals) assert.equal((await call(`/api/employees/${employee.id}`, 'PUT', employee)).status, 200)
  }
})
test('locking existing shifts protects filled cells while allowing blank cells to be assigned', async () => {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(Date.now() + 7 * 86400000)
  const month = date.slice(0, 7)
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'open' })).status, 200)
  const locked = await call('/api/shifts/lock-existing', 'POST', { month })
  assert.equal(locked.status, 200)
  assert.ok(locked.data.locked >= 1)
  const rows = (await call(`/api/shifts?month=${month}`)).data
  assert.ok(rows.find(row => row.employeeId === 1 && row.date === date).locked)
  const protectedEdit = await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'close' })
  assert.equal(protectedEdit.status, 409)
  assert.match(protectedEdit.data.error, /확정되어 수정할 수 없습니다/)
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 2, date, code: 'close' })).status, 200)
  assert.equal((await call('/api/shifts/generate', 'POST', { month, mode: 'replace' })).status, 409)
})
test('manager can pin one manually selected shift cell for alternative generation', async () => {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(Date.now() + 35 * 86400000)
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'off' })).status, 200)
  assert.equal((await call('/api/shifts/lock-cell', 'POST', { employeeId: 1, date, locked: true })).status, 200)
  let rows = await call(`/api/shifts?month=${date.slice(0, 7)}`)
  assert.equal(rows.data.find(row => row.employeeId === 1 && row.date === date).locked, true)
  assert.equal((await call('/api/shifts/lock-cell', 'POST', { employeeId: 1, date, locked: false })).status, 200)
  rows = await call(`/api/shifts?month=${date.slice(0, 7)}`)
  assert.equal(rows.data.find(row => row.employeeId === 1 && row.date === date).locked, false)
})
test('manager cannot manually assign the same regular employee full shifts on both weekend days', async () => {
  const saturday = '2026-12-05'
  const sunday = '2026-12-06'
  try {
    assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date: saturday, code: 'full' })).status, 200)
    const repeated = await call('/api/shifts', 'PUT', { employeeId: 1, date: sunday, code: 'full' })
    assert.equal(repeated.status, 422)
    assert.match(repeated.data.error, /한 주에 종일근무를 한 번만/)
  } finally {
    await call('/api/shifts', 'PUT', { employeeId: 1, date: saturday, code: '' })
    await call('/api/shifts', 'PUT', { employeeId: 1, date: sunday, code: '' })
  }
})
test('하루에 한 명만 종일근무할 수 있다', async () => {
  const date = '2026-12-19'
  try {
    assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'full' })).status, 200)
    const conflict = await call('/api/shifts', 'PUT', { employeeId: 2, date, code: 'full' })
    assert.equal(conflict.status, 422)
    assert.match(conflict.data.error, /하루에 종일근무는 한 명만/)
    assert.match(conflict.data.error, /테스트 직원1/)
  } finally {
    await call('/api/shifts', 'PUT', { employeeId: 1, date, code: '' })
    await call('/api/shifts', 'PUT', { employeeId: 2, date, code: '' })
  }
})
test('manager gets distinct complete automatic schedule options and can apply one', async () => {
  const month = '2026-12'
  const result = await call('/api/shifts/options', 'POST', { month, mode: 'replace', offset: 0 })
  assert.equal(result.status, 200, result.data?.error)
  assert.equal(result.data.exhaustive, false)
  assert.ok(result.data.options.length > 0, 'the search should always return its best available schedule')
  const signatures = result.data.options.map(option => option.shifts.map(item => `${item.employeeId}:${item.date}:${item.code}`).join('|'))
  assert.equal(new Set(signatures).size, signatures.length)
  assert.ok(result.data.options.every(option => option.shifts.length === 7 * 31))
  assert.ok(result.data.options.every(option => !option.warnings.some(warning => /정규직 없음|동시휴무 제한 위반|미편성/.test(warning))), JSON.stringify(result.data.options.map(option => ({ warnings: option.warnings, issues: option.issues }))))
  for (const date of Array.from({ length: 31 }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`).filter(date => [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay()))) {
    assert.ok(result.data.options.every(option => option.shifts.filter(shift => shift.date === date && shift.code === 'full' && shift.employeeId <= 3).length <= 1), `${date} should have at most one full shift`)
  }
  for (const option of result.data.options) {
    for (const shift of option.shifts.filter(item => item.code === 'full')) {
      assert.ok(shift.employeeId <= 3, `${shift.date} full shift must belong to a regular employee`)
      assert.ok([0, 6].includes(new Date(`${shift.date}T00:00:00Z`).getUTCDay()), `${shift.date} cannot be a weekday full shift`)
    }
    for (const employeeId of [1, 2, 3]) for (const weekStart of new Set(option.shifts.map(shift => {
      const date = new Date(`${shift.date}T00:00:00Z`)
      date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7)
      return date.toISOString().slice(0, 10)
    }))) assert.ok(option.shifts.filter(shift => shift.employeeId === employeeId && shift.code === 'full' && (() => {
      const date = new Date(`${shift.date}T00:00:00Z`)
      date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7)
      return date.toISOString().slice(0, 10) === weekStart
    })()).length <= 1, `employee ${employeeId} has at most one full shift in ${weekStart}`)
  }
  for (const saturday of Array.from({ length: 31 }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`).filter(date => new Date(`${date}T00:00:00Z`).getUTCDay() === 6)) {
    const sunday = new Date(`${saturday}T00:00:00Z`)
    sunday.setUTCDate(sunday.getUTCDate() + 1)
    const sundayKey = sunday.toISOString().slice(0, 10)
    if (!sundayKey.startsWith(`${month}-`)) continue
    for (const option of result.data.options) {
      const onFull = date => option.shifts.find(shift => shift.date === date && shift.code === 'full')?.employeeId
      if (onFull(saturday) !== undefined) assert.notEqual(onFull(saturday), onFull(sundayKey), `${saturday} and ${sundayKey} must have different regular employees`)
    }
  }
  assert.ok(result.data.explored >= 3 && result.data.explored <= 6, 'the search may explore a second batch to replace rejected candidates')
  assert.equal(result.data.nextOffset, result.data.explored)
  const more = await call('/api/shifts/options', 'POST', { month, mode: 'replace', offset: result.data.nextOffset })
  assert.equal(more.status, 200, more.data?.error)
  const allSignatures = [...signatures, ...more.data.options.map(option => option.shifts.map(item => `${item.employeeId}:${item.date}:${item.code}`).join('|'))]
  assert.equal(new Set(allSignatures).size, allSignatures.length, 'continuing the search should not repeat earlier alternatives')
  assert.ok(more.data.explored >= result.data.nextOffset + 3 && more.data.explored <= result.data.nextOffset + 6)
  assert.equal(more.data.nextOffset, more.data.explored)
  const allRegularOff = result.data.options[0].shifts.map(shift => shift.employeeId <= 3 && shift.date === `${month}-10` ? { ...shift, code: 'off' } : shift)
  const invalidApply = await call('/api/shifts/apply-option', 'POST', { month, mode: 'replace', shifts: allRegularOff, revision: result.data.revision })
  assert.equal(invalidApply.status, 422)
  assert.match(invalidApply.data.error, /정규직 (전원이 쉬는 날짜|동시휴무)/)
  assert.equal((await call(`/api/shifts?month=${month}`)).data.length, 0, 'invalid options must not be saved')
  // 주말 종일은 선택 배정이므로, 연속 종일 거절을 확인할 두 사람은 근무표에서 직접 고른다.
  const saturdayFull = result.data.options[0].shifts.find(shift => shift.date === '2026-12-05' && shift.code !== 'off' && shift.employeeId <= 3)
  const consecutiveFull = result.data.options[0].shifts.map(shift => {
    if (shift.employeeId === saturdayFull.employeeId && ['2026-12-05', '2026-12-06'].includes(shift.date)) return { ...shift, code: 'full' }
    if (['2026-12-05', '2026-12-06'].includes(shift.date) && shift.code === 'full') return { ...shift, code: 'open' }
    return shift
  })
  const invalidWeekendApply = await call('/api/shifts/apply-option', 'POST', { month, mode: 'replace', shifts: consecutiveFull, revision: result.data.revision, confirmIssues: true })
  assert.equal(invalidWeekendApply.status, 422)
  assert.match(invalidWeekendApply.data.error, /토·일 연속 종일근무/)
  assert.equal((await call(`/api/shifts?month=${month}`)).data.length, 0, 'invalid weekend options must not be saved')
  const weekdayFull = result.data.options[0].shifts.map(shift => shift.employeeId === 4 && shift.date === `${month}-01` ? { ...shift, code: 'full' } : shift)
  const forbiddenApply = await call('/api/shifts/apply-option', 'POST', { month, mode: 'replace', shifts: weekdayFull, revision: result.data.revision, confirmIssues: true })
  assert.equal(forbiddenApply.status, 422)
  assert.match(forbiddenApply.data.error, /주말 정규직만/)
  assert.equal((await call(`/api/shifts?month=${month}`)).data.length, 0, 'confirmed options cannot bypass weekday or contract full-shift limits')
  assert.equal((await call('/api/shifts/apply-option', 'POST', { month, mode: 'replace', shifts: result.data.options[0].shifts, revision: result.data.revision, confirmIssues: result.data.options[0].issues.length > 0 })).status, 200)
  assert.equal((await call('/api/shifts?month=2026-12')).data.length, 7 * 31)
})
test('manager can review and explicitly apply the closest option when rules conflict', async () => {
  const originals = (await call('/api/employees')).data.filter(employee => employee.employmentType === '정규직')
  const originalSettings = (await call('/api/settings')).data
  const beforeRows = (await call('/api/shifts?month=2026-12')).data
  assert.equal(originals.length, 3)
  try {
    const settingsResult = await call('/api/settings', 'PUT', { ...originalSettings, operations: { ...originalSettings.operations, supportMaxOff: 0 } })
    assert.equal(settingsResult.status, 200)
    const options = await call('/api/shifts/options', 'POST', { month: '2026-12', mode: 'replace' })
    assert.equal(options.status, 200, options.data?.error)
    assert.equal(options.data.bestEffort, true)
    assert.ok(options.data.options.length > 0)
    assert.ok(options.data.options.every(option => option.issues.length > 0))
    for (const date of Array.from({ length: 31 }, (_, index) => `2026-12-${String(index + 1).padStart(2, '0')}`)) assert.ok(options.data.options.every(option => originals.some(employee => option.shifts.some(shift => shift.employeeId === employee.id && shift.date === date && shift.code !== 'off'))), `${date} must not give every regular employee the day off`)
    assert.equal(options.data.options[0].issues.length, Math.min(...options.data.options.map(option => option.issues.length)), 'the first option should have the fewest rule violations')
    assert.deepEqual((await call('/api/shifts?month=2026-12')).data, beforeRows, 'invalid options must not replace the current schedule')
    const unconfirmed = await call('/api/shifts/apply-option', 'POST', { month: '2026-12', mode: 'replace', shifts: options.data.options[0].shifts, revision: options.data.revision })
    assert.equal(unconfirmed.status, 422)
    assert.deepEqual((await call('/api/shifts?month=2026-12')).data, beforeRows, 'best-effort options require manager confirmation')
    const generation = await call('/api/shifts/generate', 'POST', { month: '2026-12', mode: 'replace' })
    assert.equal(generation.status, 422)
    assert.match(generation.data.error, /필수 운영 규칙을 충족하지 못해/)
    assert.deepEqual((await call('/api/shifts?month=2026-12')).data, beforeRows, 'invalid direct generation must not replace the current schedule')
    const allRegularOff = options.data.options[0].shifts.map(shift => shift.date === '2026-12-10' && shift.employeeId <= 3 ? { ...shift, code: 'off' } : shift)
    const forcedViolation = await call('/api/shifts/apply-option', 'POST', { month: '2026-12', mode: 'replace', shifts: allRegularOff, revision: options.data.revision, confirmIssues: true })
    assert.equal(forcedViolation.status, 422)
    assert.match(forcedViolation.data.error, /정규직 (전원이 쉬는 날짜|동시휴무)/)
    assert.deepEqual((await call('/api/shifts?month=2026-12')).data, beforeRows, 'even confirmed options cannot violate regular coverage')
    const applied = await call('/api/shifts/apply-option', 'POST', { month: '2026-12', mode: 'replace', shifts: options.data.options[0].shifts, revision: options.data.revision, confirmIssues: true })
    assert.equal(applied.status, 200)
    assert.equal((await call('/api/shifts?month=2026-12')).data.length, 7 * 31)
  } finally {
    assert.equal((await call('/api/settings', 'PUT', originalSettings)).status, 200)
    for (const employee of originals) {
      const result = await call(`/api/employees/${employee.id}`, 'PUT', employee)
      assert.equal(result.status, 200)
    }
  }
})
test('manager can select employment type staffing and invalid split floors are rejected', async () => {
  const original = (await call('/api/settings')).data
  const operations = {
    ...original.operations, staffingMode: 'employmentType',
    weekdayRegularTarget: 2, weekdayRegularMinimum: 1, weekdayContractTarget: 3, weekdayContractMinimum: 2,
    weekendRegularTarget: 2, weekendRegularMinimum: 1, weekendContractTarget: 2, weekendContractMinimum: 1,
  }
  assert.equal((await call('/api/settings', 'PUT', { ...original, operations })).status, 200)
  assert.equal((await call('/api/settings')).data.operations.staffingMode, 'employmentType')
  assert.equal((await call('/api/settings', 'PUT', { ...original, operations: { ...operations, weekdayContractMinimum: 4 } })).status, 400)
  assert.equal((await call('/api/settings', 'PUT', original)).status, 200)
})
test('manager can configure every additional automatic scheduling rule', async () => {
  const original = (await call('/api/settings')).data
  const operations = {
    ...original.operations, monthlyRestMode: 'fixed', monthlyRestDays: 10,
    weekendRegularFullShift: false,
    allowFullShiftGeneration: true, approvedWishWeight: 5, pendingWishWeight: 2,
    weeklyRestBalanceWeight: 0, weekendRestFairnessWeight: 75, shiftRotationWeight: 30, openCloseBalanceWeight: 60,
    rulePriorities: { ...original.operations.rulePriorities, weekendRegularFullShift: 1, approvedRequests: 18 },
  }
  assert.equal((await call('/api/settings', 'PUT', { ...original, operations })).status, 200)
  assert.deepEqual((await call('/api/settings')).data.operations, operations)
  assert.equal((await call('/api/settings', 'PUT', { ...original, operations: { ...operations, monthlyRestMode: 'invalid' } })).status, 400)
  assert.equal((await call('/api/settings', 'PUT', { ...original, operations: { ...operations, monthlyRestDays: 32 } })).status, 400)
  assert.equal((await call('/api/settings', 'PUT', { ...original, operations: { ...operations, approvedWishWeight: -1 } })).status, 400)
  assert.equal((await call('/api/settings', 'PUT', { ...original, operations: { ...operations, rulePriorities: { ...operations.rulePriorities, weekendRegularFullShift: 0 } } })).status, 400)
  assert.equal((await call('/api/settings', 'PUT', original)).status, 200)
})
test('manager can change a named employee employment type and produce assignment', async () => {
  const update = await call('/api/employees/1', 'PUT', {
    name: '진해경', employmentType: '계약직', dutyType: 'other', produceQualified: true,
    active: true, notes: '수정 확인', workRules: { allowedShifts: ['open', 'close'], offRules: [] },
  })
  assert.equal(update.status, 200)
  assert.equal(update.data.employmentType, '계약직')
  assert.equal(update.data.produceQualified, true)
  assert.equal((await call('/api/employees')).data.find(employee => employee.id === 1).employmentType, '계약직')
})
test('manager can designate and persist an agricultural backup opener', async () => {
  const created = await call('/api/employees', 'POST', { name: '농산 대직 테스트', employmentType: '정규직', produceBackup: true })
  assert.equal(created.status, 201)
  assert.equal(created.data.produceBackup, true)
  const updated = await call(`/api/employees/${created.data.id}`, 'PUT', { name: '농산 대직 테스트', employmentType: '정규직', dutyType: 'functional', produceBackup: true, active: true, notes: '' })
  assert.equal(updated.data.produceBackup, true)
  assert.equal((await call('/api/employees')).data.find(employee => employee.id === created.data.id).produceBackup, true)
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: created.data.id, date: '2026-12-05', code: 'open' })).status, 200)
  await call(`/api/users/employee/${created.data.id}`, 'PUT', { username: 'producebackup', password: 'backup-worker-test-pass' })
  const adminCookie = cookie
  const login = await call('/api/auth/login', 'POST', { username: 'producebackup', password: 'backup-worker-test-pass' }, false)
  assert.equal(login.status, 200)
  cookie = login.cookie
  const shifts = await call('/api/shifts?month=2026-12')
  const opener = shifts.data.find(shift => shift.employeeId === created.data.id && shift.date === '2026-12-05')
  assert.equal(opener.start, '08:00')
  assert.equal(opener.end, '17:00')
  cookie = adminCookie
})
test('partial saved shift-time settings are safely filled with defaults', async () => {
  const original = (await call('/api/settings')).data
  assert.equal((await call('/api/settings', 'PUT', { ...original, shiftTimes: {} })).status, 200)
  const settings = (await call('/api/settings')).data
  assert.deepEqual(settings.shiftTimes, {
    open: { regular: { start: '08:00', end: '17:00' }, contract: { start: '08:30', end: '17:30' } },
    close: { regular: { start: '11:00', end: '20:00' }, contract: { start: '11:00', end: '20:00' } },
    produceOpen: { start: '08:00', end: '17:00' },
    compose: { start: '09:30', end: '18:30' },
  })
  assert.equal((await call('/api/settings', 'PUT', original)).status, 200)
})
test('employees cannot change settings and API omits private employment rules', async () => {
  await call('/api/users/employee/1', 'PUT', { username: 'testemployee', password: 'test-password-only-employee' })
  const adminCookie = cookie
  const login = await call('/api/auth/login', 'POST', { username: 'testemployee', password: 'test-password-only-employee' }, false)
  assert.equal(login.status, 200)
  cookie = login.cookie
  assert.equal((await call('/api/settings', 'PUT', { confirmedMonths: ['2026-10'] })).status, 403)
  assert.equal((await call('/api/shifts/confirm', 'POST', { month: '2026-10' })).status, 403)
  const rows = (await call('/api/employees')).data
  assert.ok(rows.every(e => !('employmentType' in e) && !('workRules' in e)))
  cookie = adminCookie
})

test('excel export creates one landscape sheet per selected month and rejects bad input', async () => {
  const { default: ExcelJS } = await import('exceljs')
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date: '2026-12-21', code: 'open' })).status, 200)
  const months = (await call('/api/export/months')).data
  assert.ok(months.includes('2026-12'))
  const response = await fetch(`${baseUrl}/api/export/schedule.xlsx?months=2026-12,2027-01`, { headers: { Cookie: cookie } })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /spreadsheetml/)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Buffer.from(await response.arrayBuffer()))
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['2026년 12월', '2027년 1월'])
  assert.equal(workbook.worksheets[0].pageSetup.orientation, 'landscape')
  assert.equal(workbook.worksheets[0].getCell(5, 23).value, '오')
  assert.equal((await call('/api/export/schedule.xlsx?months=2026-13')).status, 400)
  assert.equal((await call('/api/export/schedule.xlsx')).status, 400)
})

test('pdf export is a real landscape A4 page for both table and calendar layouts', async () => {
  for (const layout of ['table', 'calendar']) {
    const response = await fetch(`${baseUrl}/api/export/schedule.pdf?layout=${layout}&months=2026-12,2027-01`, { headers: { Cookie: cookie } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/pdf')
    const text = Buffer.from(await response.arrayBuffer()).toString('latin1')
    assert.ok(text.startsWith('%PDF'))
    const boxes = [...text.matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)].map(match => [Number(match[1]), Number(match[2])])
    assert.equal(boxes.length, 2, 'one page per month')
    for (const [width, height] of boxes) assert.ok(width > height, 'page is landscape')
    assert.ok(!/\/Rotate/.test(text), 'content is never rotated')
  }
  assert.equal((await fetch(`${baseUrl}/api/export/schedule.pdf?months=bad`, { headers: { Cookie: cookie } })).status, 400)
})

test('schedule exports omit inactive employees even when old shifts and store duties remain', async () => {
  const month = '2097-05'
  const date = `${month}-04`
  const { default: ExcelJS } = await import('exceljs')
  const download = async (format, layout, basis) => {
    const response = await fetch(`${baseUrl}/api/export/schedule.${format}?months=${month}&layout=${layout}&basis=${basis}`, { headers: { Cookie: cookie } })
    assert.equal(response.status, 200)
    return Buffer.from(await response.arrayBuffer())
  }
  const pdfContent = buffer => buffer.toString('latin1')
    .replace(/\(D:\d{14}Z\)/g, '(creation date)')
    .replace(/\/ID\s*\[<[\da-f]+>\s*<[\da-f]+>\]/gi, '/ID []')

  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date, code: 'open' })).status, 200)
  assert.equal((await call(`/api/store-duties/${date}`, 'PUT', { period: 'morning', employeeId: 1 })).status, 200)
  const firstName = (await call('/api/employees')).data.find(item => item.id === 1).name
  const layouts = ['table', 'calendar']
  const bases = ['planned', 'actual']
  const baseline = new Map()
  for (const layout of layouts) for (const basis of bases) {
    baseline.set(`${layout}:${basis}`, pdfContent(await download('pdf', layout, basis)))
  }

  const employee = { name: '퇴사테스트', employmentType: '계약직' }
  const created = await call('/api/employees', 'POST', employee)
  assert.equal(created.status, 201)
  const employeeId = created.data.id
  assert.equal((await call('/api/shifts', 'PUT', { employeeId, date, code: 'close' })).status, 200)
  assert.equal((await call(`/api/store-duties/${date}`, 'PUT', { period: 'afternoon', employeeId })).status, 200)
  assert.equal((await call(`/api/employees/${employeeId}`, 'PUT', { ...employee, active: false })).status, 200)

  for (const layout of layouts) for (const basis of bases) {
    const key = `${layout}:${basis}`
    assert.ok(pdfContent(await download('pdf', layout, basis)) === baseline.get(key), `PDF changed for ${key}`)
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(await download('xlsx', layout, basis))
    const sheet = workbook.worksheets[0]
    const text = JSON.stringify(sheet.getSheetValues())
    assert.ok(text.includes(firstName), `${firstName} 누락`)
    assert.doesNotMatch(text, /퇴사테스트|퇴\\n사\\n테\\n스\\n트/)
    if (layout === 'table') {
      let totalRow
      sheet.eachRow(row => { if (row.getCell(1).value === '출근 인원') totalRow = row })
      assert.equal(totalRow?.getCell(6).value, 1)
    }
  }
  assert.ok((await call(`/api/shifts?month=${month}`)).data.some(shift => shift.employeeId === employeeId && shift.code === 'close'))
  assert.equal((await call('/api/settings')).data.storeDuties[date].afternoon, employeeId)
})

test('칸 하나를 먼저 고정한 달에서도 입력된 칸 고정은 나머지를 모두 고정한다', async () => {
  const month = '2027-02'
  for (const employeeId of [1, 2]) assert.equal((await call('/api/shifts', 'PUT', { employeeId, date: `${month}-03`, code: 'open' })).status, 200)
  assert.equal((await call('/api/shifts/lock-cell', 'POST', { employeeId: 1, date: `${month}-03`, locked: true })).status, 200)
  const result = await call('/api/shifts/lock-existing', 'POST', { month })
  assert.equal(result.status, 200)
  assert.deepEqual([result.data.locked, result.data.added], [2, 1])
  assert.ok((await call(`/api/shifts?month=${month}`)).data.every(shift => shift.locked))
})
test('희망휴무 승인을 취소하면 승인 때 넣은 고정 휴무가 사라진다', async () => {
  const date = '2027-03-10'
  assert.equal((await call('/api/requests', 'POST', { employeeId: 2, dates: [date] })).status, 201)
  const [request] = (await call('/api/requests?month=2027-03')).data
  assert.equal((await call(`/api/requests/${request.id}`, 'PATCH', { status: 'approved' })).status, 200)
  assert.equal((await call('/api/shifts?month=2027-03')).data[0].locked, true)
  assert.equal((await call(`/api/requests/${request.id}`, 'PATCH', { status: 'rejected' })).status, 200)
  assert.deepEqual((await call('/api/shifts?month=2027-03')).data, [])
  assert.equal((await call(`/api/requests/${request.id}`, 'PATCH', { status: 'approved' })).status, 200)
  assert.equal((await call(`/api/requests/${request.id}`, 'DELETE')).status, 204)
  assert.deepEqual((await call('/api/shifts?month=2027-03')).data, [])
})
test('지난 날짜에는 희망휴무를 신청할 수 없고 잘못된 번호는 404다', async () => {
  const response = await call('/api/requests', 'POST', { employeeId: 2, dates: ['2026-09-01'] })
  assert.equal(response.status, 400)
  assert.match(response.data.error, /지난 날짜/)
  assert.equal((await call('/api/requests/abc', 'DELETE')).status, 404)
  assert.equal((await call('/api/employees/abc', 'DELETE')).status, 404)
})
test('한 달의 근무를 고쳐도 다른 달의 확정은 유지된다', async () => {
  for (const month of ['2027-04', '2027-05']) {
    const first = await call('/api/shifts/confirm', 'POST', { month })
    assert.equal((await call('/api/shifts/confirm', 'POST', { month, acknowledgement: first.data.acknowledgement })).status, 200)
  }
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: 1, date: '2027-04-02', code: 'open' })).status, 200)
  const { confirmedMonths } = (await call('/api/settings')).data
  assert.ok(!confirmedMonths.includes('2027-04'))
  assert.ok(confirmedMonths.includes('2027-05'))
})
test('지난 근무 기록이 있는 직원은 삭제되지 않고, 기록이 없으면 설정 참조까지 정리된다', async () => {
  const worker = (await call('/api/employees', 'POST', { name: '기록 있는 직원', employmentType: '계약직' })).data
  const original = (await call('/api/settings')).data
  assert.equal((await call('/api/settings', 'PUT', { editablePastShiftDates: ['2026-09-15'] })).status, 200)
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: worker.id, date: '2026-09-15', code: 'open' })).status, 200)
  const blocked = await call(`/api/employees/${worker.id}`, 'DELETE')
  assert.equal(blocked.status, 409)
  assert.match(blocked.data.error, /지난 근무 기록/)
  const fresh = (await call('/api/employees', 'POST', { name: '신규 직원', employmentType: '계약직' })).data
  await call('/api/settings', 'PUT', { daysOffPairs: [{ employeeIds: [1, fresh.id] }], storeDutyGroups: { office: [fresh.id] } })
  assert.equal((await call(`/api/employees/${fresh.id}`, 'DELETE')).status, 204)
  const settings = (await call('/api/settings')).data
  assert.ok(settings.daysOffPairs.every(pair => !pair.employeeIds.includes(fresh.id)))
  assert.ok(!settings.storeDutyGroups.office.includes(fresh.id))
  await call('/api/settings', 'PUT', original)
  await call(`/api/employees/${worker.id}`, 'PUT', { name: '기록 있는 직원', employmentType: '계약직', active: false })
})
test('피드백은 저장되고 관리자가 답변하면 입력한 메일로 보낸 시각이 남는다', async () => {
  const form = () => {
    const body = new FormData()
    for (const [key, value] of Object.entries({ category: 'bug', page: 'schedule', area: '자동 편성', detail: '', title: '확인 부탁', description: '열 글자 이상의 설명입니다.' })) body.set(key, value)
    return body
  }
  assert.equal((await callRaw('/api/feedback', 'POST', form())).status, 400, '답변 메일은 필수')
  const body = form()
  body.set('replyEmail', 'staff@example.com')
  const created = await callRaw('/api/feedback', 'POST', body)
  assert.equal(created.status, 201)
  assert.equal(created.data.mailed, true)
  assert.equal((await call('/api/feedback/status')).data.replyEmail, 'staff@example.com')
  assert.equal((await call(`/api/feedback/${created.data.id}`, 'PATCH', { status: 'done', reply: '', notify: true })).status, 400)
  const replied = await call(`/api/feedback/${created.data.id}`, 'PATCH', { status: 'done', reply: '수정했습니다.', notify: true })
  assert.equal(replied.status, 200)
  assert.equal(replied.data.mailed, true)
  assert.ok(replied.data.item.repliedAt)
  assert.equal((await call('/api/feedback')).data[0].status, 'done')
})
test('근무표에서 표시한 칸은 이름과 현재 근무를 서버가 채워 저장한다', async () => {
  const [employee] = (await call('/api/employees')).data
  const form = marks => {
    const body = new FormData()
    for (const [key, value] of Object.entries({ category: 'bug', page: 'schedule', area: '달력·근무표 표시', detail: '', title: '인원이 안 맞아요', description: '표시한 칸을 확인해 주세요.', replyEmail: 'staff@example.com', marks })) body.set(key, value)
    return body
  }
  assert.equal((await callRaw('/api/feedback', 'POST', form('[{"date":"2026-13-01","employeeId":null}]'))).status, 400)
  assert.equal((await callRaw('/api/feedback', 'POST', form('not-json'))).status, 400)
  const marks = JSON.stringify([{ date: '2026-11-05', employeeId: employee.id, name: '조작한 이름' }, { date: '2026-11-06', employeeId: null }])
  assert.equal((await callRaw('/api/feedback', 'POST', form(marks))).status, 201)
  const [saved] = (await call('/api/feedback')).data
  assert.deepEqual(saved.marks.map(mark => [mark.date, mark.name]), [['2026-11-05', employee.name], ['2026-11-06', '전체']])
})
test('직원 비밀번호를 바꾸면 기존 로그인은 끊기고, 직원은 남의 피드백을 보지 못한다', async () => {
  assert.equal((await call('/api/users/employee/3', 'PUT', { username: 'sessionstaff', password: 'session-staff-pass-1' })).status, 200)
  const login = await call('/api/auth/login', 'POST', { username: 'sessionstaff', password: 'session-staff-pass-1' }, false)
  const asStaff = (url, method) => fetch(baseUrl + url, { method, headers: { Cookie: login.cookie } })
  assert.deepEqual(await (await asStaff('/api/feedback')).json(), [])
  assert.equal((await asStaff('/api/feedback/1', 'PATCH')).status, 403)
  assert.equal((await call('/api/users/employee/3', 'PUT', { username: 'sessionstaff', password: 'session-staff-pass-2' })).status, 200)
  assert.equal((await asStaff('/api/auth/me')).status, 401)
})
test('깨진 쿠키·본문과 없는 주소는 500이 아니다, 로그인 실패가 반복되면 막는다', async () => {
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: 'hanaro_session=%E0%A4%A' } })).status, 401)
  assert.equal((await callRaw('/api/shifts', 'PUT', '{broken', { 'Content-Type': 'application/json' })).status, 400)
  assert.equal((await call('/api/does-not-exist')).status, 404)
  const attempt = () => call('/api/auth/login', 'POST', { username: 'lockout-probe', password: 'wrong-password' }, false)
  for (let index = 0; index < 10; index += 1) assert.equal((await attempt()).status, 401)
  assert.equal((await attempt()).status, 429)
})

test('part-time shifts preserve daily hours and breaks in history, payroll comparison and exports', async () => {
  const created = await call('/api/employees', 'POST', { name: '파트타임 테스트', employmentType: '계약직', dutyType: 'partTime' })
  assert.equal(created.status, 201)
  const employeeId = created.data.id
  const date = '2096-09-02'
  const cell = { employeeId, date, code: 'partTime', start: '08:30', end: '14:00', breakMinutes: 60 }
  assert.equal((await call('/api/shifts', 'PUT', { ...cell, code: 'open' })).status, 422)
  assert.equal((await call('/api/shifts', 'PUT', { ...cell, breakMinutes: 330 })).status, 400)
  assert.equal((await call('/api/shifts', 'PUT', cell)).status, 200)
  assert.equal((await call('/api/shifts', 'PUT', { ...cell, breakMinutes: 30 })).status, 200)
  const history = await call('/api/shifts/history?month=2096-09')
  assert.equal((await call(`/api/shifts/history/${history.data[0].id}/restore`, 'POST')).status, 200)
  const shift = (await call('/api/shifts?month=2096-09')).data.find(item => item.employeeId === employeeId)
  assert.deepEqual({ code: shift.code, start: shift.start, end: shift.end, breakMinutes: shift.breakMinutes },
    { code: 'partTime', start: '08:30', end: '14:00', breakMinutes: 60 })

  const comparison = await uploadTestPunches([['파트타임 테스트', date, '08:30', '14:30']])
  const row = comparison.data.rows.find(item => item.employeeId === employeeId)
  assert.equal(row.plannedWorkMinutes, 270)
  assert.equal(row.actualWorkMinutes, 300)
  assert.equal(row.overtimeMinutes, 30)
  const response = await fetch(`${baseUrl}/api/export/schedule.xlsx?months=2096-09`, { headers: { Cookie: cookie } })
  assert.equal(response.status, 200)
  const { default: ExcelJS } = await import('exceljs')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Buffer.from(await response.arrayBuffer()))
  const sheet = workbook.worksheets[0]
  const exportRow = sheet.getSheetValues().findIndex(values => values?.[1] === '파트타임 테스트')
  assert.ok(exportRow > 0)
  const duration = sheet.getCell(exportRow, 4)
  assert.equal(duration.numFmt, '[h]:mm')
  assert.equal(sheet.getCell(exportRow, 33).formula, `SUM(C${exportRow}:AF${exportRow})`)
  assert.equal(duration.value.getTime() - Date.UTC(1899, 11, 30), 270 * 60_000)
  for (const layout of ['table', 'calendar']) {
    const pdf = await fetch(`${baseUrl}/api/export/schedule.pdf?months=2096-09&layout=${layout}`, { headers: { Cookie: cookie } })
    assert.equal(pdf.status, 200)
    await pdf.arrayBuffer()
  }
  const validation = await call('/api/shifts/validation?month=2096-09')
  assert.ok(validation.data.stats.every(item => item.employeeId !== employeeId))
  const { default: pg } = await import('pg')
  const connection = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  await connection.connect()
  let revision
  try { revision = Number((await connection.query("SELECT meta_value FROM app_meta WHERE meta_key = 'data_revision'")).rows[0].meta_value) }
  finally { await connection.end() }
  const roster = (await call('/api/employees')).data.filter(employee => employee.active && employee.dutyType !== 'partTime')
  const shifts = roster.flatMap(employee => Array.from({ length: 30 }, (_, day) => ({
    employeeId: employee.id, date: `2096-09-${String(day + 1).padStart(2, '0')}`, code: 'open',
  })))
  const applied = await call('/api/shifts/apply-option', 'POST', { month: '2096-09', mode: 'replace', shifts, revision, confirmIssues: true })
  assert.equal(applied.status, 200, applied.data.error)
  assert.deepEqual((await call('/api/shifts?month=2096-09')).data.find(item => item.employeeId === employeeId), shift)
})

async function uploadTestPunches(rows) {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['이름', '근무일자', '출근', '퇴근'], ...rows]), '근태')
  const response = await callRaw('/api/attendance/compare', 'POST', XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }), { 'Content-Type': 'application/octet-stream' })
  assert.equal(response.status, 200, response.data.error)
  return response
}

test('payroll selects records by date and employment type across reports and uses current actual shifts', async () => {
  const regular = await call('/api/employees', 'POST', { name: '급여 정규 테스트', employmentType: '정규직' })
  const contract = await call('/api/employees', 'POST', { name: '급여 계약 테스트', employmentType: '계약직' })
  assert.equal(regular.status, 201)
  assert.equal(contract.status, 201)
  for (const employeeId of [regular.data.id, contract.data.id]) for (const date of ['2096-11-20', '2096-12-20']) {
    assert.equal((await call('/api/shifts', 'PUT', { employeeId, date, code: 'open' })).status, 200)
  }
  const first = [
    ['급여 정규 테스트', '2096-11-20', '08:00', '18:00'],
    ['급여 계약 테스트', '2096-11-20', '08:30', '18:00'],
  ]
  await uploadTestPunches(first)
  const updated = await uploadTestPunches([first[0], ['급여 계약 테스트', '2096-11-20', '11:00', '21:00']])
  assert.equal((await call(`/api/attendance/reports/${updated.data.reportId}/recompare`, 'POST', {
    actualShifts: [{ employeeId: contract.data.id, date: '2096-11-20', code: 'close' }],
  })).status, 200)
  await uploadTestPunches([
    ['급여 정규 테스트', '2096-12-20', '08:00', '19:00'],
    ['급여 계약 테스트', '2096-12-20', '08:30', '18:00'],
  ])
  const payroll = { from: '2096-11-20', to: '2096-12-20', employmentType: '계약직' }
  const preview = await call('/api/attendance/payroll-overtime', 'POST', payroll)
  assert.equal(preview.status, 200)
  assert.equal(preview.data.count, 2)
  assert.equal(preview.data.totalMinutes, 90)
  assert.equal(preview.data.changes[0].scheduledCode, 'close')
  assert.ok(preview.data.missingDates.includes('2096-12-01'))
  const regularPreview = await call('/api/attendance/payroll-overtime', 'POST', { from: '2096-11-01', to: '2096-11-30', employmentType: '정규직' })
  assert.equal(regularPreview.data.count, 1)
  assert.equal(regularPreview.data.totalMinutes, 60)
  for (const endpoint of ['overtime-sheet', 'overtime-hwpx']) {
    const download = await fetch(`${baseUrl}/api/attendance/${endpoint}`, {
      method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ payroll }),
    })
    assert.equal(download.status, 200)
    assert.ok((await download.arrayBuffer()).byteLength > 0)
  }
})

test('payroll survives the comparison history limit and re-opening old uploads, without invalidating a schedule preview', async () => {
  const name = '급여 이력 검증'
  const date = '2097-02-01'
  const { data: employee } = await call('/api/employees', 'POST', { name, employmentType: '계약직', dutyType: 'partTime' })
  assert.equal((await call('/api/shifts', 'PUT', { employeeId: employee.id, date, code: 'partTime', start: '09:00', end: '15:00', breakMinutes: 30 })).status, 200)
  const old = await uploadTestPunches([[name, date, '09:00', '16:00']])
  await uploadTestPunches([[name, date, '09:00', '15:30']])
  const comparison = await call(`/api/attendance/reports/${old.data.reportId}/recompare`, 'POST', {})
  assert.equal(comparison.status, 200)
  const payroll = { from: date, to: '2097-02-02', employmentType: '계약직' }
  const preview = () => call('/api/attendance/payroll-overtime', 'POST', payroll)
  assert.equal((await preview()).data.totalMinutes, 30)
  for (let i = 0; i < 24; i++) await uploadTestPunches([[name, '2097-02-03', '09:00', '16:00']])
  assert.equal((await call(`/api/attendance/reports/${comparison.data.reportId}`)).status, 404)
  const { default: pg } = await import('pg')
  const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  await client.connect()
  try {
    const revision = async () => (await client.query("SELECT meta_value FROM app_meta WHERE meta_key = 'data_revision'")).rows[0].meta_value
    const before = await revision()
    const result = await preview()
    assert.equal(result.data.totalMinutes, 30)
    assert.deepEqual(result.data.missingDates, ['2097-02-02'])
    for (const format of ['overtime-sheet', 'overtime-hwpx']) {
      const download = await fetch(`${baseUrl}/api/attendance/${format}`, {
        method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ payroll, previewId: result.data.previewId }),
      })
      assert.equal(download.status, 200)
      await download.arrayBuffer()
    }
    assert.equal(await revision(), before)
    await uploadTestPunches([[name, date, '09:00', '16:15']])
    const stale = await call('/api/attendance/overtime-sheet', 'POST', { payroll, previewId: result.data.previewId })
    assert.equal(stale.status, 400)
    assert.match(stale.data.error, /다시 확인/)
    assert.equal((await preview()).data.totalMinutes, 60)
  } finally { await client.end() }
})

test('컴포즈 교대자는 당일 출근자만 지정하고 매장 당번 자동 배정과 별개로 유지한다', async () => {
  const date = '2098-10-02'
  const save = employeeId => call('/api/store-duties/' + date, 'PUT', { period: 'composeRelief', employeeId })
  assert.equal((await save(1)).status, 400)
  for (const [employeeId, code] of [[1, 'open'], [2, 'off'], [3, 'close']]) {
    assert.equal((await call('/api/shifts', 'PUT', { employeeId, date, code })).status, 200)
  }
  assert.equal((await save(2)).status, 400)
  assert.equal((await save(1)).data.composeRelief, 1)
  assert.equal((await save(3)).data.composeRelief, 3)
  const result = await call('/api/store-duties/assign', 'POST', { month: '2098-10' })
  assert.equal(result.data[date].composeRelief, 3)
  assert.equal((await call('/api/settings')).data.storeDuties[date].composeRelief, 3)
  assert.equal((await save(null)).data.composeRelief, null)
})
