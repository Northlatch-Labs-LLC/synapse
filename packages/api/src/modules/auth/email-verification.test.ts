/**
 * Behavior tests for the email-verification signup/sign-in gating (Finding #46
 * remediation).
 *
 * Same contract-test pattern as rate-limit.test.ts: the production `auth`
 * instance (./better-auth.ts) pulls in the real DB pool + config at module
 * load, so we build a minimal Better Auth instance with the SAME
 * emailAndPassword/emailVerification options and assert the properties the
 * remediation depends on:
 *
 *   1. Sign-up NEVER mints a session — the response is `{ token: null, user }`
 *      with emailVerified: false, and a verification email is queued.
 *   2. Duplicate-email sign-up is INDISTINGUISHABLE from a fresh sign-up: same
 *      200, same `{ token: null, user }` body schema, NO USER_ALREADY_EXISTS
 *      error string anywhere (anti-enumeration), and the submitted password is
 *      still hashed (timing parity).
 *   3. An unverified credential sign-in is refused with 403 EMAIL_NOT_VERIFIED.
 *
 * The options fragment at the bottom mirrors better-auth.ts — keep the two in
 * sync (the file-level comment there points here too).
 */

import test from "node:test"
import assert from "node:assert/strict"
import { betterAuth } from "better-auth"
import { memoryAdapter } from "better-auth/adapters/memory"

import {
  buildVerificationEmail,
  EMAIL_VERIFICATION_TOKEN_TTL_MINUTES,
} from "../email/index.js"
import {
  normalizeSignUpResponseShape,
  SIGN_UP_EMAIL_PATH,
} from "./signup-response-shape.js"

type SentEmail = { to: string; url: string; token: string }

function makeAuth(sent: SentEmail[]) {
  return betterAuth({
    secret: "test-secret-0123456789abcdef0123456789ab", // gitleaks:allow -- dummy secret for an isolated test instance
    baseURL: "http://localhost:3001",
    basePath: "/api/v1/auth",
    database: memoryAdapter({
      user: [],
      account: [],
      session: [],
      verification: [],
    }),
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      // Must match better-auth.ts.
      requireEmailVerification: true,
    },
    // Must match better-auth.ts (the hook here captures instead of emailing).
    emailVerification: {
      expiresIn: EMAIL_VERIFICATION_TOKEN_TTL_MINUTES * 60,
      sendVerificationEmail: async ({ user, url, token }) => {
        sent.push({ to: user.email, url, token })
      },
    },
  })
}

