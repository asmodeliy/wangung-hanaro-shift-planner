import { useCallback, useEffect, useRef, useState } from 'react'
import type { Page } from '../types'
import { api, messageOf } from '../lib/api'
import { customReplyOption, isPresetReplyEmail, presetReplyEmails, readSavedReplyEmail, saveReplyEmail } from '../lib/feedbackEmail'
import { toast, toastError } from '../lib/ui'
import { PageHead } from '../components/PageHead'

type FeedbackPageKey = Exclude<Page, 'feedback'> | 'common'
type Category = 'bug' | 'feedback'
type Item = { id: number; username: string; replyEmail: string; category: Category; page: FeedbackPageKey; area: string; detail: string; title: string; description: string; status: 'open' | 'done'; reply: string; repliedAt: string | null; createdAt: string; marks: { date: string; name: string }[] }
const pageLabels: Record<FeedbackPageKey, string> = { schedule: '월간 근무표', requests: '희망휴무', attendance: '근태 모니터링', employees: '직원 관리', settings: '운영 설정', common: '공통·로그인' }
const areas: Record<FeedbackPageKey, string[]> = {
  schedule: ['달력·근무표 표시', '자동 편성', '확인 항목·룰 위반', '근무 수정·확정', '내보내기·인쇄', '기타 위치'],
  requests: ['희망휴무 신청·취소', '신청 목록', '관리자 승인·반려', '기타 위치'],
  attendance: ['파일 업로드', '근태 비교 결과', '직원 이름 매칭', '기타 위치'],
  employees: ['직원 목록', '직원 정보 수정', '계정 관리', '기타 위치'],
  settings: ['근무시간', '자동 편성 룰', '룰 우선순위', '휴일·날짜 예외', '기타 위치'],
  common: ['로그인·계정', '메뉴·화면', '모바일 사용', '기타 위치'],
}
const maxImageSize = 1024 * 1024
const dateText = (value: string) => new Date(value).toLocaleDateString('ko-KR', { month: 'long', day: 'numeric' })

/** 관리자가 답변을 적고 상태를 바꾼다. 메일은 ‘메일로 답변 보내기’를 눌렀을 때만 나간다. */
function ReplyForm({ item, mailReady, onChanged }: { item: Item; mailReady: boolean; onChanged: (item: Item) => void }) {
  const [reply, setReply] = useState(item.reply)
  const [done, setDone] = useState(true)
  const [busy, setBusy] = useState(false)
  const send = async (notify: boolean) => {
    setBusy(true)
    try {
      const result = await api<{ item: Item; mailed: boolean; mailError?: string }>(`/api/feedback/${item.id}`, { method: 'PATCH', body: JSON.stringify({ status: done ? 'done' : 'open', reply, notify }) })
      onChanged(result.item)
      if (result.mailError) toastError(result.mailError)
      else toast(result.mailed ? `${item.replyEmail}로 답변을 보냈습니다.` : '답변을 저장했습니다.')
    } catch (error) { toastError(messageOf(error, '답변을 저장하지 못했습니다.')) }
    finally { setBusy(false) }
  }
  return <div className="reply-form">
    <label className="field">답변<textarea rows={3} maxLength={3000} value={reply} onChange={event => setReply(event.target.value)} placeholder="무엇을 어떻게 반영했는지 적어 주세요."/></label>
    <label className="check"><input type="checkbox" checked={done} onChange={event => setDone(event.target.checked)}/><span>개선 완료로 표시</span></label>
    <div className="inline">
      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void send(false)}>저장만 하기</button>
      <button type="button" className="btn btn-sm btn-primary" disabled={busy || !reply.trim() || !mailReady} onClick={() => void send(true)}>{busy ? '보내는 중…' : '메일로 답변 보내기'}</button>
    </div>
  </div>
}

