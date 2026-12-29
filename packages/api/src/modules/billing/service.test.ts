/**
 * Unit tests for billing webhook deduplication and subscription sync state
 * machine. Uses node:test mock.module to simulate PostgreSQL transaction +
 * ON CONFLICT DO NOTHING semantics without a live Postgres instance.
 */
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { afterEach, beforeEach, mock, test } from "node:test"
import { fileURLToPath } from "node:url"

const spec = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))

const WEBHOOK_SECRET = "whsec_test_billing_secret"
const seenEvents = new Map<string, string>()
const upsertCalls: Array<Record<string, unknown>> = []
let failNextUpsert = false
let transactionCount = 0

mock.module(spec("./repo.ts"), {
  namedExports: {
    async withBillingTransaction<T>(
      fn: (trx: unknown) => Promise<T>
    ): Promise<T> {
      transactionCount++
      // Snapshot seenEvents to simulate PostgreSQL transaction rollback on throw.
      const snapshot = new Map(seenEvents)
      const fakeTrx = { __txId: transactionCount }
      try {
        return await fn(fakeTrx)
      } catch (err) {
        seenEvents.clear()
        for (const [k, v] of snapshot) {
          seenEvents.set(k, v)
        }
        throw err
      }
    },
    async claimStripeWebhookEvent(
      eventId: string,
      eventType: string
    ): Promise<boolean> {
      if (seenEvents.has(eventId)) {
        return false
      }
      seenEvents.set(eventId, eventType)
      return true
    },
    async selectSubscription() {
      return undefined
    },
    async selectSubscriptionOn() {
      return undefined
    },
    async upsertSubscription(input: Record<string, unknown>) {
      if (failNextUpsert) {
        failNextUpsert = false
        throw new Error("simulated db failure")
      }
      upsertCalls.push(input)
    },
    async ensureFreeSubscriptionRow() {},
    async selectWorkspaceOwner() {
      return undefined
    },
    async selectWorkspaceUsage() {
      return { members: 1, actors: 0 }
    },
    async countActiveMembersOn() {
      return 1
    },
    async checkPlanLimit() {
      return { exceeded: false }
    },
  },
})

const { handleWebhook, deriveMemberCap } = await import("./service.js")

function signPayload(payload: string): string {
  const ts = Math.floor(Date.now() / 1000)
  const mac = createHmac("sha256", WEBHOOK_SECRET)
    .update(`${ts}.${payload}`)
    .digest("hex")
  return `t=${ts},v1=${mac}`
}

const savedEnv = { ...process.env }

beforeEach(() => {
  seenEvents.clear()
  upsertCalls.length = 0
  failNextUpsert = false
  transactionCount = 0
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET
  process.env.STRIPE_API_KEY = "sk_test_123"
  process.env.STRIPE_PRICE_PRO = "price_pro"
  process.env.STRIPE_PRICE_TEAM = "price_team"
})

afterEach(() => {
  process.env = { ...savedEnv }
})

test("handleWebhook deduplicates repeated Stripe event IDs via durable store", async () => {
  const event = {
    id: "evt_dedupe_1",
    type: "customer.subscription.updated",
    data: {
      object: {
        id: "sub_123",
        customer: "cus_123",
        status: "active",
        metadata: { workspaceId: "ws_1" },
        items: {
          data: [
            {
              price: { id: "price_pro" },
              quantity: 1,
              current_period_start: 1_700_000_000,
              current_period_end: 1_702_592_000,
            },
          ],
        },
        cancel_at_period_end: false,
      },
    },
  }
  const rawBody = JSON.stringify(event)
  const sig = signPayload(rawBody)

  const first = await handleWebhook({
    rawBody,
    signatureHeader: sig,
    event,
  })
  assert.deepEqual(first, { received: true })
  assert.equal(upsertCalls.length, 1)
  assert.equal(upsertCalls[0]?.plan, "pro")
  assert.equal(seenEvents.get("evt_dedupe_1"), "customer.subscription.updated")

  // Second delivery with the same event ID must be ignored without upserting.
  const second = await handleWebhook({
    rawBody,
    signatureHeader: sig,
    event,
  })
  assert.deepEqual(second, { received: true })
  assert.equal(upsertCalls.length, 1)
})

test("handleWebhook rolls back event claim when processing fails so retries succeed", async () => {
  const event = {
    id: "evt_retry_1",
    type: "checkout.session.completed",
    data: {
      object: {
        subscription: "sub_retry",
        customer: "cus_retry",
        metadata: { workspaceId: "ws_retry" },
      },
    },
  }
  const rawBody = JSON.stringify(event)
  const sig = signPayload(rawBody)

  failNextUpsert = true
  await assert.rejects(
    () =>
      handleWebhook({
        rawBody,
        signatureHeader: sig,
        event,
      }),
    /simulated db failure/
  )
  // Transaction rolled back: event_id was not committed.
  assert.equal(seenEvents.has("evt_retry_1"), false)
  assert.equal(upsertCalls.length, 0)

  // Retry succeeds and records the event.
  const retried = await handleWebhook({
    rawBody,
    signatureHeader: sig,
    event,
  })
  assert.deepEqual(retried, { received: true })
  assert.equal(seenEvents.get("evt_retry_1"), "checkout.session.completed")
  assert.equal(upsertCalls.length, 1)
})

test("handleWebhook rejects invalid signature before touching DB", async () => {
  const event = {
    id: "evt_bad_sig",
    type: "checkout.session.completed",
    data: { object: {} },
  }
  await assert.rejects(
    () =>
      handleWebhook({
        rawBody: JSON.stringify(event),
        signatureHeader: "t=123,v1=deadbeef",
        event,
      }),
    /Invalid webhook signature/
  )
  assert.equal(transactionCount, 0)
  assert.equal(seenEvents.size, 0)
})

test("deriveMemberCap honors active/trialing status and team seatQuantity", () => {
  assert.deepEqual(
    deriveMemberCap({ plan: "pro", status: "active", seatQuantity: 1 }),
    { plan: "pro", max: 10 }
  )
  assert.deepEqual(
    deriveMemberCap({ plan: "pro", status: "canceled", seatQuantity: 1 }),
    { plan: "free", max: 3 }
  )
  assert.deepEqual(
    deriveMemberCap({ plan: "team", status: "trialing", seatQuantity: 7 }),
    { plan: "team", max: 7 }
  )
})
