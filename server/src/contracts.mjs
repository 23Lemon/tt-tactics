import { validateSteps } from "../../lib/table-tennis/catalog.mjs"
import { noReceiveGroups, validReceiveGroups } from "../../lib/table-tennis/repertoire.mjs"
import {
  changeRoundLastReply,
  changeRoundSummary,
  maxSummaryLength,
  reviewRevision,
  validateRoundReview,
} from "../../lib/table-tennis/round-review.mjs"
import { RUBBERS, normalizeRubbers } from "../../lib/table-tennis/rubbers.mjs"
import {
  exportRoutine,
  exportRoutineLibrary,
  importRoutine,
  importRoutineLibrary,
  inspectRoutineImport,
} from "../../lib/table-tennis/sharing.mjs"

export {
  RUBBERS,
  changeRoundLastReply,
  changeRoundSummary,
  exportRoutine,
  exportRoutineLibrary,
  importRoutine,
  importRoutineLibrary,
  inspectRoutineImport,
  maxSummaryLength,
  noReceiveGroups,
  normalizeRubbers,
  reviewRevision,
  validReceiveGroups,
  validateRoundReview,
  validateSteps,
}

const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const MODES = new Set(["serve", "receive"])
const HANDS = new Set(["left", "right"])
const STATUSES = new Set(["using", "practice"])
const FORBIDDEN_OWNER_FIELDS = ["owner", "ownerId", "userId"]

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

export function hasClientOwnerField(input) {
  if (!isPlainObject(input)) return false
  return FORBIDDEN_OWNER_FIELDS.some((field) => Object.hasOwn(input, field))
}

export function validateRoutinePayload(
  input,
  { requireId = false, requireRevision = false } = {},
) {
  if (!isPlainObject(input)) {
    return { ok: false, code: "INVALID_ROUTINE", error: "套路数据必须是 JSON 对象。" }
  }
  if (hasClientOwnerField(input)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }

  if (requireId || input.id !== undefined) {
    if (typeof input.id !== "string" || !UUID_PATTERN.test(input.id)) {
      return { ok: false, code: "INVALID_ID", error: "套路 ID 格式无效。" }
    }
  }

  if (requireRevision || input.revision !== undefined) {
    if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
      return { ok: false, code: "INVALID_REVISION", error: "套路版本号无效。" }
    }
  }

  const myHand = input.myHand ?? "right"
  const category = input.category ?? ""
  const note = input.note ?? ""

  if (
    !MODES.has(input.mode) ||
    !HANDS.has(input.hand) ||
    !HANDS.has(myHand) ||
    !STATUSES.has(input.status) ||
    typeof input.title !== "string" ||
    !input.title.trim() ||
    input.title.trim().length > 60 ||
    typeof category !== "string" ||
    category.length > 32 ||
    typeof note !== "string" ||
    note.length > 1000
  ) {
    return { ok: false, code: "INVALID_ROUTINE", error: "请检查套路名称、持拍手、分类或笔记。" }
  }

  const steps = validateSteps(input.mode, input.steps)
  if (!steps) {
    return { ok: false, code: "INVALID_STEPS", error: "线路不完整，或包含无法识别的技术、旋转或落点。" }
  }

  return {
    ok: true,
    value: {
      ...(input.id !== undefined ? { id: input.id } : {}),
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
      mode: input.mode,
      hand: input.hand,
      myHand,
      status: input.status,
      title: input.title.trim(),
      category: category.trim(),
      note: note.trim(),
      steps,
    },
  }
}

export function validateRoundReviewPayload(input) {
  if (!isPlainObject(input)) {
    return { ok: false, code: "INVALID_REVIEW", error: "复盘数据必须是 JSON 对象。" }
  }
  if (hasClientOwnerField(input)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }

  const round = validateRoundReview(input)
  if (!round) {
    return { ok: false, code: "INVALID_REVIEW", error: "请检查本局复盘内容。" }
  }

  return { ok: true, value: round }
}

export function validatePreferencesPayload(input) {
  if (!isPlainObject(input)) {
    return { ok: false, code: "INVALID_PREFERENCES", error: "偏好设置必须是 JSON 对象。" }
  }
  if (hasClientOwnerField(input)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }
  if (!validReceiveGroups(input.groups)) {
    return { ok: false, code: "INVALID_PREFERENCES", error: "接法偏好分组无效。" }
  }
  if (input.revision !== undefined && (!Number.isSafeInteger(input.revision) || input.revision < 0)) {
    return { ok: false, code: "INVALID_REVISION", error: "偏好版本号无效。" }
  }
  if (input.defaultMyHand !== undefined && !HANDS.has(input.defaultMyHand)) {
    return { ok: false, code: "INVALID_HAND", error: "默认我方持拍手无效。" }
  }
  if (input.defaultHand !== undefined && !HANDS.has(input.defaultHand)) {
    return { ok: false, code: "INVALID_HAND", error: "默认对手持拍手无效。" }
  }

  let defaultRubbers
  if (input.defaultRubbers !== undefined) {
    defaultRubbers = normalizeRubbers(input.defaultRubbers)
    if (!defaultRubbers) {
      return { ok: false, code: "INVALID_RUBBERS", error: "默认胶皮配置无效。" }
    }
  }

  return {
    ok: true,
    value: {
      groups: [...input.groups],
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
      ...(input.defaultMyHand !== undefined ? { defaultMyHand: input.defaultMyHand } : {}),
      ...(input.defaultHand !== undefined ? { defaultHand: input.defaultHand } : {}),
      ...(defaultRubbers !== undefined ? { defaultRubbers } : {}),
    },
  }
}

export function validateBackupPayload(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, code: "INVALID_BACKUP", error: "导入内容不能为空。" }
  }

  try {
    const inspected = inspectRoutineImport(raw)
    if (inspected.kind === "backup") {
      const routines = importRoutineLibrary(raw)
      return { ok: true, kind: "backup", count: routines.length, routines }
    }
    return { ok: true, kind: "single", count: 1, routine: inspected.item }
  } catch (error) {
    return {
      ok: false,
      code: "INVALID_BACKUP",
      error: error instanceof Error ? error.message : "无法读取套路备份。",
    }
  }
}
