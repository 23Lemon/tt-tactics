import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

export const OFFSITE_RETENTION_DAYS_DEFAULT = 30
const MAGIC_HEADER = Buffer.from("TTBK1", "ascii")
const IV_BYTES = 12
const TAG_BYTES = 16
const DAY_MS = 24 * 60 * 60 * 1000

export function sha256File(filePath) {
  const hash = createHash("sha256")
  const data = fs.readFileSync(filePath)
  hash.update(data)
  return hash.digest("hex")
}

export function deriveOffsiteEncryptionKey(rawKey) {
  const rawBuffer = Buffer.isBuffer(rawKey)
    ? rawKey
    : typeof rawKey === "string"
      ? Buffer.from(rawKey.trim(), "utf8")
      : null

  if (!rawBuffer || rawBuffer.byteLength < 32) {
    throw new Error("Offsite encryption key must be at least 32 bytes.")
  }
  return Buffer.from(
    hkdfSync(
      "sha256",
      rawBuffer,
      Buffer.from("tt-tactics-offsite-backup-salt-v1", "utf8"),
      Buffer.from("aes-256-gcm-file-key-v1", "utf8"),
      32,
    ),
  )
}

export function encryptBackupFile({
  inputPath,
  outputPath,
  encryptionKey,
  backupId,
  plaintextSha256 = null,
}) {
  if (!backupId || typeof backupId !== "string") {
    throw new Error("backupId is required for authenticated encryption.")
  }
  const key = deriveOffsiteEncryptionKey(encryptionKey)
  const plaintext = fs.readFileSync(inputPath)
  const computedSha256 = createHash("sha256").update(plaintext).digest("hex")
  if (plaintextSha256 && plaintextSha256 !== computedSha256) {
    throw new Error("Plaintext SHA-256 mismatch before offsite encryption.")
  }

  const iv = randomBytes(IV_BYTES)
  const aadObject = {
    v: 1,
    alg: "aes-256-gcm",
    backupId: path.basename(backupId),
    plaintextSha256: computedSha256,
    plaintextBytes: plaintext.byteLength,
  }
  const aadBytes = Buffer.from(JSON.stringify(aadObject), "utf8")
  const aadLen = Buffer.alloc(4)
  aadLen.writeUInt32BE(aadBytes.byteLength, 0)

  const cipher = createCipheriv("aes-256-gcm", key, iv)
  cipher.setAAD(aadBytes)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const authTag = cipher.getAuthTag()

  const payload = Buffer.concat([MAGIC_HEADER, iv, authTag, aadLen, aadBytes, ciphertext])
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  const tmpPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmpPath, payload, { mode: 0o600 })
  fs.renameSync(tmpPath, outputPath)

  return {
    algorithm: "aes-256-gcm",
    plaintextSha256: computedSha256,
    plaintextBytes: plaintext.byteLength,
    encryptedBytes: payload.byteLength,
    encryptedSha256: createHash("sha256").update(payload).digest("hex"),
  }
}

