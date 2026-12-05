// Data migration: encrypt model_binding_versions.api_key at rest (Finding #63).
//
// model_binding_versions.api_key held provider credentials in PLAINTEXT while
// every other credential class (MCP plugin configs, IM transport creds,
// sandbox data-plane keys) is envelope-encrypted with the shared master key
// (infrastructure/crypto, `enc:v2:<iv>:<tag>:<ct>`). New writes are encrypted
// on the way in (modules/model-groups/repo.ts encryptModelApiKey) and the read
// path decrypts in the model resolver — this migration backfills EXISTING rows
// so no plaintext credential survives at rest.
//
// Semantics:
//   - Idempotent: only rows whose api_key does NOT carry the `enc:` prefix are
//     touched; re-running is a no-op (and re-records nothing new).
//   - Fail loud BEFORE touching the DB when no key source is configured
//     (MCP_ENCRYPTION_KEY / APP_SECRET): encrypting under crypto's DEV
//     ephemeral key would orphan every backfilled row at the next restart,
//     silently bricking model resolution. Refusing is the only safe behavior.
//   - One transaction; the schema_migrations row is recorded after commit.
//
// Run: `npm run db:migrate:api-keys -w packages/api` (see package.json) or
// `tsx src/infrastructure/database/migrations/20261205_000001_model_binding_api_key_encryption.ts`.
import { resolve } from "node:path"
import { sql } from "kysely"
import { encrypt } from "../../crypto/index.js"
import { createLogger } from "../../logger/index.js"
import { db, withDbTransaction } from "../kysely.js"

const log = createLogger("database.migration.api-key-encryption")

export const MIGRATION_VERSION = "20261205_000001"
export const MIGRATION_DESCRIPTION =
  "model_binding_versions.api_key encrypted at rest (enc:v2 envelope, shared master key)"

/** Refuse without a real key source — see the file comment. */
export function assertEncryptionKeyConfigured(env: {
  MCP_ENCRYPTION_KEY?: string
  APP_SECRET?: string
}): void {
  const hasKey = Boolean(
    env.MCP_ENCRYPTION_KEY?.trim() || env.APP_SECRET?.trim()
  )
  if (!hasKey) {
    throw new Error(
      "Model api-key encryption migration requires MCP_ENCRYPTION_KEY or " +
        "APP_SECRET to be set. Refusing to run WITHOUT a key: rows encrypted " +
        "under the dev ephemeral key would be unreadable after the next " +
        "restart. Configure the key used by this deployment (the same one " +
        "infrastructure/crypto uses for MCP/IM credentials) and re-run."
    )
  }
}

export async function migrateModelBindingApiKeys(): Promise<{
  scanned: number
  encrypted: number
}> {
  assertEncryptionKeyConfigured(process.env)

  return withDbTransaction(async (trx) => {
    const rows = await sql<{ id: string; apiKey: string }>`
      SELECT id, api_key AS "apiKey"
      FROM model_binding_versions
      WHERE api_key IS NOT NULL AND api_key NOT LIKE 'enc:%'
    `.execute(trx)

    for (const row of rows.rows) {
      await sql`UPDATE model_binding_versions SET api_key = ${encrypt(row.apiKey)} WHERE id = ${row.id}`.execute(
        trx
      )
    }
    return { scanned: rows.rows.length, encrypted: rows.rows.length }
  })
}

async function recordMigrationVersion(): Promise<void> {
  await sql`
    INSERT INTO schema_migrations (version, description)
    VALUES (${MIGRATION_VERSION}, ${MIGRATION_DESCRIPTION})
    ON CONFLICT (version) DO NOTHING
  `.execute(db)
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  migrateModelBindingApiKeys()
    .then(async (result) => {
      await recordMigrationVersion()
      log.info(
        { scanned: result.scanned, encrypted: result.encrypted },
        `model api-key encryption backfill complete; migration ${MIGRATION_VERSION} recorded`
      )
      process.exit(0)
    })
    .catch((err) => {
      log.error({ err }, "model api-key encryption migration failed")
      process.exit(1)
    })
}
