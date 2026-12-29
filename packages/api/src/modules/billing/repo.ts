import { sql } from "kysely"
import {
  db,
  withDbTransaction,
  type Executor,
} from "../../infrastructure/database/kysely.js"
import type {
  BillingPlanId,
  BillingSubscriptionStatus,
} from "@synapse/shared/schemas"

/**
 * Billing persistence. House rule: SQL lives only in repo*.ts files.
 * The subscription row is created lazily — workspaces without one are "free".
 */

export interface WorkspaceSubscriptionRow {
  workspaceId: string
  plan: BillingPlanId
  status: BillingSubscriptionStatus
  stripeCustomerId: string | null
  stripeSubscriptionId: string | null
  stripePriceId: string | null
  seatQuantity: number
  currentPeriodStart: Date | null
  currentPeriodEnd: Date | null
  cancelAtPeriodEnd: boolean
}

export async function selectSubscription(
  workspaceId: string,
  executor: Executor = db
): Promise<WorkspaceSubscriptionRow | undefined> {
  const row = await executor
    .selectFrom("workspaceSubscriptions")
    .selectAll()
    .where("workspaceId", "=", workspaceId)
    .executeTakeFirst()
  return (row as unknown as WorkspaceSubscriptionRow) || undefined
}

export async function selectSubscriptionOn(
  executor: Executor,
  workspaceId: string
): Promise<WorkspaceSubscriptionRow | undefined> {
  const row = await executor
    .selectFrom("workspaceSubscriptions")
    .selectAll()
    .where("workspaceId", "=", workspaceId)
    .executeTakeFirst()
  return (row as unknown as WorkspaceSubscriptionRow) || undefined
}

export async function upsertSubscription(
  input: Omit<
    WorkspaceSubscriptionRow,
    "currentPeriodStart" | "currentPeriodEnd"
  > & {
    currentPeriodStart: Date | null
    currentPeriodEnd: Date | null
  },
  executor: Executor = db
): Promise<void> {
  await executor
    .insertInto("workspaceSubscriptions")
    .values({
      workspaceId: input.workspaceId,
      plan: input.plan,
      status: input.status,
      stripeCustomerId: input.stripeCustomerId,
      stripeSubscriptionId: input.stripeSubscriptionId,
      stripePriceId: input.stripePriceId,
      seatQuantity: input.seatQuantity,
      currentPeriodStart: input.currentPeriodStart,
      currentPeriodEnd: input.currentPeriodEnd,
      cancelAtPeriodEnd: input.cancelAtPeriodEnd,
    })
    .onConflict((oc) =>
      oc.column("workspaceId").doUpdateSet({
        plan: input.plan,
        status: input.status,
        stripeCustomerId: input.stripeCustomerId,
        stripeSubscriptionId: input.stripeSubscriptionId,
        stripePriceId: input.stripePriceId,
        seatQuantity: input.seatQuantity,
        currentPeriodStart: input.currentPeriodStart,
        currentPeriodEnd: input.currentPeriodEnd,
        cancelAtPeriodEnd: input.cancelAtPeriodEnd,
      })
    )
    .execute()
}

export async function ensureFreeSubscriptionRow(
  workspaceId: string
): Promise<void> {
  await db
    .insertInto("workspaceSubscriptions")
    .values({ workspaceId, plan: "free", status: "active", seatQuantity: 1 })
    .onConflict((oc) => oc.column("workspaceId").doNothing())
    .execute()
}

export async function selectWorkspaceOwner(
  workspaceId: string
): Promise<
  { ownerId: string; name: string; ownerEmail: string | null } | undefined
> {
  const row = await db
    .selectFrom("workspacesLive as w")
    .innerJoin("users as owner", "owner.id", "w.ownerId")
    .select([
      "w.ownerId as ownerId",
      "w.name as name",
      "owner.email as ownerEmail",
    ])
    .where("w.id", "=", workspaceId)
    .where("w.deletedAt", "is", null)
    .executeTakeFirst()
  return row as
    | { ownerId: string; name: string; ownerEmail: string | null }
    | undefined
}

export interface WorkspaceUsageRow {
  members: number
  actors: number
}

export async function selectWorkspaceUsage(
  workspaceId: string
): Promise<WorkspaceUsageRow> {
  const result = await sql<{ members: string; actors: string }>`
    SELECT
      (SELECT COUNT(*) FROM workspace_members
        WHERE workspace_id = ${workspaceId}
          AND status = 'active')::text AS members,
      (SELECT COUNT(*) FROM workspace_resources_live
        WHERE workspace_id = ${workspaceId}
          AND kind = 'actor'
          AND status = 'active'
          AND deleted_at IS NULL)::text AS actors
  `.execute(db)
  const row = result.rows[0]
  return {
    members: Number(row?.members ?? 0),
    actors: Number(row?.actors ?? 0),
  }
}

/**
 * Active-member count on a caller-supplied executor (db OR an open
 * transaction). Same predicate as the `members` column of
 * {@link selectWorkspaceUsage} — enforcement points that must count inside a
 * transaction (invite redemption) use this so the check is not check-then-act
 * against concurrent redemptions.
 */
export async function countActiveMembersOn(
  executor: Executor,
  workspaceId: string
): Promise<number> {
  const result = await sql<{ members: string }>`
    SELECT COUNT(*)::text AS members
    FROM workspace_members
    WHERE workspace_id = ${workspaceId}
      AND status = 'active'
  `.execute(executor)
  return Number(result.rows[0]?.members ?? 0)
}

export async function withBillingTransaction<T>(
  fn: (trx: Executor) => Promise<T>
): Promise<T> {
  return withDbTransaction(fn)
}

/**
 * Atomically claim a Stripe webhook event ID for processing.
 * Returns true if this caller inserted the row (first time seeing eventId),
 * false if the eventId was already recorded (duplicate).
 */
export async function claimStripeWebhookEvent(
  eventId: string,
  eventType: string,
  executor: Executor = db
): Promise<boolean> {
  const inserted = await executor
    .insertInto("stripeWebhookEvents")
    .values({
      eventId,
      eventType,
    })
    .onConflict((oc) => oc.column("eventId").doNothing())
    .returning("eventId")
    .executeTakeFirst()
  return Boolean(inserted?.eventId)
}

/**
 * Plan-limit gate used by enforcement points (invite / actor install).
 * Throws nothing; returns a violation descriptor the caller maps to 402.
 */
export async function checkPlanLimit(
  workspaceId: string,
  limit: "members" | "actors",
  limits: { maxActors: number; maxMembers: number; plan: BillingPlanId }
): Promise<
  { exceeded: true; current: number; max: number } | { exceeded: false }
> {
  const usage = await selectWorkspaceUsage(workspaceId)
  const current = limit === "members" ? usage.members : usage.actors
  const max = limit === "members" ? limits.maxMembers : limits.maxActors
  if (max < 0) return { exceeded: false }
  return current >= max ? { exceeded: true, current, max } : { exceeded: false }
}
