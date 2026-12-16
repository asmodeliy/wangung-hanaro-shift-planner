import { useState } from 'react'
import { formatPartTimeSchedule } from '../../shared/part-time.mjs'
import type { AppState } from '../hooks/useApp'
import type { Employee } from '../types'
import { employmentLabel, isActive } from '../lib/schedule'
import { Icon } from '../components/Icon'
import { PageHead } from '../components/PageHead'
import { AccountDialog, EmployeeDialog } from '../components/EmployeeDialogs'

const dutyLabel = { functional: '일반직 업무', support: '계약직 업무', other: '기타 업무', partTime: '파트타이머' } as const

export function EmployeesPage({ app }: { app: AppState }) {
  const { employees, activeEmployees, accounts, load, loading } = app
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<Employee | 'new' | null>(null)
  const [accountFor, setAccountFor] = useState<Employee | null>(null)
  const rows = employees.filter(employee => employee.name.includes(search.trim()))
  return <>
    <PageHead title="직원 관리" description="직원 정보와 개인 로그인 계정을 관리합니다.">
      <button type="button" className="btn btn-primary" onClick={() => setEditing('new')}><Icon name="plus" size={16}/>직원 추가</button>
    </PageHead>
    <section className="panel pad">
      <div className="section-head">
        <div><h2>직원 명단 <span className="count">{employees.length}</span></h2><p className="muted small">재직 {activeEmployees.length}명 · 채용 구분은 고용 형태, 담당 직무는 인원 산정에 사용합니다.</p></div>
        <input type="search" className="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="이름 검색" aria-label="직원 이름 검색"/>
      </div>
      {loading ? <div className="state"><i className="spinner"/>불러오는 중입니다.</div>
        : rows.length === 0
          ? <div className="empty"><b>{employees.length ? '검색 결과가 없습니다' : '등록된 직원이 없습니다'}</b><span>{employees.length ? '다른 이름으로 검색해 보세요.' : '직원 추가 버튼으로 명단을 시작하세요.'}</span></div>
          : <ul className="people">{rows.map(employee => {
            const account = accounts.find(item => item.employeeId === employee.id)
            return <li key={employee.id} className={isActive(employee) ? '' : 'is-inactive'}>
              <span className="people-main">
                <b>{employee.name}
                  {!isActive(employee) && <small className="tag tag-off">{employee.resignedDate ? `퇴사 · ${employee.resignedDate}` : '퇴사'}</small>}
                  {employee.produceQualified && <small className="tag tag-close">농산</small>}
                  {employee.produceBackup && <small className="tag tag-close">농산 대직</small>}
                  {employee.workRules?.fullShift && <small className="tag tag-full">종일 가능</small>}
                </b>
                <small>{employmentLabel(employee)} · {dutyLabel[employee.dutyType ?? 'functional']}{employee.dutyType === 'partTime' && employee.workRules?.partTimeSchedule ? ` · ${formatPartTimeSchedule(employee.workRules.partTimeSchedule)}` : ''}{employee.notes && ` · ${employee.notes}`}</small>
              </span>
              <span className={`account ${account ? 'is-ready' : ''}`}><i aria-hidden="true"/>{account ? account.username : '계정 없음'}</span>
              <span className="people-actions">
                <button type="button" className="btn btn-sm" onClick={() => setAccountFor(employee)}>{account ? '계정 관리' : '계정 발급'}</button>
                <button type="button" className="btn btn-sm" onClick={() => setEditing(employee)}>수정</button>
              </span>
            </li>
          })}</ul>}
    </section>
    {editing && <EmployeeDialog employee={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={load}/>}
    {accountFor && <AccountDialog employee={accountFor} account={accounts.find(item => item.employeeId === accountFor.id)} onClose={() => setAccountFor(null)} onSaved={load}/>}
  </>
}
