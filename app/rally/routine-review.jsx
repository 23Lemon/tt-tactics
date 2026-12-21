import { useId, useMemo, useRef, useState } from "react"
import { STROKES, STROKE_GROUPS, ZONES, shotActor, strokeFace, strokeFitsRubber } from "../../lib/table-tennis/catalog.mjs"
import { maxSummaryLength, readReviewEntry, resolveReviewRouteMatch, reviewKinds, reviewMatchesRoute, reviewOptions, reviewEntryKey, reviewShotKey, reviewShotLabel, summarizeReviews } from "../../lib/table-tennis/round-review.mjs"
import { createRoutineId } from "./routine-id.mjs"
import { useRoutineStorage } from "./routine-storage-context.js"

const blank = { format: "rating", rating: "", count: "", attempts: "", successes: "" }
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" })
const percentFormat = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 })
const QUICK_RATING_LABELS = {
  高: "稳",
  中: "一般",
  低: "不稳",
  常见: "常见",
  偶尔: "偶尔",
}

export function ReviewDate({ recordedAt }) {
  return <time dateTime={new Date(recordedAt).toISOString()}>{dateFormat.format(recordedAt)}</time>
}

function numberValue(value) {
  return /^\d+$/.test(value) ? Number(value) : NaN
}

function isFilled(kind, values) {
  if (values.format === "rating") return Boolean(values.rating)
  return kind === "receive" ? Boolean(values.count) : Boolean(values.attempts || values.successes)
}

function entryFrom({ shot, values }) {
  if (!isFilled(shot.kind, values)) return undefined
  return readReviewEntry(values.format === "rating"
    ? { ...shot, rating: values.rating }
    : { ...shot, count: numberValue(values.count), attempts: numberValue(values.attempts), successes: numberValue(values.successes) })
}

function ReviewNumbers({ kind, values, onChange, allowZero = false }) {
  function numberInput(key, label, min) {
    return <label className="routine-field"><span>{label}</span><input type="number" min={min} step="1" inputMode="numeric"
      value={values[key]} onChange={event => onChange(key, event.target.value)}/></label>
  }
  return <div className="routine-review-numbers">{kind === "receive"
    ? numberInput("count", "出现次数", 1)
    : <>{numberInput("attempts", "尝试次数", allowZero ? 0 : 1)}{numberInput("successes", "成功次数", 0)}</>}</div>
}

function ReviewFields({ shot, values, onChange }) {
  const { kind } = shot
  return <div className="routine-review-fields">
    <div className="routine-segments" role="group" aria-label="记录方式">
      <button type="button" aria-pressed={values.format === "rating"} onClick={() => onChange("format", "rating")}>记感受</button>
      <button type="button" aria-pressed={values.format === "number"} onClick={() => onChange("format", "number")}>次数</button>
    </div>
    {values.format === "rating" ? <fieldset className="routine-status-field">
      <legend>{kind === "receive" ? "出现频率（不计入次数）" : "手感评价（不计入次数）"}</legend>
      <div className="routine-segments">{reviewKinds[kind].ratings.map(rating => <button key={rating} type="button"
        aria-pressed={values.rating === rating} onClick={() => onChange("rating", values.rating === rating ? "" : rating)}>{QUICK_RATING_LABELS[rating] ?? rating}</button>)}</div>
    </fieldset> : <ReviewNumbers kind={kind} values={values} onChange={onChange}/>}
  </div>
}

export function ReviewStrokeSelect({ label, placeholder, hands, actor, value, onChange }) {
  return <label className="routine-field"><span>{label}</span><select value={value} onChange={event => onChange(event.target.value)}>
      <option value="">{placeholder}</option>
      {STROKE_GROUPS.map(group => {
        const shots = group.strokes.filter(tech =>
          strokeFitsRubber(tech, actor, hands) ||
          strokeFitsRubber(tech, actor, hands, strokeFace(tech) === "fh" ? "bh" : "fh"))
        return shots.length > 0 && <optgroup key={group.name} label={group.name}>{shots.map(tech => <option key={tech} value={tech}>{STROKES[tech].name}</option>)}</optgroup>
      })}
    </select></label>
}

