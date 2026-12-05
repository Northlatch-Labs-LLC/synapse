// CORS origin allowlist (Finding #49 remediation).
//
// The api previously registered @fastify/cors with `origin: true` (reflect ANY
// Origin) + `credentials: true` — combined with cookie auth that is a
// credential-bearing cross-origin grant to every website. The checker below
// reflects ONLY origins on the CORS_ALLOWED_ORIGINS allowlist; for any other
// Origin it resolves `false`, which makes @fastify/cors skip ALL CORS headers
// (no Access-Control-Allow-Origin AND no Access-Control-Allow-Credentials).
//
// Matching is exact string comparison (case-sensitive scheme/host, no
// trailing-slash normalization) per the CORS spec's serialised-origin
// semantics — browsers send the serialised origin verbatim.

/**
 * Default allowlist: the production web origins. Override with
 * CORS_ALLOWED_ORIGINS (comma/newline-separated). Empty entries are dropped;
 * an EMPTY configured list still falls back to these defaults so a typo'd env
 * cannot silently disable the deployment's own frontend.
 */
export const DEFAULT_CORS_ALLOWED_ORIGINS = [
  "https://synappse.work",
  "https://www.synappse.work",
]

export function parseCorsAllowedOrigins(value: string | undefined): string[] {
  const list = (value || "")
    .split(/[\n,]/g)
    .map((entry) => entry.trim())
    .filter(Boolean)
  return list.length > 0 ? list : [...DEFAULT_CORS_ALLOWED_ORIGINS]
}

export type CorsOriginCheckResult =
  | { allowed: true; origin: string }
  | { allowed: false; origin: null }

/**
 * Pure allowlist decision (exported for tests). `null` Origin (no header /
 * literal "null") is never allowed: same-origin requests need no CORS headers,
 * and the literal `null` origin (sandboxed iframes, redirected cross-origin
 * requests) must never receive credentialed grants.
 */
export function checkCorsOrigin(
  origin: string | undefined,
  allowlist: readonly string[]
): CorsOriginCheckResult {
  if (
    typeof origin === "string" &&
    origin.length > 0 &&
    origin !== "null" &&
    allowlist.includes(origin)
  ) {
    return { allowed: true, origin }
  }
  return { allowed: false, origin: null }
}

/**
 * The @fastify/cors `origin` callback signature (OriginFunction). The runtime
 * hands the serialized request Origin header — ABSENT on same-origin traffic
 * that carries no Origin — so `string | undefined` is part of the contract.
 */
export type CorsOriginCallback = (
  err: Error | null,
  origin: string | boolean | RegExp | Array<string | boolean | RegExp>
) => void

export type CorsOriginFn = (
  origin: string | undefined,
  cb: CorsOriginCallback
) => void

/**
 * Build the @fastify/cors `origin` callback function. Allowlisted origins are
 * reflected verbatim (so the response's Access-Control-Allow-Origin always
 * names exactly the request's Origin, never `*` — a requirement when cookies
 * ride along); anything else resolves to `false`, which suppresses every CORS
 * header including Access-Control-Allow-Credentials.
 */
export function buildCorsOriginChecker(
  allowlist: readonly string[]
): CorsOriginFn {
  return (origin, cb) => {
    const result = checkCorsOrigin(origin, allowlist)
    if (result.allowed) {
      cb(null, result.origin)
    } else {
      cb(null, false)
    }
  }
}
