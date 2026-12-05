// Client-IP resolution for rate limiting + proxy trust (Finding #68 remediation).
//
// Production topology for the managed deploy (synappse.work) is
//   Cloudflare → Traefik (host-level xlaunch proxy) → api container
// with NO nginx in the path (infrastructure/gridframes/*). nginx-style
// X-Real-IP therefore never appears on those requests; instead Cloudflare sets
// `CF-Connecting-IP` on every edge request and Traefik forwards it when its
// `trustedIPs` are configured (see the forwardedHeaders note in
// infrastructure/gridframes/docker-compose.gridframes.yml). The self-hosted
// distribution keeps nginx, which sets X-Real-IP to $remote_addr.
//
// The key generator prefers the honest client-IP signals in order:
//   1. CF-Connecting-IP — Cloudflare overwrites it at the edge, so a client
//      cannot spoof it past Cloudflare (direct-to-origin hits are a Traefik
//      trustedIPs concern, not an app concern).
//   2. X-Real-IP — nginx deployments (self-hosted dist).
//   3. req.ip — Fastify's socket peer (or the X-Forwarded-For entry validated
//      against TRUST_PROXY_ADDRESSES when trustProxy is enabled); direct
//      in-network hits land here.
//
// The leftmost X-Forwarded-For token is deliberately NEVER consulted: clients
// can append arbitrary entries to the left of any proxy, so it is
// attacker-controlled and would let an unauthenticated limiter (e.g.
// /api/v1/reports) be rotated per request.

/** First non-empty header value (single-valued headers may still arrive as an
 * array when a proxy repeats them). */
function firstHeaderValue(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value
  return raw?.trim() || ""
}

/**
 * Rate-limit bucket key for one request. Exported pure (headers + socket ip)
 * so the matrix is unit-testable without a live server.
 */
export function resolveRateLimitKey(
  headers: { [k: string]: string | string[] | undefined },
  requestIp: string
): string {
  return (
    firstHeaderValue(headers["cf-connecting-ip"]) ||
    firstHeaderValue(headers["x-real-ip"]) ||
    requestIp
  )
}

/**
 * Parse TRUST_PROXY_ADDRESSES (comma/newline-separated addresses or CIDRs of
 * the reverse-proxy peers whose X-Forwarded-For may be trusted, e.g. the
 * Traefik container/host range) into Fastify's `trustProxy` factory option.
 *
 * Unset/empty → `false` (default): Fastify then uses the socket peer as req.ip
 * and ignores forwarding headers entirely, which is the correct posture for
 * deployments that have no trusted proxy in front of the api.
 */
export function parseTrustProxyAddresses(
  value: string | undefined
): boolean | string {
  const list = (value || "")
    .split(/[\n,]/g)
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (list.length === 0) return false
  // Fastify accepts the same comma-separated string form (proxy-addr lookup
  // per entry), so pass it through verbatim.
  return list.join(",")
}
