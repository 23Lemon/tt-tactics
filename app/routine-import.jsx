import { useRef, useState } from "react"
import { Check } from "lucide-react"
import { inspectRoutineImport } from "../lib/table-tennis/sharing.mjs"

export default function RoutineImportForm({ busy, setBusy, onImported, previewRoutine, saveSingle, restoreBackup, createImportId }) {
  const [raw, setRaw] = useState("")
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState("")
  const reading = useRef(0)
  const importId = useRef(null)

  function inspect(text) {
    setError("")
    try { setPreview(inspectRoutineImport(text)) }
    catch (problem) { setPreview(null); setError(problem.message) }
  }

  function changeInput(text) {
    const sequence = ++reading.current
    importId.current = null
    setRaw(text)
    setPreview(null)
    setError("")
    return sequence
  }

  async function selectFile(event) {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    const sequence = changeInput("")
    try {
      const text = await file.text()
      if (sequence !== reading.current) return
      setRaw(text)
      inspect(text)
    } catch {
      if (sequence === reading.current) setError("文件读取失败，请重新选择。")
    }
  }

  async function save() {
    if (!preview || preview.count === 0 || busy) return
    setBusy(true)
    setError("")
    try {
      importId.current ??= createImportId()
      if (preview.kind === "backup") {
        const count = await restoreBackup(raw, importId.current)
        onImported(`已导入 ${count} 条套路。`)
      } else {
        await saveSingle(preview.item, importId.current)
        onImported("套路已导入。")
      }
    } catch (problem) {
      setError(problem.message)
    } finally {
      setBusy(false)
    }
  }

  return <div className="routine-form">
    <label className="routine-field">
      <span>选择 JSON 文件</span>
      <input aria-label="选择套路 JSON 文件" type="file" accept=".json,application/json" disabled={busy} onChange={selectFile}/>
    </label>
    <label className="routine-field">
      <span>或粘贴 JSON</span>
      <textarea aria-label="粘贴套路 JSON" value={raw} rows={5} spellCheck={false} disabled={busy}
        onChange={event => changeInput(event.target.value)} placeholder="粘贴单条套路或整库备份的 JSON"/>
    </label>
    {preview?.kind === "single" && previewRoutine(preview.item)}
    {preview?.kind === "backup" && <div className="routine-import-preview" role="status">
      <strong>{preview.count ? `整库备份 · ${preview.count} 条套路` : "这份备份没有套路。"}</strong>
      {preview.count > 0 && <p className="routine-muted">导入后会新增这些套路，原有套路会保留。重复导入会多出一份。</p>}
    </div>}
    {error && <p role="alert" className="routine-error">{error}</p>}
    <div className="routine-actions">
      {preview ? <button type="button" className="routine-button routine-primary" disabled={busy || preview.count === 0}
        onClick={save}><Check size={16}/>{busy ? "正在导入…" : "加入我的套路笔记本"}</button>
        : <button type="button" className="routine-button routine-primary" disabled={!raw.trim() || busy}
          onClick={() => inspect(raw)}>预览套路</button>}
    </div>
  </div>
}
