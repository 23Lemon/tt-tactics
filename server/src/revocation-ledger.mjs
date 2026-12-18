import Database from "better-sqlite3"
import { eq } from "drizzle-orm"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { DEFAULT_BUSY_TIMEOUT_MS, tightenProcessUmask } from "./config.mjs"
import { deriveSubkey, hmacSha256Hex, timingSafeStringEqual } from "./crypto-utils.mjs"
import {
  account,
  accountControls,
  accountDeletions,
  adminMfa,
  adminRecoveryCodes,
  adminSessions,
  consumedTokens,
  inviteRedemptions,
  ledgerSyncState,
  playerPreferences,
  routineImports,
  routines,
  securityEvents,
  session as sessionTable,
  user as userTable,
  verification as verificationTable,
} from "./db/schema.mjs"

export const LEDGER_SCHEMA_VERSION = 1
export const LEDGER_GENESIS_MAC = "GENESIS"

export const REVOCATION_KIND = {
  ACCOUNT_DELETED: "account_deleted",
  ACCOUNT_DELETION_REQUESTED: "account_deletion_requested",
  ACCOUNT_DELETION_CANCELED: "account_deletion_canceled",
  ACCOUNT_DISABLED: "account_disabled",
  ACCOUNT_ENABLED: "account_enabled",
  PASSWORD_REVOKED: "password_revoked",
  SESSION_REVOKED: "session_revoked",
  USER_SESSIONS_REVOKED_BEFORE: "user_sessions_revoked_before",
  ADMIN_SESSION_REVOKED: "admin_session_revoked",
  ADMIN_SESSIONS_REVOKED_BEFORE: "admin_sessions_revoked_before",
  ADMIN_RECOVERY_CODE_CONSUMED: "admin_recovery_code_consumed",
  TOKEN_CONSUMED: "token_consumed",
  VERIFICATION_REVOKED: "verification_revoked",
  EMAIL_REVOKED: "email_revoked",
}

const VALID_KINDS = new Set(Object.values(REVOCATION_KIND))

export class RevocationLedgerError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = "RevocationLedgerError"
    this.code = code
  }
}

function computeMetaMac(macKey, { schemaVersion, ledgerId, headSeq, headMac, createdAt, updatedAt }) {
  return hmacSha256Hex(
    macKey,
    JSON.stringify(["meta", schemaVersion, ledgerId, headSeq, headMac, createdAt, updatedAt]),
  )
}

function computeEntryMac(
  macKey,
  { seq, entryId, kind, subjectHash, credentialHash, auxHash, effectiveAt, expiresAt, createdAt, prevMac },
) {
  return hmacSha256Hex(
    macKey,
    JSON.stringify([
      "entry",
      seq,
      entryId,
      kind,
      subjectHash,
      credentialHash,
      auxHash,
      effectiveAt,
      expiresAt ?? null,
      createdAt,
      prevMac,
    ]),
  )
}

