// Invite policy defaults (Finding #48 adjacent hardening). Pure matrix — no
// DB. The redemption-side enforcement (expiry + maxUses) already lives in
// invite/repo.ts redeemInviteTx and is exercised by the DB-backed suite; this
// pins the CREATION-side defaults that close the historical "non-expiring,
// unlimited-use link" hole.

import test from "node:test"
import assert from "node:assert/strict"

import { applyInvitePolicyDefaults } from "./service.js"

const POLICY = { ttlDays: 7, maxUses: 100 }

test("invites created without limits get the deployment policy defaults", () => {
  const defaults = applyInvitePolicyDefaults({}, POLICY)
  assert.equal(defaults.maxUses, 100)
  assert.equal(defaults.expiresInHours, 7 * 24)
})

test("explicit limits pass through unchanged", () => {
  assert.deepEqual(
    applyInvitePolicyDefaults({ maxUses: 5, expiresInHours: 48 }, POLICY),
    { maxUses: 5, expiresInHours: 48 }
  )
})

test("partial inputs fall back per-field", () => {
  assert.deepEqual(applyInvitePolicyDefaults({ maxUses: 3 }, POLICY), {
    maxUses: 3,
    expiresInHours: 168,
  })
  assert.deepEqual(applyInvitePolicyDefaults({ expiresInHours: 1 }, POLICY), {
    maxUses: 100,
    expiresInHours: 1,
  })
})

test("the production default policy is 7 days / 100 uses", async () => {
  // The deployment policy comes from config (INVITE_TTL_DAYS / INVITE_MAX_USES
  // with these defaults). Pin the wiring so a config edit is a conscious act.
  const { config } = await import("../../../config/index.js")
  assert.equal(config.invites.ttlDays, 7)
  assert.equal(config.invites.maxUses, 100)
})