function OtherShot({ item, kind, value, onChange }) {
  const { actor, side } = reviewKinds[kind]
  return <div className="routine-review-numbers">
    <ReviewStrokeSelect label="技术" placeholder="选择技术" hands={item} actor={actor}
      value={value.tech} onChange={tech => onChange({ ...value, tech })}/>
    <label className="routine-field"><span>落点</span><select value={value.zone} onChange={event => onChange({ ...value, zone: event.target.value })}>
      <option value="">选择落点</option>
      {ZONES.map(zone => <option key={zone.id} value={zone.id}>{side}{zone.name}</option>)}
    </select></label>
  </div>
}

/**
 * Zero-scroll quick log at the top of the 实战 tab:
 * 1) 记一句: one-line note -> save immediately (no prefilled unconfirmed entries)
 * 2) 免键盘点选: prefilled current-branch action (editable), tap qualitative tag -> save immediately.
 *    Saved strictly with `rating` (never `count`/`attempts`), so it NEVER inflates opponent prediction counts or actual denominators.
 */
export function QuickLogPanel({ item, draft, busy, setBusy, onEdit, onSaved }) {
  const { saveRoundReview } = useRoutineStorage()
  const [note, setNote] = useState("")
  const [rating, setRating] = useState("")
  const [customTech, setCustomTech] = useState("")
  const [feedback, setFeedback] = useState("")
  const [error, setError] = useState("")

  const branchTargets = useMemo(() => {
    const steps = draft?.steps ?? item.steps ?? []
    return steps.slice(1).map((step, offset) => {
      const board = offset + 2
      const kind = shotActor(item.mode, offset + 1) === "opponent" ? "receive" : "response"
      return { board, kind, tech: step.tech, zone: step.zone }
    })
  }, [draft, item.mode, item.steps])

  // Prefer the last `me` shot on this branch as the default quick-tap target.
  const defaultIndex = useMemo(() => {
    const idx = branchTargets.findLastIndex(t => t.kind === "response")
    return idx >= 0 ? idx : 0
  }, [branchTargets])

  const [targetIdx, setTargetIdx] = useState(defaultIndex)
  const effectiveIdx = targetIdx < branchTargets.length ? targetIdx : defaultIndex
  const selectedTarget = branchTargets[effectiveIdx] ?? null
  const activeTarget = selectedTarget ? {
    ...selectedTarget,
    tech: customTech || selectedTarget.tech,
  } : null

  async function saveNoteOnly(event) {
    event.preventDefault()
    const trimmed = note.trim()
    if (busy || !trimmed) return
    setBusy(true); setError(""); setFeedback("")
    try {
      const id = createRoutineId()
      const reviews = await saveRoundReview(item.id, {
        id, recordedAt: Date.now(), entries: [], summary: trimmed,
      })
      setNote("")
      setFeedback("已记下这句话。")
      onSaved(reviews, id)
    } catch (problem) {
      setError(problem.message)
    } finally {
      setBusy(false)
    }
  }

  async function saveQuickTag() {
    if (busy || !activeTarget || !rating) return
    const entry = readReviewEntry({
      kind: activeTarget.kind,
      tech: activeTarget.tech,
      zone: activeTarget.zone,
      rating,
    })
    if (!entry) return
    setBusy(true); setError(""); setFeedback("")
    try {
      const id = createRoutineId()
      const reviews = await saveRoundReview(item.id, {
        id,
        recordedAt: Date.now(),
        entries: [entry],
        ...(note.trim() ? { summary: note.trim() } : {}),
      })
      setRating("")
      setNote("")
      setFeedback(`已快记：${STROKES[entry.tech].name} · ${QUICK_RATING_LABELS[entry.rating] ?? entry.rating}`)
      onSaved(reviews, id)
    } catch (problem) {
      setError(problem.message)
    } finally {
      setBusy(false)
    }
  }

  return <section className="notebook-quicklog" aria-label="局后极简快记">
    <form className="notebook-quicklog-note" onSubmit={saveNoteOnly}>
      <input
        type="text"
        aria-label="记一句实战小结"
        value={note}
        maxLength={maxSummaryLength}
        disabled={busy}
        placeholder="记一句：哪一板打出来了？哪里卡壳？"
        onChange={event => { onEdit?.(); setNote(event.target.value); setFeedback(""); setError("") }}
      />
      <button type="submit" className="routine-button routine-primary" disabled={busy || !note.trim()}>
        保存
      </button>
    </form>

    {activeTarget && (
      <div className="notebook-quicklog-tap">
        <div className="notebook-quicklog-target">
          <select
            aria-label="选择要快记的板次"
            value={effectiveIdx}
            disabled={busy}
            onChange={event => {
              setTargetIdx(Number(event.target.value))
              setCustomTech("")
              setRating("")
              setFeedback("")
            }}
          >
            {branchTargets.map((target, idx) => (
              <option key={target.board} value={idx}>
                第 {target.board} 板 · {reviewShotLabel(target)}
              </option>
            ))}
          </select>
          <select
            aria-label="改选实际动作（选填）"
            value={customTech}
            disabled={busy}
            onChange={event => { setCustomTech(event.target.value); setFeedback("") }}
          >
            <option value="">沿用：{STROKES[selectedTarget.tech].name}</option>
            {STROKE_GROUPS.map(group => {
              const actor = reviewKinds[selectedTarget.kind].actor
              const shots = group.strokes.filter(tech =>
                strokeFitsRubber(tech, actor, item) ||
                strokeFitsRubber(tech, actor, item, strokeFace(tech) === "fh" ? "bh" : "fh"))
              return shots.length > 0 && <optgroup key={group.name} label={group.name}>
                {shots.map(tech => <option key={tech} value={tech}>{STROKES[tech].name}</option>)}
              </optgroup>
            })}
          </select>
        </div>

        <div className="notebook-quicklog-tags">
          <div className="notebook-quicklog-pills" role="group" aria-label="选择快记标签">
            {reviewKinds[activeTarget.kind].ratings.map(value => (
              <button
                key={value}
                type="button"
                disabled={busy}
                aria-pressed={rating === value}
                onClick={() => { setRating(current => current === value ? "" : value); setFeedback(""); setError("") }}
              >
                {QUICK_RATING_LABELS[value] ?? value}
              </button>
            ))}
          </div>
          <button type="button" className="routine-button routine-primary" disabled={busy || !rating} onClick={saveQuickTag}>
            保存快记
          </button>
        </div>
        <small className="notebook-quicklog-hint">快记标签只记录感受，不计入实战次数，也不影响对手接法的推荐顺序。要统计次数，请在详细记录里填写并保存。</small>
      </div>
    )}

    {error && <p role="alert" className="routine-error">{error}</p>}
    {feedback && <p role="status" className="routine-feedback">{feedback}</p>}
  </section>
}

