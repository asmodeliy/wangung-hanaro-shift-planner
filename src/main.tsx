import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css'
import './styles/base.css'
import './styles/layout.css'
import './styles/schedule.css'
import './styles/pages.css'
import App from './App.tsx'

class RenderErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) { return { error } }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('화면을 표시하지 못했습니다.', error, info.componentStack)
  }

  render() {
    if (this.state.error) return <main className="render-error"><h1>화면을 표시하지 못했습니다</h1><p>다시 불러와도 같은 문제가 생기면 ‘의견 보내기’로 알려 주세요.</p><pre>{this.state.error.message}</pre><button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>다시 불러오기</button></main>
    return this.props.children
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RenderErrorBoundary><App /></RenderErrorBoundary>
  </StrictMode>,
)
