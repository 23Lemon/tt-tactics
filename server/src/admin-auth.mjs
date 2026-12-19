import { and, eq, gt, isNull, lte } from "drizzle-orm"
import { randomBytes, randomUUID } from "node:crypto"
import * as OTPAuth from "otpauth"
import {
  decryptSecret,
  deriveSubkey,
  encryptSecret,
  generateOpaqueToken,
  hmacSha256Hex,
} from "./crypto-utils.mjs"
import { adminMfa, adminRecoveryCodes, adminSessions } from "./db/schema.mjs"
import { RevocationLedgerError, syncMainDbLedgerStateTx } from "./revocation-ledger.mjs"

const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
const RECOVERY_CODE_COUNT = 10
const TOTP_PERIOD_SECONDS = 30
const TOTP_WINDOW = 1
const MAX_FAILED_ATTEMPTS = 5
const LOCKOUT_MS = 15 * 60 * 1000

export const ADMIN_SESSION_COOKIE_NAME = "tt_admin_session"

function normalizeRecoveryCode(code) {
  if (typeof code !== "string") return ""
  return code.trim().replace(/[\s-]+/g, "").toUpperCase()
}

function generateRecoveryCode() {
  const bytes = randomBytes(12)
  let raw = ""
  for (let i = 0; i < bytes.length; i += 1) {
    raw += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length]
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`
}

function buildTotp(secretBase32, label = "admin") {
  return new OTPAuth.TOTP({
    issuer: "TT-Tactics",
    label,
    algorithm: "SHA1",
    digits: 6,
    period: TOTP_PERIOD_SECONDS,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  })
}

export function createAdminAuth(
  db,
  {
    secret,
    adminUserIds = new Set(),
    adminSessionTtlSeconds = 900,
    now = () => Date.now(),
    mailer = null,
    recordSecurityEvent = null,
    ledger = null,
  },
) {
  const configuredAdminIds = new Set(
    Array.from(adminUserIds, (id) => String(id).trim()).filter(Boolean),
  )
  const totpEncKey = deriveSubkey(secret, "admin-totp-aes256gcm")
  const recoveryKey = deriveSubkey(secret, "admin-recovery-code-hmac")
  const adminSessionKey = deriveSubkey(secret, "admin-session-token-hmac")
  const adminSessionTtlMs = adminSessionTtlSeconds * 1000

  function hashRecoveryCode(code) {
    return hmacSha256Hex(recoveryKey, normalizeRecoveryCode(code))
  }

  function hashAdminSessionToken(token) {
    return hmacSha256Hex(adminSessionKey, token)
  }

  function issueShortAdminSession(userId, authSessionId) {
    const currentTime = now()
    const rawToken = generateOpaqueToken(32)
    const tokenHash = hashAdminSessionToken(rawToken)
    const expiresAt = currentTime + adminSessionTtlMs

    db.transaction(
      (tx) => {
        tx.delete(adminSessions).where(lte(adminSessions.expiresAt, currentTime)).run()
        tx.insert(adminSessions)
          .values({
            id: randomUUID(),
            userId,
            authSessionId,
            tokenHash,
            expiresAt,
            createdAt: currentTime,
          })
          .run()
      },
      { behavior: "immediate" },
    )

    return { token: rawToken, expiresAt }
  }

  return {
    adminSessionTtlSeconds,

    isConfiguredAdmin(userId) {
      return typeof userId === "string" && configuredAdminIds.has(userId)
    },

    getMfaStatus(userId) {
      if (!this.isConfiguredAdmin(userId)) {
        return { isAdmin: false, enabled: false }
      }
      const row = db
        .select({ enabledAt: adminMfa.enabledAt })
        .from(adminMfa)
        .where(eq(adminMfa.userId, userId))
        .get()
      return {
        isAdmin: true,
        enabled: Boolean(row && row.enabledAt !== null),
      }
    },

    setupTotp({ userId, email }) {
      if (!this.isConfiguredAdmin(userId)) {
        return { ok: false, status: 403, code: "ADMIN_FORBIDDEN", error: "当前账号无管理员权限。" }
      }

      const currentTime = now()
      const existing = db
        .select({ enabledAt: adminMfa.enabledAt })
        .from(adminMfa)
        .where(eq(adminMfa.userId, userId))
        .get()
      if (existing && existing.enabledAt !== null) {
        return { ok: false, status: 409, code: "ADMIN_MFA_ALREADY_ENABLED", error: "管理员 TOTP 已启用。" }
      }

      const totpSecret = new OTPAuth.Secret({ size: 20 })
      const totp = buildTotp(totpSecret.base32, email || userId)
      const secretEnc = encryptSecret(totpEncKey, totpSecret.base32)

      const recoveryCodes = []
      const seenCodes = new Set()
      while (recoveryCodes.length < RECOVERY_CODE_COUNT) {
        const candidate = generateRecoveryCode()
        if (!seenCodes.has(candidate)) {
          seenCodes.add(candidate)
          recoveryCodes.push(candidate)
        }
      }

      db.transaction(
        (tx) => {
          tx.insert(adminMfa)
            .values({
              userId,
              secretEnc,
              enabledAt: null,
              lastTotpStep: null,
              failedAttempts: 0,
              lockedUntil: null,
              createdAt: currentTime,
              updatedAt: currentTime,
            })
            .onConflictDoUpdate({
              target: adminMfa.userId,
              set: {
                secretEnc,
                enabledAt: null,
                lastTotpStep: null,
                failedAttempts: 0,
                lockedUntil: null,
                updatedAt: currentTime,
              },
            })
            .run()

          tx.delete(adminRecoveryCodes).where(eq(adminRecoveryCodes.userId, userId)).run()
          for (const code of recoveryCodes) {
            tx.insert(adminRecoveryCodes)
              .values({
                id: randomUUID(),
                userId,
                codeHash: hashRecoveryCode(code),
                usedAt: null,
                createdAt: currentTime,
              })
              .run()
          }
        },
        { behavior: "immediate" },
      )

      return {
        ok: true,
        otpauthUri: totp.toString(),
        recoveryCodes,
      }
    },

    confirmTotp({ userId, email, authSessionId, totpCode }) {
      if (!this.isConfiguredAdmin(userId)) {
        return { ok: false, status: 403, code: "ADMIN_FORBIDDEN", error: "当前账号无管理员权限。" }
      }
      const normalizedCode = typeof totpCode === "string" ? totpCode.trim() : ""
      if (!/^\d{6}$/.test(normalizedCode)) {
        return { ok: false, status: 400, code: "INVALID_TOTP", error: "请输入 6 位动态验证码。" }
      }

      const currentTime = now()
      const row = db.select().from(adminMfa).where(eq(adminMfa.userId, userId)).get()
      if (!row) {
        return { ok: false, status: 400, code: "ADMIN_MFA_NOT_INITIALIZED", error: "请先初始化管理员 TOTP。" }
      }
      if (row.enabledAt !== null) {
        return { ok: false, status: 409, code: "ADMIN_MFA_ALREADY_ENABLED", error: "管理员 TOTP 已启用。" }
      }

      const secretBase32 = decryptSecret(totpEncKey, row.secretEnc)
      const totp = buildTotp(secretBase32, email || userId)
      const delta = totp.validate({ token: normalizedCode, window: TOTP_WINDOW, timestamp: currentTime })
      if (delta === null) {
        return { ok: false, status: 401, code: "INVALID_TOTP", error: "动态验证码无效或已过期。" }
      }

      const matchedStep = Math.floor(currentTime / (TOTP_PERIOD_SECONDS * 1000)) + delta
      db.update(adminMfa)
        .set({
          enabledAt: currentTime,
          lastTotpStep: matchedStep,
          failedAttempts: 0,
          lockedUntil: null,
          updatedAt: currentTime,
        })
        .where(eq(adminMfa.userId, userId))
        .run()

      recordSecurityEvent?.(userId, "admin_mfa_enabled")
      const adminSession = issueShortAdminSession(userId, authSessionId)
      return { ok: true, enabled: true, adminSession }
    },

    async verifyAdminElevation({ userId, email, authSessionId, totpCode, recoveryCode }) {
      if (!this.isConfiguredAdmin(userId)) {
        return { ok: false, status: 403, code: "ADMIN_FORBIDDEN", error: "当前账号无管理员权限。" }
      }

      const currentTime = now()
      const row = db.select().from(adminMfa).where(eq(adminMfa.userId, userId)).get()
      if (!row || row.enabledAt === null) {
        return { ok: false, status: 403, code: "ADMIN_MFA_NOT_ENABLED", error: "管理员必须先启用 TOTP 二次验证。" }
      }
      if (row.lockedUntil !== null && row.lockedUntil > currentTime) {
        return { ok: false, status: 429, code: "ADMIN_MFA_LOCKED", error: "二次验证失败次数过多，请稍后再试。" }
      }

      const hasTotp = typeof totpCode === "string" && totpCode.trim().length > 0
      const hasRecovery = typeof recoveryCode === "string" && recoveryCode.trim().length > 0
      if (hasTotp === hasRecovery) {
        return { ok: false, status: 400, code: "INVALID_MFA_INPUT", error: "请提供动态验证码或一次性恢复码。" }
      }

      const recordFailure = async () => {
        const nextAttempts = (row.failedAttempts ?? 0) + 1
        const nextLockUntil = nextAttempts >= MAX_FAILED_ATTEMPTS ? currentTime + LOCKOUT_MS : null
        db.update(adminMfa)
          .set({
            failedAttempts: nextAttempts,
            lockedUntil: nextLockUntil,
            updatedAt: currentTime,
          })
          .where(eq(adminMfa.userId, userId))
          .run()
        recordSecurityEvent?.(userId, "admin_mfa_failed")
        if (nextLockUntil && mailer && email && String(email).includes("@")) {
          await mailer.send({
            type: "security-alert",
            to: email,
            subject: "安全提醒：管理员二次验证多次失败",
            text: "系统检测到管理员二次验证连续失败并已临时锁定，如非本人操作请立即修改密码并撤销全部会话。",
            meta: { event: "admin_mfa_locked" },
          })
        }
      }

      if (hasTotp) {
        const normalizedCode = totpCode.trim()
        if (!/^\d{6}$/.test(normalizedCode)) {
          await recordFailure()
          return { ok: false, status: 401, code: "INVALID_TOTP", error: "动态验证码无效或已过期。" }
        }
        const secretBase32 = decryptSecret(totpEncKey, row.secretEnc)
        const totp = buildTotp(secretBase32, email || userId)
        const delta = totp.validate({ token: normalizedCode, window: TOTP_WINDOW, timestamp: currentTime })
        if (delta === null) {
          await recordFailure()
          return { ok: false, status: 401, code: "INVALID_TOTP", error: "动态验证码无效或已过期。" }
        }

        const matchedStep = Math.floor(currentTime / (TOTP_PERIOD_SECONDS * 1000)) + delta
        const accepted = db.transaction(
          (tx) => {
            const latest = tx
              .select({ lastTotpStep: adminMfa.lastTotpStep })
              .from(adminMfa)
              .where(eq(adminMfa.userId, userId))
              .get()
            if (!latest || (latest.lastTotpStep !== null && matchedStep <= latest.lastTotpStep)) {
              return false
            }
            tx.update(adminMfa)
              .set({
                lastTotpStep: matchedStep,
                failedAttempts: 0,
                lockedUntil: null,
                updatedAt: currentTime,
              })
              .where(eq(adminMfa.userId, userId))
              .run()
            return true
          },
          { behavior: "immediate" },
        )

        if (!accepted) {
          await recordFailure()
          return { ok: false, status: 401, code: "TOTP_REPLAYED", error: "动态验证码已被使用，请等待下一组验证码。" }
        }

        recordSecurityEvent?.(userId, "admin_mfa_verified")
        const adminSession = issueShortAdminSession(userId, authSessionId)
        return { ok: true, usedRecoveryCode: false, adminSession }
      }

      const normalizedRecovery = normalizeRecoveryCode(recoveryCode)
      if (normalizedRecovery.length < 8) {
        await recordFailure()
        return { ok: false, status: 401, code: "INVALID_RECOVERY_CODE", error: "恢复码无效或已使用。" }
      }

      const codeHash = hashRecoveryCode(normalizedRecovery)
      if (ledger?.isAdminRecoveryCodeConsumed(userId, codeHash)) {
        await recordFailure()
        return { ok: false, status: 401, code: "INVALID_RECOVERY_CODE", error: "恢复码无效或已使用。" }
      }

      const matchingCode = db
        .select({ id: adminRecoveryCodes.id })
        .from(adminRecoveryCodes)
        .where(
          and(
            eq(adminRecoveryCodes.userId, userId),
            eq(adminRecoveryCodes.codeHash, codeHash),
            isNull(adminRecoveryCodes.usedAt),
          ),
        )
        .get()

      if (!matchingCode) {
        await recordFailure()
        return { ok: false, status: 401, code: "INVALID_RECOVERY_CODE", error: "恢复码无效或已使用。" }
      }

      // Persist recovery-code consumption to independent revocation ledger FIRST (fail-closed).
      let ledgerHead = null
      if (ledger) {
        try {
          ledgerHead = ledger.recordAdminRecoveryCodeConsumed({
            userId,
            codeHash,
            effectiveAt: currentTime,
          })
        } catch (error) {
          if (error instanceof RevocationLedgerError) {
            return {
              ok: false,
              status: 503,
              code: "REVOCATION_LEDGER_UNAVAILABLE",
              error: "独立撤销记录不可用，已拒绝恢复码校验。",
            }
          }
          throw error
        }
      }

      const consumed = db.transaction(
        (tx) => {
          const updated = tx
            .update(adminRecoveryCodes)
            .set({ usedAt: currentTime })
            .where(
              and(
                eq(adminRecoveryCodes.userId, userId),
                eq(adminRecoveryCodes.codeHash, codeHash),
                isNull(adminRecoveryCodes.usedAt),
              ),
            )
            .returning({ id: adminRecoveryCodes.id })
            .get()
          if (!updated) return false
          tx.update(adminMfa)
            .set({
              failedAttempts: 0,
              lockedUntil: null,
              updatedAt: currentTime,
            })
            .where(eq(adminMfa.userId, userId))
            .run()
          if (ledgerHead) {
            syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
          }
          return true
        },
        { behavior: "immediate" },
      )

      if (!consumed) {
        await recordFailure()
        return { ok: false, status: 401, code: "INVALID_RECOVERY_CODE", error: "恢复码无效或已使用。" }
      }

      recordSecurityEvent?.(userId, "admin_recovery_code_used")
      if (mailer && email && String(email).includes("@")) {
        await mailer.send({
          type: "security-alert",
          to: email,
          subject: "安全提醒：管理员一次性恢复码已使用",
          text: "您的管理员账号刚刚使用了一次性恢复码完成二次验证。如非本人操作请立即重置密码。",
          meta: { event: "admin_recovery_code_used" },
        })
      }

      const adminSession = issueShortAdminSession(userId, authSessionId)
      return { ok: true, usedRecoveryCode: true, adminSession }
    },

    verifyAdminSession({ userId, authSessionId, adminToken }) {
      if (!this.isConfiguredAdmin(userId)) {
        return { ok: false, status: 403, code: "ADMIN_FORBIDDEN", error: "当前账号无管理员权限。" }
      }
      const mfa = db
        .select({ enabledAt: adminMfa.enabledAt })
        .from(adminMfa)
        .where(eq(adminMfa.userId, userId))
        .get()
      if (!mfa || mfa.enabledAt === null) {
        return { ok: false, status: 403, code: "ADMIN_MFA_REQUIRED", error: "管理员须先完成 TOTP 校验。" }
      }
      if (typeof adminToken !== "string" || !adminToken.trim()) {
        return { ok: false, status: 403, code: "ADMIN_MFA_REQUIRED", error: "管理员会话未通过 TOTP 校验或已过期。" }
      }

      const currentTime = now()
      const tokenHash = hashAdminSessionToken(adminToken.trim())
      const row = db
        .select({
          id: adminSessions.id,
          userId: adminSessions.userId,
          authSessionId: adminSessions.authSessionId,
          expiresAt: adminSessions.expiresAt,
          createdAt: adminSessions.createdAt,
        })
        .from(adminSessions)
        .where(
          and(
            eq(adminSessions.tokenHash, tokenHash),
            eq(adminSessions.userId, userId),
            eq(adminSessions.authSessionId, authSessionId),
            gt(adminSessions.expiresAt, currentTime),
          ),
        )
        .get()

      if (!row) {
        return { ok: false, status: 403, code: "ADMIN_MFA_REQUIRED", error: "管理员会话无效或已过期，请重新完成 TOTP 校验。" }
      }
      if (ledger?.isAdminSessionRevoked(userId, tokenHash, row.createdAt)) {
        return { ok: false, status: 403, code: "ADMIN_MFA_REQUIRED", error: "管理员会话已撤销，请重新完成 TOTP 校验。" }
      }
      return { ok: true, session: row }
    },

    revokeAdminSessionByToken(adminToken, { userId = null, recordInLedger = true } = {}) {
      if (typeof adminToken !== "string" || !adminToken.trim()) return
      const tokenHash = hashAdminSessionToken(adminToken.trim())
      const existing = db
        .select({ id: adminSessions.id, userId: adminSessions.userId, tokenHash: adminSessions.tokenHash })
        .from(adminSessions)
        .where(eq(adminSessions.tokenHash, tokenHash))
        .get()
      const effectiveUserId = userId ?? existing?.userId ?? null
      let ledgerHead = null
      if (ledger && recordInLedger && effectiveUserId) {
        ledgerHead = ledger.recordAdminSessionRevoked({
          userId: effectiveUserId,
          adminTokenHash: tokenHash,
          effectiveAt: now(),
        })
      }
      db.transaction(
        (tx) => {
          tx.delete(adminSessions).where(eq(adminSessions.tokenHash, tokenHash)).run()
          if (ledgerHead) syncMainDbLedgerStateTx(tx, ledgerHead, now())
        },
        { behavior: "immediate" },
      )
    },

    listAdminSessionTokenHashesForUser(userId) {
      return db
        .select({ tokenHash: adminSessions.tokenHash })
        .from(adminSessions)
        .where(eq(adminSessions.userId, userId))
        .all()
        .map((row) => row.tokenHash)
    },

    listAdminSessionTokenHashesForAuthSession(authSessionId) {
      return db
        .select({ tokenHash: adminSessions.tokenHash })
        .from(adminSessions)
        .where(eq(adminSessions.authSessionId, authSessionId))
        .all()
        .map((row) => row.tokenHash)
    },

    revokeAdminSessionsForUser(userId, { recordInLedger = true } = {}) {
      const currentTime = now()
      let ledgerHead = null
      if (ledger && recordInLedger) {
        const hashes = this.listAdminSessionTokenHashesForUser(userId)
        ledgerHead = ledger.recordSessionsRevoked({
          userId,
          revokedAdminTokenHashes: hashes,
          revokeAdminWatermark: true,
          effectiveAt: currentTime,
        })
      }
      db.transaction(
        (tx) => {
          tx.delete(adminSessions).where(eq(adminSessions.userId, userId)).run()
          if (ledgerHead) syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
        },
        { behavior: "immediate" },
      )
    },

    revokeAdminSessionsForAuthSession(authSessionId, { userId = null, recordInLedger = true } = {}) {
      const rows = db
        .select({ userId: adminSessions.userId, tokenHash: adminSessions.tokenHash })
        .from(adminSessions)
        .where(eq(adminSessions.authSessionId, authSessionId))
        .all()
      const currentTime = now()
      let ledgerHead = null
      if (ledger && recordInLedger && rows.length > 0) {
        const ownerId = userId ?? rows[0].userId
        ledgerHead = ledger.recordSessionsRevoked({
          userId: ownerId,
          revokedAdminTokenHashes: rows.map((row) => row.tokenHash),
          effectiveAt: currentTime,
        })
      }
      db.transaction(
        (tx) => {
          tx.delete(adminSessions).where(eq(adminSessions.authSessionId, authSessionId)).run()
          if (ledgerHead) syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
        },
        { behavior: "immediate" },
      )
    },
  }
}
