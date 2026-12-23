import { MAX_CATEGORY_LENGTH, MAX_ROUTINE_TITLE_LENGTH, defaultStepCount, validateSteps } from "./catalog.mjs"
import { lastOpponentReplyIndex, validateRoundReview } from "./round-review.mjs"

export const format = "tt-tactics/routine"
export const importLimit = 65_536
const libraryFormat = "tt-tactics/routine-library"

function hasExtraSteps({ mode, steps }) {
  const standard = defaultStepCount(mode)
  return steps.length > standard || (steps[0].alternatives?.some(tail => tail.length + 1 > standard) ?? false)
}

function hasStructuralObservation(shot) {
  return Boolean(shot && (shot.tech || shot.point || shot.bounce || shot.label))
}

function hasUnplannedContinuation(rally) {
  if (!rally) return false
  const hasRates = rally.shots.some(shot => shot?.estimatedRate !== undefined)
  if (!rally.plan && !hasRates) return false
  const plannedLen = rally.plan?.length ?? defaultStepCount(rally.mode)
  const postFinalReply = lastOpponentReplyIndex(rally.mode, plannedLen)
  return rally.shots.some((shot, index) => {
    if (!shot || index < plannedLen) return false
    if (index === postFinalReply && !hasStructuralObservation(shot)) return false
    return true
  })
}

function routineFields(value) {
  const title = typeof value?.title === "string" ? value.title.trim() : ""
  const category = typeof (value?.category ?? "") === "string" ? (value.category ?? "").trim() : null
  if (!value || !["serve", "receive"].includes(value.mode) || !["using", "practice"].includes(value.status) ||
      !["left", "right"].includes(value.hand) || !["left", "right"].includes(value.myHand ?? "right") ||
      !title || title.length > MAX_ROUTINE_TITLE_LENGTH ||
      typeof (value.note ?? "") !== "string" || (value.note ?? "").length > 1000 ||
      category === null || category.length > MAX_CATEGORY_LENGTH)
    throw new Error("套路名称、持拍手、分类或笔记无效。")
  const steps = validateSteps(value.mode, value.steps)
  if (!steps) throw new Error("线路不完整，或包含无法识别的技术、旋转或落点。")
  return { title, mode: value.mode, myHand: value.myHand ?? "right", hand: value.hand,
    status: value.status, category, note: (value.note ?? "").trim(), steps }
}

export function exportRoutine(item, includeNote = false) {
  const routine = routineFields({ ...item, note: includeNote ? item.note : "" })
  const version = hasExtraSteps(routine) ? 3 : routine.steps[0].alternatives ? 2 : 1
  return JSON.stringify({ format, version, routine }, null, 2)
}

const utf8Bytes = raw => new TextEncoder().encode(raw).length

export function importRoutine(raw) {
  if (typeof raw !== "string" || utf8Bytes(raw) > importLimit) throw new Error("请使用 64 KB 以内的单条套路文件。")
  return readSingleRoutine(parseJson(raw))
}

function readSingleRoutine(data) {
  if (data?.format !== format || ![1, 2, 3].includes(data.version)) throw new Error("无法识别这份套路文件的格式或版本。")
  return routineFields(data.routine)
}

function parseJson(raw) {
  let data
  try { data = JSON.parse(raw.replace(/^\uFEFF/, "")) } catch { throw new Error("JSON 格式有误，请复制完整内容或选择文件。") }
  return data
}

function libraryFields(item) {
  const routine = routineFields(item)
  if (item.reviews === undefined) return routine
  if (!Array.isArray(item.reviews)) throw new Error("复盘记录格式无效。")
  const reviews = item.reviews.map(validateRoundReview)
  if (reviews.some(review => !review) || new Set(reviews.map(review => review.id)).size !== reviews.length)
    throw new Error("复盘记录格式无效。")
  return reviews.length ? { ...routine, reviews } : routine
}

function libraryVersion(routines) {
  if (routines.some(item => hasExtraSteps(item) || item.reviews?.some(({ entries, rally }) => {
    const standard = defaultStepCount(rally?.mode ?? item.mode)
    return entries.some(entry => entry.board > standard) ||
      (rally?.plan && hasExtraSteps({ mode: rally.mode, steps: rally.plan })) ||
      hasUnplannedContinuation(rally)
  }))) return 7
  let version = 1
  for (const item of routines) {
    if (item.steps[0].alternatives) version = Math.max(version, 2)
    for (const round of item.reviews ?? []) {
      if (round.entries.some(entry => entry.board !== undefined)) {
        version = Math.max(version, 6)
        continue
      }
      const rally = round.rally
      const rated = rally && (rally.plan || rally.shots.some(shot => shot?.estimatedRate !== undefined))
      const required = rated ? 5 : rally || round.summary || round.games !== undefined ? 4 : 3
      version = Math.max(version, required)
    }
  }
  return version
}

export function exportRoutineLibrary(items) {
  const routines = items.map(libraryFields)
  return JSON.stringify({ format: libraryFormat, version: libraryVersion(routines), routines }, null, 2)
}

export function importRoutineLibrary(raw) {
  return readRoutineLibrary(parseJson(raw))
}

function readRoutineLibrary(data) {
  if (data?.format !== libraryFormat || ![1, 2, 3, 4, 5, 6, 7].includes(data.version) || !Array.isArray(data.routines))
    throw new Error("请选择通过「导出备份」下载的套路库文件。")
  return data.routines.map((item, index) => {
    try { return libraryFields(item) }
    catch (error) { throw new Error(`第 ${index + 1} 条套路无法导入。${error.message}`) }
  })
}


export function inspectRoutineImport(raw) {
  const data = parseJson(raw)
  if (data?.format === libraryFormat) {
    return { kind: "backup", count: readRoutineLibrary(data).length }
  }
  if (data?.format !== format) throw new Error("请选择单条套路或「导出备份」生成的 JSON。")
  if (utf8Bytes(raw) > importLimit) throw new Error("请使用 64 KB 以内的单条套路文件。")
  return { kind: "single", item: readSingleRoutine(data) }
}