export function ReviewEditor({ item, rally, rallyPlan, countTargets, step, busy, setBusy, onEdit, onSaved, children }) {
  const { saveRoundReview } = useRoutineStorage()
  const [summary, setSummary] = useState("")
  const [games, setGames] = useState("")
  const [opportunity, setOpportunity] = useState("")
  const [kind, setKind] = useState(null)
  const [selected, setSelected] = useState(null)
  const [other, setOther] = useState({ tech: "", zone: "" })
  const [draft, setDraft] = useState({})
  const [boardCounts, setBoardCounts] = useState({})
  const [error, setError] = useState("")
  const round = useRef(null)
  const panelId = useId()
  const options = reviewOptions(item)
  const countTarget = countTargets[step]
  const quick = boardCounts[step]
  const boardRows = Object.entries(boardCounts).filter(([, values]) => isFilled(values.kind, values))
  const draftRows = Object.values(draft).filter(row => isFilled(row.shot.kind, row.values))
  const shots = new Map([...options, ...draftRows.filter(row => row.shot.board === undefined).map(row => row.shot)]
    .filter(shot => shot.kind === kind).map(shot => [reviewShotKey(shot), shot]))
  const shot = selected === "other" ? other.tech && other.zone ? { kind, ...other } : null : shots.get(selected)
  const key = shot && reviewShotKey(shot)
  const values = draft[key]?.values ?? blank

  const hasContent = Boolean(summary.trim() || draftRows.length || boardRows.length || games || opportunity || rally)
  function changeQuick(field, value) {
    onEdit()
    setBoardCounts(previous => ({ ...previous, [step]: {
      ...(previous[step] ?? blank), kind: countTarget?.kind ?? quick.kind, format: "number", [field]: value,
    } }))
    setError("")
  }

  function selectKind(value) {
    if (kind === value) {
      setKind(null)
    } else {
      setKind(value)
    }
    setSelected(null)
    setOther({ tech: "", zone: "" })
  }

  function change(keyName, value) {
    onEdit()
    setDraft(previous => ({ ...previous, [key]: { shot, values: { ...values, [keyName]: value } } }))
    setError("")
  }

  async function submit(event) {
    event.preventDefault()
    if (busy || !hasContent) return
    const invalid = event.currentTarget.querySelector("input:invalid, textarea:invalid")
    if (invalid) {
      invalid.closest("details")?.setAttribute("open", "")
      invalid.reportValidity()
      return
    }
    const unresolved = boardRows.find(([index]) => !countTargets[index])
    if (unresolved) {
      setError(`请为第 ${Number(unresolved[0]) + 1} 板选择实际动作，或清除该板的次数。`)
      return
    }
    const counted = boardRows.map(([index, values]) => ({ shot: countTargets[index], values }))
    const entries = [...draftRows, ...counted].filter(({ shot, values }) => !(shot.kind === "response" && values.format === "number" &&
      values.attempts === "0" && values.successes === "0" && (games || rally || summary.trim()))).map(entryFrom)
    if (entries.some(entry => !entry)) {
      setError("请填写完整次数。次数须为整数，尝试次数至少为 1，成功次数不能超过尝试次数。")
      return
    }
    const gameCount = games === "" ? undefined : numberValue(games)
    const chances = opportunity === "" ? undefined : numberValue(opportunity)
    if ((gameCount !== undefined && (!Number.isSafeInteger(gameCount) || gameCount < 1)) ||
        (chances !== undefined && (!Number.isSafeInteger(chances) || gameCount === undefined || chances > gameCount ||
          (chances === 0 && entries.some(entry => entry.attempts > 0))))) {
      setError("请核对局数。有机会的局数须在 0 和总局数之间，并与尝试次数一致。")
      return
    }
    const observedRally = rally ?? (rallyPlan && entries.some(entry => entry.board !== undefined) ? rallyPlan : undefined)
    round.current ??= { id: createRoutineId(), recordedAt: Date.now() }
    setBusy(true)
    setError("")
    try {
      const reviews = await saveRoundReview(item.id, {
        ...round.current, entries, ...(summary.trim() ? { summary: summary.trim() } : {}),
        ...(observedRally ? { rally: observedRally } : {}), ...(gameCount !== undefined ? { games: gameCount } : {}),
        ...(chances !== undefined ? { opportunityGames: chances } : {}),
      })
      onSaved(reviews, round.current.id)
    } catch (problem) {
      setError(problem.message)
    } finally {
      setBusy(false)
    }
  }

  return <form className="routine-form" onSubmit={submit} onChangeCapture={onEdit} noValidate>
    <label className="routine-field notebook-summary"><strong>补充详细小结 <small>选填</small></strong>
      <textarea value={summary} onChange={event => setSummary(event.target.value)} rows={2} maxLength={maxSummaryLength}
        disabled={busy} placeholder="哪一板打得顺？哪个落点还想调整？"/>
    </label>
    <details className="notebook-counts">
      <summary>补记局数和实战次数 <small>选填</small></summary>
      <fieldset disabled={busy}>
        <div className="routine-review-numbers">
          <label className="routine-field">这次打了几局<input type="number" inputMode="numeric" min="1" step="1" value={games} onChange={e => setGames(e.target.value)}/></label>
          <label className="routine-field">有机会的局数<input type="number" inputMode="numeric" min="0" step="1" value={opportunity} onChange={e => setOpportunity(e.target.value)}/></label>
        </div>
          {countTarget && <span className="routine-muted">第 {step + 1} 板按以下动作和落点统计 · {reviewShotLabel(countTarget)}</span>}
          {!countTarget && step > 0 && rallyPlan?.plan[step] &&
            <span className="routine-muted">选择这板的实际动作后可补记次数。</span>}
          {(countTarget || quick) && <ReviewNumbers kind={countTarget?.kind ?? quick.kind} allowZero
            values={quick ?? blank} onChange={changeQuick}/>}
      </fieldset>
    </details>
    <details className="notebook-counts"><summary>记录其他接法或打球感受</summary>
    <fieldset className="routine-review-pick" disabled={busy}>
      {Object.entries(reviewKinds).map(([value, config]) => <div key={value} className="routine-review-choice">
        <button type="button" className="routine-button" aria-controls={`${panelId}-${value}`} aria-expanded={kind === value}
          onClick={() => selectKind(value)}>{config.name}
          {draftRows.some(row => row.shot.kind === value) && <small>已填写 {draftRows.filter(row => row.shot.kind === value).length} 项</small>}
        </button>
        <div id={`${panelId}-${value}`} hidden={kind !== value}>
          {kind === value && <div className="routine-review-body">
            <div className="routine-segments" role="group" aria-label={config.name}>
              {[...shots].map(([id, option]) => <button key={id} type="button" aria-pressed={selected === id}
                onClick={() => setSelected(id)}>{reviewShotLabel(option)}{draft[id] && isFilled(value, draft[id].values) && " ✓"}</button>)}
              <button type="button" aria-pressed={selected === "other"} onClick={() => setSelected("other")}>选其他技术和落点</button>
            </div>
            {selected === "other" && <OtherShot item={item} kind={value} value={other} onChange={setOther}/>}
            {shot && <ReviewFields shot={shot} values={values} onChange={change}/>}
          </div>}
        </div>
      </div>)}
    </fieldset></details>
    {error && <p role="alert" className="routine-error">{error}</p>}
    {children}
    <div className="routine-actions">
      <button type="submit" className="routine-button routine-primary" disabled={busy || !hasContent}>
        {busy ? "正在保存…" : "保存详细实战"}
      </button>
    </div>
  </form>
}

