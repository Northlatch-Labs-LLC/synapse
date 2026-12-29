import test from "node:test"
import assert from "node:assert/strict"
import {
  createBrowserBuiltin,
  listCdpTargets,
  parseCdpResponseFrame,
  parseCdpTargetList,
} from "./browser.js"

test("browser builtin reports navigate + read-text tools", async () => {
  const builtin = createBrowserBuiltin({ cdpEndpoint: "http://127.0.0.1:9222" })
  const exposures = await builtin.describeExposures()
  assert.equal(exposures[0]!.builtin_kind, "browser")
  const names = exposures[0]!.tools.map((t) => t.name).sort()
  assert.deepEqual(names, ["browser_navigate", "browser_read_text"])
  assert.equal(exposures[0]!.metadata?.cdpEndpoint, "http://127.0.0.1:9222")
})

test("listCdpTargets filters by type='page'", async () => {
  const mockFetch: typeof fetch = (async () =>
    new Response(
      JSON.stringify([
        {
          id: "a",
          type: "page",
          url: "about:blank",
          webSocketDebuggerUrl: "ws://x",
        },
        {
          id: "b",
          type: "background_page",
          url: "x",
          webSocketDebuggerUrl: "ws://y",
        },
      ]),
      { status: 200 }
    )) as unknown as typeof fetch
  const targets = await listCdpTargets("http://127.0.0.1:9222", mockFetch)
  assert.equal(targets.length, 1)
  assert.equal(targets[0]!.id, "a")
})

test("parseCdpTargetList rejects malformed or drifted CDP target payloads", () => {
  assert.throws(
    () => parseCdpTargetList("{"),
    /CDP \/json returned malformed JSON/
  )
  assert.throws(
    () =>
      parseCdpTargetList(
        JSON.stringify([
          {
            id: "a",
            type: "page",
            url: "about:blank",
          },
        ])
      ),
    /CDP \/json response shape invalid/
  )
  assert.throws(
    () => parseCdpTargetList(JSON.stringify({ id: "a" })),
    /CDP \/json response shape invalid/
  )
})

test("parseCdpResponseFrame ignores malformed CDP WebSocket frames", () => {
  assert.equal(parseCdpResponseFrame("{"), null)
  assert.equal(parseCdpResponseFrame("null"), null)
  assert.equal(parseCdpResponseFrame("[]"), null)
  assert.equal(
    parseCdpResponseFrame(
      JSON.stringify({ id: 1, error: { code: "bad", message: "boom" } })
    ),
    null
  )

  assert.deepEqual(
    parseCdpResponseFrame(
      JSON.stringify({ id: 1, result: { value: "ok" }, sessionId: "s1" })
    ),
    { id: 1, result: { value: "ok" }, sessionId: "s1" }
  )
  assert.deepEqual(
    parseCdpResponseFrame(
      JSON.stringify({ id: 1, error: { code: -32000, message: "boom" } })
    ),
    { id: 1, error: { code: -32000, message: "boom" } }
  )
})

test("browser_navigate rejects non-http/https URLs unconditionally", async () => {
  const builtin = createBrowserBuiltin({ cdpEndpoint: "http://127.0.0.1:9222" })
  for (const badUrl of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "chrome://settings",
    "not a url",
  ]) {
    const res = await builtin.invokeTool({
      toolName: "browser_navigate",
      args: { url: badUrl },
    })
    assert.equal(res.isError, true)
    const err = res._meta?.synapse_error as { code?: string } | undefined
    assert.equal(err?.code, "invalid_request")
  }
})

test("browser_navigate enforces neededOperations=['page.navigate'] and scope", async () => {
  const builtin = createBrowserBuiltin({ cdpEndpoint: "http://127.0.0.1:9222" })
  const makeEnvelope = (operations?: string[]) =>
    ({
      runtime_authorization: {
        grant_specs: [
          {
            capability: "browser",
            browser: {
              action: "write",
              scope_type: "origin",
              origin: "https://example.com",
              operations,
            },
          },
        ],
      },
    }) as Parameters<typeof builtin.invokeTool>[0]["envelope"]

  // Missing operations -> fail closed (permission_denied)
  const missingOps = await builtin.invokeTool({
    toolName: "browser_navigate",
    args: { url: "https://example.com/page" },
    envelope: makeEnvelope(undefined),
  })
  assert.equal(missingOps.isError, true)
  assert.equal(
    (missingOps._meta?.synapse_error as { code?: string } | undefined)?.code,
    "permission_denied"
  )

  // Only page.read -> fail closed for browser_navigate
  const wrongOp = await builtin.invokeTool({
    toolName: "browser_navigate",
    args: { url: "https://example.com/page" },
    envelope: makeEnvelope(["page.read"]),
  })
  assert.equal(wrongOp.isError, true)
  assert.equal(
    (wrongOp._meta?.synapse_error as { code?: string } | undefined)?.code,
    "permission_denied"
  )

  // Wrong origin -> fail closed
  const wrongOrigin = await builtin.invokeTool({
    toolName: "browser_navigate",
    args: { url: "https://evil.com/page" },
    envelope: makeEnvelope(["page.navigate"]),
  })
  assert.equal(wrongOrigin.isError, true)
  assert.equal(
    (wrongOrigin._meta?.synapse_error as { code?: string } | undefined)?.code,
    "permission_denied"
  )
})
