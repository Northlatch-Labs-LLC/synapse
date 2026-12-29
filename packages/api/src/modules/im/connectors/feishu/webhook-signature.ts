/**
 * Feishu webhook signature & verification-token check.
 *
 * When `encryptKey` is configured, Feishu signs webhook bodies with
 * sha256(timestamp + nonce + encryptKey + rawBody) over the request headers
 * x-lark-request-timestamp, x-lark-request-nonce, x-lark-signature.
 *
 * When `encryptKey` is unset, falls back to constant-time comparison of
 * `verificationToken` against the payload's `token` (v1) or `header.token`
 * (v2). If neither `encryptKey` nor `verificationToken` is configured, fails
 * closed (returns false).
 */

import crypto from "node:crypto"

function nonEmpty(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined
}

function timingSafeEqualString(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8")
  const b = Buffer.from(right, "utf8")
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function extractPayloadToken(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined
  }
  const obj = payload as Record<string, unknown>
  const top = nonEmpty(obj.token)
  if (top) return top
  if (
    obj.header &&
    typeof obj.header === "object" &&
    !Array.isArray(obj.header)
  ) {
    return nonEmpty((obj.header as Record<string, unknown>).token)
  }
  return undefined
}

export interface FeishuSignatureInput {
  headers: Record<string, unknown>
  payload: unknown
  rawBody?: string
  encryptKey?: string
  verificationToken?: string
}

const MAX_TIMESTAMP_SKEW_SECONDS = 300

function isTimestampWithinSkew(timestamp: string): boolean {
  if (!/^\d+$/.test(timestamp)) return false
  const parsedSeconds = Number(timestamp)
  if (!Number.isSafeInteger(parsedSeconds)) return false
  const nowSeconds = Math.floor(Date.now() / 1000)
  return Math.abs(nowSeconds - parsedSeconds) <= MAX_TIMESTAMP_SKEW_SECONDS
}

export function verifyFeishuWebhookSignature(
  input: FeishuSignatureInput
): boolean {
  const encryptKey = input.encryptKey?.trim()
  if (encryptKey) {
    const timestamp = nonEmpty(input.headers["x-lark-request-timestamp"])
    const nonce = nonEmpty(input.headers["x-lark-request-nonce"])
    const signature = nonEmpty(input.headers["x-lark-signature"])
    if (!timestamp || !nonce || !signature) return false
    if (!isTimestampWithinSkew(timestamp)) return false

    const bodyStr =
      typeof input.rawBody === "string"
        ? input.rawBody
        : JSON.stringify(input.payload)
    const expected = crypto
      .createHash("sha256")
      .update(timestamp + nonce + encryptKey + bodyStr)
      .digest("hex")
    return timingSafeEqualString(expected, signature)
  }

  const verificationToken = input.verificationToken?.trim()
  if (verificationToken) {
    const payloadToken = extractPayloadToken(input.payload)
    if (!payloadToken) return false
    return timingSafeEqualString(payloadToken, verificationToken)
  }

  // Neither encryptKey nor verificationToken configured — fail closed.
  return false
}
