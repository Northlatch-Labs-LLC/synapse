import assert from "node:assert/strict"
import test from "node:test"
import type { CompiledQuery } from "kysely"
import type { Executor } from "../../infrastructure/database/kysely.js"
import {
  extractNonEmptyFinalErrorPayload,
  getToolDisplayDetail,
  transitionRunningSessionStatusIfNoPendingWakeups,
} from "./runtime.js"
import { redactDeep } from "./tool-presentation/redact.js"

test("M-09: empty finalErrorPayload object does not shadow statusMessage", () => {
  assert.equal(extractNonEmptyFinalErrorPayload({}), undefined)
  assert.equal(extractNonEmptyFinalErrorPayload(null), undefined)
  assert.equal(extractNonEmptyFinalErrorPayload("{}"), undefined)

  const detail = getToolDisplayDetail({
    toolCallStatus: "running",
    taskStatus: "working",
    statusMessage: "Installing dependencies",
    errorMessage: extractNonEmptyFinalErrorPayload({}),
  })
  assert.equal(detail, "Installing dependencies")

  const nonEmpty = extractNonEmptyFinalErrorPayload({ code: "E_TIMEOUT" })
  assert.ok(nonEmpty?.includes("E_TIMEOUT"))
  const errorDetail = getToolDisplayDetail({
    toolCallStatus: "failed",
    taskStatus: "failed",
    statusMessage: "Installing dependencies",
    errorMessage: nonEmpty,
  })
  assert.equal(errorDetail, nonEmpty)
})

test("H-04: displayDetailStatus is redacted before assignment to displayDetail", async () => {
  const token = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_")
  const displayDetailStatus = getToolDisplayDetail({
    toolCallStatus: "failed",
    errorMessage: `Auth failed with token ${token}`,
  })

  const rendered = await redactDeep({
    displayDetailStatus,
  })

  assert.ok(rendered.displayDetailStatus)
  assert.equal(rendered.displayDetailStatus.includes(token), false)
  assert.ok(rendered.displayDetailStatus.includes("Auth failed with token"))
})

test("H-06: transitionRunningSessionStatusIfNoPendingWakeups emits NOT EXISTS pending wakeup guard", async () => {
  const executed: Array<{ sql: string; parameters: readonly unknown[] }> = []

  const makeFakeExecutor = (rows: Array<{ id: string }>) =>
    ({
      executeQuery: async <R>(
        query: CompiledQuery<R> | { compile: () => CompiledQuery<R> }
      ) => {
        const compiled = "compile" in query ? query.compile() : query
        executed.push({ sql: compiled.sql, parameters: compiled.parameters })
        return { rows: rows as unknown as R[] }
      },
    }) as unknown as Executor

  const updatedIdle = await transitionRunningSessionStatusIfNoPendingWakeups(
    "00000000-0000-4000-8000-000000000001",
    "idle",
    { errorMessage: null },
    makeFakeExecutor([{ id: "00000000-0000-4000-8000-000000000001" }])
  )
  assert.equal(updatedIdle, true)

  const updatedBlocked = await transitionRunningSessionStatusIfNoPendingWakeups(
    "00000000-0000-4000-8000-000000000001",
    "blocked",
    { errorMessage: "boom" },
    makeFakeExecutor([])
  )
  assert.equal(updatedBlocked, false)

  assert.equal(executed.length, 2)
  for (const q of executed) {
    assert.match(q.sql, /update "sessions"/i)
    assert.match(q.sql, /"status" = \$\d+/i)
    assert.match(
      q.sql,
      /not exists \(select 1( as "one")? from "session_wakeups"/i
    )
    assert.match(q.sql, /"session_id" = \$\d+ and "status" = \$\d+/i)
    assert.ok(q.parameters.includes("running"))
    assert.ok(q.parameters.includes("pending"))
  }
})