function initLedgerSchema(sqlite, macKey, nowMs) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS ledger_meta (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      schema_version INTEGER NOT NULL,
      ledger_id TEXT NOT NULL,
      head_seq INTEGER NOT NULL,
      head_mac TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      meta_mac TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS revocation_entries (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      subject_hash TEXT NOT NULL,
      credential_hash TEXT NOT NULL,
      aux_hash TEXT NOT NULL DEFAULT '',
      effective_at INTEGER NOT NULL,
      expires_at INTEGER,
      created_at INTEGER NOT NULL,
      prev_mac TEXT NOT NULL,
      entry_mac TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS revocation_kind_subject_idx
      ON revocation_entries (kind, subject_hash);
    CREATE INDEX IF NOT EXISTS revocation_kind_credential_idx
      ON revocation_entries (kind, credential_hash);
  `)

  const existingMeta = sqlite.prepare("SELECT * FROM ledger_meta WHERE singleton = 1").get()
  if (!existingMeta) {
    const existingRows = sqlite.prepare("SELECT COUNT(*) AS cnt FROM revocation_entries").get()
    if (existingRows && Number(existingRows.cnt) > 0) {
      throw new RevocationLedgerError(
        "LEDGER_CORRUPTED",
        "独立撤销记录缺少元数据封印但存在记录，拒绝继续启动。",
      )
    }
    const ledgerId = randomUUID()
    const metaMac = computeMetaMac(macKey, {
      schemaVersion: LEDGER_SCHEMA_VERSION,
      ledgerId,
      headSeq: 0,
      headMac: LEDGER_GENESIS_MAC,
      createdAt: nowMs,
      updatedAt: nowMs,
    })
    sqlite
      .prepare(
        `INSERT INTO ledger_meta
          (singleton, schema_version, ledger_id, head_seq, head_mac, created_at, updated_at, meta_mac)
         VALUES (1, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(LEDGER_SCHEMA_VERSION, ledgerId, LEDGER_GENESIS_MAC, nowMs, nowMs, metaMac)
  }
}

export function deriveSiblingLedgerPath(dbPath) {
  if (typeof dbPath !== "string" || !dbPath.trim() || dbPath.trim() === ":memory:") {
    throw new RevocationLedgerError("INVALID_LEDGER_PATH", "独立撤销记录需要有效的文件路径。")
  }
  const resolved = path.resolve(dbPath.trim())
  const parsed = path.parse(resolved)
  return path.join(parsed.dir, `${parsed.name}.revocations.sqlite`)
}

export function openRevocationLedger({
  ledgerPath,
  dbPath = null,
  secret,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  requireExisting = false,
  now = () => Date.now(),
} = {}) {
  if (typeof ledgerPath !== "string" || !ledgerPath.trim() || ledgerPath.trim() === ":memory:") {
    throw new RevocationLedgerError("INVALID_LEDGER_PATH", "独立撤销记录路径必须为持久化文件路径。")
  }
  if (typeof secret !== "string" || secret.length < 32) {
    throw new RevocationLedgerError("INVALID_SECRET", "独立撤销记录需要有效的强认证密钥。")
  }

  const resolvedLedgerPath = path.resolve(ledgerPath.trim())
  if (dbPath && path.resolve(dbPath) === resolvedLedgerPath) {
    throw new RevocationLedgerError("LEDGER_SAME_AS_MAIN_DB", "独立撤销记录不能与主业务数据库共用同一文件。")
  }

  const fileExistedBeforeOpen = fs.existsSync(resolvedLedgerPath)
  if (requireExisting && !fileExistedBeforeOpen) {
    throw new RevocationLedgerError(
      "LEDGER_MISSING",
      "未找到独立持久撤销记录文件，恢复与开放访问已安全阻断。",
    )
  }

  tightenProcessUmask()
  fs.mkdirSync(path.dirname(resolvedLedgerPath), { recursive: true })

  const macKey = deriveSubkey(secret, "revocation-ledger-mac-v1")
  const subjectKey = deriveSubkey(secret, "revocation-ledger-subject-v1")
  const credentialKey = deriveSubkey(secret, "revocation-ledger-credential-v1")

  let sqlite
  try {
    sqlite = new Database(resolvedLedgerPath)
    sqlite.pragma("journal_mode = WAL")
    sqlite.pragma(`busy_timeout = ${busyTimeoutMs}`)
    sqlite.pragma("synchronous = FULL")
    sqlite.pragma("foreign_keys = ON")

    const integrity = String(sqlite.pragma("integrity_check", { simple: true })).toLowerCase()
    if (integrity !== "ok") {
      throw new RevocationLedgerError(
        "LEDGER_CORRUPTED",
        `独立撤销记录 SQLite 完整性校验失败（${integrity}）。`,
      )
    }

    if (fileExistedBeforeOpen) {
      const tables = new Set(
        sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((row) => row.name),
      )
      if (!tables.has("ledger_meta") || !tables.has("revocation_entries")) {
        // Distinguish a truly zero-byte/empty newly created file from an existing corrupted/wrong file.
        const stat = fs.statSync(resolvedLedgerPath)
        if (stat.size > 0 || requireExisting) {
          throw new RevocationLedgerError(
            "LEDGER_CORRUPTED",
            "独立撤销记录表结构缺失或已损坏，拒绝开放访问。",
          )
        }
      }
    }

    initLedgerSchema(sqlite, macKey, now())
  } catch (error) {
    if (sqlite?.open) {
      try {
        sqlite.close()
      } catch { /* ignore */ }
    }
    if (error instanceof RevocationLedgerError) throw error
    throw new RevocationLedgerError("LEDGER_CORRUPTED", "无法打开或校验独立撤销记录文件。", {
      cause: error,
    })
  }

  function hashSubject(userId) {
    const normalized = String(userId ?? "").trim()
    if (!normalized) return ""
    return hmacSha256Hex(subjectKey, normalized)
  }

  function hashCredential(rawValue) {
    const normalized = String(rawValue ?? "")
    if (!normalized) return ""
    return hmacSha256Hex(credentialKey, normalized)
  }

  function assertOpen() {
    if (!sqlite.open) {
      throw new RevocationLedgerError("LEDGER_CLOSED", "独立撤销记录连接已关闭。")
    }
  }

  function verifyIntegrity() {
    assertOpen()
    let integrity
    try {
      integrity = String(sqlite.pragma("integrity_check", { simple: true })).toLowerCase()
    } catch (error) {
      throw new RevocationLedgerError("LEDGER_CORRUPTED", "独立撤销记录完整性校验异常。", {
        cause: error,
      })
    }
    if (integrity !== "ok") {
      throw new RevocationLedgerError(
        "LEDGER_CORRUPTED",
        `独立撤销记录完整性校验失败（${integrity}）。`,
      )
    }

    const meta = sqlite.prepare("SELECT * FROM ledger_meta WHERE singleton = 1").get()
    if (!meta) {
      throw new RevocationLedgerError("LEDGER_CORRUPTED", "独立撤销记录缺少元数据。")
    }
    if (meta.schema_version !== LEDGER_SCHEMA_VERSION) {
      throw new RevocationLedgerError("LEDGER_CORRUPTED", "独立撤销记录版本号不受支持。")
    }
    const expectedMetaMac = computeMetaMac(macKey, {
      schemaVersion: meta.schema_version,
      ledgerId: meta.ledger_id,
      headSeq: meta.head_seq,
      headMac: meta.head_mac,
      createdAt: meta.created_at,
      updatedAt: meta.updated_at,
    })
    if (!timingSafeStringEqual(meta.meta_mac, expectedMetaMac)) {
      throw new RevocationLedgerError(
        "LEDGER_CORRUPTED",
        "独立撤销记录元数据 MAC 校验失败（可能已篡改、损坏或密钥不匹配）。",
      )
    }

    const rows = sqlite
      .prepare(
        `SELECT seq, entry_id, kind, subject_hash, credential_hash, aux_hash,
                effective_at, expires_at, created_at, prev_mac, entry_mac
         FROM revocation_entries
         ORDER BY seq ASC`,
      )
      .all()

    if (rows.length !== meta.head_seq) {
      throw new RevocationLedgerError(
        "LEDGER_CORRUPTED",
        "独立撤销记录条目数与封印序号不一致（可能已被截断或篡改）。",
      )
    }

    let runningMac = LEDGER_GENESIS_MAC
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]
      const expectedSeq = i + 1
      if (row.seq !== expectedSeq) {
        throw new RevocationLedgerError("LEDGER_CORRUPTED", "独立撤销记录序号不连续。")
      }
      if (!VALID_KINDS.has(row.kind)) {
        throw new RevocationLedgerError("LEDGER_CORRUPTED", "独立撤销记录包含未知事件类型。")
      }
      if (!timingSafeStringEqual(row.prev_mac, runningMac)) {
        throw new RevocationLedgerError("LEDGER_CORRUPTED", "独立撤销记录哈希链断裂。")
      }
      const expectedEntryMac = computeEntryMac(macKey, {
        seq: row.seq,
        entryId: row.entry_id,
        kind: row.kind,
        subjectHash: row.subject_hash,
        credentialHash: row.credential_hash,
        auxHash: row.aux_hash ?? "",
        effectiveAt: row.effective_at,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
        prevMac: row.prev_mac,
      })
      if (!timingSafeStringEqual(row.entry_mac, expectedEntryMac)) {
        throw new RevocationLedgerError("LEDGER_CORRUPTED", "独立撤销记录条目 MAC 校验失败。")
      }
      runningMac = row.entry_mac
    }

    if (!timingSafeStringEqual(runningMac, meta.head_mac)) {
      throw new RevocationLedgerError("LEDGER_CORRUPTED", "独立撤销记录末端摘要与封印不一致。")
    }

    return {
      ok: true,
      ledgerId: meta.ledger_id,
      headSeq: meta.head_seq,
      headMac: meta.head_mac,
      entryCount: rows.length,
    }
  }

  // Verify integrity immediately on open!
  verifyIntegrity()

  const insertEntryStmt = sqlite.prepare(
    `INSERT INTO revocation_entries
      (seq, entry_id, kind, subject_hash, credential_hash, aux_hash, effective_at, expires_at, created_at, prev_mac, entry_mac)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const updateMetaStmt = sqlite.prepare(
    `UPDATE ledger_meta
     SET head_seq = ?, head_mac = ?, updated_at = ?, meta_mac = ?
     WHERE singleton = 1`,
  )

  const appendBatchTx = sqlite.transaction((entries) => {
    const meta = sqlite.prepare("SELECT * FROM ledger_meta WHERE singleton = 1").get()
    if (!meta) {
      throw new RevocationLedgerError("LEDGER_CORRUPTED", "独立撤销记录元数据缺失。")
    }
    const expectedMetaMac = computeMetaMac(macKey, {
      schemaVersion: meta.schema_version,
      ledgerId: meta.ledger_id,
      headSeq: meta.head_seq,
      headMac: meta.head_mac,
      createdAt: meta.created_at,
      updatedAt: meta.updated_at,
    })
    if (!timingSafeStringEqual(meta.meta_mac, expectedMetaMac)) {
      throw new RevocationLedgerError("LEDGER_CORRUPTED", "独立撤销记录元数据封印失效。")
    }

    let seq = meta.head_seq
    let prevMac = meta.head_mac
    const createdAt = now()
    const appended = []

    for (const item of entries) {
      if (!item || !VALID_KINDS.has(item.kind)) {
        throw new RevocationLedgerError("INVALID_ENTRY", "无效的撤销记录类型。")
      }
      seq += 1
      const entryId = randomUUID()
      const subjectHash = item.subjectHash ?? ""
      const credentialHash = item.credentialHash ?? ""
      const auxHash = item.auxHash ?? ""
      const effectiveAt = Number.isFinite(item.effectiveAt) ? Math.trunc(item.effectiveAt) : createdAt
      const expiresAt = Number.isFinite(item.expiresAt) ? Math.trunc(item.expiresAt) : null
      const entryMac = computeEntryMac(macKey, {
        seq,
        entryId,
        kind: item.kind,
        subjectHash,
        credentialHash,
        auxHash,
        effectiveAt,
        expiresAt,
        createdAt,
        prevMac,
      })

      insertEntryStmt.run(
        seq,
        entryId,
        item.kind,
        subjectHash,
        credentialHash,
        auxHash,
        effectiveAt,
        expiresAt,
        createdAt,
        prevMac,
        entryMac,
      )

      appended.push({
        seq,
        entryId,
        kind: item.kind,
        subjectHash,
        credentialHash,
        auxHash,
        effectiveAt,
        expiresAt,
        createdAt,
        prevMac,
        entryMac,
      })
      prevMac = entryMac
    }

    const nextMetaMac = computeMetaMac(macKey, {
      schemaVersion: meta.schema_version,
      ledgerId: meta.ledger_id,
      headSeq: seq,
      headMac: prevMac,
      createdAt: meta.created_at,
      updatedAt: createdAt,
    })
    updateMetaStmt.run(seq, prevMac, createdAt, nextMetaMac)
    return {
      ledgerId: meta.ledger_id,
      headSeq: seq,
      headMac: prevMac,
      entries: appended,
    }
  })

  function appendEntries(entries) {
    assertOpen()
    if (!Array.isArray(entries) || entries.length === 0) {
      return { ...getHead(), entries: [] }
    }
    try {
      return appendBatchTx.immediate(entries)
    } catch (error) {
      if (error instanceof RevocationLedgerError) throw error
      throw new RevocationLedgerError(
        "LEDGER_WRITE_FAILED",
        "无法写入独立持久撤销记录，已安全中止操作。",
        { cause: error },
      )
    }
  }

  function getHead() {
    assertOpen()
    const meta = sqlite.prepare("SELECT ledger_id, head_seq, head_mac FROM ledger_meta WHERE singleton = 1").get()
    return {
      ledgerId: meta.ledger_id,
      headSeq: meta.head_seq,
      headMac: meta.head_mac,
    }
  }

  function listAllEntries() {
    assertOpen()
    return sqlite
      .prepare(
        `SELECT seq, entry_id AS entryId, kind, subject_hash AS subjectHash,
                credential_hash AS credentialHash, aux_hash AS auxHash,
                effective_at AS effectiveAt, expires_at AS expiresAt,
                created_at AS createdAt, prev_mac AS prevMac, entry_mac AS entryMac
         FROM revocation_entries
         ORDER BY seq ASC`,
      )
      .all()
  }

  const checkKindSubjectStmt = sqlite.prepare(
    "SELECT 1 FROM revocation_entries WHERE kind = ? AND subject_hash = ? LIMIT 1",
  )
  const checkKindSubjectCredStmt = sqlite.prepare(
    "SELECT 1 FROM revocation_entries WHERE kind = ? AND subject_hash = ? AND credential_hash = ? LIMIT 1",
  )
  const checkKindCredStmt = sqlite.prepare(
    "SELECT 1 FROM revocation_entries WHERE kind = ? AND credential_hash = ? LIMIT 1",
  )
  const listWatermarkBySubjectStmt = sqlite.prepare(
    "SELECT effective_at AS effectiveAt, aux_hash AS auxHash FROM revocation_entries WHERE kind = ? AND subject_hash = ?",
  )
  const checkSessionBelongsToDeletedAccountStmt = sqlite.prepare(
    `SELECT 1 FROM revocation_entries s
     INNER JOIN revocation_entries a
       ON a.kind = ? AND a.subject_hash = s.subject_hash
     WHERE s.kind = ? AND s.credential_hash = ?
     LIMIT 1`,
  )
  const checkSessionBelongsToDeletedExpectedAccountStmt = sqlite.prepare(
    `SELECT 1 FROM revocation_entries s
     INNER JOIN revocation_entries a
       ON a.kind = ? AND a.subject_hash = s.subject_hash
     WHERE s.kind = ? AND s.credential_hash = ? AND s.subject_hash = ?
     LIMIT 1`,
  )
  const listDeletionLifecycleBySubjectStmt = sqlite.prepare(
    `SELECT seq, kind, effective_at AS effectiveAt, expires_at AS expiresAt
     FROM revocation_entries
     WHERE subject_hash = ? AND kind IN (?, ?, ?)
     ORDER BY seq ASC`,
  )
  const listAccountControlLifecycleBySubjectStmt = sqlite.prepare(
    `SELECT seq, kind, effective_at AS effectiveAt
     FROM revocation_entries
     WHERE subject_hash = ? AND kind IN (?, ?, ?)
     ORDER BY seq ASC`,
  )

  return {
    ledgerPath: resolvedLedgerPath,
    sqlite,
    hashSubject,
    hashCredential,
    verifyIntegrity,
    getHead,
    listAllEntries,
    appendEntries,

    recordAccountDeleted({ userId, email, passwordHash = null, effectiveAt = now() }) {
      const subjectHash = hashSubject(userId)
      const normalizedEmail = String(email ?? "").trim().toLowerCase()
      const entries = [
        {
          kind: REVOCATION_KIND.ACCOUNT_DELETED,
          subjectHash,
          credentialHash: normalizedEmail ? hashCredential(normalizedEmail) : "",
          effectiveAt,
        },
        {
          kind: REVOCATION_KIND.USER_SESSIONS_REVOKED_BEFORE,
          subjectHash,
          credentialHash: "",
          effectiveAt: Math.max(effectiveAt, Date.now()) + 1,
        },
        {
          kind: REVOCATION_KIND.ADMIN_SESSIONS_REVOKED_BEFORE,
          subjectHash,
          credentialHash: "",
          effectiveAt: effectiveAt + 1,
        },
      ]
      if (passwordHash) {
        entries.push({
          kind: REVOCATION_KIND.PASSWORD_REVOKED,
          subjectHash,
          credentialHash: hashCredential(passwordHash),
          effectiveAt,
        })
      }
      return appendEntries(entries)
    },

    recordPasswordRevoked({ userId, oldPasswordHash, revokedSessionTokens = [], revokedAdminTokenHashes = [], revokeOtherSessions = false, keepStoredSessionToken = "", effectiveAt = now(), wallCutoffMs = Date.now() }) {
      const subjectHash = hashSubject(userId)
      const entries = []
      if (oldPasswordHash) {
        entries.push({
          kind: REVOCATION_KIND.PASSWORD_REVOKED,
          subjectHash,
          credentialHash: hashCredential(oldPasswordHash),
          effectiveAt,
        })
      }
      for (const token of revokedSessionTokens) {
        if (token) {
          entries.push({
            kind: REVOCATION_KIND.SESSION_REVOKED,
            subjectHash,
            credentialHash: hashCredential(token),
            effectiveAt,
          })
        }
      }
      if (revokeOtherSessions) {
        entries.push({
          kind: REVOCATION_KIND.USER_SESSIONS_REVOKED_BEFORE,
          subjectHash,
          credentialHash: "",
          auxHash: keepStoredSessionToken ? hashCredential(keepStoredSessionToken) : "",
          effectiveAt: wallCutoffMs,
        })
      }
      for (const adminHash of revokedAdminTokenHashes) {
        if (adminHash) {
          entries.push({
            kind: REVOCATION_KIND.ADMIN_SESSION_REVOKED,
            subjectHash,
            credentialHash: hashCredential(adminHash),
            effectiveAt,
          })
        }
      }
      entries.push({
        kind: REVOCATION_KIND.ADMIN_SESSIONS_REVOKED_BEFORE,
        subjectHash,
        credentialHash: "",
        effectiveAt,
      })
      return appendEntries(entries)
    },

    recordSessionsRevoked({
      userId,
      revokedSessionTokens = [],
      revokedAdminTokenHashes = [],
      includeWatermark = false,
      keepStoredSessionToken = "",
      revokeAdminWatermark = false,
      effectiveAt = now(),
      wallCutoffMs = Date.now(),
    }) {
      const subjectHash = hashSubject(userId)
      const entries = []
      for (const token of revokedSessionTokens) {
        if (token) {
          entries.push({
            kind: REVOCATION_KIND.SESSION_REVOKED,
            subjectHash,
            credentialHash: hashCredential(token),
            effectiveAt,
          })
        }
      }
      if (includeWatermark) {
        entries.push({
          kind: REVOCATION_KIND.USER_SESSIONS_REVOKED_BEFORE,
          subjectHash,
          credentialHash: "",
          auxHash: keepStoredSessionToken ? hashCredential(keepStoredSessionToken) : "",
          effectiveAt: wallCutoffMs,
        })
      }
      for (const adminHash of revokedAdminTokenHashes) {
        if (adminHash) {
          entries.push({
            kind: REVOCATION_KIND.ADMIN_SESSION_REVOKED,
            subjectHash,
            credentialHash: hashCredential(adminHash),
            effectiveAt,
          })
        }
      }
      if (revokeAdminWatermark) {
        entries.push({
          kind: REVOCATION_KIND.ADMIN_SESSIONS_REVOKED_BEFORE,
          subjectHash,
          credentialHash: "",
          effectiveAt,
        })
      }
      return appendEntries(entries)
    },

    recordAdminSessionRevoked({ userId, adminTokenHash, effectiveAt = now() }) {
      if (!adminTokenHash) return getHead()
      return appendEntries([
        {
          kind: REVOCATION_KIND.ADMIN_SESSION_REVOKED,
          subjectHash: hashSubject(userId),
          credentialHash: hashCredential(adminTokenHash),
          effectiveAt,
        },
      ])
    },

    recordAdminRecoveryCodeConsumed({ userId, codeHash, effectiveAt = now() }) {
      if (!codeHash) return getHead()
      return appendEntries([
        {
          kind: REVOCATION_KIND.ADMIN_RECOVERY_CODE_CONSUMED,
          subjectHash: hashSubject(userId),
          credentialHash: hashCredential(codeHash),
          effectiveAt,
        },
      ])
    },

    recordTokenConsumed({ userId = "", rawToken, verificationIdentifier = "", expiresAt = null, effectiveAt = now() }) {
      const subjectHash = userId ? hashSubject(userId) : ""
      const entries = []
      if (rawToken) {
        entries.push({
          kind: REVOCATION_KIND.TOKEN_CONSUMED,
          subjectHash,
          credentialHash: hashCredential(rawToken),
          effectiveAt,
          expiresAt,
        })
      }
      if (verificationIdentifier) {
        entries.push({
          kind: REVOCATION_KIND.VERIFICATION_REVOKED,
          subjectHash,
          credentialHash: hashCredential(verificationIdentifier),
          effectiveAt,
          expiresAt,
        })
      }
      return appendEntries(entries)
    },

    recordEmailRevoked({
      userId,
      oldEmail,
      revokedSessionTokens = [],
      revokedAdminTokenHashes = [],
      keepStoredSessionToken = "",
      effectiveAt = now(),
      wallCutoffMs = Date.now(),
    }) {
      const subjectHash = hashSubject(userId)
      const normalizedOld = String(oldEmail ?? "").trim().toLowerCase()
      const entries = []
      if (normalizedOld) {
        entries.push({
          kind: REVOCATION_KIND.EMAIL_REVOKED,
          subjectHash,
          credentialHash: hashCredential(normalizedOld),
          effectiveAt,
        })
      }
      for (const token of revokedSessionTokens) {
        if (token) {
          entries.push({
            kind: REVOCATION_KIND.SESSION_REVOKED,
            subjectHash,
            credentialHash: hashCredential(token),
            effectiveAt,
          })
        }
      }
      entries.push({
        kind: REVOCATION_KIND.USER_SESSIONS_REVOKED_BEFORE,
        subjectHash,
        credentialHash: "",
        auxHash: keepStoredSessionToken ? hashCredential(keepStoredSessionToken) : "",
        effectiveAt: wallCutoffMs,
      })
      for (const adminHash of revokedAdminTokenHashes) {
        if (adminHash) {
          entries.push({
            kind: REVOCATION_KIND.ADMIN_SESSION_REVOKED,
            subjectHash,
            credentialHash: hashCredential(adminHash),
            effectiveAt,
          })
        }
      }
      entries.push({
        kind: REVOCATION_KIND.ADMIN_SESSIONS_REVOKED_BEFORE,
        subjectHash,
        credentialHash: "",
        effectiveAt,
      })
      return appendEntries(entries)
    },

    recordAccountDeletionRequested({
      userId,
      requestedAt = now(),
      scheduledPurgeAt,
      revokedSessionTokens = [],
      revokedAdminTokenHashes = [],
      keepStoredSessionToken = "",
      wallCutoffMs = Date.now(),
    }) {
      const subjectHash = hashSubject(userId)
      const entries = [
        {
          kind: REVOCATION_KIND.ACCOUNT_DELETION_REQUESTED,
          subjectHash,
          credentialHash: "",
          effectiveAt: requestedAt,
          expiresAt: scheduledPurgeAt,
        },
      ]
      for (const token of revokedSessionTokens) {
        if (token) {
          entries.push({
            kind: REVOCATION_KIND.SESSION_REVOKED,
            subjectHash,
            credentialHash: hashCredential(token),
            effectiveAt: requestedAt,
          })
        }
      }
      entries.push({
        kind: REVOCATION_KIND.USER_SESSIONS_REVOKED_BEFORE,
        subjectHash,
        credentialHash: "",
        auxHash: keepStoredSessionToken ? hashCredential(keepStoredSessionToken) : "",
        effectiveAt: wallCutoffMs,
      })
      for (const adminHash of revokedAdminTokenHashes) {
        if (adminHash) {
          entries.push({
            kind: REVOCATION_KIND.ADMIN_SESSION_REVOKED,
            subjectHash,
            credentialHash: hashCredential(adminHash),
            effectiveAt: requestedAt,
          })
        }
      }
      entries.push({
        kind: REVOCATION_KIND.ADMIN_SESSIONS_REVOKED_BEFORE,
        subjectHash,
        credentialHash: "",
        effectiveAt: requestedAt,
      })
      return appendEntries(entries)
    },

    recordAccountDeletionCanceled({ userId, effectiveAt = now() }) {
      return appendEntries([
        {
          kind: REVOCATION_KIND.ACCOUNT_DELETION_CANCELED,
          subjectHash: hashSubject(userId),
          credentialHash: "",
          effectiveAt,
        },
      ])
    },

    recordAccountDisabled({
      userId,
      revokedSessionTokens = [],
      revokedAdminTokenHashes = [],
      effectiveAt = now(),
      wallCutoffMs = Date.now(),
    }) {
      const subjectHash = hashSubject(userId)
      const entries = [
        {
          kind: REVOCATION_KIND.ACCOUNT_DISABLED,
          subjectHash,
          credentialHash: "",
          effectiveAt,
        },
      ]
      for (const token of revokedSessionTokens) {
        if (token) {
          entries.push({
            kind: REVOCATION_KIND.SESSION_REVOKED,
            subjectHash,
            credentialHash: hashCredential(token),
            effectiveAt,
          })
        }
      }
      entries.push({
        kind: REVOCATION_KIND.USER_SESSIONS_REVOKED_BEFORE,
        subjectHash,
        credentialHash: "",
        auxHash: "",
        effectiveAt: wallCutoffMs,
      })
      for (const adminHash of revokedAdminTokenHashes) {
        if (adminHash) {
          entries.push({
            kind: REVOCATION_KIND.ADMIN_SESSION_REVOKED,
            subjectHash,
            credentialHash: hashCredential(adminHash),
            effectiveAt,
          })
        }
      }
      entries.push({
        kind: REVOCATION_KIND.ADMIN_SESSIONS_REVOKED_BEFORE,
        subjectHash,
        credentialHash: "",
        effectiveAt,
      })
      return appendEntries(entries)
    },

    recordAccountEnabled({ userId, effectiveAt = now() }) {
      return appendEntries([
        {
          kind: REVOCATION_KIND.ACCOUNT_ENABLED,
          subjectHash: hashSubject(userId),
          credentialHash: "",
          effectiveAt,
        },
      ])
    },

    getLatestAccountControlState(userId) {
      assertOpen()
      if (!userId) return { state: "none" }
      const rows = listAccountControlLifecycleBySubjectStmt.all(
        hashSubject(userId),
        REVOCATION_KIND.ACCOUNT_DELETED,
        REVOCATION_KIND.ACCOUNT_DISABLED,
        REVOCATION_KIND.ACCOUNT_ENABLED,
      )
      if (!rows.length) return { state: "none" }

      // Permanent account deletion ALWAYS wins over any disable/enable history.
      for (const row of rows) {
        if (row.kind === REVOCATION_KIND.ACCOUNT_DELETED) {
          return { state: "deleted", deletedAt: row.effectiveAt }
        }
      }

      const latest = rows[rows.length - 1]
      if (latest.kind === REVOCATION_KIND.ACCOUNT_DISABLED) {
        return { state: "disabled", disabledAt: latest.effectiveAt }
      }
      if (latest.kind === REVOCATION_KIND.ACCOUNT_ENABLED) {
        return { state: "enabled", enabledAt: latest.effectiveAt }
      }
      return { state: "none" }
    },

    isAccountDisabled(userId) {
      assertOpen()
      if (!userId) return false
      return this.getLatestAccountControlState(userId).state === "disabled"
    },

    getLatestDeletionLifecycle(userId) {
      assertOpen()
      if (!userId) return { state: "none" }
      const rows = listDeletionLifecycleBySubjectStmt.all(
        hashSubject(userId),
        REVOCATION_KIND.ACCOUNT_DELETED,
        REVOCATION_KIND.ACCOUNT_DELETION_REQUESTED,
        REVOCATION_KIND.ACCOUNT_DELETION_CANCELED,
      )
      if (!rows.length) return { state: "none" }

      // Permanent deletion ALWAYS wins over any request/cancel history.
      for (const row of rows) {
        if (row.kind === REVOCATION_KIND.ACCOUNT_DELETED) {
          return { state: "deleted", deletedAt: row.effectiveAt }
        }
      }

      const latest = rows[rows.length - 1]
      if (latest.kind === REVOCATION_KIND.ACCOUNT_DELETION_REQUESTED) {
        return {
          state: "pending",
          requestedAt: latest.effectiveAt,
          scheduledPurgeAt: latest.expiresAt,
        }
      }
      if (latest.kind === REVOCATION_KIND.ACCOUNT_DELETION_CANCELED) {
        return { state: "canceled", canceledAt: latest.effectiveAt }
      }
      return { state: "none" }
    },

    isAccountDeleted(userId) {
      assertOpen()
      if (!userId) return false
      return Boolean(checkKindSubjectStmt.get(REVOCATION_KIND.ACCOUNT_DELETED, hashSubject(userId)))
    },

    isSessionFromDeletedAccount(storedSessionToken) {
      assertOpen()
      if (!storedSessionToken) return false
      return Boolean(
        checkSessionBelongsToDeletedAccountStmt.get(
          REVOCATION_KIND.ACCOUNT_DELETED,
          REVOCATION_KIND.SESSION_REVOKED,
          hashCredential(storedSessionToken),
        ),
      )
    },

    isSessionFromDeletedExpectedAccount(storedSessionToken, expectedUserId) {
      assertOpen()
      if (!storedSessionToken || !expectedUserId) return false
      return Boolean(
        checkSessionBelongsToDeletedExpectedAccountStmt.get(
          REVOCATION_KIND.ACCOUNT_DELETED,
          REVOCATION_KIND.SESSION_REVOKED,
          hashCredential(storedSessionToken),
          hashSubject(expectedUserId),
        ),
      )
    },

    isPasswordHashRevoked(userId, passwordHash) {
      assertOpen()
      if (!userId || !passwordHash) return false
      return Boolean(
        checkKindSubjectCredStmt.get(
          REVOCATION_KIND.PASSWORD_REVOKED,
          hashSubject(userId),
          hashCredential(passwordHash),
        ),
      )
    },

    isSessionRevoked(userId, storedSessionToken, sessionCreatedAtMs = null) {
      assertOpen()
      if (!userId) return false
      const subjectHash = hashSubject(userId)
      if (checkKindSubjectStmt.get(REVOCATION_KIND.ACCOUNT_DELETED, subjectHash)) {
        return true
      }
      const tokenCredHash = storedSessionToken ? hashCredential(storedSessionToken) : ""
      if (
        tokenCredHash &&
        checkKindSubjectCredStmt.get(REVOCATION_KIND.SESSION_REVOKED, subjectHash, tokenCredHash)
      ) {
        return true
      }
      if (Number.isFinite(sessionCreatedAtMs)) {
        const watermarks = listWatermarkBySubjectStmt.all(
          REVOCATION_KIND.USER_SESSIONS_REVOKED_BEFORE,
          subjectHash,
        )
        for (const wm of watermarks) {
          if (wm.auxHash && tokenCredHash && wm.auxHash === tokenCredHash) continue
          if (sessionCreatedAtMs < wm.effectiveAt) return true
        }
      }
      return false
    },

    isAdminSessionRevoked(userId, adminTokenHash, createdAtMs = null) {
      assertOpen()
      if (!userId) return false
      const subjectHash = hashSubject(userId)
      if (checkKindSubjectStmt.get(REVOCATION_KIND.ACCOUNT_DELETED, subjectHash)) {
        return true
      }
      if (
        adminTokenHash &&
        checkKindSubjectCredStmt.get(
          REVOCATION_KIND.ADMIN_SESSION_REVOKED,
          subjectHash,
          hashCredential(adminTokenHash),
        )
      ) {
        return true
      }
      if (Number.isFinite(createdAtMs)) {
        const watermarks = listWatermarkBySubjectStmt.all(
          REVOCATION_KIND.ADMIN_SESSIONS_REVOKED_BEFORE,
          subjectHash,
        )
        for (const wm of watermarks) {
          if (createdAtMs < wm.effectiveAt) return true
        }
      }
      return false
    },

    isAdminRecoveryCodeConsumed(userId, codeHash) {
      assertOpen()
      if (!userId || !codeHash) return false
      return Boolean(
        checkKindSubjectCredStmt.get(
          REVOCATION_KIND.ADMIN_RECOVERY_CODE_CONSUMED,
          hashSubject(userId),
          hashCredential(codeHash),
        ),
      )
    },

    isTokenConsumed(rawToken) {
      assertOpen()
      if (!rawToken) return false
      return Boolean(
        checkKindCredStmt.get(REVOCATION_KIND.TOKEN_CONSUMED, hashCredential(rawToken)),
      )
    },

    isEmailRevoked(userId, email) {
      assertOpen()
      const normalized = String(email ?? "").trim().toLowerCase()
      if (!userId || !normalized) return false
      return Boolean(
        checkKindSubjectCredStmt.get(
          REVOCATION_KIND.EMAIL_REVOKED,
          hashSubject(userId),
          hashCredential(normalized),
        ),
      )
    },

    close() {
      if (sqlite.open) {
        sqlite.close()
      }
    },
  }
}

export function purgeUserFromMainDbTx(tx, userId) {
  tx.delete(routines).where(eq(routines.owner, userId)).run()
  tx.delete(playerPreferences).where(eq(playerPreferences.owner, userId)).run()
  tx.delete(routineImports).where(eq(routineImports.owner, userId)).run()
  tx.delete(adminSessions).where(eq(adminSessions.userId, userId)).run()
  tx.delete(adminRecoveryCodes).where(eq(adminRecoveryCodes.userId, userId)).run()
  tx.delete(adminMfa).where(eq(adminMfa.userId, userId)).run()
  tx.delete(securityEvents).where(eq(securityEvents.userId, userId)).run()
  tx.delete(inviteRedemptions).where(eq(inviteRedemptions.userId, userId)).run()
  tx.delete(accountControls).where(eq(accountControls.userId, userId)).run()
  tx.delete(accountDeletions).where(eq(accountDeletions.userId, userId)).run()
  tx.delete(sessionTable).where(eq(sessionTable.userId, userId)).run()
  tx.delete(account).where(eq(account.userId, userId)).run()
  tx.delete(verificationTable).where(eq(verificationTable.value, userId)).run()
  const deletedUser = tx
    .delete(userTable)
    .where(eq(userTable.id, userId))
    .returning({ id: userTable.id })
    .get()
  return Boolean(deletedUser)
}

export function syncMainDbLedgerStateTx(tx, head, nowMs) {
  tx.insert(ledgerSyncState)
    .values({
      singleton: 1,
      ledgerId: head.ledgerId,
      lastAppliedSeq: head.headSeq,
      lastAppliedMac: head.headMac,
      replayedAt: nowMs,
    })
    .onConflictDoUpdate({
      target: ledgerSyncState.singleton,
      set: {
        ledgerId: head.ledgerId,
        lastAppliedSeq: head.headSeq,
        lastAppliedMac: head.headMac,
        replayedAt: nowMs,
      },
    })
    .run()
}

/**
 * Verifies the independent revocation ledger and idempotently replays all revocations
 * against the main SQLite database BEFORE opening service access.
 *
 * Fail-closed guarantees:
 * - Missing or corrupted ledger -> throws RevocationLedgerError (refuses to open service)
 * - Ledger ID mismatch or truncated headSeq vs main DB sync state -> throws RevocationLedgerError
 * - Repeated replays are 100% idempotent and preserve non-revoked data & newer rotated credentials.
 */
export function verifyAndReplayRevocationLedger({
  db,
  ledger,
  now = () => Date.now(),
} = {}) {
  if (!db) {
    throw new RevocationLedgerError("INVALID_DB", "需要主业务数据库实例以执行防复活重放。")
  }
  if (!ledger) {
    throw new RevocationLedgerError("LEDGER_MISSING", "缺少独立持久撤销记录实例，拒绝开放访问。")
  }

  // 1. Always verify full SQLite + HMAC chain integrity before touching main DB.
  const verified = ledger.verifyIntegrity()
  const entries = ledger.listAllEntries()

  const actions = {
    accountsPurged: 0,
    deletionsRestored: 0,
    deletionsCanceled: 0,
    accountsDisabled: 0,
    accountsEnabled: 0,
    passwordsRevoked: 0,
    sessionsRevoked: 0,
    adminSessionsRevoked: 0,
    recoveryCodesConsumed: 0,
    verificationsRevoked: 0,
    tokensConsumed: 0,
    emailsRevoked: 0,
  }

  db.transaction(
    (tx) => {
      const existingSync = tx
        .select()
        .from(ledgerSyncState)
        .where(eq(ledgerSyncState.singleton, 1))
        .get()

      if (existingSync) {
        if (existingSync.ledgerId !== verified.ledgerId) {
          throw new RevocationLedgerError(
            "LEDGER_MISMATCH",
            "独立撤销记录标识与主数据库历史记录不匹配（可能缺失或替换了独立撤销库），拒绝开放访问。",
          )
        }
        if (verified.headSeq < existingSync.lastAppliedSeq) {
          throw new RevocationLedgerError(
            "LEDGER_TRUNCATED",
            "独立撤销记录序号落后于主数据库已应用序号（可能被截断或回滚），拒绝开放访问。",
          )
        }
      }

      // Build current subjectHash -> user rows index inside the replay transaction.
      const allUsers = tx
        .select({
          id: userTable.id,
          email: userTable.email,
          emailVerified: userTable.emailVerified,
        })
        .from(userTable)
        .all()

      const usersBySubjectHash = new Map()
      for (const u of allUsers) {
        usersBySubjectHash.set(ledger.hashSubject(u.id), u)
      }

      const purgedUserIds = new Set()
      // Track authoritative deletion lifecycle per subjectHash (seq ASC; permanent deletion always wins).
      const deletionLifecycleBySubject = new Map()
      // Track authoritative admin disable/enable lifecycle per subjectHash (seq ASC; permanent deletion always wins).
      const accountControlBySubject = new Map()

      for (const entry of entries) {
        const matchedUser = entry.subjectHash ? usersBySubjectHash.get(entry.subjectHash) ?? null : null

        switch (entry.kind) {
          case REVOCATION_KIND.ACCOUNT_DELETED: {
            if (entry.subjectHash) {
              deletionLifecycleBySubject.set(entry.subjectHash, { state: "deleted" })
              accountControlBySubject.set(entry.subjectHash, { state: "deleted" })
            }
            if (matchedUser && !purgedUserIds.has(matchedUser.id)) {
              const removed = purgeUserFromMainDbTx(tx, matchedUser.id)
              if (removed) {
                actions.accountsPurged += 1
              }
              purgedUserIds.add(matchedUser.id)
            }
            break
          }

          case REVOCATION_KIND.ACCOUNT_DISABLED: {
            if (entry.subjectHash) {
              const current = accountControlBySubject.get(entry.subjectHash)
              if (current?.state !== "deleted") {
                accountControlBySubject.set(entry.subjectHash, {
                  state: "disabled",
                  disabledAt: entry.effectiveAt,
                })
              }
            }
            break
          }

          case REVOCATION_KIND.ACCOUNT_ENABLED: {
            if (entry.subjectHash) {
              const current = accountControlBySubject.get(entry.subjectHash)
              if (current?.state !== "deleted") {
                accountControlBySubject.set(entry.subjectHash, {
                  state: "enabled",
                  enabledAt: entry.effectiveAt,
                })
              }
            }
            break
          }

          case REVOCATION_KIND.ACCOUNT_DELETION_REQUESTED: {
            if (entry.subjectHash) {
              const current = deletionLifecycleBySubject.get(entry.subjectHash)
              if (current?.state !== "deleted" && Number.isFinite(entry.expiresAt)) {
                deletionLifecycleBySubject.set(entry.subjectHash, {
                  state: "pending",
                  requestedAt: entry.effectiveAt,
                  scheduledPurgeAt: entry.expiresAt,
                })
              }
            }
            break
          }

          case REVOCATION_KIND.ACCOUNT_DELETION_CANCELED: {
            if (entry.subjectHash) {
              const current = deletionLifecycleBySubject.get(entry.subjectHash)
              if (current?.state !== "deleted") {
                deletionLifecycleBySubject.set(entry.subjectHash, {
                  state: "canceled",
                  canceledAt: entry.effectiveAt,
                })
              }
            }
            break
          }

          case REVOCATION_KIND.PASSWORD_REVOKED: {
            if (!matchedUser || purgedUserIds.has(matchedUser.id) || !entry.credentialHash) break
            const credRows = tx
              .select({ id: account.id, password: account.password })
              .from(account)
              .where(eq(account.userId, matchedUser.id))
              .all()
            for (const row of credRows) {
              if (row.password && ledger.hashCredential(row.password) === entry.credentialHash) {
                tx.update(account)
                  .set({ password: null, updatedAt: new Date(now()) })
                  .where(eq(account.id, row.id))
                  .run()
                actions.passwordsRevoked += 1
              }
            }
            break
          }

          case REVOCATION_KIND.SESSION_REVOKED: {
            if (!matchedUser || purgedUserIds.has(matchedUser.id) || !entry.credentialHash) break
            const sessRows = tx
              .select({ id: sessionTable.id, token: sessionTable.token })
              .from(sessionTable)
              .where(eq(sessionTable.userId, matchedUser.id))
              .all()
            for (const row of sessRows) {
              if (ledger.hashCredential(row.token) === entry.credentialHash) {
                tx.delete(adminSessions).where(eq(adminSessions.authSessionId, row.id)).run()
                tx.delete(sessionTable).where(eq(sessionTable.id, row.id)).run()
                actions.sessionsRevoked += 1
              }
            }
            break
          }

          case REVOCATION_KIND.USER_SESSIONS_REVOKED_BEFORE: {
            if (!matchedUser || purgedUserIds.has(matchedUser.id)) break
            const sessRows = tx
              .select({
                id: sessionTable.id,
                token: sessionTable.token,
                createdAt: sessionTable.createdAt,
              })
              .from(sessionTable)
              .where(eq(sessionTable.userId, matchedUser.id))
              .all()
            for (const row of sessRows) {
              const createdMs = row.createdAt instanceof Date ? row.createdAt.getTime() : Number(row.createdAt)
              if (entry.auxHash && ledger.hashCredential(row.token) === entry.auxHash) continue
              if (createdMs < entry.effectiveAt) {
                tx.delete(adminSessions).where(eq(adminSessions.authSessionId, row.id)).run()
                tx.delete(sessionTable).where(eq(sessionTable.id, row.id)).run()
                actions.sessionsRevoked += 1
              }
            }
            break
          }

          case REVOCATION_KIND.ADMIN_SESSION_REVOKED: {
            if (!matchedUser || purgedUserIds.has(matchedUser.id) || !entry.credentialHash) break
            const adminRows = tx
              .select({ id: adminSessions.id, tokenHash: adminSessions.tokenHash })
              .from(adminSessions)
              .where(eq(adminSessions.userId, matchedUser.id))
              .all()
            for (const row of adminRows) {
              if (ledger.hashCredential(row.tokenHash) === entry.credentialHash) {
                tx.delete(adminSessions).where(eq(adminSessions.id, row.id)).run()
                actions.adminSessionsRevoked += 1
              }
            }
            break
          }

          case REVOCATION_KIND.ADMIN_SESSIONS_REVOKED_BEFORE: {
            if (!matchedUser || purgedUserIds.has(matchedUser.id)) break
            const adminRows = tx
              .select({ id: adminSessions.id, createdAt: adminSessions.createdAt })
              .from(adminSessions)
              .where(eq(adminSessions.userId, matchedUser.id))
              .all()
            for (const row of adminRows) {
              if (row.createdAt < entry.effectiveAt) {
                tx.delete(adminSessions).where(eq(adminSessions.id, row.id)).run()
                actions.adminSessionsRevoked += 1
              }
            }
            break
          }

          case REVOCATION_KIND.ADMIN_RECOVERY_CODE_CONSUMED: {
            if (!matchedUser || purgedUserIds.has(matchedUser.id) || !entry.credentialHash) break
            const recRows = tx
              .select({
                id: adminRecoveryCodes.id,
                codeHash: adminRecoveryCodes.codeHash,
                usedAt: adminRecoveryCodes.usedAt,
              })
              .from(adminRecoveryCodes)
              .where(eq(adminRecoveryCodes.userId, matchedUser.id))
              .all()
            for (const row of recRows) {
              if (row.usedAt === null && ledger.hashCredential(row.codeHash) === entry.credentialHash) {
                tx.update(adminRecoveryCodes)
                  .set({ usedAt: entry.effectiveAt })
                  .where(eq(adminRecoveryCodes.id, row.id))
                  .run()
                actions.recoveryCodesConsumed += 1
              }
            }
            break
          }

          case REVOCATION_KIND.VERIFICATION_REVOKED: {
            if (!entry.credentialHash) break
            const verRows = tx
              .select({ id: verificationTable.id, identifier: verificationTable.identifier })
              .from(verificationTable)
              .all()
            for (const row of verRows) {
              if (ledger.hashCredential(row.identifier) === entry.credentialHash) {
                tx.delete(verificationTable).where(eq(verificationTable.id, row.id)).run()
                actions.verificationsRevoked += 1
              }
            }
            break
          }

          case REVOCATION_KIND.TOKEN_CONSUMED: {
            if (!entry.credentialHash) break
            const inserted = tx
              .insert(consumedTokens)
              .values({
                tokenHash: `ledger:${entry.credentialHash}`,
                purpose: "ledger-replay",
                expiresAt: entry.expiresAt ?? entry.effectiveAt + 30 * 24 * 60 * 60 * 1000,
                consumedAt: entry.effectiveAt,
              })
              .onConflictDoNothing()
              .returning({ tokenHash: consumedTokens.tokenHash })
              .get()
            if (inserted) actions.tokensConsumed += 1
            break
          }

          case REVOCATION_KIND.EMAIL_REVOKED: {
            if (!matchedUser || purgedUserIds.has(matchedUser.id) || !entry.credentialHash) break
            const normalized = String(matchedUser.email ?? "").trim().toLowerCase()
            if (normalized && ledger.hashCredential(normalized) === entry.credentialHash) {
              if (matchedUser.emailVerified) {
                tx.update(userTable)
                  .set({ emailVerified: false, updatedAt: new Date(now()) })
                  .where(eq(userTable.id, matchedUser.id))
                  .run()
                matchedUser.emailVerified = false
                actions.emailsRevoked += 1
              }
              const residualSessions = tx
                .delete(sessionTable)
                .where(eq(sessionTable.userId, matchedUser.id))
                .returning({ id: sessionTable.id })
                .all()
              actions.sessionsRevoked += residualSessions.length
              const residualAdmin = tx
                .delete(adminSessions)
                .where(eq(adminSessions.userId, matchedUser.id))
                .returning({ id: adminSessions.id })
                .all()
              actions.adminSessionsRevoked += residualAdmin.length
            }
            break
          }

          default:
            break
        }
      }

      // Reconcile latest account deletion lifecycle (request / cancel) onto Main DB idempotently.
      // Permanent deletion ("deleted") already won above and purged the user unconditionally.
      for (const [subjectHash, lifecycle] of deletionLifecycleBySubject.entries()) {
        if (lifecycle.state === "deleted") continue
        const matchedUser = usersBySubjectHash.get(subjectHash)
        if (!matchedUser || purgedUserIds.has(matchedUser.id)) continue

        if (lifecycle.state === "canceled") {
          const removed = tx
            .delete(accountDeletions)
            .where(eq(accountDeletions.userId, matchedUser.id))
            .returning({ userId: accountDeletions.userId })
            .get()
          if (removed) {
            actions.deletionsCanceled += 1
          }
        } else if (lifecycle.state === "pending") {
          const existing = tx
            .select({
              requestedAt: accountDeletions.requestedAt,
              scheduledPurgeAt: accountDeletions.scheduledPurgeAt,
            })
            .from(accountDeletions)
            .where(eq(accountDeletions.userId, matchedUser.id))
            .get()
          if (
            !existing ||
            existing.requestedAt !== lifecycle.requestedAt ||
            existing.scheduledPurgeAt !== lifecycle.scheduledPurgeAt
          ) {
            tx.insert(accountDeletions)
              .values({
                userId: matchedUser.id,
                status: "pending",
                requestedAt: lifecycle.requestedAt,
                scheduledPurgeAt: lifecycle.scheduledPurgeAt,
                exportDownloadedAt: null,
                reason: "",
                updatedAt: now(),
              })
              .onConflictDoUpdate({
                target: accountDeletions.userId,
                set: {
                  status: "pending",
                  requestedAt: lifecycle.requestedAt,
                  scheduledPurgeAt: lifecycle.scheduledPurgeAt,
                  updatedAt: now(),
                },
              })
              .run()
            actions.deletionsRestored += 1
          }
        }
      }

      // Reconcile latest admin disable/enable lifecycle onto Main DB idempotently.
      // Permanent deletion ("deleted") already won above and purged the user unconditionally.
      for (const [subjectHash, control] of accountControlBySubject.entries()) {
        if (control.state === "deleted") continue
        const matchedUser = usersBySubjectHash.get(subjectHash)
        if (!matchedUser || purgedUserIds.has(matchedUser.id)) continue

        if (control.state === "disabled") {
          const existingControl = tx
            .select({ disabledAt: accountControls.disabledAt })
            .from(accountControls)
            .where(eq(accountControls.userId, matchedUser.id))
            .get()
          if (!existingControl || existingControl.disabledAt === null) {
            tx.insert(accountControls)
              .values({
                userId: matchedUser.id,
                disabledAt: control.disabledAt,
                disabledReason: "",
                disabledBy: "",
                updatedAt: now(),
              })
              .onConflictDoUpdate({
                target: accountControls.userId,
                set: {
                  disabledAt: control.disabledAt,
                  updatedAt: now(),
                },
              })
              .run()
            actions.accountsDisabled += 1
          }
          const residualSessions = tx
            .delete(sessionTable)
            .where(eq(sessionTable.userId, matchedUser.id))
            .returning({ id: sessionTable.id })
            .all()
          actions.sessionsRevoked += residualSessions.length
          const residualAdmin = tx
            .delete(adminSessions)
            .where(eq(adminSessions.userId, matchedUser.id))
            .returning({ id: adminSessions.id })
            .all()
          actions.adminSessionsRevoked += residualAdmin.length
        } else if (control.state === "enabled") {
          const existingControl = tx
            .select({ disabledAt: accountControls.disabledAt })
            .from(accountControls)
            .where(eq(accountControls.userId, matchedUser.id))
            .get()
          if (existingControl && existingControl.disabledAt !== null) {
            tx.update(accountControls)
              .set({
                disabledAt: null,
                updatedAt: now(),
              })
              .where(eq(accountControls.userId, matchedUser.id))
              .run()
            actions.accountsEnabled += 1
          }
        }
      }

      syncMainDbLedgerStateTx(tx, verified, now())
    },
    { behavior: "immediate" },
  )

  return {
    ok: true,
    ledgerId: verified.ledgerId,
    headSeq: verified.headSeq,
    headMac: verified.headMac,
    replayedEntries: entries.length,
    actions,
  }
}

/**
 * Checks whether the main SQLite database already contains any persisted sync binding or
 * account/business data. Used to guarantee that a restored or previously initialized main DB
 * can NEVER silently bootstrap a fresh blank revocation ledger when the ledger file is missing.
 */
export function hasExistingMainDbData(db) {
  const existingSync = db
    .select({ ledgerId: ledgerSyncState.ledgerId })
    .from(ledgerSyncState)
    .where(eq(ledgerSyncState.singleton, 1))
    .get()
  if (existingSync) return true

  const existingUser = db.select({ id: userTable.id }).from(userTable).limit(1).get()
  if (existingUser) return true

  const existingSession = db.select({ id: sessionTable.id }).from(sessionTable).limit(1).get()
  if (existingSession) return true

  const existingAccount = db.select({ id: account.id }).from(account).limit(1).get()
  if (existingAccount) return true

  const existingRoutine = db.select({ id: routines.id }).from(routines).limit(1).get()
  if (existingRoutine) return true

  const existingPref = db.select({ owner: playerPreferences.owner }).from(playerPreferences).limit(1).get()
  if (existingPref) return true

  return false
}

/**
 * Determines whether the independent revocation ledger MUST already exist before opening.
 * - Always true when explicitly required (`requireExistingRevocationLedger` / `forceRequireExisting`).
 * - Always true in production mode by default unless `REVOCATION_LEDGER_ALLOW_BOOTSTRAP=true`
 *   AND the main DB is genuinely empty (`hasExistingMainDbData(db) === false`).
 * - Always true whenever the main DB already has `ledger_sync_state` OR any existing user/session/business data
 *   (so restoring a backup with a missing ledger NEVER silently creates a fresh empty ledger).
 */
export function mustRequireExistingRevocationLedger(
  db,
  authConfig,
  { forceRequireExisting = false } = {},
) {
  if (forceRequireExisting) return true
  if (authConfig?.requireExistingRevocationLedger) return true
  if (hasExistingMainDbData(db)) return true
  if (authConfig?.runtimeMode === "production" && !authConfig?.allowRevocationLedgerBootstrap) {
    return true
  }
  return false
}
