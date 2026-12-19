import { and, desc, eq, getTableColumns, gt, isNotNull, isNull, lte } from "drizzle-orm"
import { createHash } from "node:crypto"
import { DEFAULT_TRASH_RETENTION_SECONDS } from "./config.mjs"
import {
  changeRoundLastReply,
  changeRoundSummary,
  computeImportPayloadHash,
  computeReviewRevisionSync,
  isValidReviewRevision,
  validateSteps,
} from "./contracts.mjs"
import { playerPreferences, routineImports, routines } from "./db/schema.mjs"

const {
  owner: _routineOwner,
  deletedAt: _routineDeletedAt,
  purgeAfter: _routinePurgeAfter,
  ...routinePublicFields
} = getTableColumns(routines)

const { owner: _trashOwner, ...trashPublicFields } = getTableColumns(routines)

const { owner: _prefOwner, updatedAt: _prefUpdatedAt, ...preferencePublicFields } =
  getTableColumns(playerPreferences)

function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalStringify(item)).join(",")}]`
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(",")}}`
}

function routineContentDigest(item) {
  return canonicalStringify({
    title: item.title,
    mode: item.mode,
    hand: item.hand,
    myHand: item.myHand ?? "right",
    status: item.status,
    category: item.category ?? "",
    note: item.note ?? "",
    steps: item.steps,
    reviews: Array.isArray(item.reviews) ? item.reviews : [],
  })
}

function normalizeRoutineRow(row) {
  return {
    ...row,
    steps: validateSteps(row.mode, row.steps) ?? row.steps,
    reviews: Array.isArray(row.reviews) ? row.reviews : [],
  }
}

function formatPreferences(account, row) {
  return {
    account,
    groups: Array.isArray(row?.groups) ? row.groups : [],
    revision: row?.revision ?? 0,
    defaultMyHand: row?.defaultMyHand ?? "right",
    defaultHand: row?.defaultHand ?? "right",
    defaultRubbers: row?.defaultRubbers && typeof row.defaultRubbers === "object" ? row.defaultRubbers : {},
  }
}

function deriveImportPrefix(owner, importId) {
  const hex = createHash("sha256")
    .update(JSON.stringify([owner, importId.toLowerCase()]), "utf8")
    .digest("hex")
    .slice(0, 24)
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 24),
  ].join("-")
}

