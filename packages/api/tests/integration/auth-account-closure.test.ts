// Self-service account closure (DELETE /api/v1/auth/me) end-to-end (Finding #67).
//
// Drives the REAL stack over real HTTP (harness stack: test postgres + redis +
// the tsx-spawned api) and asserts the full closure contract in one pass:
//
//   1. A fresh sign-up over HTTP creates the user WITHOUT a session (email
//      verification is required since Finding #46), so the test flips
//      email_verified directly in the test DB — the same thing the emailed
//      verification link does — and signs in.
//   2. DELETE /api/v1/auth/me with that session returns 204 No Content
//      (markUserDeletedTx: tombstone + owned-workspace transfer/erase +
//      membership/grant revoke + auth-runtime teardown + PII anonymization,
//      all in one transaction).
//   3. PII is anonymized in the DB exactly per markUserDeleted
//      (modules/soft-delete/repo-orchestration.ts): email →
//      deleted+<id>@deleted.invalid, name → "Deleted User", image/phones/
//      feishu ids NULL; the credential account row is soft-deleted with its
//      password + tokens cleared and account_id released.
//   4. The session is invalidated: the same bearer token now gets 401 from
//      the authenticated profile surface (GET /api/v1/auth/me via
//      authMiddleware; sessions are DELETEd inside the closure transaction).
//
// REQUIRES the harness stack (docker compose: postgres + redis) — run through
// `npm run test:integration -w packages/api`; the tsx --test unit pass cannot
// execute this file without that stack.

import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"

import pg from "pg"

import {
  spawnApi,
  type ApiHandle,
  buildDatabaseUrl,
  TEST_REDIS_URL,
  resetDb,
} from "./harness/index.js"

let api: ApiHandle | undefined
let pool: pg.Pool | undefined

const FRESH_EMAIL = `closure-${crypto.randomBytes(4).toString("hex")}@synapse.dev`
const FRESH_PASSWORD = "closure-e2e-passw0rd"
const FRESH_NAME = "Closure Test User"

async function queryOne<T extends pg.QueryResultRow>(
  text: string,
  values: unknown[] = []
): Promise<T | undefined> {
  const result = await pool!.query<T>(text, values)
  return result.rows[0]
}

before(async () => {
  await resetDb()
  pool = new pg.Pool({ connectionString: buildDatabaseUrl(), max: 4 })
  api = await spawnApi({
    databaseUrl: buildDatabaseUrl(),
    redisUrl: TEST_REDIS_URL,
    silent: true,
  })
})

after(async () => {
  if (api) await api.stop()
  if (pool) await pool.end()
})

test("sign-up creates the user without a session (verification required)", async () => {
  const res = await fetch(`${api!.baseUrl}/api/v1/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: FRESH_NAME,
      email: FRESH_EMAIL,
      password: FRESH_PASSWORD,
    }),
  })
  assert.equal(res.status, 200)
  const body = (await res.json()) as {
    token: string | null
    user: { email: string; emailVerified: boolean }
  }
  assert.equal(body.token, null)
  assert.equal(body.user.email, FRESH_EMAIL)
  assert.equal(body.user.emailVerified, false)
})

test("DELETE /api/v1/auth/me closes the account and invalidates the session", async () => {
  // The emailed verification link marks the address verified; the test does
  // the equivalent directly in the test DB.
  const user = await queryOne<{ id: string }>(
    `SELECT id FROM users WHERE email = $1 AND deleted_at IS NULL`,
    [FRESH_EMAIL]
  )
  assert.ok(user, "fresh user row should exist")
  await pool!.query(`UPDATE users SET email_verified = TRUE WHERE id = $1`, [
    user!.id,
  ])

  // Sign in over HTTP and capture the session token (JSON `token` from the
  // bearer plugin; cookie fallback for robustness).
  const signIn = await fetch(`${api!.baseUrl}/api/v1/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: FRESH_EMAIL, password: FRESH_PASSWORD }),
  })
  assert.equal(signIn.status, 200)
  const signInBody = (await signIn.json()) as {
    token?: string | null
    user?: { id: string }
  }
  let token = signInBody.token ?? ""
  if (!token) {
    const cookie = signIn.headers
      .getSetCookie()
      .find((c) => c.includes("session_token="))
    assert.ok(cookie, "sign-in must yield a session (token or cookie)")
    token = cookie!.split("session_token=")[1]?.split(";")[0] ?? ""
  }
  assert.ok(token, "sign-in must yield a session token")
  assert.equal(signInBody.user?.id, user!.id)

  // Sanity: the profile surface accepts the session before closure.
  const meBefore = await fetch(`${api!.baseUrl}/api/v1/auth/me`, {
    headers: { authorization: `Bearer ${token}` },
  })
  assert.equal(meBefore.status, 200)

  // Closure.
  const closure = await fetch(`${api!.baseUrl}/api/v1/auth/me`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  })
  assert.equal(closure.status, 204, "closure answers 204 No Content")

  // Session invalidated inside the closure transaction → 401 afterwards.
  const meAfter = await fetch(`${api!.baseUrl}/api/v1/auth/me`, {
    headers: { authorization: `Bearer ${token}` },
  })
  assert.equal(meAfter.status, 401)

  // PII anonymization per markUserDeleted (soft-delete/repo-orchestration.ts).
  const anonymized = await queryOne<{
    email: string
    name: string
    image: string | null
    phone_number: string | null
    feishu_open_id: string | null
    deleted_at: Date
  }>(
    `SELECT email, name, image, phone_number, feishu_open_id, deleted_at
     FROM users WHERE id = $1`,
    [user!.id]
  )
  assert.ok(anonymized)
  assert.equal(
    anonymized!.email,
    `deleted+${user!.id}@deleted.invalid`,
    "email tombstoned per markUserDeleted"
  )
  assert.equal(anonymized!.name, "Deleted User")
  assert.equal(anonymized!.image, null)
  assert.equal(anonymized!.phone_number, null)
  assert.equal(anonymized!.feishu_open_id, null)
  assert.ok(anonymized!.deleted_at, "user tombstoned")

  // Credential account row: soft-deleted, credential + tokens cleared,
  // provider identity released (account_id → 'deleted:<accountRowId>').
  const account = await queryOne<{
    account_id: string
    password: string | null
    access_token: string | null
    refresh_token: string | null
    deleted_at: Date
  }>(
    `SELECT account_id, password, access_token, refresh_token, deleted_at
     FROM account WHERE user_id = $1 AND provider_id = 'credential'`,
    [user!.id]
  )
  assert.ok(account, "credential account row should exist")
  assert.ok(account!.deleted_at, "account row soft-deleted")
  assert.equal(account!.password, null, "credential hash cleared")
  assert.equal(account!.access_token, null)
  assert.equal(account!.refresh_token, null)
  assert.match(
    account!.account_id,
    /^deleted:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  )

  // Session rows are gone (the bearer token above 401s for the same reason).
  const sessions = await pool!.query(
    `SELECT id FROM session WHERE user_id = $1`,
    [user!.id]
  )
  assert.equal(sessions.rowCount, 0)
})
