import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import db from '../postgres.js'
import { defaultOperationRules, defaultRules, normalizeRules } from '../planner.js'
import { dataDir } from './env.js'
import { defaultSettings, saveSettings } from './settings.js'

/** 빈 데이터베이스의 최초 직원·설정 입력과 1회성 마이그레이션. */
export async function seedDatabase() {
  const employeeCount = Number((await db.prepare('SELECT COUNT(*) AS n FROM employees').get()).n)
  if (employeeCount === 0) {
    const seedPath = path.join(dataDir, 'initial-employees.json')
    if (existsSync(seedPath)) {
      const seed = JSON.parse(readFileSync(seedPath, 'utf8').replace(/^\uFEFF/, ''))
      const insert = db.prepare('INSERT INTO employees (name, employment_type, duty_type, produce_qualified, produce_backup, work_rules, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)')
      await db.transaction(async () => {
        for (const [index, employee] of seed.entries()) await insert.run(employee.name, employee.employmentType ?? '정규직', employee.dutyType ?? (employee.employmentType === '계약직' ? 'support' : 'functional'), employee.produceQualified ? 1 : 0, employee.produceBackup ? 1 : 0, JSON.stringify(normalizeRules(employee.workRules ?? defaultRules)), index)
      })()
    }
  }

  if (!(await db.prepare('SELECT 1 FROM app_settings WHERE setting_key = ?').get('main'))) {
    const settings = structuredClone(defaultSettings)
    const seedPath = path.join(dataDir, 'initial-settings.json')
    if (existsSync(seedPath)) Object.assign(settings, JSON.parse(readFileSync(seedPath, 'utf8').replace(/^\uFEFF/, '')))
    await db.prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)').run('main', JSON.stringify(settings))
  }
  const fullShiftMigration = await db.prepare('SELECT 1 FROM app_settings WHERE setting_key = ?').get('migration:allow-full-shift-generation')
  if (!fullShiftMigration) {
    const row = await db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?').get('main')
    if (row) {
      const value = JSON.parse(row.setting_value)
      value.operations = { ...defaultOperationRules, ...value.operations }
      value.operations.allowFullShiftGeneration = true
      await saveSettings(value)
    }
    await db.prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO NOTHING').run('migration:allow-full-shift-generation', 'done')
  }
}
