import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { ArrowLeft, Bookmark, ChevronDown, Copy, Download, Folder, ListChecks, Plus, RefreshCw, Search, Trash2, Upload, X } from "lucide-react"
import { MAX_ROUTINE_TITLE_LENGTH, playerEquipment, routineRoutes, shotActor, shotName, zoneName } from "../../lib/table-tennis/catalog.mjs"
import { shotDisplayName } from "../../lib/table-tennis/serve-display.mjs"
import { exportRoutine, exportRoutineLibrary } from "../../lib/table-tennis/sharing.mjs"
import { checkRoutes, fromRoutine, groupRoutineRoutes, routeCountSummary, routeWarning, suggestRoutineTitle } from "./rally-domain.mjs"
import { resolveLibraryCursor, updateLibraryCursor } from "./practice-slots.mjs"
import { createRoutineId } from "./routine-id.mjs"
import { useRoutineStorage } from "./routine-storage-context.js"
import { CategoryFilterMenu, CategoryManageContent, CategoryPicker } from "./category-picker.jsx"
import { validateCategoryName } from "./category-utils.mjs"
import RoutineCardPreview from "../routine-card.jsx"
import NotebookDetail, { NotebookDirectoryRow, NotebookMenu, NotebookSummary } from "./notebook-detail.jsx"
import { RoutineCourtThumb } from "./notebook-thumb.jsx"
import RoutineImportForm from "../routine-import.jsx"
import { DefaultNotebookSwitch } from "./default-notebook-switch.jsx"
import "./routines.css"
import "./notebook.css"
import "./notebook-studio.css"

const modeNames = { serve: "我发球", receive: "我接发" }
const statuses = { practice: "想练", using: "在用" }

// Records are replaced on reload, so edits and imports get fresh search text.
const searchTextByRecord = new WeakMap()
function routineSearchText(item) {
  if (searchTextByRecord.has(item)) return searchTextByRecord.get(item)
  const shots = routineRoutes(item.steps).flatMap(route => route.map((step, index) => {
    const actor = shotActor(item.mode, index)
    const display = shotDisplayName(step, actor, item)
    const raw = shotName(step, actor, item)
    return `${display} ${raw === display ? "" : raw} ${zoneName(step.zone)}`
  }))
  const text = [item.title, item.note, item.category, ...shots].join(" ").toLocaleLowerCase()
  searchTextByRecord.set(item, text)
  return text
}

function downloadJson(json, filename) {
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }))
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function EmptyCourtMark() {
  return (
    <svg className="nb-empty-court" viewBox="0 0 180 104" width="124" height="72" aria-hidden="true" focusable="false">
      <rect x="6" y="8" width="168" height="88" rx="10" fill="#11594f" />
      <rect x="11" y="13" width="158" height="78" rx="6" fill="none" stroke="rgba(255,255,255,0.75)" strokeWidth="2" />
      <line x1="12" y1="52" x2="168" y2="52" stroke="rgba(255,255,255,0.28)" strokeWidth="1.2" />
      <line x1="90" y1="6" x2="90" y2="98" stroke="rgba(232,247,239,0.85)" strokeWidth="2.4" />
      <path d="M24 72 Q60 44 108 32" fill="none" stroke="#f6c86e" strokeWidth="2.6" strokeLinecap="round" strokeDasharray="5 4" />
      <path d="M108 32 Q74 52 44 30" fill="none" stroke="#7cc8f8" strokeWidth="2.4" strokeLinecap="round" strokeDasharray="5 4" opacity="0.85" />
      <circle cx="108" cy="32" r="4.5" fill="#ffe28a" stroke="#102f29" strokeWidth="1.6" />
      <rect x="40" y="26" width="8" height="8" rx="2.2" fill="#7cc8f8" stroke="#102f29" strokeWidth="1.6" />
    </svg>
  )
}

function Modal({ title, badge, close, busy = false, wide = false, className = "", onBack, children }) {
  const element = useRef(null)
  const titleId = useId()
  useEffect(() => {
    const dialog = element.current
    const opener = document.activeElement
    dialog.showModal()
    const viewport = window.visualViewport
    let frame
    function fitViewport() {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (viewport.scale !== 1 || viewport.height >= window.innerHeight) {
          dialog.style.removeProperty("--routine-viewport-top")
          dialog.style.removeProperty("--routine-viewport-bottom")
          dialog.style.removeProperty("--routine-viewport-height")
          return
        }
        dialog.style.setProperty("--routine-viewport-top", viewport.offsetTop + "px")
        dialog.style.setProperty("--routine-viewport-bottom", Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) + "px")
        dialog.style.setProperty("--routine-viewport-height", viewport.height + "px")
        const focused = document.activeElement
        if (!dialog.contains(focused) || !focused.matches("input, textarea")) return
        const field = focused.getBoundingClientRect()
        const bounds = dialog.getBoundingClientRect()
        if (field.top < bounds.top + 8 || field.bottom > bounds.bottom - 8) {
          focused.scrollIntoView({ block: "nearest" })
        }
      })
    }
    viewport?.addEventListener("resize", fitViewport)
    viewport?.addEventListener("scroll", fitViewport)
    if (viewport) dialog.addEventListener("focusin", fitViewport)
    return () => {
      cancelAnimationFrame(frame)
      viewport?.removeEventListener("resize", fitViewport)
      viewport?.removeEventListener("scroll", fitViewport)
      dialog.removeEventListener("focusin", fitViewport)
      if (dialog.open) dialog.close()
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])
  return <dialog ref={element} className={`routine-modal ${className}${wide ? " routine-wide" : ""}`} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); if (!busy) close() }}
    onClick={event => { if (event.target === element.current && !busy) close() }}>
    <div className="routine-modal-content">
      <header className="routine-modal-header"><div className="notebook-header-start">
        {onBack && <button className="routine-text-button notebook-return" type="button" onClick={onBack}><ArrowLeft size={16}/>目录</button>}
        <h2 id={titleId}>{title}</h2>
        {badge != null && <span className="nb-header-badge">{badge}</span>}
      </div><button type="button" className="routine-icon-button" aria-label="关闭" disabled={busy} onClick={close}><X size={20}/></button></header>
      {children}
    </div>
  </dialog>
}

