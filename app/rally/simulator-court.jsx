import { useEffect, useLayoutEffect, useImperativeHandle, useRef, useState } from 'react'
import { Expand, ExternalLink, Shrink } from 'lucide-react'
import { simulatorLink, simulatorPayload, viewerMessage, isViewerReply, viewerOrigin, viewerUrl } from './simulator-link.mjs'

function Replay({ link, payload, replayRef }) {
  const iframe = useRef(null)
  const dialog = useRef(null)
  const pendingStep = useRef(null)
  const [status, setStatus] = useState('loading')
  const [expanded, setExpanded] = useState(false)
  const [attempt, setAttempt] = useState(0)

  function send(type, fields) {
    iframe.current?.contentWindow?.postMessage(viewerMessage(type, fields), viewerOrigin)
  }

  useImperativeHandle(replayRef, () => ({
    select(index) {
      if (status === 'ready') send('SELECT_STROKE', { index })
      else pendingStep.current = index
      dialog.current?.scrollIntoView({ block: 'nearest' })
    },
  }), [status])

  useLayoutEffect(() => {
    const frame = iframe.current
    const box = dialog.current
    if (!box.open) box.show()
    if (box.closest('.notebook-plan')) box.scrollIntoView({ block: 'nearest' })
    let loaded = false
    const connect = () => {
      loaded = false
      send('CONNECT')
    }
    const timer = window.setTimeout(() => {
      if (!loaded) setStatus('failed')
    }, 12000)
    function receive(event) {
      if (!isViewerReply(event, frame.contentWindow)) return
      switch (event.data.type) {
        case 'READY':
          if (!loaded) send('LOAD_ROUTINE', { payload })
          break
        case 'LOADED':
          loaded = true
          window.clearTimeout(timer)
          if (pendingStep.current != null) {
            send('SELECT_STROKE', { index: pendingStep.current })
            pendingStep.current = null
          }
          setStatus('ready')
          break
        case 'ERROR':
          setStatus('failed')
          break
        case 'EXPAND':
          if (loaded) setExpanded(true)
          break
        case 'COLLAPSE':
          setExpanded(false)
          break
      }
    }
    window.addEventListener('message', receive)
    frame.addEventListener('load', connect)
    return () => {
      window.clearTimeout(timer)
      frame.removeEventListener('load', connect)
      window.removeEventListener('message', receive)
    }
  }, [attempt, payload])

  useEffect(() => {
    const box = dialog.current
    if (expanded) {
      box.close()
      box.showModal()
    } else if (box.matches(':modal')) {
      box.close()
      box.show()
    }
    if (status === 'ready') send('SET_EXPANDED', { expanded })
  }, [expanded, status])

  return <dialog className="rally-replay" ref={dialog} aria-label="当前线路的 3D 演示"
    onCancel={event => { event.preventDefault(); event.stopPropagation(); setExpanded(false) }}>
    <div className="rally-replay-top">
      <button type="button" className="rally-link-button" disabled={status !== 'ready'}
        onClick={() => setExpanded(!expanded)}>
        {expanded ? <Shrink size={15}/> : <Expand size={15}/>}
        {expanded ? '收起' : '放大微调'}
      </button>
      <a href={link} className="rally-link-button" target="_blank" rel="noopener noreferrer">
        完整实验室<ExternalLink size={14} aria-hidden="true"/>
      </a>
    </div>
    <div className="rally-replay-body">
      <iframe key={attempt} ref={iframe} src={viewerUrl} title="PingGo 套路回放"
        referrerPolicy="no-referrer" sandbox="allow-scripts allow-same-origin" />
      {status !== 'ready' && <div role="status" className="rally-replay-status">
        {status === 'loading' ? '正在加载 3D 球台…' : <>
          <span>暂时无法播放，可切回 2D 或打开完整实验室。</span>
          <button type="button" className="rally-link-button"
            onClick={() => { setStatus('loading'); setAttempt(n => n + 1) }}>重试</button>
        </>}
      </div>}
    </div>
  </dialog>
}

export default function SimulatorCourt({ draft, replayRef, children }) {
  const [showReplay, setShowReplay] = useState(false)
  const payload = simulatorPayload(draft)
  return <>
    <div className="rally-display-switch" role="group" aria-label="球台视图">
      <button type="button" aria-pressed={!showReplay} onClick={() => setShowReplay(false)}>2D 球路</button>
      <button type="button" aria-pressed={showReplay} onClick={() => setShowReplay(true)}>3D 演示</button>
    </div>
    <div hidden={showReplay}>{children}</div>
    {showReplay && <Replay key={payload} payload={payload} link={simulatorLink(draft)} replayRef={replayRef}/>}
  </>
}
