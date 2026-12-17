import { expandPartTimeFixedShifts } from '../../shared/part-time.mjs'
import { Router } from 'express'
import db from '../postgres.js'
import { requireAdmin } from '../lib/auth.js'
import { defaultRulePriorities, monthDates, validDate, seoulDateKey } from '../planner.js'
import { assignStoreDuties, dutyGroups, dutyPeriods, eligibleStoreDuty } from '../store-duty.js'
import { readSettings, saveSettings, updateSettings } from '../lib/settings.js'
import { activeEmployees, holidaysFor } from '../lib/schedule-store.js'

export const router = Router()

router.get('/api/settings', requireAdmin, async (_req, res) => res.json(await readSettings()))
router.get('/api/settings/download', requireAdmin, async (_req, res) => {
  const [settings, employees] = await Promise.all([readSettings(), activeEmployees()])
  res.attachment(`운영설정_${seoulDateKey()}.json`).type('json').send(JSON.stringify({ exportedAt: new Date().toISOString(), settings, employees }, null, 2))
})
router.post('/api/store-duties/assign', requireAdmin, async (req, res) => {
  const month = req.body?.month
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '당번을 배정할 월을 확인해 주세요.' })
  const dates = monthDates(month)
  const result = await db.transaction(async () => {
    await db.prepare("SELECT setting_key FROM app_settings WHERE setting_key = 'main' FOR UPDATE").get()
    const settings = await readSettings()
    const shifts = await db.prepare(`SELECT s.shift_date AS date, s.employee_id AS employeeId, s.code FROM shifts s
      JOIN employees e ON e.id = s.employee_id WHERE e.active = 1 AND s.shift_date BETWEEN ? AND ?`).all(dates[0], dates.at(-1))
    if (!shifts.some(shift => shift.code !== 'off')) return null
    const duties = assignStoreDuties(dates, shifts, settings.storeDutyGroups)
    for (const [date, duty] of Object.entries(duties)) {
      const relief = settings.storeDuties[date]?.composeRelief
      if (relief != null) duty.composeRelief = relief
    }
    Object.assign(settings.storeDuties, duties)
    await saveSettings(settings)
    return duties
  })()
  if (!result) return res.status(400).json({ error: '근무표에 오픈·마감 또는 종일 근무를 먼저 배정해 주세요.' })
  res.json(result)
})
router.put('/api/store-duties/:date', requireAdmin, async (req, res) => {
  const { date } = req.params
  const { period, employeeId } = req.body ?? {}
  if (!validDate(date) || (!dutyPeriods.includes(period) && period !== 'composeRelief')) return res.status(400).json({ error: '날짜와 담당 구분을 확인해 주세요.' })
  const id = employeeId === null ? null : Number(employeeId)
  if (id !== null && (!Number.isInteger(id) || !await db.prepare('SELECT 1 FROM employees WHERE id = ? AND active = 1').get(id))) return res.status(400).json({ error: '재직 중인 직원을 선택해 주세요.' })
  let duty
  await db.transaction(async () => {
    await db.prepare('SELECT setting_key FROM app_settings WHERE setting_key = ? FOR UPDATE').get('main')
    const settings = await readSettings()
    if (id !== null) {
      const shift = await db.prepare('SELECT code FROM shifts WHERE employee_id = ? AND shift_date = ?').get(id, date)
      if (period === 'composeRelief') {
        if (shift?.code === 'off') return
        if (!shift) {
          const fixed = expandPartTimeFixedShifts({
            employees: (await activeEmployees()).filter(person => person.id === id),
            shifts: [], dates: [date], holidays: holidaysFor(Number(date.slice(0, 4)), settings),
          })
          if (!fixed.length) return
        }
      } else if (settings.storeDutyGroups.butcher.includes(id) || !eligibleStoreDuty(shift?.code, period)) return
    }
    duty = { morning: null, afternoon: null, ...settings.storeDuties[date], [period]: id }
    settings.storeDuties[date] = duty
    await saveSettings(settings)
  })()
  if (!duty && period === 'composeRelief') return res.status(400).json({ error: '컴포즈 교대자는 당일 근무자 중에서 선택해 주세요.' })
  if (!duty) return res.status(400).json({ error: '해당 시간대에 근무하는 정육 담당 외 직원을 선택해 주세요.' })
  res.json(duty)
})
/** 요청에 담긴 항목만 검증해 settings에 반영한다. 문제가 있으면 안내 문구를 돌려준다. */
async function applySettingsPatch(settings, incoming) {
  if (incoming.shiftTimes) {
    const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/
    const shiftTimes = structuredClone(settings.shiftTimes)
    for (const shift of ['open', 'close']) for (const type of ['regular', 'contract']) {
      const time = incoming.shiftTimes?.[shift]?.[type] ?? shiftTimes[shift][type]
      if (!timePattern.test(String(time?.start ?? '')) || !timePattern.test(String(time?.end ?? ''))) return '근무시간을 확인해 주세요.'
      shiftTimes[shift][type] = { start: time.start, end: time.end }
    }
    for (const kind of ['produceOpen', 'compose']) {
      const time = incoming.shiftTimes[kind] ?? shiftTimes[kind]
      if (!timePattern.test(String(time?.start ?? '')) || !timePattern.test(String(time?.end ?? ''))) return '농산 오픈 또는 컴포즈 근무시간을 확인해 주세요.'
      shiftTimes[kind] = { start: time.start, end: time.end }
    }
    settings.shiftTimes = shiftTimes
  }
  if (incoming.storeDutyGroups !== undefined) {
    const ids = new Set((await activeEmployees()).map(employee => employee.id))
    const groups = { ...settings.storeDutyGroups, ...incoming.storeDutyGroups }
    if (dutyGroups.some(group => !Array.isArray(groups[group]) || groups[group].some(id => !Number.isSafeInteger(id)))) return '매장 당번 그룹의 직원을 확인해 주세요.'
    settings.storeDutyGroups = Object.fromEntries(dutyGroups.map(group => [group, [...new Set(groups[group].filter(id => ids.has(id)))]]))
  }
  if (Array.isArray(incoming.daysOffPairs)) {
    const ids = new Set((await db.prepare('SELECT id FROM employees').all()).map(row => row.id))
    settings.daysOffPairs = incoming.daysOffPairs.filter(pair => Array.isArray(pair?.employeeIds) && pair.employeeIds.length === 2 && pair.employeeIds.every(id => ids.has(Number(id))) && Number(pair.employeeIds[0]) !== Number(pair.employeeIds[1])).map(pair => ({ employeeIds: pair.employeeIds.map(Number) }))
  }
  if (Array.isArray(incoming.additionalHolidays)) {
    if (incoming.additionalHolidays.some(date => typeof date !== 'string' || !validDate(date))) return '실제로 존재하는 공휴일 날짜를 입력해 주세요.'
    settings.additionalHolidays = [...new Set(incoming.additionalHolidays)].sort()
  }
  if (Array.isArray(incoming.produceOpenExceptions)) {
    if (incoming.produceOpenExceptions.some(date => typeof date !== 'string' || !validDate(date))) return '농산 오픈 예외 날짜를 확인해 주세요.'
    settings.produceOpenExceptions = [...new Set(incoming.produceOpenExceptions)].sort()
  }
  if (Array.isArray(incoming.editablePastShiftDates)) {
    if (incoming.editablePastShiftDates.some(date => typeof date !== 'string' || !validDate(date))) return '과거 근무 수정 허용 날짜를 확인해 주세요.'
    settings.editablePastShiftDates = [...new Set(incoming.editablePastShiftDates)].sort()
  }
  if (incoming.operations !== undefined) {
    if (!incoming.operations || typeof incoming.operations !== 'object' || Array.isArray(incoming.operations)) return '운영 기준을 확인해 주세요.'
    const operations = { ...settings.operations, ...incoming.operations }
    operations.rulePriorities = { ...defaultRulePriorities, ...settings.operations.rulePriorities, ...incoming.operations.rulePriorities }
    const ranges = {
      minimumEmployeesForGeneration: [0, 100],
      monthlyRestDays: [0, 31],
      weekdayTarget: [0, 100], weekendTarget: [0, 100], weekdayMinimum: [0, 100], weekendMinimum: [0, 100],
      weekdayOpenStaff: [1, 100], weekdayCloseStaff: [1, 100], weekendOpenStaff: [1, 100], weekendCloseStaff: [1, 100],
      weekdayRegularTarget: [0, 100], weekdayRegularMinimum: [0, 100], weekdayContractTarget: [0, 100], weekdayContractMinimum: [0, 100],
      weekendRegularTarget: [0, 100], weekendRegularMinimum: [0, 100], weekendContractTarget: [0, 100], weekendContractMinimum: [0, 100],
      functionalMinOnDuty: [0, 100], supportMaxOff: [0, 100], produceOpenCount: [0, 100],
      maxConsecutiveWorkDays: [0, 31], maxWishDaysPerEmployee: [0, 31], supportMaxRequestsPerDate: [0, 100], requestDueDay: [1, 31], publishDay: [1, 31],
      approvedWishWeight: [0, 100], pendingWishWeight: [0, 100], weeklyRestBalanceWeight: [0, 100], weekendRestFairnessWeight: [0, 100], shiftRotationWeight: [0, 100], openCloseBalanceWeight: [0, 100],
    }
    if (!operations || typeof operations !== 'object' || Array.isArray(operations) || typeof operations.capDailyStaffingAtTarget !== 'boolean' || typeof operations.requireRegularEachShift !== 'boolean' || typeof operations.weekendRegularFullShift !== 'boolean' || typeof operations.requireProduceOpener !== 'boolean' || typeof operations.preventSimultaneousProduceRest !== 'boolean' || typeof operations.noConsecutiveClose !== 'boolean' || typeof operations.noFullCloseAdjacent !== 'boolean' || typeof operations.allowFullShiftGeneration !== 'boolean' || !['combined', 'employmentType'].includes(operations.staffingMode) || !['weekendHolidayCount', 'fixed'].includes(operations.monthlyRestMode)) return '운영 기준을 확인해 주세요.'
    for (const [key, [min, max]] of Object.entries(ranges)) if (!Number.isInteger(operations[key]) || operations[key] < min || operations[key] > max) return '운영 기준의 인원 수와 날짜를 확인해 주세요.'
    if (!operations.rulePriorities || typeof operations.rulePriorities !== 'object' || Array.isArray(operations.rulePriorities) || Object.keys(operations.rulePriorities).some(key => !(key in defaultRulePriorities)) || Object.keys(defaultRulePriorities).some(key => !Number.isInteger(operations.rulePriorities[key]) || operations.rulePriorities[key] < 1 || operations.rulePriorities[key] > 19)) return '자동 편성 우선순위는 1~19 사이 정수로 설정해 주세요.'
    if (operations.weekdayMinimum > operations.weekdayTarget || operations.weekendMinimum > operations.weekendTarget) return '최소 근무인원은 목표 인원보다 클 수 없습니다.'
    for (const prefix of ['weekday', 'weekend']) for (const type of ['Regular', 'Contract']) if (operations[`${prefix}${type}Minimum`] > operations[`${prefix}${type}Target`]) return '담당 직무별 최소 인원은 해당 목표 인원보다 클 수 없습니다.'
    settings.operations = { ...settings.operations, ...Object.fromEntries(Object.keys(ranges).map(key => [key, operations[key]])), staffingMode: operations.staffingMode, monthlyRestMode: operations.monthlyRestMode, requireRegularEachShift: operations.requireRegularEachShift, weekendRegularFullShift: operations.weekendRegularFullShift, requireProduceOpener: operations.requireProduceOpener, preventSimultaneousProduceRest: operations.preventSimultaneousProduceRest, noConsecutiveClose: operations.noConsecutiveClose, noFullCloseAdjacent: operations.noFullCloseAdjacent, allowFullShiftGeneration: operations.allowFullShiftGeneration, rulePriorities: { ...defaultRulePriorities, ...operations.rulePriorities } }
    if (typeof operations.fixShiftStaffing !== 'boolean') return '조별 인원 고정 설정을 확인해 주세요.'
    if (operations.preventSimultaneousRegularRest !== undefined) {
      if (typeof operations.preventSimultaneousRegularRest !== 'boolean') return '정규직 동시휴무 제한 설정을 확인해 주세요.'
      settings.operations.preventSimultaneousRegularRest = operations.preventSimultaneousRegularRest
    }
    settings.operations.capDailyStaffingAtTarget = operations.capDailyStaffingAtTarget
    settings.operations.fixShiftStaffing = operations.fixShiftStaffing
  }
}

router.put('/api/settings', requireAdmin, async (req, res) => {
  let error
  const settings = await updateSettings(async current => {
    const before = JSON.stringify({ ...current, confirmedMonths: [] })
    error = await applySettingsPatch(current, req.body ?? {})
    if (error) return false
    // 설정 저장만으로는 확정할 수 없고, 내용이 바뀌면 확정을 해제한다.
    if (JSON.stringify({ ...current, confirmedMonths: [] }) !== before) current.confirmedMonths = []
  })
  if (error) return res.status(400).json({ error })
  res.json(settings)
})

router.get('/api/holidays', async (req, res) => {
  const year = Number(req.query.year)
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return res.status(400).json({ error: '연도를 확인해 주세요.' })
  res.json(holidaysFor(year, await readSettings()))
})