export function decryptBackupFile({
  inputPath,
  outputPath,
  encryptionKey,
  expectedBackupId = null,
}) {
  const key = deriveOffsiteEncryptionKey(encryptionKey)
  const payload = fs.readFileSync(inputPath)
  const minHeaderBytes = MAGIC_HEADER.byteLength + IV_BYTES + TAG_BYTES + 4
  if (payload.byteLength < minHeaderBytes) {
    throw new Error("Encrypted backup file is truncated.")
  }

  let offset = 0
  const magic = payload.subarray(offset, offset + MAGIC_HEADER.byteLength)
  if (!magic.equals(MAGIC_HEADER)) {
    throw new Error("Unsupported encrypted backup header.")
  }
  offset += MAGIC_HEADER.byteLength

  const iv = payload.subarray(offset, offset + IV_BYTES)
  offset += IV_BYTES

  const authTag = payload.subarray(offset, offset + TAG_BYTES)
  offset += TAG_BYTES

  const aadLength = payload.readUInt32BE(offset)
  offset += 4
  if (aadLength <= 0 || aadLength > 8192 || offset + aadLength > payload.byteLength) {
    throw new Error("Encrypted backup metadata length is invalid.")
  }

  const aadBytes = payload.subarray(offset, offset + aadLength)
  offset += aadLength

  let aadObject
  try {
    aadObject = JSON.parse(aadBytes.toString("utf8"))
  } catch {
    throw new Error("Encrypted backup metadata JSON is corrupted.")
  }
  if (!aadObject || aadObject.v !== 1 || typeof aadObject.plaintextSha256 !== "string") {
    throw new Error("Encrypted backup metadata is malformed.")
  }
  if (expectedBackupId && aadObject.backupId !== path.basename(expectedBackupId)) {
    throw new Error("Encrypted backup ID does not match expected target.")
  }

  const ciphertext = payload.subarray(offset)
  const decipher = createDecipheriv("aes-256-gcm", key, iv)
  decipher.setAAD(aadBytes)
  decipher.setAuthTag(authTag)

  let plaintext
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new Error("Encrypted backup authentication failed (wrong key or tampered ciphertext).")
  }

  const actualSha256 = createHash("sha256").update(plaintext).digest("hex")
  if (actualSha256 !== aadObject.plaintextSha256) {
    throw new Error("Decrypted backup SHA-256 verification failed.")
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  const tmpPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmpPath, plaintext, { mode: 0o600 })
  fs.renameSync(tmpPath, outputPath)

  return {
    ok: true,
    backupId: aadObject.backupId,
    plaintextSha256: actualSha256,
    plaintextBytes: plaintext.byteLength,
  }
}

/**
 * Safe default adapter when offsite encrypted storage is not yet authorized/configured.
 */
export function createDisabledOffsiteAdapter() {
  return {
    enabled: false,
    name: "disabled",
    async upload() {
      return { ok: true, status: "disabled", remoteKey: null }
    },
    async list() {
      return []
    },
    async prune() {
      return { deletedKeys: [], keptCount: 0 }
    },
    async download() {
      throw new Error("Offsite backup adapter is disabled.")
    },
  }
}

/**
 * Local encrypted-directory implementation of the 30-day offsite backup contract.
 * Used for local testing and drills without contacting any external cloud storage.
 */
