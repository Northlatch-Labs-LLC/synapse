// Sign-up response-shape normalization (Finding #46 remediation).
//
// With emailAndPassword.requireEmailVerification on, Better Auth answers a
// duplicate-email sign-up with the SAME generic 200 `{ token: null, user }`
// shape as a fresh sign-up (hashing the submitted password for timing parity),
// which removes the old USER_ALREADY_EXISTS enumeration oracle.
//
// One key-level residue remains in BA 1.7.6: the generic path materializes
// `user.image: null` for every optional field, while a REAL sign-up response
// OMITS `image` when the caller sent none. A strict JSON-key comparison
// ("does the body have an image key?") could therefore still separate
// email-taken from account-created. This module closes it from our side: the
// response bridge (auth/index.ts handleWithBetterAuth) materializes
// `user.image: null` on successful /sign-up/email bodies missing the key, so
// BOTH paths emit the identical `{ token, user { …, image } }` shape.

/** Better Auth's credential sign-up endpoint as mounted under basePath. */
export const SIGN_UP_EMAIL_PATH = "/api/v1/auth/sign-up/email"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Pure response-body normalizer. Exported for tests. Returns the body
 * unchanged for anything that is not a JSON sign-up success shape; only ever
 * ADDS `user.image: null` (never reads, strips, or rewrites any other field).
 */
export function normalizeSignUpResponseShape(
  pathname: string,
  responseBody: unknown
): unknown {
  if (pathname !== SIGN_UP_EMAIL_PATH) return responseBody
  if (!isRecord(responseBody) || !isRecord(responseBody.user)) {
    return responseBody
  }
  if ("image" in responseBody.user) return responseBody
  return {
    ...responseBody,
    user: { ...responseBody.user, image: null },
  }
}