function reviewValue(entry) {
  if (entry.rating !== undefined) {
    const text = QUICK_RATING_LABELS[entry.rating] ?? entry.rating
    return `评价 · ${text}`
  }
  if (entry.kind === "receive") return `实际 ${entry.count} 次`
  return `实际 ${entry.successes}/${entry.attempts}（${percentFormat.format(entry.successes / entry.attempts)}）`
}

function ReviewEntries({ entries }) {
  return <ul className="routine-review-entries">{entries.map(entry => <li key={reviewEntryKey(entry)}>
    <span>{entry.board && `第 ${entry.board} 板 · `}{reviewKinds[entry.kind].name} · {reviewShotLabel(entry)}</span>
    <strong>{reviewValue(entry)}</strong>
  </li>)}</ul>
}

function SavedSummary({ itemId, round, onSaved }) {
  const { updateRoundSummary } = useRoutineStorage()
  const [edit, setEdit] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  async function save(event) {
    event.preventDefault()
    if (busy) return
    setBusy(true); setError("")
    try {
      onSaved(await updateRoundSummary(itemId, round.id, edit.previous, edit.text.trim()))
      setEdit(null)
    } catch (problem) { setError(problem.message) }
    finally { setBusy(false) }
  }
  if (!edit) return <div className="notebook-saved-note">
    {round.summary && <p>{round.summary}</p>}
    <button type="button" className="routine-text-button" onClick={() => {
      setError(""); setEdit({ previous: round.summary ?? "", text: round.summary ?? "" })
    }}>{round.summary ? "编辑小结" : "补写小结"}</button>
  </div>
  return <form className="routine-form" onSubmit={save}>
    <label className="routine-field">修改这次实战小结<textarea rows={3} maxLength={maxSummaryLength}
      value={edit.text} onChange={e => setEdit({ ...edit, text: e.target.value })} disabled={busy}/></label>
    {error && <p className="routine-error" role="alert">{error}</p>}
    <div className="routine-actions"><button type="button" className="routine-button" disabled={busy} onClick={() => setEdit(null)}>取消</button>
      <button className="routine-button routine-primary" disabled={busy || edit.text.trim() === edit.previous}>保存小结</button></div>
  </form>
}

