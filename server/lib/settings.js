import db from '../postgres.js'
import { defaultOperationRules, defaultRulePriorities, validDate } from '../planner.js'
import { dutyGroups } from '../store-duty.js'

export const defaultSettings = {
  shiftTimes: {
    open: { regular: { start: '08:00', end: '17:00' }, contract: { start: '08:30', end: '17:30' } },
    close: { regular: { start: '11:00', end: '20:00' }, contract: { start: '11:00', end: '20:00' } },
    produceOpen: { start: '08:00', end: '17:00' },
    compose: { start: '09:30', end: '18:30' },
  },
  storeDutyGroups: { office: [], compose: [], butcher: [] },
  daysOffPairs: [], additionalHolidays: [], produceOpenExceptions: [], editablePastShiftDates: [], storeDuties: {}, confirmedMonths: [], operations: { ...defaultOperationRules },
}
export async function readSettings() {
  const row = await db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?').get('main')
  if (!row) return structuredClone(defaultSettings)
  const stored = JSON.parse(row.setting_value)
  const savedTimes = stored.shiftTimes && typeof stored.shiftTimes === 'object' ? stored.shiftTimes : {}
  const mergeShiftTime = (shift, type) => {
    const value = savedTimes[shift]?.[type]
    return { ...defaultSettings.shiftTimes[shift][type], ...(value && typeof value === 'object' ? value : {}) }
  }
  const settings = {
    ...defaultSettings,
    ...stored,
    shiftTimes: {
      open: { regular: mergeShiftTime('open', 'regular'), contract: mergeShiftTime('open', 'contract') },
      close: { regular: mergeShiftTime('close', 'regular'), contract: mergeShiftTime('close', 'contract') },
      produceOpen: { ...defaultSettings.shiftTimes.produceOpen, ...(savedTimes.produceOpen && typeof savedTimes.produceOpen === 'object' ? savedTimes.produceOpen : {}) },
      compose: { ...defaultSettings.shiftTimes.compose, ...savedTimes.compose },
    },
    operations: { ...defaultOperationRules, ...stored.operations, rulePriorities: { ...defaultRulePriorities, ...stored.operations?.rulePriorities } },
  }
  delete settings.operations.avoidUnneededProduceBackup
  settings.daysOffPairs = Array.isArray(settings.daysOffPairs) ? settings.daysOffPairs : []
  settings.produceOpenExceptions = Array.isArray(settings.produceOpenExceptions) ? settings.produceOpenExceptions.filter(validDate) : []
  settings.editablePastShiftDates = Array.isArray(settings.editablePastShiftDates) ? settings.editablePastShiftDates.filter(validDate) : []
  settings.storeDuties = settings.storeDuties && typeof settings.storeDuties === 'object' && !Array.isArray(settings.storeDuties) ? settings.storeDuties : {}
  settings.storeDutyGroups = Object.fromEntries(dutyGroups.map(group => [group, Array.isArray(stored.storeDutyGroups?.[group]) ? stored.storeDutyGroups[group] : []]))
  return settings
}
export function shiftTimesForEmployee(employmentType, code, settings, produceQualified = false, produceBackup = false, employeeId) {
  if (settings.storeDutyGroups.compose.includes(employeeId)) return settings.shiftTimes.compose
  const type = employmentType === '계약직' ? 'contract' : 'regular'
  if (code === 'open' && (produceQualified || produceBackup)) return settings?.shiftTimes?.produceOpen ?? defaultSettings.shiftTimes.produceOpen
  if (code === 'full') {
    const openTime = (produceQualified || produceBackup) ? (settings?.shiftTimes?.produceOpen ?? defaultSettings.shiftTimes.produceOpen) : settings?.shiftTimes?.open?.[type] ?? defaultSettings.shiftTimes.open[type]
    return {
      start: openTime.start,
      end: settings?.shiftTimes?.close?.[type]?.end ?? defaultSettings.shiftTimes.close[type].end,
    }
  }
  return settings?.shiftTimes?.[code]?.[type] ?? defaultSettings.shiftTimes[code][type]
}
/** 설정 행을 잠그고 읽어 고친 뒤 저장한다. 동시에 저장해도 서로 덮어쓰지 않는다. mutate가 false를 돌려주면 저장하지 않는다. */
export function updateSettings(mutate) {
  return db.transaction(async () => {
    await db.prepare("SELECT setting_key FROM app_settings WHERE setting_key = 'main' FOR UPDATE").get()
    const settings = await readSettings()
    if (await mutate(settings) !== false) await saveSettings(settings)
    return settings
  })()
}
/** 근무표가 바뀌면 그 달의 확정을 해제한다. 월을 지정하지 않으면(직원·조건 변경) 전부 해제한다. */
export function invalidateConfirmed(month) {
  return updateSettings(settings => {
    const next = month ? settings.confirmedMonths.filter(item => item !== month) : []
    if (next.length === settings.confirmedMonths.length) return false
    settings.confirmedMonths = next
  })
}
export async function saveSettings(value) {
  await db.prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value').run('main', JSON.stringify(value))
}
