// CORS allowlist matrix (Finding #49 remediation). Exercises BOTH layers:
//
//   1. the pure checker (parse + decision), and
//   2. a REAL Fastify app registered with @fastify/cors using the production
//      wiring (origin: buildCorsOriginChecker(...), credentials: true), driven
//      via light-my-request injection — no network, no DB.
//
// The matrix pins the contract: allowlisted origins are reflected verbatim and
// get Access-Control-Allow-Credentials: true; everything else (arbitrary
// origins, sibling/lookalike subdomains, the literal `null` origin, no-Origin
// same-origin traffic) must receive NO Access-Control-Allow-Origin and NO
// Access-Control-Allow-Credentials.

import test from "node:test"
import assert from "node:assert/strict"
import Fastify from "fastify"
import cors from "@fastify/cors"

import {
  DEFAULT_CORS_ALLOWED_ORIGINS,
  buildCorsOriginChecker,
  checkCorsOrigin,
  parseCorsAllowedOrigins,
} from "./cors-origin.js"

const ALLOWLIST = [
  "https://synappse.work",
  "https://www.synappse.work",
  "http://localhost:3000",
]

test("parseCorsAllowedOrigins defaults to the production web origins", () => {
  assert.deepEqual(parseCorsAllowedOrigins(undefined), [
    "https://synappse.work",
    "https://www.synappse.work",
  ])
  assert.deepEqual(parseCorsAllowedOrigins(""), DEFAULT_CORS_ALLOWED_ORIGINS)
})

test("parseCorsAllowedOrigins splits comma/newline lists and drops empties", () => {
  assert.deepEqual(
    parseCorsAllowedOrigins("https://a.example ,\nhttps://b.example,,"),
    ["https://a.example", "https://b.example"]
  )
})

test("checkCorsOrigin: exact matches only", () => {
  assert.equal(
    checkCorsOrigin("https://synappse.work", ALLOWLIST).allowed,
    true
  )
  assert.equal(
    checkCorsOrigin("http://localhost:3000", ALLOWLIST).allowed,
    true
  )
})

test("checkCorsOrigin: subdomains, lookalikes and case variants are rejected", () => {
  // Sibling subdomain is NOT covered by an exact apex entry.
  assert.equal(
    checkCorsOrigin("https://app.synappse.work", ALLOWLIST).allowed,
    false
  )
  assert.equal(
    checkCorsOrigin("https://evil-synappse.work", ALLOWLIST).allowed,
    false
  )
  assert.equal(
    checkCorsOrigin("https://synappse.work.evil.com", ALLOWLIST).allowed,
    false
  )
  // Scheme/host case matters (serialised origins are case-sensitive).
  assert.equal(
    checkCorsOrigin("HTTPS://SYNAPNSE.WORK", ALLOWLIST).allowed,
    false
  )
  assert.equal(
    checkCorsOrigin("https://Synappse.Work", ALLOWLIST).allowed,
    false
  )
  // Trailing slash is not part of a serialised origin — reject.
  assert.equal(
    checkCorsOrigin("https://synappse.work/", ALLOWLIST).allowed,
    false
  )
})

test("checkCorsOrigin: the literal null origin and missing Origin are rejected", () => {
  assert.equal(checkCorsOrigin("null", ALLOWLIST).allowed, false)
  assert.equal(checkCorsOrigin(undefined, ALLOWLIST).allowed, false)
  assert.equal(checkCorsOrigin("", ALLOWLIST).allowed, false)
})

async function makeApp() {
  const app = Fastify()
  // Same wiring as src/index.ts (keep the two in sync).
  await app.register(cors, {
    origin: buildCorsOriginChecker(ALLOWLIST),
    credentials: true,
    exposedHeaders: ["server-timing"],
  })
  app.get("/ping", async () => ({ ok: true }))
  app.options("/ping", async () => ({ ok: true }))
  await app.ready()
  return app
}

test("cors matrix: allowlisted origin is reflected verbatim with credentials", async () => {
  const app = await makeApp()
  try {
    const res = await app.inject({
      method: "GET",
      url: "/ping",
      headers: { origin: "https://synappse.work" },
    })
    assert.equal(res.statusCode, 200)
    assert.equal(
      res.headers["access-control-allow-origin"],
      "https://synappse.work"
    )
    assert.equal(res.headers["access-control-allow-credentials"], "true")
    // Never `*` on a credentialed API.
    assert.notEqual(res.headers["access-control-allow-origin"], "*")
    assert.match(String(res.headers.vary ?? ""), /origin/i)
  } finally {
    await app.close()
  }
})

test("cors matrix: rejected origins get no ACAO and no ACAC", async () => {
  const app = await makeApp()
  const rejected = [
    "https://evil.com",
    "null",
    "https://app.synappse.work",
    "http://localhost:3999",
  ]
  try {
    for (const origin of rejected) {
      const res = await app.inject({
        method: "GET",
        url: "/ping",
        headers: { origin },
      })
      assert.equal(
        res.statusCode,
        200,
        `request itself must succeed: ${origin}`
      )
      assert.equal(
        res.headers["access-control-allow-origin"],
        undefined,
        `ACAO must be absent for ${origin}`
      )
      assert.equal(
        res.headers["access-control-allow-credentials"],
        undefined,
        `ACAC must be absent for ${origin}`
      )
    }
    // No Origin header at all (same-origin navigation/fetch): no CORS headers.
    const bare = await app.inject({ method: "GET", url: "/ping" })
    assert.equal(bare.headers["access-control-allow-origin"], undefined)
    assert.equal(bare.headers["access-control-allow-credentials"], undefined)
  } finally {
    await app.close()
  }
})

test("cors matrix: rejected preflight requests carry no CORS grants", async () => {
  const app = await makeApp()
  try {
    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/ping",
      headers: {
        origin: "https://evil.com",
        "access-control-request-method": "POST",
      },
    })
    assert.equal(preflight.headers["access-control-allow-origin"], undefined)
    assert.equal(
      preflight.headers["access-control-allow-credentials"],
      undefined
    )
    assert.equal(preflight.headers["access-control-allow-methods"], undefined)

    const allowedPreflight = await app.inject({
      method: "OPTIONS",
      url: "/ping",
      headers: {
        origin: "https://www.synappse.work",
        "access-control-request-method": "POST",
      },
    })
    assert.equal(
      allowedPreflight.headers["access-control-allow-origin"],
      "https://www.synappse.work"
    )
    assert.equal(
      allowedPreflight.headers["access-control-allow-credentials"],
      "true"
    )
    assert.equal(
      allowedPreflight.headers["access-control-allow-methods"],
      "GET,HEAD,POST"
    )
  } finally {
    await app.close()
  }
})
