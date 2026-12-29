import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"
import { safeOutboundFetch } from "./safe-outbound-fetch.js"

test("safeOutboundFetch rejects non-http(s) protocols", async () => {
  await assert.rejects(
    () => safeOutboundFetch("file:///etc/passwd"),
    /Unsupported URL protocol/
  )
  await assert.rejects(
    () => safeOutboundFetch("ftp://example.com/file"),
    /Unsupported URL protocol/
  )
})

test("safeOutboundFetch blocks private/loopback/link-local hosts by default", async () => {
  await assert.rejects(
    () => safeOutboundFetch("http://127.0.0.1:8080/test"),
    /non-public/
  )
  await assert.rejects(
    () => safeOutboundFetch("http://169.254.169.254/latest/meta-data/"),
    /non-public/
  )
})

test("safeOutboundFetch allowPrivate permits localhost and enforces maxBytes + timeout", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/small") {
      res.writeHead(200, { "Content-Type": "text/plain" })
      res.end("hello")
      return
    }
    if (req.url === "/large-declared") {
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Content-Length": "100",
      })
      res.end("x".repeat(100))
      return
    }
    if (req.url === "/large-chunked") {
      res.writeHead(200, { "Content-Type": "text/plain" })
      res.write("12345")
      res.write("67890")
      res.end()
      return
    }
    if (req.url === "/slow") {
      setTimeout(() => {
        res.writeHead(200)
        res.end("late")
      }, 200)
    }
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const baseUrl = `http://127.0.0.1:${address.port}`

  try {
    const okRes = await safeOutboundFetch(`${baseUrl}/small`, {
      allowPrivate: true,
      maxBytes: 10,
    })
    assert.equal(await okRes.text(), "hello")

    await assert.rejects(
      () =>
        safeOutboundFetch(`${baseUrl}/large-declared`, {
          allowPrivate: true,
          maxBytes: 50,
        }),
      /exceeds maxBytes/
    )

    const chunkedRes = await safeOutboundFetch(`${baseUrl}/large-chunked`, {
      allowPrivate: true,
      maxBytes: 6,
    })
    await assert.rejects(() => chunkedRes.text(), /exceeds maxBytes/)

    await assert.rejects(
      () =>
        safeOutboundFetch(`${baseUrl}/slow`, {
          allowPrivate: true,
          timeoutMs: 30,
        }),
      (err: unknown) => err instanceof Error && err.name === "TimeoutError"
    )

    const ac = new AbortController()
    ac.abort(new Error("caller-aborted"))
    await assert.rejects(
      () =>
        safeOutboundFetch(`${baseUrl}/small`, {
          allowPrivate: true,
          signal: ac.signal,
        }),
      /caller-aborted/
    )
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
