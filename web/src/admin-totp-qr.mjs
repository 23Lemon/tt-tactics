import QRCode from "qrcode"

const BASE32_PATTERN = /^[A-Z2-7]+=*$/

/**
 * Parse and validate an otpauth://totp/... URI strictly in-memory on the client.
 * Never logs, persists, or sends the URI anywhere.
 */
export function parseTotpSetupUri(otpauthUri) {
  if (typeof otpauthUri !== "string") return null
  const trimmed = otpauthUri.trim()
  if (!trimmed) return null

  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  if (parsed.protocol !== "otpauth:") return null
  const otpType = (parsed.hostname || parsed.host || "").toLowerCase()
  if (otpType !== "totp") return null

  const secret = (parsed.searchParams.get("secret") || "").trim().toUpperCase()
  if (!secret || !BASE32_PATTERN.test(secret)) return null

  const rawLabel = parsed.pathname.replace(/^\/+/, "")
  let decodedLabel = rawLabel
  try {
    decodedLabel = decodeURIComponent(rawLabel)
  } catch {
    decodedLabel = rawLabel
  }

  let labelIssuer = ""
  let account = decodedLabel
  const colonIdx = decodedLabel.indexOf(":")
  if (colonIdx >= 0) {
    labelIssuer = decodedLabel.slice(0, colonIdx).trim()
    account = decodedLabel.slice(colonIdx + 1).trim()
  }

  const issuer = (parsed.searchParams.get("issuer") || labelIssuer || "").trim()
  const digitsRaw = Number(parsed.searchParams.get("digits") || "6")
  const periodRaw = Number(parsed.searchParams.get("period") || "30")
  const algorithm = (parsed.searchParams.get("algorithm") || "SHA1").trim().toUpperCase()

  return {
    otpauthUri: trimmed,
    secret,
    issuer,
    account,
    digits: Number.isInteger(digitsRaw) && digitsRaw > 0 ? digitsRaw : 6,
    period: Number.isInteger(periodRaw) && periodRaw > 0 ? periodRaw : 30,
    algorithm,
  }
}

/**
 * Generate pure local SVG vector path data for a TOTP QR code using the `qrcode` library.
 * Uses a standard 4-module quiet zone and error correction level M for reliable scanning
 * in Microsoft Authenticator and other RFC 6238 authenticator apps.
 */
export function buildLocalTotpQrSvgData(otpauthUri, { margin = 4, errorCorrectionLevel = "M" } = {}) {
  const parsed = parseTotpSetupUri(otpauthUri)
  if (!parsed) return null

  const safeMargin = Number.isInteger(margin) && margin >= 0 ? margin : 4
  const qr = QRCode.create(parsed.otpauthUri, { errorCorrectionLevel })
  const moduleCount = qr.modules.size
  const viewBoxSize = moduleCount + safeMargin * 2

  const parts = []
  for (let row = 0; row < moduleCount; row += 1) {
    let col = 0
    while (col < moduleCount) {
      if (!qr.modules.get(row, col)) {
        col += 1
        continue
      }
      const startCol = col
      while (col < moduleCount && qr.modules.get(row, col)) {
        col += 1
      }
      const runLength = col - startCol
      const x = startCol + safeMargin
      const y = row + safeMargin
      parts.push(`M${x} ${y}h${runLength}v1h-${runLength}z`)
    }
  }

  return {
    viewBoxSize,
    moduleCount,
    margin: safeMargin,
    pathData: parts.join(""),
    parsed,
  }
}