export function LastReplyRate({ itemId, round, index, isPostFinal = true, rate, onRate, onSaved, inputRef, disabled }) {
  const { updateRoundLastReply } = useRoutineStorage()
  const [edit, setEdit] = useState(null)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState("")
  const [error, setError] = useState("")

  function change(event) {
    const { value } = event.currentTarget
    const next = value === "" ? undefined : numberValue(value)
    if (next !== undefined && !(next >= 0 && next <= 100)) return
    if (round) {
      setEdit(current => ({ previous: current ? current.previous : rate, value, next }))
      setError("")
      setFeedback("")
    } else {
      onRate(next)
    }
  }

  async function save(event) {
    event.preventDefault()
    if (busy || !edit || edit.next === edit.previous) return
    setBusy(true)
    setError("")
    try {
      onSaved(await updateRoundLastReply(itemId, round.id, index, edit.previous, edit.next))
      setEdit(null)
      setFeedback("已更新这条实战记录。")
    } catch (problem) {
      setError(problem.message)
    } finally {
      setBusy(false)
    }
  }

  if (round && !edit) return <div className="notebook-last-reply">
    <strong>{isPostFinal ? "对手接回末板" : `第 ${index + 1} 板对手回球率`}（自己估计） {rate == null ? "未评" : rate + "%"}</strong>
    <button ref={inputRef} className="routine-button" type="button" disabled={disabled || busy} onClick={() => {
      setFeedback("")
      setEdit({ previous: rate, value: String(rate ?? ""), next: rate })
      requestAnimationFrame(() => inputRef.current?.focus())
    }}>{rate == null ? "填写估计值" : "修改估计值"}</button>
    {feedback && <p className="routine-feedback" role="status">{feedback}</p>}
  </div>
  const field = <label className="notebook-last-reply-field">
    <span>
      <strong>{isPostFinal ? "对手接回末板（自己估计）" : `第 ${index + 1} 板对手回球率（自己估计）`}</strong>
      <small>{isPostFinal ? `第 ${index} 板上台后的对手回球率 · 仅此一处填写` : "填后可推算每 100 球结果"}</small>
    </span>
    <span className="notebook-last-reply-number">
      <input ref={inputRef} type="text" inputMode="numeric" maxLength={3} placeholder="未评"
        aria-label="对手接回末板的回球率" value={edit?.value ?? rate ?? ""} onChange={change} disabled={disabled || busy}/>
      <span aria-hidden="true">%</span>
    </span>
  </label>
  if (!round) return <div className="notebook-last-reply">{field}</div>
  return <form className="notebook-last-reply" onSubmit={save}>
    {field}
    {edit && <div className="routine-actions">
      <button type="button" className="routine-text-button" disabled={busy} onClick={() => {
        setEdit(null)
        setError("")
      }}>取消</button>
      <button type="submit" className="routine-button routine-primary" disabled={busy || edit.next === edit.previous}>{busy ? "正在保存…" : "保存回球率"}</button>
    </div>}
    {error && <p className="routine-error" role="alert">{error}</p>}
    {feedback && <p className="routine-feedback" role="status">{feedback}</p>}
  </form>
}

