// Seed guard unit test (Finding #62). Pure env matrix — no database. The
// seeding entrypoint upserts demo super_admin accounts with the deterministic
// dev password, so production seeding must refuse unless the operator
// explicitly opts in with ALLOW_DEMO_SEED=true.

import test from "node:test"
import assert from "node:assert/strict"

import { assertDemoSeedAllowed } from "./seed.js"

test("seed guard refuses in production without the explicit opt-in", () => {
  assert.throws(
    () => assertDemoSeedAllowed({ NODE_ENV: "production" }),
    /Refusing to seed/
  )
  assert.throws(
    () =>
      assertDemoSeedAllowed({ NODE_ENV: "production", ALLOW_DEMO_SEED: "1" }),
    /Refusing to seed/,
    "any value other than the exact 'true' must refuse"
  )
  assert.throws(
    () =>
      assertDemoSeedAllowed({
        NODE_ENV: "production",
        ALLOW_DEMO_SEED: "false",
      }),
    /Refusing to seed/
  )
  // The refusal message must name the escape hatch and the risk.
  try {
    assertDemoSeedAllowed({ NODE_ENV: "production" })
    assert.fail("expected throw")
  } catch (err) {
    const message = String((err as Error).message)
    assert.match(message, /ALLOW_DEMO_SEED=true/)
    assert.match(message, /demo@synapse\.dev/)
  }
})

test("seed guard allows production only with ALLOW_DEMO_SEED=true", () => {
  assert.doesNotThrow(() =>
    assertDemoSeedAllowed({ NODE_ENV: "production", ALLOW_DEMO_SEED: "true" })
  )
})

test("seed guard allows all non-production modes unconditionally", () => {
  assert.doesNotThrow(() => assertDemoSeedAllowed({ NODE_ENV: "development" }))
  assert.doesNotThrow(() => assertDemoSeedAllowed({ NODE_ENV: "test" }))
  assert.doesNotThrow(() => assertDemoSeedAllowed({ NODE_ENV: "staging" }))
  assert.doesNotThrow(() => assertDemoSeedAllowed({}))
})
