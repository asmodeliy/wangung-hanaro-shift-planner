/** URL의 번호를 양의 정수로 읽는다. 잘못된 값이면 null (DB에 NaN을 넘기지 않는다). */
export function positiveId(value) {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}
