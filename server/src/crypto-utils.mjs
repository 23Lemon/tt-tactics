import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto"

const HKDF_SALT = Buffer.from("tt-tactics-server-batch3-v1", "utf8")

export function deriveSubkey(secret, purpose) {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), HKDF_SALT, Buffer.from(purpose, "utf8"), 32))
}

export function sha256Hex(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex")
}

export function hmacSha256Hex(key, value) {
  return createHmac("sha256", key).update(String(value), "utf8").digest("hex")
}

export function generateOpaqueToken(bytes = 32) {
  return randomBytes(bytes).toString("base64url")
}

export function timingSafeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false
  const bufA = Buffer.from(a, "utf8")
  const bufB = Buffer.from(b, "utf8")
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function encryptSecret(key, plaintext) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1:${iv.toString("hex")}:${tag.toString("hex")}:${ciphertext.toString("hex")}`
}

export function decryptSecret(key, encoded) {
  if (typeof encoded !== "string" || !encoded.startsWith("v1:")) {
    throw new Error("Invalid encrypted secret format.")
  }
  const parts = encoded.split(":")
  if (parts.length !== 4) {
    throw new Error("Invalid encrypted secret format.")
  }
  const iv = Buffer.from(parts[1], "hex")
  const tag = Buffer.from(parts[2], "hex")
  const ciphertext = Buffer.from(parts[3], "hex")
  const decipher = createDecipheriv("aes-256-gcm", key, iv)
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return plaintext.toString("utf8")
}