export function createLocalEncryptedOffsiteAdapter({
  dir,
  encryptionKey,
  retentionDays = OFFSITE_RETENTION_DAYS_DEFAULT,
  now = () => Date.now(),
} = {}) {
  if (typeof dir !== "string" || !dir.trim()) {
    throw new Error("Local encrypted offsite adapter requires a directory path.")
  }
  // Validate encryption key eagerly (fail closed on weak/missing key).
  deriveOffsiteEncryptionKey(encryptionKey)
  const resolvedDir = path.resolve(dir.trim())
  const normalizedRetentionDays =
    Number.isSafeInteger(retentionDays) && retentionDays >= 1 && retentionDays <= 365
      ? retentionDays
      : OFFSITE_RETENTION_DAYS_DEFAULT

  function resolveSafeKey(remoteKey) {
    const clean = path.basename(String(remoteKey ?? "").trim())
    if (!clean || clean === "." || clean === ".." || !clean.endsWith(".enc")) {
      throw new Error("Invalid offsite remote key.")
    }
    return clean
  }

  return {
    enabled: true,
    name: "local-encrypted-mock",
    retentionDays: normalizedRetentionDays,

    async upload({
      backupId,
      filePath,
      manifest = {},
      createdAt = now(),
      retentionDays: overrideRetentionDays = normalizedRetentionDays,
    }) {
      fs.mkdirSync(resolvedDir, { recursive: true })
      const safeId = path.basename(String(backupId ?? "").trim()).replace(/[^a-zA-Z0-9._-]/g, "_")
      if (!safeId) {
        throw new Error("Valid backupId is required for offsite upload.")
      }
      const remoteKey = `${safeId}.enc`
      const encPath = path.join(resolvedDir, remoteKey)
      const metaPath = path.join(resolvedDir, `${remoteKey}.meta.json`)

      const encrypted = encryptBackupFile({
        inputPath: filePath,
        outputPath: encPath,
        encryptionKey,
        backupId: safeId,
        plaintextSha256: manifest?.sha256 ?? null,
      })

      const effectiveRetention =
        Number.isSafeInteger(overrideRetentionDays) && overrideRetentionDays >= 1
          ? overrideRetentionDays
          : normalizedRetentionDays
      const metadata = {
        remoteKey,
        backupId: safeId,
        algorithm: encrypted.algorithm,
        createdAt,
        expiresAt: createdAt + effectiveRetention * DAY_MS,
        retentionDays: effectiveRetention,
        plaintextSha256: encrypted.plaintextSha256,
        plaintextBytes: encrypted.plaintextBytes,
        encryptedSha256: encrypted.encryptedSha256,
        encryptedBytes: encrypted.encryptedBytes,
      }
      const tmpMeta = `${metaPath}.tmp-${process.pid}-${Date.now()}`
      fs.writeFileSync(tmpMeta, JSON.stringify(metadata, null, 2), { mode: 0o600 })
      fs.renameSync(tmpMeta, metaPath)

      return {
        ok: true,
        status: "ok",
        remoteKey,
        algorithm: encrypted.algorithm,
        sha256: encrypted.plaintextSha256,
        encryptedBytes: encrypted.encryptedBytes,
        expiresAt: metadata.expiresAt,
      }
    },

    async list() {
      if (!fs.existsSync(resolvedDir)) return []
      const entries = fs.readdirSync(resolvedDir, { withFileTypes: true })
      const items = []
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".enc")) continue
        const remoteKey = entry.name
        const encPath = path.join(resolvedDir, remoteKey)
        const metaPath = path.join(resolvedDir, `${remoteKey}.meta.json`)
        const stat = fs.statSync(encPath)
        let meta = null
        if (fs.existsSync(metaPath)) {
          try {
            meta = JSON.parse(fs.readFileSync(metaPath, "utf8"))
          } catch {
            meta = null
          }
        }
        const createdAt = Number.isFinite(meta?.createdAt) ? meta.createdAt : Math.trunc(stat.mtimeMs)
        const expiresAt = Number.isFinite(meta?.expiresAt)
          ? meta.expiresAt
          : createdAt + normalizedRetentionDays * DAY_MS
        items.push({
          remoteKey,
          backupId: meta?.backupId ?? remoteKey.replace(/\.enc$/, ""),
          createdAt,
          expiresAt,
          sizeBytes: stat.size,
          plaintextSha256: meta?.plaintextSha256 ?? null,
        })
      }
      items.sort((a, b) => b.createdAt - a.createdAt)
      return items
    },

    async prune({ retentionDays: overrideRetentionDays = normalizedRetentionDays, nowMs = now(), minKeep = 1 } = {}) {
      const items = await this.list()
      const cutoffMs = nowMs - overrideRetentionDays * DAY_MS
      const deletedKeys = []
      let keptCount = 0

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]
        const expired = item.createdAt < cutoffMs || item.expiresAt <= nowMs
        if (expired && i >= minKeep) {
          const encPath = path.join(resolvedDir, item.remoteKey)
          const metaPath = path.join(resolvedDir, `${item.remoteKey}.meta.json`)
          fs.rmSync(encPath, { force: true })
          fs.rmSync(metaPath, { force: true })
          deletedKeys.push(item.remoteKey)
        } else {
          keptCount += 1
        }
      }

      return { deletedKeys, keptCount }
    },

    async download({ remoteKey, destinationPath, expectedBackupId = null }) {
      const safeKey = resolveSafeKey(remoteKey)
      const encPath = path.join(resolvedDir, safeKey)
      if (!fs.existsSync(encPath)) {
        throw new Error(`Offsite backup not found: ${safeKey}`)
      }
      return decryptBackupFile({
        inputPath: encPath,
        outputPath: destinationPath,
        encryptionKey,
        expectedBackupId,
      })
    },
  }
}
