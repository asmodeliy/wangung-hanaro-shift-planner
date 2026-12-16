import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultPayPeriod } from '../shared/pay-period.mjs'
import { netWorkMinutes } from '../shared/work-time.mjs'

test('payroll defaults follow the reported regular and contract periods across a year boundary', () => {
  assert.deepEqual(defaultPayPeriod('2026-12', '정규직'), { from: '2026-11-01', to: '2026-11-30' })
  assert.deepEqual(defaultPayPeriod('2026-12', '계약직'), { from: '2026-11-20', to: '2026-12-20' })
  assert.deepEqual(defaultPayPeriod('2027-01', '계약직'), { from: '2026-12-20', to: '2027-01-20' })
})

test('paid work time deducts the entered break and rejects invalid or nonpositive shifts', () => {
  assert.equal(netWorkMinutes('09:00', '15:30', 60), 330)
  assert.equal(netWorkMinutes('09:00', '12:00', 0), 180)
  for (const args of [['09:00', '12:00', 180], ['12:00', '09:00', 0], ['09:00', '12:00', -1], ['09:00', '12:00', 0.5]]) {
    assert.equal(netWorkMinutes(...args), null)
  }
})
