import path from "node:path"
import { fileURLToPath } from "node:url"
import { resolveServerConfig, tightenProcessUmask } from "../src/config.mjs"
import { openDatabase } from "../src/db/client.mjs"

function readArg(args, flag) {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

async function main() {
  tightenProcessUmask()
  const args = process.argv.slice(2)
  const overrideDbPath = readArg(args, "--db-path")
  const env = {
    ...process.env,
    ...(overrideDbPath ? { DB_PATH: overrideDbPath } : {}),
  }
  const serverConfig = resolveServerConfig(env)
  const dbHandle = openDatabase({
    dbPath: serverConfig.dbPath,
    busyTimeoutMs: serverConfig.busyTimeoutMs,
  })
  try {
    // Repeat migrate() explicitly to verify idempotency and run quick SQLite integrity check.
    dbHandle.migrate()
    const integrity = String(dbHandle.sqlite.pragma("integrity_check", { simple: true })).toLowerCase()
    if (integrity !== "ok") {
      throw new Error(`SQLite integrity check failed after migration: ${integrity}`)
    }
    const tables = dbHandle.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name)

    // Sanitized output only (zero host absolute paths, zero secrets).
    console.log(
      JSON.stringify({
        ok: true,
        journalMode: dbHandle.journalMode,
        integrity,
        tableCount: tables.length,
        hasMailQuotaTables: tables.includes("mail_quota_counters") && tables.includes("mail_delivery_log"),
      }),
    )
  } finally {
    dbHandle.close()
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])

if (isDirectEntry) {
  await main()
}