function RouteSummary({ item, onRoute }) {
  const routes = routineRoutes(item.steps)
  const steps = routes.length > 1 ? item.steps.slice(0, 1) : item.steps
  const countInfo = routeCountSummary(item.steps, item.mode)
  const groups = routes.length > 1 ? groupRoutineRoutes(item, routes) : []
  return <><ol className="routine-route-summary" aria-label="套路线路">{steps.map((step, index) => {
    const actor = shotActor(item.mode, index)
    return <li key={index} className={actor === "me" ? "routine-my-shot" : "routine-opponent-shot"}>
      <span className="routine-step-number">{index + 1}</span><span><strong>{shotDisplayName(step, actor, item)}</strong><small>{actor === "me" ? "我方 → 对手" : "对手 → 我方"} · {zoneName(step.zone)}</small></span>
    </li>
  })}</ol>{routes.length > 1 && <div className="routine-branch-section">
    <p className="routine-muted">{countInfo.label}</p>
    <div className="routine-branch-groups" aria-label="按来球分组的线路">
      {groups.map(group => (
        <div key={group.key} className="routine-branch-group">
          <div className="routine-branch-group-head">
            <strong>{group.title}</strong>
            <small>{group.countLabel}</small>
          </div>
          <div className="routine-branch-list">
            {group.items.map(entry => {
              const rankTag = group.items.length > 1 ? (entry.rank === 1 ? "首选" : `方案 ${entry.rank}`) : "应对"
              const text = entry.hasFollowup ? `${entry.planLabel}（续：${entry.followupLabel}）` : entry.planLabel
              return onRoute ? <button key={entry.routeIndex} type="button" onClick={() => onRoute(entry.routeIndex)}><span>{rankTag}</span><strong>{text}</strong></button> :
                <p key={entry.routeIndex}><span>{rankTag}</span><strong>{text}</strong></p>
            })}
          </div>
        </div>
      ))}
    </div>
  </div>}</>
}

export function titleSuggestion(item) {
  return suggestRoutineTitle(item)
}

