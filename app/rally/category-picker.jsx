import { useEffect, useId, useMemo, useRef, useState } from "react"
import { ChevronDown, Folder, Pencil, Plus, Search, Trash2, X } from "lucide-react"
import { MAX_CATEGORY_LENGTH } from "../../lib/table-tennis/catalog.mjs"
import { useRoutineStorage } from "./routine-storage-context.js"
import {
  categoryImpact,
  filterCategories,
  normalizeCategoryName,
  summarizeCategories,
  validateCategoryName,
} from "./category-utils.mjs"

export function CategoryPicker({
  value,
  onChange,
  records = [],
  categories: fallbackCategories = [],
  disabled = false,
  label = "分类",
  placeholder = "输入对手、比赛或训练日期，或点选已有分类",
}) {
  const inputId = useId()
  const [expanded, setExpanded] = useState(false)
  const summary = useMemo(() => {
    if (records.length) return summarizeCategories(records)
    const items = [...new Set(fallbackCategories.filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, "zh"))
      .map(name => ({ name, count: 0, latestUpdatedAt: 0 }))
    return { items, recent: items.slice(0, 6), uncategorizedCount: 0, totalCount: 0 }
  }, [records, fallbackCategories])

  const trimmed = normalizeCategoryName(value)
  const matched = useMemo(() => filterCategories(summary.items, trimmed), [summary.items, trimmed])
  const exactExists = summary.items.some(item => item.name === trimmed)
  const showList = expanded || Boolean(trimmed)
  const validation = validateCategoryName(value, { allowEmpty: true })

  return (
    <div className="cat-picker">
      <div className="cat-picker-head">
        <label htmlFor={inputId}>
          <span>{label}</span>
          {value.length >= 40 && (
            <small className={validation.ok ? "cat-char-count" : "cat-char-count is-over"}>
              {trimmed.length}/{MAX_CATEGORY_LENGTH}
            </small>
          )}
        </label>
        {trimmed && !disabled && (
          <button
            type="button"
            className="routine-text-button cat-clear-btn"
            onClick={() => onChange("")}
          >
            设为未分类
          </button>
        )}
      </div>

      <div className="cat-input-wrap">
        <input
          id={inputId}
          aria-label={label}
          autoComplete="off"
          value={value}
          maxLength={MAX_CATEGORY_LENGTH}
          disabled={disabled}
          placeholder={placeholder}
          onFocus={() => setExpanded(true)}
          onChange={event => {
            onChange(event.target.value)
            setExpanded(true)
          }}
        />
        {value && !disabled && (
          <button
            type="button"
            className="cat-input-clear"
            aria-label="清空分类输入"
            onClick={() => onChange("")}
          >
            <X size={15} aria-hidden="true" />
          </button>
        )}
      </div>

      {!validation.ok && <p role="alert" className="routine-error">{validation.error}</p>}

      {!trimmed && summary.recent.length > 0 && (
        <div className="cat-recent" aria-label="最近使用的分类">
          <small>最近使用：</small>
          <div className="cat-chip-row">
            {summary.recent.map(item => (
              <button
                key={item.name}
                type="button"
                className="cat-chip"
                disabled={disabled}
                onClick={() => {
                  onChange(item.name)
                  setExpanded(false)
                }}
              >
                <span>{item.name}</span>
                {item.count > 0 && <small>{item.count}</small>}
              </button>
            ))}
          </div>
        </div>
      )}

      {showList && (summary.items.length > 0 || trimmed) && (
        <div className="cat-suggestions" role="region" aria-label="分类候选列表">
          {trimmed && !exactExists && validation.ok && (
            <button
              type="button"
              className="cat-option is-create"
              disabled={disabled}
              onClick={() => {
                onChange(trimmed)
                setExpanded(false)
              }}
            >
              <Plus size={14} aria-hidden="true" />
              <span>新建并使用「{trimmed}」</span>
            </button>
          )}
          {matched.length > 0 ? (
            <ul className="cat-option-list">
              {matched.map(item => (
                <li key={item.name}>
                  <button
                    type="button"
                    className="cat-option"
                    aria-pressed={trimmed === item.name}
                    disabled={disabled}
                    onClick={() => {
                      onChange(item.name)
                      setExpanded(false)
                    }}
                  >
                    <span className="cat-option-name">{item.name}</span>
                    {item.count > 0 && <small className="cat-option-count">{item.count} 条</small>}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            !trimmed && <p className="cat-empty-hint">还没有自定义分类，直接输入名称即可创建。</p>
          )}
        </div>
      )}
    </div>
  )
}

export function CategoryFilterMenu({ value, onChange, records = [], onManage }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const wrapRef = useRef(null)
  const searchRef = useRef(null)
  const panelId = useId()

  const summary = useMemo(() => summarizeCategories(records), [records])
  const filtered = useMemo(() => filterCategories(summary.items, query), [summary.items, query])
  const showSearch = summary.items.length >= 6

  useEffect(() => {
    if (!open) return
    function onPointerDown(event) {
      if (wrapRef.current && !wrapRef.current.contains(event.target)) {
        setOpen(false)
      }
    }
    function onKeyDown(event) {
      if (event.key === "Escape") {
        event.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [open])

  const currentLabel = value === "*"
    ? `全部分类 (${summary.totalCount})`
    : value === ""
      ? `未分类 (${summary.uncategorizedCount})`
      : (() => {
          const hit = summary.items.find(i => i.name === value)
          return hit ? `${hit.name} (${hit.count})` : value
        })()

  function pick(next) {
    onChange(next)
    setOpen(false)
    setQuery("")
  }

  return (
    <div className="cat-filter-wrap" ref={wrapRef}>
      <button
        type="button"
        className="cat-filter-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`按分类筛选，当前：${currentLabel}`}
        onClick={() => {
          setOpen(prev => {
            const next = !prev
            if (next && showSearch) {
              requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }))
            }
            return next
          })
        }}
      >
        <Folder size={14} aria-hidden="true" />
        <span className="cat-filter-label">{currentLabel}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {value !== "*" && (
        <button
          type="button"
          className="routine-text-button cat-filter-reset"
          onClick={() => pick("*")}
        >
          返回全部
        </button>
      )}
      {open && (
        <div id={panelId} className="cat-filter-panel" role="dialog" aria-label="选择分类筛选">
          {showSearch && (
            <label className="cat-panel-search">
              <Search size={14} aria-hidden="true" />
              <input
                ref={searchRef}
                aria-label="搜索分类名称"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder={`搜索分类（共 ${summary.items.length} 个）`}
              />
              {query && (
                <button type="button" aria-label="清除分类搜索" onClick={() => setQuery("")}>
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </label>
          )}

          <div className="cat-panel-list-wrap">
            {!query && (
              <div className="cat-panel-builtins">
                <button type="button" className="cat-option" aria-pressed={value === "*"} onClick={() => pick("*")}>
                  <span className="cat-option-name">全部套路</span>
                  <small className="cat-option-count">{summary.totalCount}</small>
                </button>
                <button type="button" className="cat-option" aria-pressed={value === ""} onClick={() => pick("")}>
                  <span className="cat-option-name">未分类</span>
                  <small className="cat-option-count">{summary.uncategorizedCount}</small>
                </button>
              </div>
            )}

            {!query && showSearch && summary.recent.length > 0 && (
              <div className="cat-panel-recent">
                <small>最近使用</small>
                <div className="cat-chip-row">
                  {summary.recent.map(item => (
                    <button
                      key={item.name}
                      type="button"
                      className="cat-chip"
                      aria-pressed={value === item.name}
                      onClick={() => pick(item.name)}
                    >
                      <span>{item.name}</span>
                      <small>{item.count}</small>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {filtered.length > 0 ? (
              <ul className="cat-option-list">
                {filtered.map(item => (
                  <li key={item.name}>
                    <button
                      type="button"
                      className="cat-option"
                      aria-pressed={value === item.name}
                      onClick={() => pick(item.name)}
                    >
                      <span className="cat-option-name">{item.name}</span>
                      <small className="cat-option-count">{item.count}</small>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="cat-empty-hint">{query ? "没有匹配的分类" : "还没有自定义分类"}</p>
            )}
          </div>

          {summary.items.length > 0 && onManage && (
            <div className="cat-panel-foot">
              <button
                type="button"
                className="routine-text-button"
                onClick={() => {
                  setOpen(false)
                  onManage()
                }}
              >
                管理分类（重命名 / 删除）
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function CategoryManageContent({ records = [], activeFilter, onMutated }) {
  const { setRoutineCategories } = useRoutineStorage()
  const [query, setQuery] = useState("")
  const [editing, setEditing] = useState(null) // { name, draft }
  const [deleting, setDeleting] = useState(null) // name
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [feedback, setFeedback] = useState("")

  const summary = useMemo(() => summarizeCategories(records), [records])
  const filtered = useMemo(() => filterCategories(summary.items, query), [summary.items, query])

  async function confirmRename(event) {
    event.preventDefault()
    if (!editing || busy) return
    const check = validateCategoryName(editing.draft, { allowEmpty: false })
    if (!check.ok) {
      setError(check.error)
      return
    }
    if (check.value === editing.name) {
      setEditing(null)
      setError("")
      return
    }
    const impact = categoryImpact(records, editing.name, check.value)
    if (!impact.affectedCount) {
      setEditing(null)
      return
    }
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      await setRoutineCategories(impact.affected, check.value)
      const nextFilter = activeFilter === editing.name ? check.value : activeFilter
      setEditing(null)
      setFeedback(
        impact.willMerge
          ? `已将「${editing.name}」的 ${impact.affectedCount} 条套路合并至「${check.value}」。`
          : `已将「${editing.name}」重命名为「${check.value}」（共 ${impact.affectedCount} 条套路）。`,
      )
      await onMutated(nextFilter)
    } catch (problem) {
      setError(problem.message || "重命名分类失败，请重试。")
    } finally {
      setBusy(false)
    }
  }

  async function confirmDelete(name) {
    if (busy) return
    const impact = categoryImpact(records, name, "")
    if (!impact.affectedCount) {
      setDeleting(null)
      return
    }
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      await setRoutineCategories(impact.affected, "")
      const nextFilter = activeFilter === name ? "*" : activeFilter
      setDeleting(null)
      setFeedback(`已删除分类「${name}」，${impact.affectedCount} 条套路已移至「未分类」（套路、笔记与实战记录均已保留）。`)
      await onMutated(nextFilter)
    } catch (problem) {
      setError(problem.message || "删除分类失败，请重试。")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cat-manage">
      <p className="routine-muted">
        共 {summary.items.length} 个自定义分类（不限数量，每个名称最多 {MAX_CATEGORY_LENGTH} 字）。重命名或删除分类不会影响套路内容、笔记和实战记录。
      </p>

      {summary.items.length >= 6 && (
        <label className="routine-search cat-manage-search">
          <Search size={15} aria-hidden="true" />
          <input
            aria-label="搜索要管理的分类"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索对手、比赛或训练日期"
          />
        </label>
      )}

      {error && <p role="alert" className="routine-error">{error}</p>}
      {feedback && <p role="status" className="routine-feedback">{feedback}</p>}

      {!summary.items.length ? (
        <p className="routine-empty">目前还没有自定义分类。保存或整理套路时直接输入名称即可创建。</p>
      ) : !filtered.length ? (
        <p className="routine-empty">没有找到匹配的分类。</p>
      ) : (
        <ul className="cat-manage-list">
          {filtered.map(item => {
            const isEditing = editing?.name === item.name
            const isDeleting = deleting === item.name
            const renameImpact = isEditing ? categoryImpact(records, item.name, editing.draft) : null
            return (
              <li key={item.name} className="cat-manage-row">
                {isEditing ? (
                  <form className="cat-manage-edit" onSubmit={confirmRename}>
                    <label className="routine-field">
                      <span>重命名「{item.name}」</span>
                      <input
                        autoFocus
                        value={editing.draft}
                        maxLength={MAX_CATEGORY_LENGTH}
                        disabled={busy}
                        onChange={e => {
                          setEditing({ name: item.name, draft: e.target.value })
                          setError("")
                        }}
                      />
                    </label>
                    {renameImpact?.willMerge && (
                      <p className="routine-feedback" role="status">
                        分类「{normalizeCategoryName(editing.draft)}」已存在（{renameImpact.existingTargetCount} 条），保存后将合并共 {renameImpact.affectedCount + renameImpact.existingTargetCount} 条套路。
                      </p>
                    )}
                    <div className="routine-actions">
                      <button type="button" className="routine-button" disabled={busy} onClick={() => { setEditing(null); setError("") }}>取消</button>
                      <button type="submit" className="routine-button routine-primary" disabled={busy || !normalizeCategoryName(editing.draft)}>
                        {busy ? "保存中…" : "确认重命名"}
                      </button>
                    </div>
                  </form>
                ) : isDeleting ? (
                  <div className="cat-manage-delete-confirm">
                    <p>
                      确认删除分类「<strong>{item.name}</strong>」？
                      受影响的 <strong>{item.count}</strong> 条套路会移至「未分类」，套路线路、笔记和实战记录都不会丢失。
                    </p>
                    <div className="routine-actions">
                      <button type="button" className="routine-button" disabled={busy} onClick={() => setDeleting(null)}>取消</button>
                      <button type="button" className="routine-button routine-danger" disabled={busy} onClick={() => confirmDelete(item.name)}>
                        {busy ? "处理中…" : "确认删除分类"}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="cat-manage-item">
                    <div className="cat-manage-meta">
                      <strong>{item.name}</strong>
                      <small>{item.count} 条套路</small>
                    </div>
                    <div className="cat-manage-actions">
                      <button
                        type="button"
                        className="routine-text-button"
                        disabled={busy}
                        aria-label={`重命名分类：${item.name}`}
                        onClick={() => {
                          setDeleting(null)
                          setError("")
                          setEditing({ name: item.name, draft: item.name })
                        }}
                      >
                        <Pencil size={14} aria-hidden="true" />重命名
                      </button>
                      <button
                        type="button"
                        className="routine-text-button notebook-menu-danger"
                        disabled={busy}
                        aria-label={`删除分类：${item.name}`}
                        onClick={() => {
                          setEditing(null)
                          setError("")
                          setDeleting(item.name)
                        }}
                      >
                        <Trash2 size={14} aria-hidden="true" />删除
                      </button>
                    </div>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
