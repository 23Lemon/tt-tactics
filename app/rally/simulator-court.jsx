import { useEffect, useLayoutEffect, useImperativeHandle, useRef, useState } from 'react'
import { Expand, ExternalLink, Shrink } from 'lucide-react'
import {
  activeReplaySession,
  isViewerReply,
  replayCanToggleExpand,
  simulatorLineKey,
  trySimulatorExport,
  viewerMessage,
  viewerOrigin,
  viewerUrl,
} from './simulator-link.mjs'

function isModalDialog(box) {
  try { return Boolean(box?.matches?.(':modal')) }
  catch { return false }
}

function Replay({ link, payload, onExit, replayRef }) {
  const iframe = useRef(null)
  const dialog = useRef(null)
  const modalOpen = useRef(false)
  const pendingStep = useRef(null)
  const [status, setStatus] = useState('loading')
  const [expanded, setExpanded] = useState(false)
  const [attempt, setAttempt] = useState(0)

  function send(type, fields) {
    iframe.current?.contentWindow?.postMessage(viewerMessage(type, fields), viewerOrigin)
  }

  function exitTo2D() {
    const box = dialog.current
    if (box?.open) box.close()
    modalOpen.current = false
    onExit()
  }

  function retry() {
    setStatus('loading')
    setAttempt(n => n + 1)
  }

  useImperativeHandle(replayRef, () => ({
    select(index) {
      if (status === 'ready') send('SELECT_STROKE', { index })
      else pendingStep.current = index
      dialog.current?.scrollIntoView({ block: 'nearest' })
    },
  }), [status])

  useLayoutEffect(() => {
    const box = dialog.current
    if (!box) return
    if (!box.open) box.show()
    if (box.closest?.('.notebook-plan')) box.scrollIntoView({ block: 'nearest' })
    return () => {
      if (box.open) box.close()
      modalOpen.current = false
    }
  }, [])

  useLayoutEffect(() => {
    const frame = iframe.current
    if (!frame) return
    let state = 'loading'
    const connect = () => {
      if (state !== 'loading') return
      send('CONNECT')
    }
    const timer = window.setTimeout(() => {
      if (state === 'loading') {
        state = 'failed'
        setStatus('failed')
      }
    }, 12000)
    function receive(event) {
      if (!isViewerReply(event, frame.contentWindow)) return
      switch (event.data.type) {
        case 'READY':
          if (state === 'loading') send('LOAD_ROUTINE', { payload })
          break
        case 'LOADED':
          if (state !== 'loading') break
          state = 'ready'
          window.clearTimeout(timer)
          if (pendingStep.current != null) {
            send('SELECT_STROKE', { index: pendingStep.current })
            pendingStep.current = null
          }
          setStatus('ready')
          break
        case 'ERROR':
          state = 'failed'
          window.clearTimeout(timer)
          setStatus('failed')
          break
        case 'EXPAND':
          if (state === 'ready') setExpanded(true)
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
    if (!box) return
    const isModal = modalOpen.current || isModalDialog(box)
    if (expanded) {
      if (!isModal) {
        if (box.open) box.close()
        box.showModal()
        modalOpen.current = true
      }
    } else if (isModal) {
      box.close()
      box.show()
      modalOpen.current = false
    }
  }, [expanded])

  useEffect(() => {
    if (status === 'ready') send('SET_EXPANDED', { expanded })
  }, [expanded, status])

  const canToggleExpand = replayCanToggleExpand(status, expanded)

  return <dialog className="rally-replay" ref={dialog} aria-label="当前线路的 3D 演示"
    onCancel={event => { event.preventDefault(); event.stopPropagation(); setExpanded(false) }}>
    <div className="rally-replay-top">
      <span className="rally-replay-top-actions">
        <button type="button" className="rally-link-button" disabled={!canToggleExpand}
          onClick={() => setExpanded(value => !value)}>
          {expanded ? <Shrink size={15}/> : <Expand size={15}/>}
          {expanded ? '收起' : '放大微调'}
        </button>
        {expanded && <button type="button" className="rally-link-button" onClick={exitTo2D}>返回 2D</button>}
      </span>
      <a href={link} className="rally-link-button" target="_blank" rel="noopener noreferrer">
        完整实验室<ExternalLink size={14} aria-hidden="true"/>
      </a>
    </div>
    <div className="rally-replay-body">
      <iframe key={attempt} ref={iframe} src={viewerUrl} title="PingGo 套路回放"
        referrerPolicy="no-referrer" sandbox="allow-scripts allow-same-origin" />
      {status !== 'ready' && <div role="status" className="rally-replay-status">
        {status === 'loading' ? <>
          <span>正在加载 3D 球台…</span>
          <div className="rally-replay-status-actions">
            {expanded && <button type="button" className="rally-link-button" onClick={() => setExpanded(false)}>退出放大</button>}
            <button type="button" className="rally-link-button" onClick={exitTo2D}>返回 2D</button>
          </div>
        </> : <>
          <span>暂时无法播放，可切回 2D 或打开完整实验室。</span>
          <div className="rally-replay-status-actions">
            <button type="button" className="rally-link-button" onClick={retry}>重试</button>
            {expanded && <button type="button" className="rally-link-button" onClick={() => setExpanded(false)}>退出放大</button>}
            <button type="button" className="rally-link-button" onClick={exitTo2D}>返回 2D</button>
          </div>
        </>}
      </div>}
    </div>
  </dialog>
}

export default function SimulatorCourt({ draft, resetKey = '', replayRef, children }) {
  const sessionKey = simulatorLineKey(draft, resetKey)
  const [replaySession, setReplaySession] = useState(null)
  const [exportError, setExportError] = useState(null)
  const activeSession = activeReplaySession(replaySession, sessionKey)
  const showReplay = Boolean(activeSession)
  const activeError = exportError?.key === sessionKey ? exportError.message : ''

  useEffect(() => {
    if ((!replaySession || replaySession.key === sessionKey) && (!exportError || exportError.key === sessionKey)) return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setReplaySession(current => (current && current.key !== sessionKey ? null : current))
      setExportError(current => (current && current.key !== sessionKey ? null : current))
    })
    return () => { cancelled = true }
  }, [sessionKey, replaySession, exportError])

  function openReplay() {
    if (showReplay) return
    const exported = trySimulatorExport(draft)
    if (!exported.ok) {
      setReplaySession(null)
      setExportError({ key: sessionKey, message: exported.error })
      return
    }
    setExportError(null)
    setReplaySession({ key: sessionKey, payload: exported.payload, link: exported.link })
  }

  function closeReplay() {
    setReplaySession(null)
    setExportError(null)
  }

  return <>
    <div className="rally-display-switch" role="group" aria-label="球台视图">
      <button type="button" aria-pressed={!showReplay} onClick={closeReplay}>2D 球路</button>
      <button type="button" aria-pressed={showReplay} onClick={openReplay}>3D 演示</button>
    </div>
    {activeError && <p role="status" className="rally-replay-fallback">{activeError} 已保留 2D 球路。</p>}
    <div hidden={showReplay}>{children}</div>
    {activeSession && <Replay key={activeSession.key} payload={activeSession.payload} link={activeSession.link} onExit={closeReplay} replayRef={replayRef}/>}
  </>
}
