import crypto from "node:crypto"
import { sql } from "kysely"
import type { WorkspaceInvitesTrustLevel } from "../../../infrastructure/database/generated/db.js"
import {
  db,
  withDbTransaction,
  type DatabaseTransaction,
  type TableRow,
} from "../../../infrastructure/database/kysely.js"
import { parseInstantString } from "../../../infrastructure/datetime.js"
import type { Timestamp } from "@synapse/shared"
import { assignOfficialChiefActorPreference } from "../service.js"
import { enforceMemberCapOn } from "../../billing/service.js"

/**
 * Invite data-access layer. The ONLY invite file allowed to touch
 * `generated/db` / `TableRow` / SQL (guard-layering r1/r2/r4). Returns DB
 * records (camelCase, Date instants) — the presenter turns these into the
 * app-facing `WorkspaceInviteView`.
 */

export type WorkspaceInviteRecord = TableRow<"workspaceInvites">

export type WorkspaceInviteWithWorkspaceNameRecord = WorkspaceInviteRecord & {
  workspaceName: string | null
}

export type WorkspaceInviteRedeemRecord = {
  workspaceId: string
  workspaceName: string | null
  trustLevel: WorkspaceInvitesTrustLevel
}

export function generateInviteToken(): string {
  return crypto.randomBytes(6).toString("base64url").slice(0, 8)
}

export async function insertInvite(input: {
  workspaceId: string
  createdByWorkspaceMemberId: string
  trustLevel?: WorkspaceInvitesTrustLevel
  maxUses?: number
  expiresAt?: Timestamp
}): Promise<WorkspaceInviteRecord | undefined> {
  return db
    .insertInto("workspaceInvites")
    .values({
      workspaceId: input.workspaceId,
      token: generateInviteToken(),
      createdByWorkspaceMemberId: input.createdByWorkspaceMemberId,
      trustLevel: input.trustLevel || "member",
      maxUses: input.maxUses ?? null,
      expiresAt: input.expiresAt ? parseInstantString(input.expiresAt) : null,
    })
    .returningAll()
    .executeTakeFirst()
}

export async function findInviteWithWorkspaceName(
  token: string
): Promise<WorkspaceInviteWithWorkspaceNameRecord | undefined> {
  return db
    .selectFrom("workspaceInvites as wi")
    .innerJoin("workspaces as w", "w.id", "wi.workspaceId")
    .selectAll("wi")
    .select("w.name as workspaceName")
    .where("wi.token", "=", token)
    .where("w.deletedAt", "is", null)
    .executeTakeFirst()
}

export async function listActiveInvitesByWorkspace(
  workspaceId: string
): Promise<WorkspaceInviteRecord[]> {
  return db
    .selectFrom("workspaceInvites")
    .selectAll()
    .where("workspaceId", "=", workspaceId)
    .where("isRevoked", "=", false)
    .orderBy("createdAt", "desc")
    .execute()
}

export async function updateInviteRevoked(
  inviteId: string,
  workspaceId: string
): Promise<WorkspaceInviteRecord | undefined> {
  return db
    .updateTable("workspaceInvites")
    .set({ isRevoked: true })
    .where("id", "=", inviteId)
    .where("workspaceId", "=", workspaceId)
    .returningAll()
    .executeTakeFirst()
}

/**
 * Transactional redeem: locks the invite, validates liveness, adds the member,
 * assigns the official chief actor preference, and bumps the use count.
 * Returns the joined workspace id/name + granted trust level.
 *
 * Member-cap enforcement runs INSIDE this transaction: the workspace row is
 * locked FOR UPDATE (serializing concurrent redemptions for the workspace) and
 * the plan cap is checked against a member count taken on the same trx, so a
 * workspace at its plan's seat cap rejects the redemption with
 * PlanLimitReachedError instead of over seating (mapped to 402 upstream).
 */
export async function redeemInviteTx(
  token: string,
  userId: string
): Promise<WorkspaceInviteRedeemRecord> {
  return withDbTransaction((trx) =>
    redeemInviteInTransaction(trx, token, userId)
  )
}

/** Tx-scoped redeem body; also directly testable against an outer test
 * transaction (same shape as the *InTransaction helpers elsewhere). */
export async function redeemInviteInTransaction(
  trx: DatabaseTransaction,
  token: string,
  userId: string
): Promise<WorkspaceInviteRedeemRecord> {
  const invite = await trx
    .selectFrom("workspaceInvites")
    .selectAll()
    .where("token", "=", token)
    .forUpdate()
    .executeTakeFirst()
  if (!invite) {
    throw new Error("Invite not found")
  }

  // Lock the workspace row FOR UPDATE: concurrent redemptions (possibly via
  // different invites) serialize here, so the member count below reflects
  // every committed redemption before this one — closing the check-then-act
  // window around the cap check.
  const workspace = await trx
    .selectFrom("workspaces")
    .select("name")
    .where("id", "=", invite.workspaceId)
    .where("deletedAt", "is", null)
    .forUpdate()
    .executeTakeFirst()
  if (!workspace) {
    throw new Error("Workspace not found")
  }

  if (invite.isRevoked) {
    throw new Error("Invite has been revoked")
  }
  if (invite.expiresAt) {
    // expiresAt is a DB `Date | null` column. A corrupt (Invalid) Date makes
    // `NaN < now` false (fail-open); treat unparseable as already expired
    // (fail-closed) so a garbage expiry can never let a redeem through.
    const expMs = Number.isNaN(invite.expiresAt.getTime())
      ? 0
      : invite.expiresAt.getTime()
    if (expMs < Date.now()) {
      throw new Error("Invite has expired")
    }
  }
  if (invite.maxUses !== null && invite.useCount >= invite.maxUses) {
    throw new Error("Invite has reached maximum uses")
  }

  // Single durable membership row (UNIQUE(workspace_id,user_id)): only an
  // ACTIVE member is "already a member"; a previously 'left'/'removed' row is
  // revived on redeem rather than blocking re-join. Mirrors addMemberTx.
  const memberCheck = await trx
    .selectFrom("workspaceMembers")
    .select(["id", "status"])
    .where("workspaceId", "=", invite.workspaceId)
    .where("userId", "=", userId)
    .executeTakeFirst()
  if (memberCheck?.status === "active") {
    throw new Error("Already a member of this workspace")
  }

  // Plan seat cap (free/pro static limits; team = purchased seats), counted on
  // this transaction. Checked AFTER the already-member case so a current
  // member re-redeeming still gets the precise 409, not a cap rejection.
  await enforceMemberCapOn(trx, invite.workspaceId)

  const memberRow = await trx
    .insertInto("workspaceMembers")
    .values({
      workspaceId: invite.workspaceId,
      userId: userId,
      trustLevel: invite.trustLevel,
    })
    .onConflict((oc) =>
      oc.columns(["workspaceId", "userId"]).doUpdateSet({
        status: "active",
        trustLevel: invite.trustLevel,
        leftAt: null,
        removedAt: null,
      })
    )
    .returning("id")
    .executeTakeFirst()
  if (!memberRow) {
    throw new Error("Failed to create workspace member")
  }

  await assignOfficialChiefActorPreference(
    trx,
    invite.workspaceId,
    memberRow.id
  )

  await trx
    .updateTable("workspaceInvites")
    .set({ useCount: sql`use_count + 1` })
    .where("id", "=", invite.id)
    .execute()

  return {
    workspaceId: invite.workspaceId,
    workspaceName: workspace?.name ?? null,
    trustLevel: invite.trustLevel,
  }
}
