import { assertPublicHost, ssrfSafeDispatcher } from "../storage/ssrf.js"

const DEFAULT_OUTBOUND_TIMEOUT_MS = 15_000

export interface SafeOutboundFetchOptions extends RequestInit {
  /** Request timeout in milliseconds (default: 15_000). */
  timeoutMs?: number
  /**
   * Maximum response body size in bytes. Enforced eagerly via Content-Length
   * and while streaming the response body.
   */
  maxBytes?: number
  /**
   * Skip public-IP SSRF checks (use only for trusted internal services such
   * as local sidecars, sandboxes, or device endpoints).
   */
  allowPrivate?: boolean
}

/**
 * SSRF-hardened wrapper around `fetch` for outbound HTTP(S) requests:
 * - Validates `http:` / `https:` protocol
 * - Runs `assertPublicHost` pre-flight check (unless `allowPrivate` is true)
 * - Attaches `ssrfSafeDispatcher(allowPrivate)` to pin DNS resolution to the socket
 * - Enforces `AbortSignal.timeout(timeoutMs ?? 15_000)`, composed with `options.signal`
 * - Optionally enforces `maxBytes` when reading the response body
 */
export async function safeOutboundFetch(
  url: string | URL,
  options: SafeOutboundFetchOptions = {}
): Promise<Response> {
  const parsed = url instanceof URL ? url : new URL(url)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`)
  }

  const {
    timeoutMs = DEFAULT_OUTBOUND_TIMEOUT_MS,
    maxBytes,
    allowPrivate = false,
    dispatcher: customDispatcher,
    signal: callerSignal,
    ...fetchInit
  } = options

  if (!allowPrivate) {
    await assertPublicHost(parsed.hostname)
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, timeoutSignal])
    : timeoutSignal

  const dispatcher = allowPrivate
    ? (customDispatcher ?? ssrfSafeDispatcher(true))
    : ssrfSafeDispatcher(false)
  const response = await fetch(parsed, {
    ...fetchInit,
    signal,
    dispatcher,
  } as RequestInit & { dispatcher: unknown })

  if (maxBytes === undefined) {
    return response
  }

  const contentLength = response.headers.get("content-length")
  if (contentLength !== null) {
    const declared = Number.parseInt(contentLength, 10)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(
        `Response body exceeds maxBytes (${declared} > ${maxBytes})`
      )
    }
  }

  if (!response.body) {
    return response
  }

  let totalBytes = 0
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      totalBytes += chunk.byteLength
      if (totalBytes > maxBytes) {
        controller.error(
          new Error(`Response body exceeds maxBytes (${maxBytes})`)
        )
        return
      }
      controller.enqueue(chunk)
    },
  })

  return new Response(response.body.pipeThrough(limiter), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}