function SavedRound({ item, itemId, round, recent, onSaved, onReplay, selected, showRouteBadge }) {
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const matchInfo = showRouteBadge && round.rally ? resolveReviewRouteMatch(item, round.rally) : null
  const routeTag = !matchInfo
    ? ""
    : matchInfo.status === "matched"
      ? ` · 线路 ${matchInfo.routeIndex + 1}`
      : matchInfo.status === "ambiguous"
        ? " · 同内容多条线路（归属待确认）"
        : matchInfo.status === "legacy"
          ? " · 旧版记录（未锁定线路）"
          : " · 原线路"
  const session = <><ReviewDate recordedAt={round.recordedAt}/>{routeTag}{round.games ? ` · ${round.games} 局` : ""}</>
  const excerpt = round.summary && <small className="notebook-summary-excerpt">{round.summary.split("\n")[0]}</small>
  const details = <>
    {round.entries.length > 0 && <ReviewEntries entries={round.entries}/>}
    <SavedSummary itemId={itemId} round={round} onSaved={onSaved}/>
  </>

  if (!round.rally) return <details open={recent || undefined}>
    <summary>{session}{excerpt}</summary>
    {details}
  </details>

  return <article className="notebook-history-round">
    <div className="notebook-history-row">
      <button type="button" className="notebook-history-open" aria-current={selected ? "true" : undefined}
        onClick={() => onReplay(round.id)}>
        <span>{session}</span>
        <span className="notebook-history-action">回看球路 ↑</span>
        {!expanded && excerpt}
      </button>
      <button type="button" className="routine-text-button" aria-expanded={expanded} aria-controls={detailsId}
        onClick={() => setExpanded(open => !open)}>明细</button>
    </div>
    <div id={detailsId} hidden={!expanded}>{details}</div>
  </article>
}

