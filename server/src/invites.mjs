import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm"
import { randomInt, randomUUID } from "node:crypto"
import { deriveSubkey, hmacSha256Hex } from "./crypto-utils.mjs"
import { inviteCodes, inviteRedemptions } from "./db/schema.mjs"

// Excludes easily confused characters: 0, O, 1, I, L
export const INVITE_RANDOM_LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ"
export const INVITE_RANDOM_DIGITS = "23456789"
export const INVITE_RANDOM_ALPHABET = `${INVITE_RANDOM_LETTERS}${INVITE_RANDOM_DIGITS}`
export const INVITE_RANDOM_LENGTH = 6
export const INVITE_CUSTOM_MIN_LENGTH = 6
export const INVITE_CUSTOM_MAX_LENGTH = 32
const INVITE_MAX_COLLISION_RETRIES = 16

function makeInviteError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function isUniqueConstraintError(error) {
  if (!error) return false
  if (error.code === "SQLITE_CONSTRAINT_UNIQUE" || error.code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
    return true
  }
  return /UNIQUE constraint/i.test(String(error.message ?? ""))
}

export function normalizeInviteCode(code) {
  if (typeof code !== "string") return ""
  return code.trim().replace(/\s+/g, "").toUpperCase()
}

export function validateCustomInviteCode(rawCode) {
  if (typeof rawCode !== "string") {
    return { ok: false, error: "自定义邀请码必须是字符串。" }
  }
  const trimmed = rawCode.trim()
  if (!trimmed) {
    return { ok: false, error: "自定义邀请码不能为空。" }
  }
  if (!/^[A-Za-z0-9]+$/.test(trimmed)) {
    return {
      ok: false,
      error: "自定义邀请码仅支持英文字母与数字，不含连字符、空格或其他符号。",
    }
  }
  const normalized = trimmed.toUpperCase()
  if (normalized.length < INVITE_CUSTOM_MIN_LENGTH || normalized.length > INVITE_CUSTOM_MAX_LENGTH) {
    return {
      ok: false,
      error: `自定义邀请码长度须在 ${INVITE_CUSTOM_MIN_LENGTH} 至 ${INVITE_CUSTOM_MAX_LENGTH} 位之间。`,
    }
  }
  if (!/[A-Z]/.test(normalized) || !/[0-9]/.test(normalized)) {
    return {
      ok: false,
      error: "自定义邀请码须同时包含字母与数字（例如 PING88），以降低被猜测风险。",
    }
  }
  return { ok: true, code: normalized }
}

export function generateInviteCode(nextRandomInt = randomInt) {
  // Uniform rejection sampling over the mixed letter+digit 6-char space (31^6 - 23^6 - 8^6 ≈ 7.39e8).
  for (let attempt = 0; attempt < 64; attempt += 1) {
    let raw = ""
    for (let i = 0; i < INVITE_RANDOM_LENGTH; i += 1) {
      raw += INVITE_RANDOM_ALPHABET[nextRandomInt(0, INVITE_RANDOM_ALPHABET.length)]
    }
    if (/[A-Z]/.test(raw) && /[0-9]/.test(raw)) {
      return raw
    }
  }
  // Deterministic fallback if a custom RNG in tests produces a biased streak.
  const chars = [
    INVITE_RANDOM_LETTERS[nextRandomInt(0, INVITE_RANDOM_LETTERS.length)],
    INVITE_RANDOM_DIGITS[nextRandomInt(0, INVITE_RANDOM_DIGITS.length)],
  ]
  while (chars.length < INVITE_RANDOM_LENGTH) {
    chars.push(INVITE_RANDOM_ALPHABET[nextRandomInt(0, INVITE_RANDOM_ALPHABET.length)])
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = nextRandomInt(0, i + 1)
    ;[chars[i], chars[j]] = [chars[j], chars[i]]
  }
  return chars.join("")
}

function computeInviteStatus(row, currentTime) {
  if (row.disabledAt !== null) return "disabled"
  if (row.expiresAt <= currentTime) return "expired"
  if (row.usedCount >= row.maxUses) return "exhausted"
  return "active"
}