export function SaveRoutineDialog({
  item,
  editorSave = false,
  categories,
  records = [],
  accountSync = false,
  storageCopy,
  defaultNewId = null,
  close,
  onSaved,
}) {
  const { saveRoutine } = useRoutineStorage()
  const suggestedTitle = useMemo(() => suggestRoutineTitle(item), [item])
  const [form, setForm] = useState(() => ({ title: item.title || suggestedTitle, category: item.category || "", status: item.status || "practice", note: item.note || "" }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  function set(key, value) { setForm(previous => ({ ...previous, [key]: value })) }
  const newId = useRef(defaultNewId || null)
  const inFlightRef = useRef(false)
  const completedRef = useRef(false)
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
    }
  }, [])

  async function save(asNew) {
    const trimmedTitle = form.title.trim()
    if (inFlightRef.current || completedRef.current || busy || !trimmedTitle) return
    if (trimmedTitle.length > MAX_ROUTINE_TITLE_LENGTH) { setError(`套路名称最多 ${MAX_ROUTINE_TITLE_LENGTH} 个字。`); return }
    const catCheck = validateCategoryName(form.category, { allowEmpty: true })
    if (!catCheck.ok) { setError(catCheck.error); return }
    inFlightRef.current = true
    const seq = ++requestSeqRef.current
    setBusy(true); setError("")
    try {
      if (asNew) newId.current ??= createRoutineId()
      const saved = await saveRoutine({ ...item, ...form, title: trimmedTitle, category: catCheck.value }, { newId: asNew ? newId.current : undefined })
      if (!mountedRef.current || seq !== requestSeqRef.current || completedRef.current) return
      completedRef.current = true
      inFlightRef.current = false
      onSaved(saved)
    }
    catch (problem) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return
      inFlightRef.current = false
      setError(problem?.message || "保存失败，请重试。")
      setBusy(false)
    }
  }
  const routes = editorSave ? routineRoutes(item.steps) : null
  return <Modal title="保存套路" close={close} busy={busy} className={editorSave ? "editor-save notebook-submodal" : "notebook-submodal"}>
    {editorSave ? (
      <details className="editor-ticket">
        <summary>
          <span>{modeNames[item.mode]} · {routes.length} 条线路</span>
          <strong>{shotDisplayName(item.steps[0], shotActor(item.mode, 0), item)} → {zoneName(item.steps[0].zone)}</strong>
          <ChevronDown size={20} aria-hidden="true"/>
        </summary>
        <RouteSummary item={item}/>
      </details>
    ) : <RouteSummary item={item}/>}
    <form className="routine-form" aria-busy={busy || undefined} onSubmit={event => { event.preventDefault(); save(!item.id) }}>
      <label className="routine-field">
        <span className="routine-field-head">
          <span>套路名称 <small>用于识别整个套路，不随线路切换变化</small></span>
          {item.id && suggestedTitle && suggestedTitle !== form.title.trim() && (
            <button type="button" className="routine-text-button" disabled={busy} onClick={() => set("title", suggestedTitle)}>
              填入建议名称
            </button>
          )}
        </span>
        <input aria-label="套路名称" autoComplete="off" value={form.title} onChange={event => set("title", event.target.value)} required maxLength={60} disabled={busy} placeholder="如：勾手发中间短三套应对"/>
      </label>
      <CategoryPicker value={form.category} onChange={value => set("category", value)} records={records} categories={categories} disabled={busy}/>
      <fieldset className="routine-status-field"><legend>状态</legend><div className="routine-segments">{Object.entries(statuses).map(([value, label]) => <button key={value} type="button" disabled={busy} aria-pressed={form.status === value} onClick={() => set("status", value)}>{label}</button>)}</div></fieldset>
      <label className="routine-field"><span>套路笔记 <small>选填</small></span><textarea aria-label="套路笔记" value={form.note} onChange={event => set("note", event.target.value)} maxLength={1000} rows={3} disabled={busy} placeholder="什么时候用这套球？下次想怎么改？"/></label>
      <p className="routine-muted">{storageCopy?.saveHint ?? (accountSync ? "保存后随当前 ChatGPT 账号同步。" : "保存在当前浏览器本地，换设备可在笔记本导出 JSON 备份。")}</p>
      {error && <p role="alert" className="routine-error">{error}</p>}
      <div className="routine-actions">{item.id && <button type="button" className="routine-button" disabled={busy || !form.title.trim()} onClick={() => save(true)}><Plus size={16}/>另存一条</button>}<button type="submit" className="routine-button routine-primary" disabled={busy || !form.title.trim()}><Bookmark size={16}/>{busy ? "正在保存…" : item.id ? "保存修改" : "保存新套路"}</button></div>
    </form>
  </Modal>
}

export function ShareRoutineDialog({ item, close }) {
  const [includeNote, setIncludeNote] = useState(false)
  const [feedback, setFeedback] = useState("")
  const output = useRef(null)
  const json = exportRoutine(item, includeNote)
  const filename = (item.title.replace(/[^\p{L}\p{N}._-]+/gu, "-") || "tt-routine") + ".json"
  async function copy() {
    try { if (!navigator.clipboard?.writeText) throw new Error(); await navigator.clipboard.writeText(json); setFeedback("已复制，可发给球友。") }
    catch { output.current?.focus(); output.current?.select(); setFeedback("已选中 JSON，可直接复制。") }
  }
  function download() {
    downloadJson(json, filename)
    setFeedback("已下载套路文件。")
  }
  return <Modal title="分享套路" close={close} className="notebook-submodal"><div className="routine-form">
    <strong className="routine-share-title">{item.title}</strong>
    <TransferRouteWarning item={item} action="分享"/>
    {item.note && <label className="routine-check"><input type="checkbox" checked={includeNote} onChange={event => setIncludeNote(event.target.checked)}/>附上套路笔记</label>}
    <textarea ref={output} className="routine-json" aria-label="套路 JSON" readOnly value={json} rows={7} spellCheck={false}/>
    <p className="routine-muted">球友可以在任一版本的「套路笔记本」里导入这份 JSON。单条分享不包含实战记录。</p>
    <div className="routine-actions">
      <button type="button" className="routine-button routine-primary" onClick={copy}><Copy size={16}/>复制 JSON</button>
      <button type="button" className="routine-button" onClick={download}><Download size={16}/>下载文件</button>
    </div>
    <p className="routine-feedback" role="status">{feedback}</p>
  </div></Modal>
}

function TransferRouteWarning({ item, action }) {
  const issues = useMemo(() => checkRoutes(fromRoutine(item)).map(routeWarning).filter(Boolean), [item])
  if (!issues.length) return null
  return <p className="routine-error" role="status">
    {issues.length > 1 && `${issues.length} 条线路需检查。第一处在`}{issues[0]} {action}会保留原线路。
  </p>
}

