import test from 'node:test'
import assert from 'node:assert/strict'
import { nextShift } from '../src/lib/shiftCycle.ts'

const date = '2027-01-15'
const person = { id: 9, employmentType: '계약직', active: true, workRules: { fullShift: true, allowedShifts: ['open', 'close'] } }
const full = { employeeId: 1, employeeName: '기존 직원', date, code: 'full' }
const step = (shifts, active = true, employee = person) =>
  nextShift(employee, date, 'close', shifts, [employee, { id: 1, active }], false)

test('종일 가능한 계약직은 평일 마감 다음에 종일을 선택하고, 중복 시 배정자를 안내한다', () => {
  assert.deepEqual(step([full]), { code: 'off', occupiedBy: '기존 직원' })
  assert.deepEqual(step([]), { code: 'full' })
  assert.deepEqual(step([full], false), { code: 'full' })
  assert.deepEqual(step([{ ...full, date: '2027-01-16' }]), { code: 'full' })
  assert.deepEqual(step([full], true, { ...person, workRules: {} }), { code: 'off' })
})
