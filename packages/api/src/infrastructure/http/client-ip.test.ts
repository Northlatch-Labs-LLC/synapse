// Unit tests for the rate-limit client-IP key + trustProxy parsing (Finding
// #68 remediation). Pure functions — no server, no DB. The matrix pins the
// header precedence the limiter depends on: CF-Connecting-IP (managed deploy:
// Cloudflare → Traefik → api) > X-Real-IP (self-hosted nginx dist) > req.ip.

import test from "node:test"
import assert from "node:assert/strict"

import { parseTrustProxyAddresses, resolveRateLimitKey } from "./client-ip.js"

test("rate-limit key prefers CF-Connecting-IP (managed Cloudflare topology)", () => {
  const key = resolveRateLimitKey(
    {
      "cf-connecting-ip": "198.51.100.7",
      "x-real-ip": "203.0.113.9",
      "x-forwarded-for": "10.0.0.1, 10.0.0.2",
    },
    "172.18.0.5"
  )
  assert.equal(key, "198.51.100.7")
})

test("rate-limit key falls back to X-Real-IP when CF-Connecting-IP is absent (nginx dist)", () => {
  const key = resolveRateLimitKey(
    { "x-real-ip": "203.0.113.9", "x-forwarded-for": "10.0.0.1, 10.0.0.2" },
    "172.18.0.5"
  )
  assert.equal(key, "203.0.113.9")
})

test("rate-limit key falls back to req.ip when no proxy headers exist (direct hit)", () => {
  const key = resolveRateLimitKey({}, "172.18.0.5")
  assert.equal(key, "172.18.0.5")
})

test("rate-limit key ignores blank header values and array-valued headers", () => {
  assert.equal(
    resolveRateLimitKey(
      { "cf-connecting-ip": ["  ", "198.51.100.7"] },
      "172.18.0.5"
    ),
    "172.18.0.5"
  )
  assert.equal(
    resolveRateLimitKey(
      { "cf-connecting-ip": ["", "198.51.100.7"] },
      "172.18.0.5"
    ),
    "172.18.0.5"
  )
  assert.equal(
    resolveRateLimitKey({ "cf-connecting-ip": ["198.51.100.7"] }, "172.18.0.5"),
    "198.51.100.7"
  )
})

test("rate-limit key never keys on the client-spoofable leftmost XFF token", () => {
  const key = resolveRateLimitKey(
    { "x-forwarded-for": "1.2.3.4, 5.6.7.8" },
    "172.18.0.5"
  )
  assert.notEqual(key, "1.2.3.4")
  assert.equal(key, "172.18.0.5")
})

test("parseTrustProxyAddresses: unset or empty means do not trust any proxy", () => {
  assert.equal(parseTrustProxyAddresses(undefined), false)
  assert.equal(parseTrustProxyAddresses(""), false)
  assert.equal(parseTrustProxyAddresses("  ,  "), false)
})

test("parseTrustProxyAddresses: comma/newline list passes through to Fastify", () => {
  assert.equal(
    parseTrustProxyAddresses("172.18.0.0/16, 10.0.0.1"),
    "172.18.0.0/16,10.0.0.1"
  )
  assert.equal(
    parseTrustProxyAddresses("172.18.0.0/16\n10.0.0.1"),
    "172.18.0.0/16,10.0.0.1"
  )
})