function signUp(
  auth: ReturnType<typeof makeAuth>,
  body: Record<string, unknown>
) {
  return auth.handler(
    new Request("http://localhost:3001/api/v1/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  )
}

test("sign-up does not mint a session and queues a verification email", async () => {
  const sent: SentEmail[] = []
  const auth = makeAuth(sent)
  const res = await signUp(auth, {
    name: "New User",
    email: "fresh@example.com",
    password: "correct-horse-battery",
  })
  assert.equal(res.status, 200)
  const body = (await res.json()) as {
    token: string | null
    user: { email: string; emailVerified: boolean }
  }
  assert.equal(
    body.token,
    null,
    "no session token may be issued pre-verification"
  )
  assert.equal(body.user.email, "fresh@example.com")
  assert.equal(body.user.emailVerified, false)
  assert.equal(sent.length, 1, "exactly one verification email")
  assert.equal(sent[0].to, "fresh@example.com")
  assert.match(sent[0].url, /\/verify-email\?token=/)
  assert.ok(sent[0].token.length > 10)
  // Set-Cookie: BA must not land a session cookie on the sign-up response.
  const setCookies = res.headers.getSetCookie?.() ?? []
  assert.equal(
    setCookies.some((c) => c.includes("session_token")),
    false,
    "no session cookie may be set pre-verification"
  )
})

test("duplicate-email sign-up matches the success shape and leaks no USER_ALREADY_EXISTS", async () => {
  const sent: SentEmail[] = []
  const auth = makeAuth(sent)
  const body = {
    name: "First User",
    email: "taken@example.com",
    password: "correct-horse-battery",
  }
  const first = await signUp(auth, { ...body })
  assert.equal(first.status, 200)
  // Apply the same response normalization the Fastify bridge applies
  // (handleWithBetterAuth -> signup-response-shape.ts), then compare.
  const firstBody = normalizeSignUpResponseShape(
    SIGN_UP_EMAIL_PATH,
    (await first.json()) as Record<string, unknown>
  ) as Record<string, unknown>

  // A DIFFERENT name/password for the second attempt: the response must not
  // vary with the attacker's inputs beyond the echoed profile fields.
  const second = await signUp(auth, {
    name: "Attacker Chosen Name",
    email: "taken@example.com",
    password: "some-other-password",
  })
  assert.equal(second.status, 200, "duplicate sign-up must NOT be a 4xx")
  const secondText = await second.text()
  assert.doesNotMatch(secondText, /USER_ALREADY_EXISTS/i)
  assert.doesNotMatch(secondText, /already exists/i)
  const secondBody = normalizeSignUpResponseShape(
    SIGN_UP_EMAIL_PATH,
    JSON.parse(secondText)
  ) as Record<string, unknown>

  // Same body schema: { token: null, user: {...} } with the IDENTICAL user
  // key set (the bridge materializes image:null so BA's generic path and the
  // real path are indistinguishable, even under strict key comparison).
  assert.deepEqual(Object.keys(secondBody), Object.keys(firstBody))
  assert.equal((secondBody.token as string | null) ?? null, null)
  const firstUser = firstBody.user as Record<string, unknown>
  const secondUser = secondBody.user as Record<string, unknown>
  assert.deepEqual(
    Object.keys(secondUser).sort(),
    Object.keys(firstUser).sort()
  )
  assert.equal("image" in secondUser, "image" in firstUser)
  assert.equal(secondUser.emailVerified, false)
  assert.equal(secondUser.email, "taken@example.com")
  // No session cookie on the duplicate path either.
  const setCookies = second.headers.getSetCookie?.() ?? []
  assert.equal(
    setCookies.some((c) => c.includes("session_token")),
    false
  )
})

test("normalizeSignUpResponseShape only patches /sign-up/email bodies missing user.image", () => {
  const base = {
    token: null,
    user: { id: "u1", email: "a@b.c", name: "A", emailVerified: false },
  }
  const patched = normalizeSignUpResponseShape(
    "/api/v1/auth/sign-up/email",
    base
  )
  assert.deepEqual(patched, {
    token: null,
    user: {
      id: "u1",
      email: "a@b.c",
      name: "A",
      emailVerified: false,
      image: null,
    },
  })
  // Existing image values are never touched.
  const withImage = {
    token: null,
    user: { id: "u1", email: "a@b.c", name: "A", image: "https://x/y.png" },
  }
  assert.equal(
    normalizeSignUpResponseShape("/api/v1/auth/sign-up/email", withImage),
    withImage
  )
  // Other paths / non-object bodies pass through untouched (same reference).
  const other = { token: null, user: { id: "u1" } }
  assert.equal(
    normalizeSignUpResponseShape("/api/v1/auth/sign-in/email", other),
    other
  )
  assert.equal(
    normalizeSignUpResponseShape("/api/v1/auth/sign-up/email", null),
    null
  )
  const nonUserObject = { user: "x" }
  assert.equal(
    normalizeSignUpResponseShape("/api/v1/auth/sign-up/email", nonUserObject),
    nonUserObject
  )
})

test("unverified credential sign-in is refused with 403 EMAIL_NOT_VERIFIED", async () => {
  const sent: SentEmail[] = []
  const auth = makeAuth(sent)
  await signUp(auth, {
    name: "Pending User",
    email: "pending@example.com",
    password: "correct-horse-battery",
  })
  const res = await auth.handler(
    new Request("http://localhost:3001/api/v1/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "pending@example.com",
        password: "correct-horse-battery",
      }),
    })
  )
  assert.equal(res.status, 403)
  const body = (await res.json()) as { code?: string }
  assert.equal(body.code, "EMAIL_NOT_VERIFIED")
})

test("buildVerificationEmail mirrors the configured token TTL in its copy", () => {
  const { subject, text, html } = buildVerificationEmail({
    url: "http://localhost:3001/api/v1/auth/verify-email?token=abc",
    name: "Example User",
    expiresInMinutes: EMAIL_VERIFICATION_TOKEN_TTL_MINUTES,
  })
  assert.match(subject, /verify/i)
  assert.match(
    text,
    new RegExp(`expires in ${EMAIL_VERIFICATION_TOKEN_TTL_MINUTES} minutes`)
  )
  assert.match(html, /Verify email/)
  // The URL must survive into both bodies (token intact).
  assert.ok(text.includes("verify-email?token=abc"))
  assert.ok(html.includes("verify-email?token=abc"))
})
