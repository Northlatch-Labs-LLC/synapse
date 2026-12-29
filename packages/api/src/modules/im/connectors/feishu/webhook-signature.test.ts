import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import { verifyFeishuWebhookSignature } from "./webhook-signature.js"

function sign(
  timestamp: string,
  nonce: string,
  encryptKey: string,
  payload: unknown
) {
  return crypto
    .createHash("sha256")
    .update(timestamp + nonce + encryptKey + JSON.stringify(payload))
    .digest("hex")
}

test("fails closed when neither encryptKey nor verificationToken is configured", () => {
  assert.equal(
    verifyFeishuWebhookSignature({
      headers: {},
      payload: { x: 1 },
      encryptKey: "",
    }),
    false
  )
})

test("verifies verificationToken against payload.token and payload.header.token when encryptKey is unset", () => {
  assert.equal(
    verifyFeishuWebhookSignature({
      headers: {},
      payload: { token: "vt-secret", event: {} },
      verificationToken: "vt-secret",
    }),
    true
  )
  assert.equal(
    verifyFeishuWebhookSignature({
      headers: {},
      payload: { header: { token: "vt-secret" }, event: {} },
      verificationToken: "vt-secret",
    }),
    true
  )
  assert.equal(
    verifyFeishuWebhookSignature({
      headers: {},
      payload: { token: "wrong" },
      verificationToken: "vt-secret",
    }),
    false
  )
  assert.equal(
    verifyFeishuWebhookSignature({
      headers: {},
      payload: { event: {} },
      verificationToken: "vt-secret",
    }),
    false
  )
})

test("hashes rawBody when provided instead of re-serializing payload", () => {
  const ts = String(Math.floor(Date.now() / 1000))
  const nonce = "abc"
  const key = "secret"
  const rawBody = '{ "b" : 2 , "a" : 1 }'
  const sig = crypto
    .createHash("sha256")
    .update(ts + nonce + key + rawBody)
    .digest("hex")
  assert.equal(
    verifyFeishuWebhookSignature({
      headers: {
        "x-lark-request-timestamp": ts,
        "x-lark-request-nonce": nonce,
        "x-lark-signature": sig,
      },
      payload: { a: 1, b: 2 },
      rawBody,
      encryptKey: key,
    }),
    true
  )
})

test("verifies valid signature", () => {
  const ts = String(Math.floor(Date.now() / 1000))
  const nonce = "abc"
  const key = "secret"
  const payload = { hello: "world" }
  const sig = sign(ts, nonce, key, payload)
  assert.equal(
    verifyFeishuWebhookSignature({
      headers: {
        "x-lark-request-timestamp": ts,
        "x-lark-request-nonce": nonce,
        "x-lark-signature": sig,
      },
      payload,
      encryptKey: key,
    }),
    true
  )
})

test("rejects stale or future timestamps beyond 300s skew", () => {
  const nowSec = Math.floor(Date.now() / 1000)
  const nonce = "abc"
  const key = "secret"
  const payload = { hello: "world" }
  for (const offset of [-301, 301]) {
    const ts = String(nowSec + offset)
    const sig = sign(ts, nonce, key, payload)
    assert.equal(
      verifyFeishuWebhookSignature({
        headers: {
          "x-lark-request-timestamp": ts,
          "x-lark-request-nonce": nonce,
          "x-lark-signature": sig,
        },
        payload,
        encryptKey: key,
      }),
      false
    )
  }
})

test("rejects tampered payload", () => {
  const ts = String(Math.floor(Date.now() / 1000))
  const nonce = "abc"
  const key = "secret"
  const sig = sign(ts, nonce, key, { hello: "world" })
  assert.equal(
    verifyFeishuWebhookSignature({
      headers: {
        "x-lark-request-timestamp": ts,
        "x-lark-request-nonce": nonce,
        "x-lark-signature": sig,
      },
      payload: { hello: "evil" },
      encryptKey: key,
    }),
    false
  )
})

test("rejects missing headers", () => {
  assert.equal(
    verifyFeishuWebhookSignature({
      headers: {},
      payload: { x: 1 },
      encryptKey: "secret",
    }),
    false
  )
})

test("rejects when timestamp missing", () => {
  assert.equal(
    verifyFeishuWebhookSignature({
      headers: {
        "x-lark-request-nonce": "n",
        "x-lark-signature": "s",
      },
      payload: { x: 1 },
      encryptKey: "secret",
    }),
    false
  )
})

test("uses timingSafeEqual: same-length wrong signature still false", () => {
  const wrong = "0".repeat(64)
  assert.equal(
    verifyFeishuWebhookSignature({
      headers: {
        "x-lark-request-timestamp": "t",
        "x-lark-request-nonce": "n",
        "x-lark-signature": wrong,
      },
      payload: { x: 1 },
      encryptKey: "k",
    }),
    false
  )
})