export function createInviteStore(db, { secret, now = () => Date.now(), generateCode = generateInviteCode }) {
  const inviteKey = deriveSubkey(secret, "invite-code-hmac")

  function hashInviteCode(code) {
    return hmacSha256Hex(inviteKey, normalizeInviteCode(code))
  }

  return {
    createInvite({ code, maxUses = 1, expiresAt, expiresInMs, label = "" } = {}) {
      if (!Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 10_000) {
        throw makeInviteError("INVALID_MAX_USES", "Invite maxUses must be an integer between 1 and 10000.")
      }
      const createdAt = now()
      const resolvedExpiresAt =
        expiresAt !== undefined
          ? Number(expiresAt)
          : createdAt + (expiresInMs !== undefined ? Number(expiresInMs) : 7 * 24 * 60 * 60 * 1000)
      if (!Number.isFinite(resolvedExpiresAt) || resolvedExpiresAt <= createdAt) {
        throw makeInviteError("INVALID_EXPIRES_AT", "Invite expiresAt must be in the future.")
      }

      const hasCustomCode =
        code !== undefined && code !== null && !(typeof code === "string" && code.trim() === "")
      const normalizedLabel = String(label ?? "").trim().slice(0, 64)
      const finalExpiresAt = Math.trunc(resolvedExpiresAt)

      if (hasCustomCode) {
        const validated = validateCustomInviteCode(code)
        if (!validated.ok) {
          throw makeInviteError("INVALID_INVITE_CODE", validated.error)
        }
        const id = randomUUID()
        const codeHash = hashInviteCode(validated.code)
        try {
          db.insert(inviteCodes)
            .values({
              id,
              codeHash,
              label: normalizedLabel,
              maxUses,
              usedCount: 0,
              expiresAt: finalExpiresAt,
              disabledAt: null,
              createdAt,
              updatedAt: createdAt,
            })
            .run()
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw makeInviteError(
              "INVITE_CODE_EXISTS",
              "该邀请码已存在（含历史已停用或已过期记录），请更换自定义码或留空自动生成。",
            )
          }
          throw error
        }

        return {
          id,
          code: validated.code,
          label: normalizedLabel,
          maxUses,
          usedCount: 0,
          expiresAt: finalExpiresAt,
          disabledAt: null,
          createdAt,
        }
      }

      for (let attempt = 0; attempt < INVITE_MAX_COLLISION_RETRIES; attempt += 1) {
        const rawCode = normalizeInviteCode(generateCode())
        const id = randomUUID()
        const codeHash = hashInviteCode(rawCode)
        try {
          db.insert(inviteCodes)
            .values({
              id,
              codeHash,
              label: normalizedLabel,
              maxUses,
              usedCount: 0,
              expiresAt: finalExpiresAt,
              disabledAt: null,
              createdAt,
              updatedAt: createdAt,
            })
            .run()

          return {
            id,
            code: rawCode,
            label: normalizedLabel,
            maxUses,
            usedCount: 0,
            expiresAt: finalExpiresAt,
            disabledAt: null,
            createdAt,
          }
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            continue
          }
          throw error
        }
      }

      throw makeInviteError("INVITE_CODE_COLLISION", "自动生成邀请码发生碰撞，请重试。")
    },

    disableInvite(id) {
      const updatedAt = now()
      const updated = db
        .update(inviteCodes)
        .set({ disabledAt: updatedAt, updatedAt })
        .where(eq(inviteCodes.id, id))
        .returning({
          id: inviteCodes.id,
          label: inviteCodes.label,
          maxUses: inviteCodes.maxUses,
          usedCount: inviteCodes.usedCount,
          expiresAt: inviteCodes.expiresAt,
          disabledAt: inviteCodes.disabledAt,
          createdAt: inviteCodes.createdAt,
          updatedAt: inviteCodes.updatedAt,
        })
        .get()
      if (!updated) return null
      return {
        ...updated,
        remainingUses: Math.max(0, updated.maxUses - updated.usedCount),
        status: computeInviteStatus(updated, updatedAt),
      }
    },

    listInvites({ status = "all", limit = 50, offset = 0 } = {}) {
      const currentTime = now()
      const cappedLimit = Number.isSafeInteger(limit) ? Math.min(200, Math.max(1, limit)) : 50
      const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
      const rows = db
        .select({
          id: inviteCodes.id,
          label: inviteCodes.label,
          maxUses: inviteCodes.maxUses,
          usedCount: inviteCodes.usedCount,
          expiresAt: inviteCodes.expiresAt,
          disabledAt: inviteCodes.disabledAt,
          createdAt: inviteCodes.createdAt,
          updatedAt: inviteCodes.updatedAt,
        })
        .from(inviteCodes)
        .orderBy(desc(inviteCodes.createdAt), desc(inviteCodes.id))
        .all()

      const summary = {
        total: rows.length,
        active: 0,
        disabled: 0,
        expired: 0,
        exhausted: 0,
      }
      const enriched = []
      for (const row of rows) {
        const derivedStatus = computeInviteStatus(row, currentTime)
        summary[derivedStatus] += 1
        if (status === "all" || derivedStatus === status) {
          enriched.push({
            id: row.id,
            label: row.label,
            maxUses: row.maxUses,
            usedCount: row.usedCount,
            remainingUses: Math.max(0, row.maxUses - row.usedCount),
            status: derivedStatus,
            expiresAt: row.expiresAt,
            disabledAt: row.disabledAt,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          })
        }
      }
      return {
        items: enriched.slice(safeOffset, safeOffset + cappedLimit),
        totalMatched: enriched.length,
        limit: cappedLimit,
        offset: safeOffset,
        hasMore: safeOffset + cappedLimit < enriched.length,
        summary,
      }
    },

    getInviteById(id) {
      return (
        db
          .select({
            id: inviteCodes.id,
            label: inviteCodes.label,
            maxUses: inviteCodes.maxUses,
            usedCount: inviteCodes.usedCount,
            expiresAt: inviteCodes.expiresAt,
            disabledAt: inviteCodes.disabledAt,
            createdAt: inviteCodes.createdAt,
            updatedAt: inviteCodes.updatedAt,
          })
          .from(inviteCodes)
          .where(eq(inviteCodes.id, id))
          .get() ?? null
      )
    },

    canUseInvite(code) {
      const normalized = normalizeInviteCode(code)
      if (!normalized) return { ok: false, reason: "MISSING_INVITE" }
      if (normalized.length > 64) return { ok: false, reason: "INVALID_INVITE" }
      const row = db
        .select({
          id: inviteCodes.id,
          maxUses: inviteCodes.maxUses,
          usedCount: inviteCodes.usedCount,
          expiresAt: inviteCodes.expiresAt,
          disabledAt: inviteCodes.disabledAt,
        })
        .from(inviteCodes)
        .where(eq(inviteCodes.codeHash, hashInviteCode(normalized)))
        .get()

      if (!row) return { ok: false, reason: "INVALID_INVITE" }
      if (row.disabledAt !== null) return { ok: false, reason: "INVITE_DISABLED" }
      if (row.expiresAt <= now()) return { ok: false, reason: "INVITE_EXPIRED" }
      if (row.usedCount >= row.maxUses) return { ok: false, reason: "INVITE_EXHAUSTED" }
      return { ok: true, inviteId: row.id }
    },

    claimInvite(code) {
      const normalized = normalizeInviteCode(code)
      if (!normalized) return { ok: false, reason: "MISSING_INVITE" }
      if (normalized.length > 64) return { ok: false, reason: "INVALID_INVITE" }
      const codeHash = hashInviteCode(normalized)
      const currentTime = now()

      return db.transaction(
        (tx) => {
          const claimed = tx
            .update(inviteCodes)
            .set({
              usedCount: sql`${inviteCodes.usedCount} + 1`,
              updatedAt: currentTime,
            })
            .where(
              and(
                eq(inviteCodes.codeHash, codeHash),
                isNull(inviteCodes.disabledAt),
                gt(inviteCodes.expiresAt, currentTime),
                lt(inviteCodes.usedCount, inviteCodes.maxUses),
              ),
            )
            .returning({
              id: inviteCodes.id,
              maxUses: inviteCodes.maxUses,
              usedCount: inviteCodes.usedCount,
            })
            .get()

          if (claimed) {
            return { ok: true, inviteId: claimed.id, usedCount: claimed.usedCount, maxUses: claimed.maxUses }
          }

          const existing = tx
            .select({
              maxUses: inviteCodes.maxUses,
              usedCount: inviteCodes.usedCount,
              expiresAt: inviteCodes.expiresAt,
              disabledAt: inviteCodes.disabledAt,
            })
            .from(inviteCodes)
            .where(eq(inviteCodes.codeHash, codeHash))
            .get()

          if (!existing) return { ok: false, reason: "INVALID_INVITE" }
          if (existing.disabledAt !== null) return { ok: false, reason: "INVITE_DISABLED" }
          if (existing.expiresAt <= currentTime) return { ok: false, reason: "INVITE_EXPIRED" }
          return { ok: false, reason: "INVITE_EXHAUSTED" }
        },
        { behavior: "immediate" },
      )
    },

    recordRedemption(inviteId, userId) {
      const redeemedAt = now()
      db.insert(inviteRedemptions)
        .values({
          id: randomUUID(),
          inviteId,
          userId,
          redeemedAt,
        })
        .onConflictDoNothing()
        .run()
    },

    releaseInvite(inviteId) {
      if (!inviteId) return
      const currentTime = now()
      db.transaction(
        (tx) => {
          tx.update(inviteCodes)
            .set({
              usedCount: sql`CASE WHEN ${inviteCodes.usedCount} > 0 THEN ${inviteCodes.usedCount} - 1 ELSE 0 END`,
              updatedAt: currentTime,
            })
            .where(eq(inviteCodes.id, inviteId))
            .run()
        },
        { behavior: "immediate" },
      )
    },
  }
}