export function createSyncStore(
  db,
  {
    now = () => Date.now(),
    trashRetentionMs = DEFAULT_TRASH_RETENTION_SECONDS * 1000,
  } = {},
) {
  const effectiveTrashRetentionMs =
    Number.isSafeInteger(trashRetentionMs) && trashRetentionMs > 0
      ? trashRetentionMs
      : DEFAULT_TRASH_RETENTION_SECONDS * 1000

  return {
    trashRetentionMs: effectiveTrashRetentionMs,

    listRoutines(owner) {
      const items = db
        .select(routinePublicFields)
        .from(routines)
        .where(and(eq(routines.owner, owner), isNull(routines.deletedAt)))
        .orderBy(desc(routines.updatedAt))
        .all()
      return items.map(normalizeRoutineRow)
    },

    listTrashedRoutines(owner) {
      const currentTime = now()
      const items = db
        .select(trashPublicFields)
        .from(routines)
        .where(
          and(
            eq(routines.owner, owner),
            isNotNull(routines.deletedAt),
            gt(routines.purgeAfter, currentTime),
          ),
        )
        .orderBy(desc(routines.deletedAt))
        .all()
      return items.map(normalizeRoutineRow)
    },

    createRoutine(owner, data) {
      const updatedAt = now()
      return db.transaction(
        (tx) => {
          const inserted = tx
            .insert(routines)
            .values({
              id: data.id,
              owner,
              title: data.title,
              mode: data.mode,
              hand: data.hand,
              myHand: data.myHand,
              steps: data.steps,
              category: data.category,
              note: data.note,
              reviews: [],
              status: data.status,
              revision: 1,
              updatedAt,
              deletedAt: null,
              purgeAfter: null,
            })
            .onConflictDoNothing()
            .returning(routinePublicFields)
            .get()

          if (inserted) {
            return { status: 201, item: normalizeRoutineRow(inserted) }
          }

          const existing = tx
            .select(trashPublicFields)
            .from(routines)
            .where(and(eq(routines.owner, owner), eq(routines.id, data.id)))
            .get()

          if (existing) {
            if (existing.deletedAt !== null) {
              return {
                status: 409,
                code: "ROUTINE_IN_TRASH",
                error: "该套路编号位于回收站中，请从回收站恢复或另存为新套路。",
              }
            }
            const { deletedAt: _d, purgeAfter: _p, ...activeRow } = existing
            return { status: 200, item: normalizeRoutineRow(activeRow) }
          }

          return { status: 409, error: "保存失败，请重试。" }
        },
        { behavior: "immediate" },
      )
    },

    updateRoutine(owner, data, provided = {}) {
      const updatedAt = now()
      return db.transaction(
        (tx) => {
          const patch = {
            mode: data.mode,
            hand: data.hand,
            ...(provided.myHand !== false ? { myHand: data.myHand } : {}),
            status: data.status,
            title: data.title,
            note: data.note,
            ...(provided.category !== false ? { category: data.category } : {}),
            steps: data.steps,
            revision: data.revision + 1,
            updatedAt,
          }

          const updated = tx
            .update(routines)
            .set(patch)
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, data.id),
                eq(routines.revision, data.revision),
                isNull(routines.deletedAt),
              ),
            )
            .returning(routinePublicFields)
            .get()

          if (!updated) {
            return {
              status: 409,
              error: "这条套路已在另一处更新。可以另存一条，或从套路库重新打开。",
            }
          }

          return { status: 200, item: normalizeRoutineRow(updated) }
        },
        { behavior: "immediate" },
      )
    },

    setRoutineCategories(owner, { records, category }) {
      const updatedAt = now()
      return db.transaction(
        (tx) => {
          for (const record of records) {
            const existing = tx
              .select({ revision: routines.revision })
              .from(routines)
              .where(
                and(
                  eq(routines.owner, owner),
                  eq(routines.id, record.id),
                  isNull(routines.deletedAt),
                ),
              )
              .get()
            if (!existing || existing.revision !== record.revision) {
              return { status: 409, error: "所选套路已在另一处更新，请刷新后重试。" }
            }
          }

          for (const record of records) {
            const updated = tx
              .update(routines)
              .set({
                category,
                revision: record.revision + 1,
                updatedAt,
              })
              .where(
                and(
                  eq(routines.owner, owner),
                  eq(routines.id, record.id),
                  eq(routines.revision, record.revision),
                  isNull(routines.deletedAt),
                ),
              )
              .returning({ id: routines.id })
              .get()
            if (!updated) {
              throw new Error("Atomic category update conflict")
            }
          }

          return { status: 200, count: records.length }
        },
        { behavior: "immediate" },
      )
    },

    appendRoundReview(owner, routineId, round) {
      return db.transaction(
        (tx) => {
          const current = tx
            .select({ reviews: routines.reviews })
            .from(routines)
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, routineId),
                isNull(routines.deletedAt),
              ),
            )
            .get()

          if (!current) {
            return { status: 404, code: "ROUTINE_NOT_FOUND", error: "这条套路已删除，请刷新笔记本。" }
          }

          const existingReviews = Array.isArray(current.reviews) ? current.reviews : []
          if (existingReviews.some((saved) => saved.id === round.id)) {
            return { status: 200, reviews: existingReviews }
          }

          const nextReviews = [...existingReviews, round]
          const updated = tx
            .update(routines)
            .set({ reviews: nextReviews })
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, routineId),
                isNull(routines.deletedAt),
              ),
            )
            .returning({ reviews: routines.reviews })
            .get()

          return { status: 200, reviews: updated.reviews }
        },
        { behavior: "immediate" },
      )
    },

    updateRoundSummary(owner, { id, roundId, previous, summary }) {
      return db.transaction(
        (tx) => {
          const current = tx
            .select({ reviews: routines.reviews })
            .from(routines)
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, id),
                isNull(routines.deletedAt),
              ),
            )
            .get()

          if (!current) {
            return { status: 404, code: "ROUTINE_NOT_FOUND", error: "这条套路已删除，请刷新笔记本。" }
          }

          const existingReviews = Array.isArray(current.reviews) ? current.reviews : []
          let nextReviews
          try {
            nextReviews = changeRoundSummary(existingReviews, roundId, previous, summary)
          } catch (error) {
            return {
              status: 409,
              error: error instanceof Error ? error.message : "请重新加载实战记录。",
            }
          }

          if (nextReviews === existingReviews) {
            return { status: 200, reviews: existingReviews }
          }

          const updated = tx
            .update(routines)
            .set({ reviews: nextReviews })
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, id),
                isNull(routines.deletedAt),
              ),
            )
            .returning({ reviews: routines.reviews })
            .get()

          return { status: 200, reviews: updated.reviews }
        },
        { behavior: "immediate" },
      )
    },

    updateRoundLastReply(owner, { id, roundId, index, previous, rate }) {
      return db.transaction(
        (tx) => {
          const current = tx
            .select({ reviews: routines.reviews })
            .from(routines)
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, id),
                isNull(routines.deletedAt),
              ),
            )
            .get()

          if (!current) {
            return { status: 404, code: "ROUTINE_NOT_FOUND", error: "这条套路已删除，请刷新笔记本。" }
          }

          const existingReviews = Array.isArray(current.reviews) ? current.reviews : []
          let nextReviews
          try {
            nextReviews = changeRoundLastReply(existingReviews, roundId, index, previous, rate)
          } catch (error) {
            return {
              status: 409,
              error: error instanceof Error ? error.message : "请重新加载实战记录。",
            }
          }

          if (nextReviews === existingReviews) {
            return { status: 200, reviews: existingReviews }
          }

          const updated = tx
            .update(routines)
            .set({ reviews: nextReviews })
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, id),
                isNull(routines.deletedAt),
              ),
            )
            .returning({ reviews: routines.reviews })
            .get()

          return { status: 200, reviews: updated.reviews }
        },
        { behavior: "immediate" },
      )
    },

    /**
     * Soft-delete an active routine into the 30-day trash (retaining mandatory dual-version verification).
     */
    deleteRoutine(owner, { id, revision, reviewRevision }) {
      if (
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        !isValidReviewRevision(reviewRevision)
      ) {
        return { status: 400, error: "请从套路库重新打开这条套路。" }
      }

      const deletedAt = now()
      const purgeAfter = deletedAt + effectiveTrashRetentionMs

      return db.transaction(
        (tx) => {
          const current = tx
            .select({ revision: routines.revision, reviews: routines.reviews })
            .from(routines)
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, id),
                isNull(routines.deletedAt),
              ),
            )
            .get()

          if (!current || current.revision !== revision) {
            return { status: 409, error: "这条套路已变更，请刷新套路库。" }
          }

          const actualReviewRevision = computeReviewRevisionSync(current.reviews ?? [])
          if (actualReviewRevision !== reviewRevision) {
            return { status: 409, error: "确认删除前有新的实战改动。请刷新套路库后再确认。" }
          }

          const moved = tx
            .update(routines)
            .set({
              deletedAt,
              purgeAfter,
              revision: revision + 1,
              updatedAt: deletedAt,
            })
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, id),
                eq(routines.revision, revision),
                isNull(routines.deletedAt),
              ),
            )
            .returning({
              id: routines.id,
              deletedAt: routines.deletedAt,
              purgeAfter: routines.purgeAfter,
            })
            .get()

          if (!moved) {
            return { status: 409, error: "这条套路已变更，请刷新套路库。" }
          }

          return {
            status: 200,
            id: moved.id,
            deletedAt: moved.deletedAt,
            purgeAfter: moved.purgeAfter,
          }
        },
        { behavior: "immediate" },
      )
    },

    restoreTrashedRoutine(owner, { id, revision } = {}) {
      const currentTime = now()
      return db.transaction(
        (tx) => {
          const existing = tx
            .select({
              id: routines.id,
              revision: routines.revision,
              deletedAt: routines.deletedAt,
              purgeAfter: routines.purgeAfter,
            })
            .from(routines)
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, id),
                isNotNull(routines.deletedAt),
              ),
            )
            .get()

          if (!existing) {
            return { status: 404, code: "TRASH_ITEM_NOT_FOUND", error: "回收站中未找到该套路，可能已恢复或彻底清理。" }
          }

          if (existing.purgeAfter !== null && existing.purgeAfter <= currentTime) {
            // 30-day boundary reached: refuse restoration and purge expired row immediately.
            tx.delete(routines)
              .where(
                and(
                  eq(routines.owner, owner),
                  eq(routines.id, id),
                  isNotNull(routines.deletedAt),
                  lte(routines.purgeAfter, currentTime),
                ),
              )
              .run()
            return {
              status: 410,
              code: "TRASH_ITEM_EXPIRED",
              error: "该套路已超过 30 天回收站保留期，已被彻底清理，无法恢复。",
            }
          }

          if (revision !== undefined && existing.revision !== revision) {
            return { status: 409, code: "TRASH_VERSION_CONFLICT", error: "该回收站套路状态已变更，请刷新后重试。" }
          }

          const restored = tx
            .update(routines)
            .set({
              deletedAt: null,
              purgeAfter: null,
              revision: existing.revision + 1,
              updatedAt: currentTime,
            })
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, id),
                eq(routines.revision, existing.revision),
                isNotNull(routines.deletedAt),
                gt(routines.purgeAfter, currentTime),
              ),
            )
            .returning(routinePublicFields)
            .get()

          if (!restored) {
            return { status: 409, code: "TRASH_VERSION_CONFLICT", error: "该回收站套路状态已变更，请刷新后重试。" }
          }

          return { status: 200, item: normalizeRoutineRow(restored) }
        },
        { behavior: "immediate" },
      )
    },

    permanentlyDeleteTrashedRoutine(owner, { id, revision, reviewRevision }) {
      if (
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        !isValidReviewRevision(reviewRevision)
      ) {
        return { status: 400, error: "请刷新回收站后重新确认彻底删除。" }
      }

      return db.transaction(
        (tx) => {
          const current = tx
            .select({
              revision: routines.revision,
              reviews: routines.reviews,
              deletedAt: routines.deletedAt,
            })
            .from(routines)
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, id),
                isNotNull(routines.deletedAt),
              ),
            )
            .get()

          if (!current) {
            return { status: 404, code: "TRASH_ITEM_NOT_FOUND", error: "回收站中未找到该套路，可能已清理或已恢复。" }
          }

          if (current.revision !== revision) {
            return { status: 409, error: "该回收站套路已变更，请刷新后重试。" }
          }

          const actualReviewRevision = computeReviewRevisionSync(current.reviews ?? [])
          if (actualReviewRevision !== reviewRevision) {
            return { status: 409, error: "该套路的实战记录校验不匹配，请刷新回收站后重试。" }
          }

          const removed = tx
            .delete(routines)
            .where(
              and(
                eq(routines.owner, owner),
                eq(routines.id, id),
                eq(routines.revision, revision),
                isNotNull(routines.deletedAt),
              ),
            )
            .returning({ id: routines.id })
            .get()

          if (!removed) {
            return { status: 409, error: "该回收站套路已变更，请刷新后重试。" }
          }

          return { status: 200, id: removed.id, permanentlyDeleted: true }
        },
        { behavior: "immediate" },
      )
    },

    emptyTrash(owner) {
      return db.transaction(
        (tx) => {
          const removed = tx
            .delete(routines)
            .where(and(eq(routines.owner, owner), isNotNull(routines.deletedAt)))
            .returning({ id: routines.id })
            .all()
          return { status: 200, purgedCount: removed.length }
        },
        { behavior: "immediate" },
      )
    },

    cleanupExpiredTrash() {
      const currentTime = now()
      return db.transaction(
        (tx) => {
          const removed = tx
            .delete(routines)
            .where(
              and(
                isNotNull(routines.deletedAt),
                isNotNull(routines.purgeAfter),
                lte(routines.purgeAfter, currentTime),
              ),
            )
            .returning({ id: routines.id })
            .all()
          return { purgedCount: removed.length, checkedAt: currentTime }
        },
        { behavior: "immediate" },
      )
    },

    importRoutineLibrary(owner, { importId, routines: items }, { verifyLive = false } = {}) {
      const normalizedImportId = importId.toLowerCase()
      const payloadHash = computeImportPayloadHash(items)
      const prefix = deriveImportPrefix(owner, normalizedImportId)
      const timestamp = now()

      try {
        return db.transaction(
          (tx) => {
            const existingImport = tx
              .select({
                payloadHash: routineImports.payloadHash,
                routineCount: routineImports.routineCount,
              })
              .from(routineImports)
              .where(
                and(
                  eq(routineImports.owner, owner),
                  eq(routineImports.importId, normalizedImportId),
                ),
              )
              .get()

            if (existingImport) {
              if (existingImport.payloadHash !== payloadHash) {
                return { status: 409, error: "该导入编号已用于其他备份内容，请重新发起导入。" }
              }
              if (!verifyLive) {
                return { status: 200, count: existingImport.routineCount }
              }
              let liveVerifiedCount = 0
              let missingCount = 0
              let modifiedCount = 0
              for (const [index, item] of items.entries()) {
                const expectedId = `${prefix}${index.toString(16).padStart(8, "0")}`
                const currentRow = tx
                  .select(routinePublicFields)
                  .from(routines)
                  .where(
                    and(
                      eq(routines.owner, owner),
                      eq(routines.id, expectedId),
                      isNull(routines.deletedAt),
                    ),
                  )
                  .get()
                if (!currentRow) {
                  missingCount += 1
                  continue
                }
                const normalized = normalizeRoutineRow(currentRow)
                if (routineContentDigest(normalized) === routineContentDigest(item)) {
                  liveVerifiedCount += 1
                } else {
                  modifiedCount += 1
                }
              }
              const intact =
                missingCount === 0 &&
                modifiedCount === 0 &&
                liveVerifiedCount === items.length
              return {
                status: 200,
                count: existingImport.routineCount,
                alreadyImported: true,
                intact,
                liveVerifiedCount,
                missingCount,
                modifiedCount,
              }
            }

            tx.insert(routineImports)
              .values({
                owner,
                importId: normalizedImportId,
                payloadHash,
                routineCount: items.length,
                createdAt: timestamp,
              })
              .run()

            for (const [index, item] of items.entries()) {
              const id = `${prefix}${index.toString(16).padStart(8, "0")}`
              tx.insert(routines)
                .values({
                  id,
                  owner,
                  title: item.title,
                  mode: item.mode,
                  hand: item.hand,
                  myHand: item.myHand,
                  steps: item.steps,
                  category: item.category,
                  note: item.note,
                  reviews: item.reviews ?? [],
                  status: item.status,
                  revision: 1,
                  updatedAt: timestamp,
                  deletedAt: null,
                  purgeAfter: null,
                })
                .run()
            }

            if (!verifyLive) {
              return { status: items.length ? 201 : 200, count: items.length }
            }
            return {
              status: items.length ? 201 : 200,
              count: items.length,
              alreadyImported: false,
              intact: true,
              liveVerifiedCount: items.length,
              missingCount: 0,
              modifiedCount: 0,
            }
          },
          { behavior: "immediate" },
        )
      } catch (error) {
        if (error && typeof error === "object" && error.code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
          return { status: 409, error: "导入套路发生编号冲突，请重新发起导入。" }
        }
        throw error
      }
    },

    getPreferences(owner) {
      const row = db
        .select(preferencePublicFields)
        .from(playerPreferences)
        .where(eq(playerPreferences.owner, owner))
        .get()
      return formatPreferences(owner, row)
    },

    updatePreferences(owner, data) {
      const updatedAt = now()
      return db.transaction(
        (tx) => {
          const existing = tx
            .select(preferencePublicFields)
            .from(playerPreferences)
            .where(eq(playerPreferences.owner, owner))
            .get()
          const currentState = formatPreferences(owner, existing)

          if (data.account !== undefined && data.account !== owner) {
            return {
              status: 409,
              error: "账号已切换，请重新选择。",
              current: currentState,
            }
          }

          if (data.revision !== currentState.revision) {
            return {
              status: 409,
              error: "其他设备已更新，已载入最新偏好。请重新勾选后保存。",
              current: currentState,
            }
          }

          const nextValues = {
            groups: data.groups ?? currentState.groups,
            defaultMyHand: data.defaultMyHand ?? currentState.defaultMyHand,
            defaultHand: data.defaultHand ?? currentState.defaultHand,
            defaultRubbers: data.defaultRubbers ?? currentState.defaultRubbers,
            revision: currentState.revision + 1,
            updatedAt,
          }

          const saved = existing
            ? tx
                .update(playerPreferences)
                .set(nextValues)
                .where(
                  and(
                    eq(playerPreferences.owner, owner),
                    eq(playerPreferences.revision, currentState.revision),
                  ),
                )
                .returning(preferencePublicFields)
                .get()
            : tx
                .insert(playerPreferences)
                .values({ owner, ...nextValues })
                .returning(preferencePublicFields)
                .get()

          if (!saved) {
            const latest = tx
              .select(preferencePublicFields)
              .from(playerPreferences)
              .where(eq(playerPreferences.owner, owner))
              .get()
            return {
              status: 409,
              error: "其他设备已更新，已载入最新偏好。请重新勾选后保存。",
              current: formatPreferences(owner, latest),
            }
          }

          return { status: 200, value: formatPreferences(owner, saved) }
        },
        { behavior: "immediate" },
      )
    },
  }
}
