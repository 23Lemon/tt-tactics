import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm"
import { randomBytes, randomUUID } from "node:crypto"
import { deriveSubkey, hmacSha256Hex } from "./crypto-utils.mjs"
import { inviteCodes, inviteRedemptions } from "./db/schema.mjs"

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

export function normalizeInviteCode(code) {
  if (typeof code !== "string") return ""
  return code.trim().replace(/\s+/g, "").toUpperCase()
}

function generateInviteCode() {
  const bytes = randomBytes(12)
  let raw = ""
  for (let i = 0; i < bytes.length; i += 1) {
    raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`
}

function computeInviteStatus(row, currentTime) {
  if (row.disabledAt !== null) return "disabled"
  if (row.expiresAt <= currentTime) return "expired"
  if (row.usedCount >= row.maxUses) return "exhausted"
  return "active"
}

export function createInviteStore(db, { secret, now = () => Date.now() }) {
  const inviteKey = deriveSubkey(secret, "invite-code-hmac")

  function hashInviteCode(code) {
    return hmacSha256Hex(inviteKey, normalizeInviteCode(code))
  }

  return {
    createInvite({ code, maxUses = 1, expiresAt, expiresInMs, label = "" } = {}) {
      if (!Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 10_000) {
        throw new Error("Invite maxUses must be an integer between 1 and 10000.")
      }
      const createdAt = now()
      const resolvedExpiresAt =
        expiresAt !== undefined
          ? Number(expiresAt)
          : createdAt + (expiresInMs !== undefined ? Number(expiresInMs) : 7 * 24 * 60 * 60 * 1000)
      if (!Number.isFinite(resolvedExpiresAt) || resolvedExpiresAt <= createdAt) {
        throw new Error("Invite expiresAt must be in the future.")
      }

      const rawCode = code !== undefined ? normalizeInviteCode(code) : generateInviteCode()
      if (rawCode.length < 6 || rawCode.length > 64) {
        throw new Error("Invite code length must be between 6 and 64 characters.")
      }

      const id = randomUUID()
      const codeHash = hashInviteCode(rawCode)
      const normalizedLabel = String(label ?? "").trim().slice(0, 64)

      db.insert(inviteCodes)
        .values({
          id,
          codeHash,
          label: normalizedLabel,
          maxUses,
          usedCount: 0,
          expiresAt: Math.trunc(resolvedExpiresAt),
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
        expiresAt: Math.trunc(resolvedExpiresAt),
        disabledAt: null,
        createdAt,
      }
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