export function ImportRoutineDialog({ close, onImported }) {
  const { saveRoutine, restoreRoutineLibrary } = useRoutineStorage()
  const [busy, setBusy] = useState(false)
  return <Modal title="导入套路" close={close} busy={busy} className="notebook-submodal">
    <RoutineImportForm busy={busy} setBusy={setBusy} onImported={onImported}
      saveSingle={(item, newId) => saveRoutine(item, { newId })} restoreBackup={restoreRoutineLibrary} createImportId={createRoutineId}
      previewRoutine={item => <div className="routine-import-preview">
        <strong>{item.title}</strong>
        <p className="routine-muted">{modeNames[item.mode]} · 我方 {playerEquipment(item, "me")} · 对手 {playerEquipment(item, "opponent")}</p>
        <TransferRouteWarning item={item} action="导入"/>
        <RouteSummary item={item}/>
        {item.note && <p className="routine-note">{item.note}</p>}
      </div>}/>
  </Modal>
}

export function CategoryDialog({ item, categories, records = [], close, onSaved }) {
  const { saveRoutine } = useRoutineStorage()
  const [category, setCategory] = useState(item.category || "")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const mountedRef = useRef(true)
  const submittingRef = useRef(false)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  async function submit(event) {
    event.preventDefault()
    if (submittingRef.current) return
    const catCheck = validateCategoryName(category, { allowEmpty: true })
    if (!catCheck.ok) { setError(catCheck.error); return }
    submittingRef.current = true
    setBusy(true)
    setError("")
    try {
      const record = await saveRoutine({ ...item, category: catCheck.value })
      if (!mountedRef.current) return
      onSaved(record)
    } catch (problem) {
      if (!mountedRef.current) return
      submittingRef.current = false
      setError(problem?.message || "保存分类失败，请重试。")
      setBusy(false)
    }
  }
  return <Modal title="调整分类" close={close} busy={busy} className="notebook-submodal"><form className="routine-form" onSubmit={submit}><strong>{item.title}</strong><CategoryPicker value={category} onChange={setCategory} records={records} categories={categories} disabled={busy}/>{error && <p role="alert" className="routine-error">{error}</p>}<div className="routine-actions"><button className="routine-button routine-primary" disabled={busy}>{busy ? "正在保存…" : "保存分类"}</button></div></form></Modal>
}

export function DeleteDialog({ item, storageCopy, close, onDeleted }) {
  const { deleteRoutine } = useRoutineStorage()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const mountedRef = useRef(true)
  const submittingRef = useRef(false)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const deleteHint = storageCopy?.deleteHint ?? "这条套路和实战记录将一同删除。需要留存时可先导出整本备份。"
  const deleteActionLabel = storageCopy?.deleteActionLabel ?? "确认删除"
  async function remove() {
    if (submittingRef.current) return
    submittingRef.current = true
    setBusy(true)
    setError("")
    try {
      await deleteRoutine(item)
      if (!mountedRef.current) return
      onDeleted()
    } catch (problem) {
      if (!mountedRef.current) return
      submittingRef.current = false
      setError(problem?.message || "删除套路失败，请重试。")
      setBusy(false)
    }
  }
  return <Modal title="删除这条套路？" close={close} busy={busy} className="notebook-submodal"><div className="routine-form"><strong>{item.title}</strong><p className="routine-muted">{deleteHint}</p>{error && <p role="alert" className="routine-error">{error}</p>}<div className="routine-actions"><button type="button" className="routine-button" disabled={busy} onClick={close}>取消</button><button type="button" className="routine-button routine-danger" disabled={busy} onClick={remove}><Trash2 size={16}/>{busy ? "正在删除…" : deleteActionLabel}</button></div></div></Modal>
}

function SignInRoutineDialog({ saving, signInHref, onClose, onBeforeSignIn, defaultNotebook, defaultNotebookError, onToggleDefaultNotebook }) {
  const [error, setError] = useState("")
  function beforeSignIn(event) {
    if (!saving) return
    try { onBeforeSignIn() }
    catch {
      event.preventDefault()
      setError("浏览器无法暂存这条草稿。请允许此站点使用浏览器存储后再登录。")
    }
  }
  return (
    <Modal title={saving ? "保存套路" : "套路笔记本"} close={onClose} className="notebook-submodal">
      <div className="routine-empty">
        <Bookmark size={27}/>
        <p>草稿暂存在当前浏览器。登录 ChatGPT 后，就能保存套路并在其他设备上打开。</p>
        <p className="routine-muted">请在当前标签页完成登录。如果没有自动打开草稿，可以回到这里继续编辑。</p>
        {error && <p className="routine-error" role="alert">{error}</p>}
        <a className="routine-button routine-primary" href={signInHref} target="_top" onClick={beforeSignIn}>登录 ChatGPT</a>
      </div>
      {!saving && onToggleDefaultNotebook && (
        <div className="notebook-startup-pref is-signin">
          <DefaultNotebookSwitch
            checked={defaultNotebook}
            error={defaultNotebookError}
            onToggle={onToggleDefaultNotebook}
          />
        </div>
      )}
    </Modal>
  )
}

