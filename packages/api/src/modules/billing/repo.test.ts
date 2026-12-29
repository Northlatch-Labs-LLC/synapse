/**
 * Unit tests for billing/repo.ts durable Stripe webhook event claim query.
 */
import assert from "node:assert/strict"
import test from "node:test"
import type { Executor } from "../../infrastructure/database/kysely.js"
import { claimStripeWebhookEvent } from "./repo.js"

function makeFakeExecutor(returnRow: { eventId: string } | undefined) {
  let capturedTable: string | undefined
  let capturedValues: Record<string, unknown> | undefined
  let capturedConflictCol: string | undefined
  let capturedReturning: string | undefined

  const executor = {
    insertInto(table: string) {
      capturedTable = table
      return {
        values(vals: Record<string, unknown>) {
          capturedValues = vals
          return {
            onConflict(cb: (oc: any) => any) {
              cb({
                column(col: string) {
                  capturedConflictCol = col
                  return { doNothing: () => ({}) }
                },
              })
              return {
                returning(col: string) {
                  capturedReturning = col
                  return {
                    async executeTakeFirst() {
                      return returnRow
                    },
                  }
                },
              }
            },
          }
        },
      }
    },
  } as unknown as Executor

  return {
    executor,
    getCaptured: () => ({
      capturedTable,
      capturedValues,
      capturedConflictCol,
      capturedReturning,
    }),
  }
}

test("claimStripeWebhookEvent returns true on first insert and targets stripeWebhookEvents", async () => {
  const { executor, getCaptured } = makeFakeExecutor({ eventId: "evt_new" })
  const claimed = await claimStripeWebhookEvent(
    "evt_new",
    "checkout.session.completed",
    executor
  )
  assert.equal(claimed, true)
  assert.deepEqual(getCaptured(), {
    capturedTable: "stripeWebhookEvents",
    capturedValues: {
      eventId: "evt_new",
      eventType: "checkout.session.completed",
    },
    capturedConflictCol: "eventId",
    capturedReturning: "eventId",
  })
})

test("claimStripeWebhookEvent returns false when ON CONFLICT DO NOTHING returns no row", async () => {
  const { executor } = makeFakeExecutor(undefined)
  const claimed = await claimStripeWebhookEvent(
    "evt_dup",
    "customer.subscription.updated",
    executor
  )
  assert.equal(claimed, false)
})
