import { createHash } from "node:crypto"
import { MAX_CATEGORY_LENGTH, MAX_ROUTINE_TITLE_LENGTH, validateSteps } from "../../lib/table-tennis/catalog.mjs"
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
const REVIEW_REVISION_PATTERN = /^[a-f0-9]{64}$/
const MODES = new Set(["serve", "receive"])
const HANDS = new Set(["left", "right"])
const STATUSES = new Set(["using", "practice"])
const FORBIDDEN_OWNER_FIELDS = new Set(["owner", "ownerId", "userId", "owner_id", "user_id"])

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

export function isValidUuid(value) {
  return typeof value === "string" && UUID_PATTERN.test(value)
}

export function isValidReviewRevision(value) {
  return typeof value === "string" && REVIEW_REVISION_PATTERN.test(value)
}

export function computeReviewRevisionSync(reviews = []) {
  return createHash("sha256")
    .update(JSON.stringify(reviews ?? []), "utf8")
    .digest("hex")
}

export function computeImportPayloadHash(routines = []) {
  return createHash("sha256")
    .update(JSON.stringify(routines ?? []), "utf8")
    .digest("hex")
}

export function hasClientOwnerField(input) {
  if (!input || typeof input !== "object") return false

  const seen = new WeakSet()
  const stack = [input]

  while (stack.length > 0) {
    const current = stack.pop()
    if (!current || typeof current !== "object" || seen.has(current)) continue
    seen.add(current)

    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        const item = current[i]
        if (item && typeof item === "object") {
          stack.push(item)
        }
      }
      continue
    }

    for (const key of Object.keys(current)) {
      if (FORBIDDEN_OWNER_FIELDS.has(key)) return true
      const value = current[key]
      if (value && typeof value === "object") {
        stack.push(value)
      }
    }
  }

  return false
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
    if (!isValidUuid(input.id)) {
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
    input.title.trim().length > MAX_ROUTINE_TITLE_LENGTH ||
    typeof category !== "string" ||
    category.trim().length > MAX_CATEGORY_LENGTH ||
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
    provided: {
      myHand: input.myHand !== undefined,
      category: input.category !== undefined,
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

export function validateCategoriesPayload(input) {
  if (!isPlainObject(input)) {
    return { ok: false, code: "INVALID_CATEGORIES", error: "请选择套路，并检查分类名称。" }
  }
  if (hasClientOwnerField(input)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }
  if (typeof input.category !== "string" || input.category.trim().length > MAX_CATEGORY_LENGTH || !Array.isArray(input.records) || !input.records.length) {
    return { ok: false, code: "INVALID_CATEGORIES", error: "请选择套路，并检查分类名称。" }
  }

  const seenIds = new Set()
  const records = []
  for (const item of input.records) {
    if (
      !isPlainObject(item) ||
      !isValidUuid(item.id) ||
      !Number.isSafeInteger(item.revision) ||
      item.revision < 1 ||
      seenIds.has(item.id)
    ) {
      return { ok: false, code: "INVALID_CATEGORIES", error: "请选择套路，并检查分类名称。" }
    }
    seenIds.add(item.id)
    records.push({ id: item.id, revision: item.revision })
  }

  return {
    ok: true,
    value: {
      category: input.category.trim(),
      records,
    },
  }
}

export function validateRoundSummaryUpdatePayload(input) {
  if (!isPlainObject(input)) {
    return { ok: false, code: "INVALID_SUMMARY", error: "请检查这次实战小结。" }
  }
  if (hasClientOwnerField(input)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }
  if (
    !isValidUuid(input.id) ||
    !isValidUuid(input.roundId) ||
    typeof input.previous !== "string" ||
    typeof input.summary !== "string" ||
    input.summary.length > maxSummaryLength
  ) {
    return { ok: false, code: "INVALID_SUMMARY", error: "请检查这次实战小结。" }
  }

  return {
    ok: true,
    value: {
      id: input.id,
      roundId: input.roundId,
      previous: input.previous,
      summary: input.summary,
    },
  }
}

export function validateRoundLastReplyUpdatePayload(input) {
  if (!isPlainObject(input)) {
    return { ok: false, code: "INVALID_LAST_REPLY", error: "请检查末板回球率。" }
  }
  if (hasClientOwnerField(input)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }

  const validPrevious =
    input.previous === null ||
    input.previous === undefined ||
    (Number.isInteger(input.previous) && input.previous >= 0 && input.previous <= 100)
  const validRate =
    input.rate === undefined ||
    (Number.isInteger(input.rate) && input.rate >= 0 && input.rate <= 100)

  if (
    !isValidUuid(input.id) ||
    !isValidUuid(input.roundId) ||
    !Number.isSafeInteger(input.index) ||
    input.index < 0 ||
    !validPrevious ||
    !validRate
  ) {
    return { ok: false, code: "INVALID_LAST_REPLY", error: "请检查末板回球率。" }
  }

  return {
    ok: true,
    value: {
      id: input.id,
      roundId: input.roundId,
      index: input.index,
      previous: input.previous ?? undefined,
      rate: input.rate,
    },
  }
}

export function validateDeleteRoutinePayload(input) {
  if (!isPlainObject(input)) {
    return { ok: false, code: "INVALID_DELETE", error: "请从套路库重新打开这条套路。" }
  }
  if (hasClientOwnerField(input)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }
  if (
    !isValidUuid(input.id) ||
    !Number.isSafeInteger(input.revision) ||
    input.revision < 1 ||
    !isValidReviewRevision(input.reviewRevision)
  ) {
    return { ok: false, code: "INVALID_DELETE", error: "请从套路库重新打开这条套路。" }
  }

  return {
    ok: true,
    value: {
      id: input.id,
      revision: input.revision,
      reviewRevision: input.reviewRevision,
    },
  }
}

export function validatePreferencesPayload(input, { requireRevision = false } = {}) {
  if (!isPlainObject(input)) {
    return { ok: false, code: "INVALID_PREFERENCES", error: "偏好设置必须是 JSON 对象。" }
  }
  if (hasClientOwnerField(input)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }
  const hasGroups = input.groups !== undefined
  const hasMyHand = input.defaultMyHand !== undefined
  const hasHand = input.defaultHand !== undefined
  const hasRubbers = input.defaultRubbers !== undefined
  if (!hasGroups && !hasMyHand && !hasHand && !hasRubbers) {
    return { ok: false, code: "INVALID_PREFERENCES", error: "未提供可保存的偏好设置。" }
  }
  if (hasGroups && !validReceiveGroups(input.groups)) {
    return { ok: false, code: "INVALID_PREFERENCES", error: "接法偏好分组无效。" }
  }
  if (requireRevision || input.revision !== undefined) {
    if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
      return { ok: false, code: "INVALID_REVISION", error: "偏好版本号无效。" }
    }
  }
  if (input.account !== undefined && (typeof input.account !== "string" || !input.account.trim())) {
    return { ok: false, code: "INVALID_ACCOUNT", error: "账号标识无效。" }
  }
  if (hasMyHand && !HANDS.has(input.defaultMyHand)) {
    return { ok: false, code: "INVALID_HAND", error: "默认我方持拍手无效。" }
  }
  if (hasHand && !HANDS.has(input.defaultHand)) {
    return { ok: false, code: "INVALID_HAND", error: "默认对手持拍手无效。" }
  }

  let defaultRubbers
  if (hasRubbers) {
    defaultRubbers = normalizeRubbers(input.defaultRubbers)
    if (!defaultRubbers) {
      return { ok: false, code: "INVALID_RUBBERS", error: "默认胶皮配置无效。" }
    }
  }

  return {
    ok: true,
    value: {
      ...(hasGroups ? { groups: [...input.groups] } : {}),
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
      ...(input.account !== undefined ? { account: input.account } : {}),
      ...(hasMyHand ? { defaultMyHand: input.defaultMyHand } : {}),
      ...(hasHand ? { defaultHand: input.defaultHand } : {}),
      ...(defaultRubbers !== undefined ? { defaultRubbers } : {}),
    },
  }
}

export function validateBackupPayload(raw, { requireLibrary = false } = {}) {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, code: "INVALID_BACKUP", error: "导入内容不能为空。" }
  }

  let parsed
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""))
  } catch {
    return { ok: false, code: "INVALID_BACKUP", error: "JSON 格式有误，请复制完整内容或选择文件。" }
  }

  if (hasClientOwnerField(parsed)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }

  try {
    if (requireLibrary) {
      const routines = importRoutineLibrary(raw)
      return { ok: true, kind: "backup", count: routines.length, routines }
    }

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

export function validateImportRequestPayload(input) {
  if (!isPlainObject(input)) {
    return { ok: false, code: "INVALID_BACKUP", error: "无法读取套路备份，文件过大或格式有误。" }
  }
  if (hasClientOwnerField(input)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }
  if (typeof input.backup !== "string" || !isValidUuid(input.importId)) {
    return { ok: false, code: "INVALID_BACKUP", error: "无法读取套路备份，文件过大或格式有误。" }
  }

  const backupResult = validateBackupPayload(input.backup, { requireLibrary: true })
  if (!backupResult.ok) {
    return backupResult
  }

  return {
    ok: true,
    value: {
      importId: input.importId.toLowerCase(),
      routines: backupResult.routines,
    },
  }
}

export function validateRestoreRoutinePayload(input) {
  if (!isPlainObject(input)) {
    return { ok: false, code: "INVALID_RESTORE", error: "请选择要从回收站恢复的套路。" }
  }
  if (hasClientOwnerField(input)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }
  if (!isValidUuid(input.id)) {
    return { ok: false, code: "INVALID_ID", error: "套路 ID 格式无效。" }
  }
  if (input.revision !== undefined && (!Number.isSafeInteger(input.revision) || input.revision < 1)) {
    return { ok: false, code: "INVALID_REVISION", error: "套路版本号无效。" }
  }
  return {
    ok: true,
    value: {
      id: input.id,
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
    },
  }
}

export function validatePermanentDeleteRoutinePayload(input) {
  return validateDeleteRoutinePayload(input)
}

export function validateAccountDeletionRequestPayload(input) {
  if (!isPlainObject(input)) {
    return { ok: false, code: "INVALID_DELETION_REQUEST", error: "请填写注销确认信息。" }
  }
  if (hasClientOwnerField(input)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }
  const currentPassword = typeof input.currentPassword === "string" ? input.currentPassword : ""
  if (!currentPassword) {
    return { ok: false, code: "CURRENT_PASSWORD_REQUIRED", error: "申请注销账号前必须重新验证当前密码。" }
  }
  const rawConfirm =
    typeof input.confirmIdentifier === "string" && input.confirmIdentifier.trim()
      ? input.confirmIdentifier
      : typeof input.confirmEmail === "string"
        ? input.confirmEmail
        : ""
  const confirmIdentifier = rawConfirm.trim().toLowerCase()
  if (!confirmIdentifier) {
    return { ok: false, code: "CONFIRM_EMAIL_REQUIRED", error: "请输入当前账号邮箱或用户名以确认注销。" }
  }
  const reason = typeof input.reason === "string" ? input.reason.trim() : ""
  if (reason.length > 200) {
    return { ok: false, code: "INVALID_REASON", error: "注销备注最多 200 个字符。" }
  }
  const totpCode = typeof input.totpCode === "string" ? input.totpCode.trim() : ""
  const recoveryCode = typeof input.recoveryCode === "string" ? input.recoveryCode.trim() : ""

  return {
    ok: true,
    value: {
      currentPassword,
      confirmEmail: confirmIdentifier,
      confirmIdentifier,
      reason,
      ...(totpCode ? { totpCode } : {}),
      ...(recoveryCode ? { recoveryCode } : {}),
    },
  }
}

export function validateAccountDeletionCancelPayload(input) {
  if (input !== undefined && input !== null && !isPlainObject(input)) {
    return { ok: false, code: "INVALID_REQUEST", error: "请求体必须是 JSON 对象。" }
  }
  if (input && hasClientOwnerField(input)) {
    return { ok: false, code: "FORBIDDEN_OWNER", error: "不允许由客户端指定账号归属。" }
  }
  return { ok: true, value: {} }
}
