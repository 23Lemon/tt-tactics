import { useId, useRef, useState } from "react"
import { STROKES, STROKE_GROUPS, ZONES, strokeFitsRubber } from "../lib/table-tennis/catalog.mjs"
import { readReviewEntry, reviewKinds, reviewOptions, reviewShotKey, reviewShotLabel, summarizeReviews } from "../lib/table-tennis/round-review.mjs"
import { saveRoundReview } from "./storage.mjs"

const blank = { format: "rating", rating: "", count: "", attempts: "", successes: "" }
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" })
const percentFormat = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 })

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

function ReviewNumbers({ kind, values, onChange }) {
  function numberInput(key, label, min) {
    return <label className="routine-field"><span>{label}</span><input type="number" min={min} step="1" inputMode="numeric"
      value={values[key]} onChange={event => onChange(key, event.target.value)}/></label>
  }
  return <div className="routine-review-numbers">{kind === "receive"
    ? numberInput("count", "出现次数", 1)
    : <>{numberInput("attempts", "尝试次数", 1)}{numberInput("successes", "成功次数", 0)}</>}</div>
}

function ReviewFields({ shot, values, onChange }) {
  const { kind } = shot
  return <div className="routine-review-fields">
    <div className="routine-segments" role="group" aria-label="记录方式">
      <button type="button" aria-pressed={values.format === "rating"} onClick={() => onChange("format", "rating")}>定性</button>
      <button type="button" aria-pressed={values.format === "number"} onClick={() => onChange("format", "number")}>次数</button>
    </div>
    {values.format === "rating" ? <fieldset className="routine-status-field">
      <legend>{kind === "receive" ? "出现频率" : "成功率"}</legend>
      <div className="routine-segments">{reviewKinds[kind].ratings.map(rating => <button key={rating} type="button"
        aria-pressed={values.rating === rating} onClick={() => onChange("rating", values.rating === rating ? "" : rating)}>{rating}</button>)}</div>
    </fieldset> : <ReviewNumbers kind={kind} values={values} onChange={onChange}/>}
  </div>
}

function OtherShot({ item, kind, value, onChange }) {
  const { actor, side } = reviewKinds[kind]
  const hands = { ...item, rubbers: item.steps[0].rubbers }
  return <div className="routine-review-numbers">
    <label className="routine-field"><span>技术</span><select value={value.tech} onChange={event => onChange({ ...value, tech: event.target.value })}>
      <option value="">选择技术</option>
      {STROKE_GROUPS.map(group => {
        const shots = group.strokes.filter(tech => strokeFitsRubber(tech, actor, hands))
        return shots.length > 0 && <optgroup key={group.name} label={group.name}>{shots.map(tech => <option key={tech} value={tech}>{STROKES[tech].name}</option>)}</optgroup>
      })}
    </select></label>
    <label className="routine-field"><span>落点</span><select value={value.zone} onChange={event => onChange({ ...value, zone: event.target.value })}>
      <option value="">选择落点</option>
      {ZONES.map(zone => <option key={zone.id} value={zone.id}>{side}{zone.name}</option>)}
    </select></label>
  </div>
}

export function ReviewEditor({ item, busy, setBusy, onSaved }) {
  const [kind, setKind] = useState(null)
  const [selected, setSelected] = useState(null)
  const [other, setOther] = useState({ tech: "", zone: "" })
  const [draft, setDraft] = useState({})
  const [error, setError] = useState("")
  const round = useRef(null)
  const panelId = useId()
  const options = reviewOptions(item)
  const draftRows = Object.values(draft).filter(row => isFilled(row.shot.kind, row.values))
  const shots = new Map([...options, ...draftRows.map(row => row.shot)]
    .filter(shot => shot.kind === kind).map(shot => [reviewShotKey(shot), shot]))
  const shot = selected === "other" ? other.tech && other.zone ? { kind, ...other } : null : shots.get(selected)
  const key = shot && reviewShotKey(shot)
  const values = draft[key]?.values ?? blank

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
    setDraft(previous => ({ ...previous, [key]: { shot, values: { ...values, [keyName]: value } } }))
    setError("")
  }

  async function submit(event) {
    event.preventDefault()
    if (busy || !draftRows.length) return
    const entries = draftRows.map(entryFrom)
    if (entries.some(entry => !entry)) {
      setError("请填写完整次数。次数须为整数，尝试次数至少为 1，成功次数不能超过尝试次数。")
      return
    }
    round.current ??= { id: crypto.randomUUID(), recordedAt: Date.now() }
    setBusy(true)
    setError("")
    try {
      const reviews = await saveRoundReview(item.id, { ...round.current, entries })
      onSaved(reviews)
    } catch (problem) {
      setError(problem.message)
    } finally {
      setBusy(false)
    }
  }

  return <form className="routine-form" onSubmit={submit} noValidate>
    <strong>{item.title}</strong>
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
    </fieldset>
    {error && <p role="alert" className="routine-error">{error}</p>}
    <div className="routine-actions">
      <button type="submit" className="routine-button routine-primary" disabled={busy || !draftRows.length}>
        {busy ? "正在保存…" : "保存本局"}
      </button>
    </div>
  </form>
}

function reviewValue(entry) {
  if (entry.rating !== undefined) return entry.kind === "receive" ? entry.rating : `成功率 ${entry.rating}`
  if (entry.kind === "receive") return `${entry.count} 次`
  return `成功 ${entry.successes} / 尝试 ${entry.attempts}（${percentFormat.format(entry.successes / entry.attempts)}）`
}

function ReviewEntries({ entries }) {
  return <ul className="routine-review-entries">{entries.map(entry => <li key={reviewShotKey(entry)}>
    <span>{reviewKinds[entry.kind].name} · {reviewShotLabel(entry)}</span>
    <strong>{reviewValue(entry)}</strong>
  </li>)}</ul>
}

export function ReviewHistory({ reviews, recentlySaved }) {
  const roundsId = useId()
  if (!reviews?.length) return null
  const totals = summarizeReviews(reviews)
  const rounds = [...reviews].sort((a, b) => b.recordedAt - a.recordedAt)
  return <details className="routine-review-history" open={recentlySaved || undefined}>
    <summary>复盘记录 · {rounds.length} 局</summary>
    {totals.length > 0 && <div className="routine-review-totals"><h4>累计统计</h4><ReviewEntries entries={totals}/></div>}
    <div className="routine-review-rounds">{rounds.map((round, index) => <details key={round.id} name={roundsId}>
      <summary>第 {rounds.length - index} 局 · <time dateTime={new Date(round.recordedAt).toISOString()}>{dateFormat.format(round.recordedAt)}</time></summary>
      <ReviewEntries entries={round.entries}/>
    </details>)}</div>
  </details>
}
