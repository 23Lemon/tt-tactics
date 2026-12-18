import path from "node:path"
import { fileURLToPath } from "node:url"
import { createAlertDispatcher, createJsonlFileAlertNotifier, createNoopAlertNotifier } from "../src/alerts.mjs"
import { createDisabledOffsiteAdapter, createLocalEncryptedOffsiteAdapter } from "../src/backup-offsite.mjs"
import { DEFAULT_LOCAL_RETENTION_DAYS, runSqliteHotBackup } from "../src/backup-runner.mjs"
import { DEFAULT_DB_PATH, tightenProcessUmask } from "../src/config.mjs"

function readArg(args, flag) {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

async function main() {
  tightenProcessUmask()
  const args = process.argv.slice(2)
  const dbPath = readArg(args, "--db-path") ?? process.env.DB_PATH ?? DEFAULT_DB_PATH
  const backupDir =
    readArg(args, "--backup-dir") ??
    process.env.BACKUP_DIR ??
    path.join(path.dirname(path.resolve(dbPath)), "backups")
  const statusPath = readArg(args, "--status-path") ?? process.env.BACKUP_STATUS_PATH ?? null
  const retentionDaysRaw = readArg(args, "--retention-days") ?? process.env.BACKUP_RETENTION_DAYS
  const retentionDays = retentionDaysRaw ? Number(retentionDaysRaw) : DEFAULT_LOCAL_RETENTION_DAYS
  const simulateFailureReason = readArg(args, "--simulate-failure") ?? null

  const offsiteDir = readArg(args, "--offsite-dir") ?? process.env.OFFSITE_MOCK_DIR ?? null
  const offsiteKey = process.env.OFFSITE_BACKUP_ENCRYPTION_KEY ?? null
  const offsiteAdapter =
    offsiteDir && offsiteKey
      ? createLocalEncryptedOffsiteAdapter({
          dir: offsiteDir,
          encryptionKey: offsiteKey,
        })
      : createDisabledOffsiteAdapter()

  const alertLogPath = readArg(args, "--alert-log") ?? process.env.ALERT_LOG_PATH ?? null
  const alertStatePath = readArg(args, "--alert-state") ?? process.env.ALERT_STATE_PATH ?? null
  const alertDispatcher = createAlertDispatcher({
    notifier: alertLogPath ? createJsonlFileAlertNotifier({ logPath: alertLogPath }) : createNoopAlertNotifier(),
    statePath: alertStatePath,
  })

  const result = await runSqliteHotBackup({
    dbPath,
    backupDir,
    statusPath,
    retentionDays,
    offsiteAdapter,
    alertDispatcher,
    simulateFailureReason,
  })

  // Sanitized summary output ONLY (no absolute host paths, no secrets).
  console.log(
    JSON.stringify({
      ok: result.ok,
      status: result.status,
      fileName: result.fileName ?? null,
      sizeBytes: result.sizeBytes ?? null,
      verified: result.verified ?? false,
      retainedCount: result.statusPayload?.retainedCount ?? null,
      prunedCount: result.statusPayload?.prunedCount ?? 0,
      offsiteStatus: result.offsiteStatus ?? "disabled",
      statusWriteOk: result.statusWriteOk ?? false,
      statusWriteError: result.statusWriteError ?? null,
      errorSummary: result.errorSummary ?? null,
    }),
  )

  if (!result.ok) {
    process.exitCode = 1
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])

if (isDirectEntry) {
  await main()
}