export function ReviewHistory({ item, activeRoute = 0, recentlySaved, activeRound, onSaved, onReplay, listRef }) {
  const reviews = item.reviews ?? []
  if (!reviews.length) return null
  const multiRoute = Boolean(item.steps?.[0]?.alternatives?.length)
  const totals = summarizeReviews(reviews)
  const branchRounds = multiRoute ? reviews.filter(r => reviewMatchesRoute(item, r, activeRoute)) : reviews
  const branchTotals = multiRoute ? summarizeReviews(branchRounds) : []
  const rounds = [...reviews].sort((a, b) => b.recordedAt - a.recordedAt)
  const measured = reviews.filter(r => r.games !== undefined)
  const games = measured.reduce((sum, r) => sum + r.games, 0)
  const chances = measured.reduce((sum, r) => sum + (r.opportunityGames ?? 0), 0)
  return <section className="routine-review-history" aria-label="实战记录" tabIndex={-1} ref={listRef}>
    <h3>全套路实战记录 · {rounds.length} 条{multiRoute ? `（本线路 ${branchRounds.length} 条）` : ""}</h3>
    {games > 0 && <p className="routine-muted">全套路覆盖 {games} 局{measured.every(r => r.opportunityGames !== undefined) ? ` · 有机会 ${chances} 局` : ""}</p>}
    {multiRoute && branchTotals.length > 0 && <details className="routine-review-totals">
      <summary>这条线路的实战统计</summary>
      <ReviewEntries entries={branchTotals}/>
    </details>}
    {totals.length > 0 && <details className="routine-review-totals">
      <summary>{multiRoute ? "整套球的实战统计" : "实战统计"} <small>（不含估计的成功率和评价）</small></summary>
      <ReviewEntries entries={totals}/>
    </details>}
    <div className="routine-review-rounds">{rounds.map(round => <SavedRound key={round.id} item={item} itemId={item.id} round={round}
      recent={recentlySaved === round.id} selected={activeRound === round.id} showRouteBadge={multiRoute} onSaved={onSaved} onReplay={onReplay}/>)}</div>
  </section>
}
