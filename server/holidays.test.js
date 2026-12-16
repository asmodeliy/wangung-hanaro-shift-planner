import { test } from 'node:test'
import assert from 'node:assert/strict'
import { holidaysFor } from './lib/schedule-store.js'

const emptySettings = { additionalHolidays: [] }

test('한국 공휴일은 설날·추석 연휴 전체와 대체공휴일을 포함한다', () => {
  const dates2027 = holidaysFor(2027, emptySettings).map(item => item.date)
  for (const date of ['2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09']) {
    assert.ok(dates2027.includes(date), `2027-02 공휴일 누락: ${date}`)
  }
  for (const date of ['2027-09-14', '2027-09-15', '2027-09-16']) {
    assert.ok(dates2027.includes(date), `2027-09 공휴일 누락: ${date}`)
  }

  const dates2026 = holidaysFor(2026, emptySettings).map(item => item.date)
  for (const date of ['2026-02-16', '2026-02-17', '2026-02-18']) {
    assert.ok(dates2026.includes(date), `2026-02 공휴일 누락: ${date}`)
  }
  assert.ok(!dates2026.includes('2026-02-19'), '2026-02-19는 설날 연휴가 아니다')
})