export default function RoutineManager({
  open,
  initialTarget,
  signIn,
  storageCopy,
  defaultNotebook = false,
  defaultNotebookError = "",
  onToggleDefaultNotebook,
  onBeforeSignIn,
  ...props
}) {
  if (signIn && !signIn.signedIn) return open ? (
    <SignInRoutineDialog
      saving={open === "save"}
      signInHref={signIn.href}
      onClose={props.onClose}
      onBeforeSignIn={onBeforeSignIn}
      defaultNotebook={defaultNotebook}
      defaultNotebookError={defaultNotebookError}
      onToggleDefaultNotebook={onToggleDefaultNotebook}
    />
  ) : null
  return (
    <RoutineLibrary
      open={open}
      initialTarget={initialTarget}
      accountSync={Boolean(signIn)}
      storageCopy={storageCopy}
      defaultNotebook={defaultNotebook}
      defaultNotebookError={defaultNotebookError}
      onToggleDefaultNotebook={onToggleDefaultNotebook}
      {...props}
    />
  )
}

function RoutineLibrary({
  editorSave = false,
  open,
  initialTarget,
  accountSync,
  storageCopy,
  defaultNotebook,
  defaultNotebookError,
  onToggleDefaultNotebook,
  onClose,
  onOpen,
  onNew,
  draftToSave,
  defaultNewId = null,
  saveSessionKey = null,
  savedRoute,
  savedStep,
  onSaved,
  onDeleted,
}) {
  const { listRoutines, setRoutineCategories, subscribeRoutines } = useRoutineStorage()
  const view = open === true ? "library" : open
  const [records, setRecords] = useState([])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const [overlay, setOverlay] = useState(null)
  const [cursorRecord, setCursorRecord] = useState({ cursor: null, consumedNonce: null })
  const cursor = resolveLibraryCursor(cursorRecord, view, initialTarget)
  const setCursor = useCallback((next) => {
    setCursorRecord(previous => updateLibraryCursor(previous, view, initialTarget, next))
  }, [view, initialTarget])
  const [swipedId, setSwipedId] = useState(null)
  const spreadRef = useRef(null)
  const directory = useRef(null)
  const detailWrapRef = useRef(null)
  const listPosition = useRef(null)
  const [search, setSearch] = useState("")
  const [mode, setMode] = useState("all")
  const [category, setCategory] = useState("*")
  const [feedback, setFeedback] = useState("")
  const [exporting, setExporting] = useState(false)
  const [selection, setSelection] = useState(null)
  const [newCategory, setNewCategory] = useState("")
  const [organizing, setOrganizing] = useState(false)
  const organizeButton = useRef(null)
  const [backupError, setBackupError] = useState("")
  const [unsavedNote, setUnsavedNote] = useState(false)
  const [unsavedPractice, setUnsavedPractice] = useState(false)
  const [pendingNav, setPendingNav] = useState(null)
  const sequence = useRef(0)
  const hasUnsaved = unsavedNote || unsavedPractice

  const reload = useCallback(async () => {
    const current = ++sequence.current
    setPending(true); setError("")
    try { const items = await listRoutines(); if (current === sequence.current) setRecords(items) }
    catch (problem) { if (current === sequence.current) setError(problem.message) }
    finally { if (current === sequence.current) setPending(false) }
  }, [listRoutines])
  useEffect(() => {
    if (!view) return
    let watching = true
    const refresh = () => { if (watching) reload() }
    queueMicrotask(refresh)
    const unsubscribe = subscribeRoutines(refresh)
    return () => { watching = false; unsubscribe() }
  }, [view, reload, subscribeRoutines])
  useEffect(() => {
    if (!view || !hasUnsaved) return
    function onBeforeUnload(event) {
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", onBeforeUnload)
    return () => window.removeEventListener("beforeunload", onBeforeUnload)
  }, [view, hasUnsaved])

  function guardUnsavedExit(label, run) {
    if (!hasUnsaved) {
      setPendingNav(null)
      run()
      return
    }
    setPendingNav({ label, run })
  }
  function doCloseLibrary() {
    setPendingNav(null)
    setUnsavedNote(false)
    setUnsavedPractice(false)
    setCursor(null)
    setSwipedId(null)
    setSelection(null); setNewCategory("")
    setOverlay(null); setFeedback(""); setBackupError(""); onClose()
  }
  function closeLibrary() {
    guardUnsavedExit("关闭套路笔记本", doCloseLibrary)
  }
  const categories = useMemo(() => [...new Set(records.map(item => item.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh")), [records])
  const filtered = useMemo(() => {
    const query = search.trim().toLocaleLowerCase()
    return records.filter(item => {
      if ((mode !== "all" && item.mode !== mode) || (category !== "*" && (item.category || "") !== category)) return false
      return !query || routineSearchText(item).includes(query)
    })
  }, [records, search, mode, category])
  const hasFilters = Boolean(search.trim() || mode !== "all" || category !== "*")
  const selectedItems = selection ? filtered.filter(item => selection.has(item.id)) : []
  function toggleSelected(id) {
    setSelection(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  function toggleOrganizer() {
    const run = () => {
      setCursor(null)
      setFeedback("")
      setBackupError("")
      setNewCategory("")
      setSelection(previous => previous ? null : new Set())
    }
    if (selected) guardUnsavedExit("整理套路", run)
    else run()
  }
  async function applyCategory(value) {
    if (!selectedItems.length || organizing) return
    const changed = selectedItems.filter(item => (item.category || "") !== value)
    setBackupError("")
    if (!changed.length) {
      setFeedback(value ? "所选套路已在这一分类。" : "所选套路均未分类。")
      return
    }
    setOrganizing(true)
    setFeedback("")
    try {
      await setRoutineCategories(changed, value)
      setSelection(null)
      setNewCategory("")
      setCategory(value)
      setFeedback(value ? `已将 ${changed.length} 条套路设为「${value}」。` : `已移除 ${changed.length} 条套路的分类。`)
      await reload()
      requestAnimationFrame(() => organizeButton.current?.focus())
    } catch (problem) {
      setBackupError(problem.message)
      reload()
    } finally { setOrganizing(false) }
  }
  const selected = cursor && records.find(item => item.id === cursor.id)
  function doSelectItem(item) {
    setSwipedId(null)
    const dialog = directory.current?.closest("dialog")
    listPosition.current = {
      id: item.id,
      dirTop: directory.current?.scrollTop || 0,
      spreadTop: spreadRef.current?.scrollTop || 0,
    }
    setCursor({ id: item.id, route: 0, step: 0, tab: "route" })
    requestAnimationFrame(() => {
      if (detailWrapRef.current) detailWrapRef.current.scrollTop = 0
      if (window.innerWidth < 900) {
        if (spreadRef.current) spreadRef.current.scrollTop = 0
        dialog?.querySelector(".notebook-return")?.focus({ preventScroll: true })
      }
    })
  }
  function selectItem(item) {
    if (selected && selected.id !== item.id) {
      guardUnsavedExit("切换到其他套路", () => doSelectItem(item))
    } else {
      doSelectItem(item)
    }
  }
  function doBackToDirectory() {
    setCursor(null)
    requestAnimationFrame(() => {
      const pos = listPosition.current
      if (spreadRef.current && pos) spreadRef.current.scrollTop = pos.spreadTop || 0
      if (directory.current && pos) directory.current.scrollTop = pos.dirTop || 0
      const row = [...(directory.current?.querySelectorAll("[data-routine-id]") || [])].find(n => n.dataset.routineId === pos?.id)
      if (row) {
        row.focus({ preventScroll: true })
        row.scrollIntoView({ block: "nearest" })
      }
    })
  }
  function backToDirectory() {
    guardUnsavedExit("返回套路目录", doBackToDirectory)
  }
  if (!view) return null
  function saved(item) {
    setRecords(previous => [item, ...previous.filter(r => r.id !== item.id)])
    setCursor({ id: item.id, route: savedRoute, step: savedStep, tab: "route" })
    onSaved(item)
  }
  if (view === "save") return draftToSave ? <SaveRoutineDialog key={saveSessionKey || undefined} editorSave={editorSave} item={draftToSave} categories={categories} records={records} accountSync={accountSync} storageCopy={storageCopy} defaultNewId={defaultNewId} close={onClose} onSaved={saved}/> : <Modal title="保存套路" close={onClose} className="notebook-submodal"><p className="routine-error" role="alert">请先完成这条套路的所有板次。</p></Modal>
  function libraryAction(type) {
    if (type === "import") { setFeedback(""); setBackupError(""); setOverlay({ type }) }
    else if (type === "export") exportAll()
    else reload()
  }
  function imported(message) {
    setOverlay(null); setCursor(null); setSelection(null); setFeedback(message); setSearch(""); setMode("all"); setCategory("*"); reload()
  }
  async function exportAll() {
    setExporting(true); setBackupError(""); setFeedback("")
    try {
      const items = await listRoutines()
      const date = new Date().toLocaleDateString("sv-SE")
      downloadJson(exportRoutineLibrary(items), `tt-tactics-${date}.json`)
      setFeedback(`已导出 ${items.length} 条套路，包含笔记和实战记录。`)
    } catch (problem) { setBackupError(problem.message) }
    finally { setExporting(false) }
  }

  const guardPrompt = unsavedNote && unsavedPractice
    ? `套路笔记和实战记录尚未保存，确定放弃并${pendingNav?.label}？`
    : unsavedNote
      ? `套路笔记尚未保存，确定放弃修改并${pendingNav?.label}？`
      : `局后实战记录尚未保存，确定放弃输入并${pendingNav?.label}？`

  const storageHintText = storageCopy?.libraryHint ?? (accountSync
    ? "套路和实战记录随当前 ChatGPT 账号同步。"
    : "套路保存在当前浏览器本地，可在「更多 → 导出备份」保存 JSON。")

  return <>
    <Modal
      title="套路笔记本"
      badge={records.length > 0 ? records.length : null}
      close={closeLibrary}
      busy={exporting || organizing}
      wide
      className="notebook-dialog"
      onBack={selected ? backToDirectory : undefined}
    >
      {pendingNav && (
        <div className="notebook-nav-guard" role="alert">
          <span>{guardPrompt}</span>
          <div className="routine-actions">
            <button type="button" className="routine-button" onClick={() => {
              setPendingNav(null)
              if (unsavedNote && !unsavedPractice && cursor?.tab === "round") setCursor({ ...cursor, tab: "route" })
              else if (unsavedPractice && !unsavedNote && cursor?.tab === "route") setCursor({ ...cursor, tab: "round" })
            }}>{unsavedNote && !unsavedPractice ? "继续编辑笔记" : "继续填写"}</button>
            <button type="button" className="routine-button routine-danger" onClick={() => {
              const action = pendingNav.run
              setPendingNav(null)
              setUnsavedNote(false)
              setUnsavedPractice(false)
              action()
            }}>放弃并继续</button>
          </div>
        </div>
      )}
      <div
        ref={spreadRef}
        className="notebook-spread"
        data-detail={Boolean(selected)}
        data-has-items={records.length > 0}
      >
        <section ref={directory} className="notebook-directory" aria-label="套路目录">
          {records.length > 0 && (
            <>
              <div className="notebook-directory-tools">
                <label className="routine-search">
                  <Search size={16} aria-hidden="true"/>
                  <input
                    aria-label="搜索套路"
                    value={search}
                    onChange={e => { setSearch(e.target.value); if (selection) setSelection(new Set()) }}
                    placeholder="搜索套路、技术或落点"
                  />
                  {search && (
                    <button
                      type="button"
                      className="nb-search-clear"
                      aria-label="清空搜索"
                      onClick={() => { setSearch(""); if (selection) setSelection(new Set()) }}
                    >
                      <X size={14} aria-hidden="true"/>
                    </button>
                  )}
                </label>
                <button
                  ref={organizeButton}
                  type="button"
                  className={`routine-button notebook-organize${selection ? " routine-primary" : ""}`}
                  aria-pressed={Boolean(selection)}
                  disabled={!records.length || organizing}
                  onClick={toggleOrganizer}
                >
                  <ListChecks size={15} aria-hidden="true"/>{selection ? "完成整理" : "整理"}
                </button>
                <NotebookMenu label="更多">
                  <button type="button" disabled={!records.length} onClick={() => { setFeedback(""); setBackupError(""); setOverlay({ type: "manage-categories" }) }}><Folder size={15}/>管理分类</button>
                  <button type="button" disabled={exporting} onClick={() => libraryAction("import")}><Upload size={15}/>导入套路或备份</button>
                  <button type="button" disabled={exporting || !records.length} onClick={() => libraryAction("export")}><Download size={15}/>导出备份</button>
                  <button type="button" disabled={pending} onClick={() => libraryAction("refresh")}><RefreshCw size={15}/>刷新</button>
                </NotebookMenu>
              </div>
              <div className="notebook-filters">
                <div className="notebook-tabs" role="group" aria-label="筛选套路模式">{[["all", "全部"], ["serve", "我发球"], ["receive", "我接发"]].map(([value, name]) =>
                  <button type="button" key={value} aria-pressed={mode === value} onClick={() => { setMode(value); if (selection) setSelection(new Set()) }}>{name}</button>)}</div>
                <CategoryFilterMenu
                  value={category}
                  records={records}
                  onChange={next => { setCategory(next); if (selection) setSelection(new Set()) }}
                  onManage={() => { setFeedback(""); setBackupError(""); setOverlay({ type: "manage-categories" }) }}
                />
              </div>
            </>
          )}

          {selection && <form className="notebook-organizer" onSubmit={event => { event.preventDefault(); const check = validateCategoryName(newCategory, { allowEmpty: false }); if (check.ok) applyCategory(check.value); else setBackupError(check.error) }}>
            <div className="notebook-selection-tools">
              <strong aria-live="polite">已选 {selectedItems.length} 条</strong>
              <button className="routine-text-button" type="button" disabled={!filtered.length || organizing}
                onClick={() => setSelection(new Set(filtered.map(item => item.id)))}>全选当前结果</button>
              <button className="routine-text-button" type="button" disabled={!selectedItems.length || organizing}
                onClick={() => setSelection(new Set())}>清空选择</button>
            </div>
            <CategoryPicker
              label="目标分类"
              value={newCategory}
              onChange={setNewCategory}
              records={records}
              categories={categories}
              disabled={organizing}
              placeholder="选择已有分类或输入新分类"
            />
            <div className="routine-actions">
              <button className="routine-button" type="button" disabled={!selectedItems.some(item => item.category) || organizing}
                onClick={() => applyCategory("")}>移除分类</button>
              <button className="routine-button routine-primary" type="submit" disabled={!newCategory.trim() || !selectedItems.length || organizing}>
                {organizing ? "正在保存…" : "设置分类"}
              </button>
            </div>
          </form>}

          {error && <p className="routine-error" role="alert">{error} <button type="button" className="routine-text-button" onClick={reload}>重新读取</button></p>}
          {backupError && <p className="routine-error" role="alert">{backupError}</p>}
          {feedback && <p role="status" className="routine-feedback">{feedback}</p>}
          {pending && !records.length && <p role="status" className="nb-loading">正在读取套路…</p>}

          {!pending && !records.length && !error && (
            <div className="nb-empty-state">
              <EmptyCourtMark/>
              <h3>还没有保存的套路</h3>
              <p>从「套路库」挑一套，或去「自己编」画出你的发接发线路，存进来随时对照球台和做局后快记。</p>
              <div className="nb-empty-actions">
                <button type="button" className="routine-button routine-primary" onClick={() => guardUnsavedExit("新建套路", () => onNew(mode))}>
                  <Plus size={17} aria-hidden="true"/>新建套路
                </button>
                <button type="button" className="routine-button" onClick={() => libraryAction("import")}>
                  <Upload size={15} aria-hidden="true"/>导入套路或备份
                </button>
              </div>
            </div>
          )}

          {!pending && records.length > 0 && !filtered.length && !error && (
            <div className="nb-filtered-empty">
              <p>没有符合条件的套路</p>
              {hasFilters && (
                <button
                  type="button"
                  className="routine-text-button"
                  onClick={() => { setSearch(""); setMode("all"); setCategory("*") }}
                >
                  清空筛选条件
                </button>
              )}
            </div>
          )}

          {["using", "practice"].map(status => {
            const group = filtered.filter(r => r.status === status)
            if (!group.length) return null
            return <section className="notebook-directory-group" key={status}>
              <h3><span>{statuses[status]}</span><small>{group.length}</small></h3>
              <div className="nb-directory-list">
                {group.map(item => selection ? (
                  <label className="notebook-item notebook-select-item" key={item.id}>
                    <input type="checkbox" checked={selection.has(item.id)} disabled={organizing} onChange={() => toggleSelected(item.id)}/>
                    <RoutineCourtThumb item={item} active={selection.has(item.id)}/>
                    <NotebookSummary item={item} metadata/>
                  </label>
                ) : (
                  <NotebookDirectoryRow
                    key={item.id}
                    item={item}
                    selected={selected?.id === item.id}
                    revealed={swipedId === item.id}
                    onReveal={isOpen => setSwipedId(isOpen ? item.id : null)}
                    onOpen={() => selectItem(item)}
                    onDelete={() => { setSwipedId(null); setOverlay({ type: "delete", item }) }}
                  />
                ))}
              </div>
            </section>
          })}

          {records.length > 0 && (
            <button
              type="button"
              className="routine-button routine-primary notebook-new"
              hidden={Boolean(selection)}
              onClick={() => guardUnsavedExit("新建套路", () => onNew(mode))}
            >
              <Plus size={17} aria-hidden="true"/>新建套路
            </button>
          )}

          <div className="nb-directory-footer">
            {onToggleDefaultNotebook && !selection && (
              <div className="notebook-startup-pref">
                <DefaultNotebookSwitch
                  checked={defaultNotebook}
                  error={defaultNotebookError}
                  onToggle={onToggleDefaultNotebook}
                />
              </div>
            )}
            <p className="routine-muted nb-storage-hint">{storageHintText}</p>
          </div>
        </section>

        <div ref={detailWrapRef} className="nb-detail-pane">
          {selected ? (
            <NotebookDetail
              key={selected.id}
              item={selected}
              cursor={cursor}
              setCursor={setCursor}
              onUnsavedNoteChange={setUnsavedNote}
              onUnsavedPracticeChange={setUnsavedPractice}
              onMetadataSaved={record => setRecords(previous => previous.map(r => r.id === record.id ? { ...r, ...record, reviews: r.reviews } : r))}
              onEdit={(route, step) => guardUnsavedExit("进入编辑套路", () => onOpen(selected, route, step))}
              onAction={(type, routeIndex, step) => {
                if (type === "delete") guardUnsavedExit("删除套路", () => setOverlay({ type, item: selected, routeIndex, step }))
                else setOverlay({ type, item: selected, routeIndex, step })
              }}
              onSaved={reviews => setRecords(previous => previous.map(r => r.id === selected.id ? { ...r, reviews } : r))}
            />
          ) : records.length > 0 ? (
            <div className="nb-desktop-placeholder" aria-hidden="true">
              <EmptyCourtMark/>
              <strong>从左侧选一条套路</strong>
              <p>查看整台球路与逐板动作，或直接切到「实战」记一句局后感受。</p>
            </div>
          ) : null}
        </div>
      </div>
    </Modal>
    {overlay?.type === "card" && <Modal title="套路卡片" close={() => setOverlay(null)} className="notebook-submodal">
      <RoutineCardPreview item={overlay.item} initialRoute={overlay.routeIndex} initialStep={overlay.step}/>
    </Modal>}
    {overlay?.type === "share" && <ShareRoutineDialog item={overlay.item} close={() => setOverlay(null)}/>}
    {overlay?.type === "import" && <ImportRoutineDialog close={() => setOverlay(null)} onImported={imported}/>}
    {overlay?.type === "category" && <CategoryDialog item={overlay.item} categories={categories} records={records} close={() => setOverlay(null)} onSaved={() => { setOverlay(null); setFeedback("分类已更新。"); reload() }}/>}
    {overlay?.type === "manage-categories" && <Modal title="管理分类" close={() => setOverlay(null)} className="notebook-submodal">
      <CategoryManageContent records={records} activeFilter={category} onMutated={async nextFilter => { setCategory(nextFilter); await reload() }}/>
    </Modal>}
    {overlay?.type === "delete" && (
      <DeleteDialog
        item={overlay.item}
        storageCopy={storageCopy}
        close={() => setOverlay(null)}
        onDeleted={() => {
          const deletedItem = overlay.item
          setOverlay(null)
          setCursor(null)
          setFeedback(storageCopy?.deletedFeedback ?? "套路已删除。")
          onDeleted?.(deletedItem)
          reload()
        }}
      />
    )}
  </>
}
