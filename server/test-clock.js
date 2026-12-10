// API 테스트는 2026-10~12월 날짜를 기준으로 쓰여 있다. 실제 날짜가 지나도 깨지지 않도록 시계를 고정한 날짜에서 시작한다.
const RealDate = Date
const offset = RealDate.parse('2026-10-01T00:00:00Z') - RealDate.now()
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [RealDate.now() + offset])) }
  static now() { return RealDate.now() + offset }
}