export function FeedbackPage({ initialPage, isAdmin }: { initialPage: FeedbackPageKey; isAdmin: boolean }) {
  const [category, setCategory] = useState<Category>('bug')
  const [page, setPage] = useState<FeedbackPageKey>(initialPage)
  const [area, setArea] = useState(areas[initialPage][0])
  const [detail, setDetail] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [replyEmail, setReplyEmail] = useState(readSavedReplyEmail)
  const [customEmailMode, setCustomEmailMode] = useState(() => !isPresetReplyEmail(readSavedReplyEmail()))
  const [photos, setPhotos] = useState<File[]>([])
  const [mailReady, setMailReady] = useState(false)
  const [items, setItems] = useState<Item[] | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const photoInput = useRef<HTMLInputElement>(null)

  const refresh = useCallback(async () => {
    try { setItems(await api<Item[]>('/api/feedback')) }
    catch (cause) { setItems([]); toastError(messageOf(cause, '보낸 의견을 불러오지 못했습니다.')) }
  }, [])
  useEffect(() => {
    void refresh()
    void api<{ configured: boolean }>('/api/feedback/status')
      .then(status => { setMailReady(status.configured) })
      .catch(() => setMailReady(false))
  }, [refresh])

  const selectPhotos = (selection: FileList | null) => {
    const selected = Array.from(selection ?? [])
    if (photoInput.current) photoInput.current.value = ''
    if (selected.length > 3) return setError('사진은 최대 3장까지 첨부할 수 있습니다.')
    if (selected.some(file => !['image/png', 'image/jpeg', 'image/webp'].includes(file.type))) return setError('PNG, JPEG, WebP 사진만 첨부할 수 있습니다.')
    if (selected.some(file => file.size > maxImageSize)) return setError('사진 한 장은 1MB 이하로 올려 주세요.')
    setError('')
    setPhotos(selected)
  }

  const submit = async () => {
    if (submitting) return
    setSubmitting(true)
    setError('')
    const form = new FormData()
    Object.entries({ category, page, area, detail, title, description, replyEmail }).forEach(([key, value]) => form.set(key, value))
    photos.forEach(photo => form.append('photos', photo))
    try {
      const result = await api<{ mailed: boolean; photosLost: boolean }>('/api/feedback', { method: 'POST', body: form })
      saveReplyEmail(replyEmail)
      setTitle(''); setDescription(''); setDetail(''); setPhotos([])
      if (result.photosLost) toast('의견은 접수했지만 사진은 전달되지 않았습니다. 필요하면 개발 담당자에게 직접 보내 주세요.', 'info')
      else toast('의견을 접수했습니다. 처리되면 입력한 메일로 알려드립니다.')
      await refresh()
    } catch (cause) { setError(messageOf(cause, '의견을 보내지 못했습니다.')) }
    finally { setSubmitting(false) }
  }

  return <>
    <PageHead title="의견 보내기" description="오류나 불편한 점을 알려 주세요. 처리 결과는 입력한 메일과 이 화면에서 확인할 수 있습니다."/>
    <div className="feedback-layout">
      <form className="panel pad" onSubmit={event => { event.preventDefault(); void submit() }}>
        <fieldset className="choices"><legend className="sr-only">보낼 내용의 종류</legend>
          {([['bug', '버그 신고', '오류가 나거나 예상과 다르게 동작해요.'], ['feedback', '개선 의견', '화면이나 기능을 바꿨으면 해요.']] as const).map(([value, label, hint]) =>
            <label key={value} className={`choice ${category === value ? 'is-selected' : ''}`}>
              <input type="radio" className="sr-only" name="category" checked={category === value} onChange={() => setCategory(value)}/>
              <b>{label}</b><small>{hint}</small>
            </label>)}
        </fieldset>
        <div className="field-row">
          <label className="field">화면<select value={page} onChange={event => { const next = event.target.value as FeedbackPageKey; setPage(next); setArea(areas[next][0]) }}>{Object.entries(pageLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label className="field">위치<select value={area} onChange={event => setArea(event.target.value)}>{areas[page].map(value => <option key={value}>{value}</option>)}</select></label>
        </div>
        <label className="field">세부 위치 (선택)<input value={detail} maxLength={120} onChange={event => setDetail(event.target.value)} placeholder="예: 12월 자동 편성 결과의 확인 항목 숫자"/></label>
        <label className="field">제목<input required minLength={3} maxLength={120} value={title} onChange={event => setTitle(event.target.value)} placeholder={category === 'bug' ? '예: 휴무일에 근무가 배정돼요' : '예: 주간 근무표에 직원 검색이 필요해요'}/></label>
        <label className="field">내용<textarea required minLength={10} maxLength={5000} rows={6} value={description} onChange={event => setDescription(event.target.value)} placeholder="무엇을 하다가 생긴 일인지, 어떻게 되길 기대했는지 적어 주세요."/><small>{description.length.toLocaleString()} / 5,000자</small></label>
        <label className="field">답변받을 왕궁농협 메일
          <select value={customEmailMode ? customReplyOption : replyEmail} onChange={event => {
            const value = event.target.value
            if (value === customReplyOption) {
              setCustomEmailMode(true)
              if (isPresetReplyEmail(replyEmail)) setReplyEmail('')
            } else {
              setCustomEmailMode(false)
              setReplyEmail(value)
            }
          }}>
            {presetReplyEmails.map(address => <option key={address} value={address}>{address}</option>)}
            <option value={customReplyOption}>직접 입력</option>
          </select>
          {customEmailMode && <input required type="email" maxLength={254} autoComplete="email" value={replyEmail} onChange={event => setReplyEmail(event.target.value)} placeholder="name@nonghyup.com"/>}
          <small>처리 결과를 이 주소로 보냅니다.</small>
        </label>
        <label className="field">사진 (선택 · 최대 3장, 장당 1MB)<input ref={photoInput} type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={event => selectPhotos(event.currentTarget.files)}/></label>
        {photos.length > 0 && <ul className="list">{photos.map((photo, index) => <li key={`${photo.name}:${index}`}><span><b>{photo.name}</b><small>{(photo.size / 1024).toFixed(0)}KB</small></span><button type="button" className="link" onClick={() => setPhotos(current => current.filter((_, i) => i !== index))}>제거</button></li>)}</ul>}
        {error && <div className="alert alert-error" role="alert"><p>{error}</p></div>}
        <button className="btn btn-primary btn-block" disabled={submitting}>{submitting ? '보내는 중…' : '의견 보내기'}</button>
        <small className="muted">사진은 개발 담당자에게 메일로만 전달하고 앱에는 저장하지 않습니다.</small>
      </form>

      <section className="panel pad">
        <div><h2>{isAdmin ? '접수된 의견' : '내가 보낸 의견'} {items && <span className="count">{items.length}</span>}</h2>
          {isAdmin && items && !mailReady && <p className="muted small">메일 발송이 연결되지 않아 답변은 이 화면에만 남습니다. 서버에 AgentMail 또는 Gmail 설정이 필요합니다.</p>}</div>
        {items === null ? <div className="state"><i className="spinner"/>불러오는 중입니다.</div>
          : items.length === 0 ? <div className="empty"><b>아직 의견이 없습니다</b></div>
            : <ul className="feedback-items">{items.map(item => <li key={item.id}>
              <details>
                <summary>
                  <span className={`status ${item.status === 'done' ? 'status-approved' : 'status-pending'}`}>{item.status === 'done' ? '개선 완료' : item.reply ? '답변 있음' : '접수'}</span>
                  <b>{item.title}</b>
                  <small>{item.category === 'bug' ? '버그' : '의견'} · {pageLabels[item.page]} · {dateText(item.createdAt)}{isAdmin && ` · ${item.username}`}</small>
                </summary>
                <p className="pre-line">{item.description}</p>
                {item.marks.length > 0 && <ul className="mark-list is-static" aria-label="근무표에서 표시한 곳">{item.marks.map(mark => <li key={`${mark.date}:${mark.name}`}><span>{Number(mark.date.slice(5, 7))}/{Number(mark.date.slice(8))} {mark.name}</span></li>)}</ul>}
                <small className="muted">{item.area}{item.detail && ` · ${item.detail}`} · 답변 메일 {item.replyEmail}{item.repliedAt && ` · ${dateText(item.repliedAt)} 메일 발송`}</small>
                {isAdmin ? <ReplyForm item={item} mailReady={mailReady} onChanged={next => setItems(current => current?.map(value => value.id === next.id ? next : value) ?? null)}/>
                  : item.reply && <div className="reply"><b>답변</b><p className="pre-line">{item.reply}</p></div>}
              </details>
            </li>)}</ul>}
      </section>
    </div>
  </>
}
