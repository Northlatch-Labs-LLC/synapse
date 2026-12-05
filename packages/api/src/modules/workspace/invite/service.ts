import type { InviteTrustLevel } from "@synapse/shared"
import { dateToIsoInstant } from "@synapse/shared/datetime"
import { config } from "../../../config/index.js"
import {
  findInviteWithWorkspaceName,
  insertInvite,
  listActiveInvitesByWorkspace,
  redeemInviteTx,
  updateInviteRevoked,
  type WorkspaceInviteRedeemRecord,
  type WorkspaceInviteRecord,
  type WorkspaceInviteWithWorkspaceNameRecord,
} from "./repo.js"

/**
 * Invite business layer. Orchestrates use-cases and returns internal records.
 * Data access + instant serialization stay in repo / presenter (guard-layering
 * keeps DB types and time encoding out of this layer). See master plan §8.
 */

export type InvitePublicLookup =
  | { ok: true; record: WorkspaceInviteWithWorkspaceNameRecord }
  | { ok: false; reason: "not_found" | "expired" | "max_uses" }

/**
 * Finding #48 adjacent hardening: the historical defaults ("no expiry,
 * unlimited uses") turned every share link into a permanent open door, so a
 * created-without-limits invite now gets the deployment policy
 * (INVITE_TTL_DAYS, default 7d; INVITE_MAX_USES, default 100). Redemption
 * enforces both independently (redeemInviteTx) — this is the creation-side
 * default, not a duplicate check. Pure (policy passed in) so the matrix is
 * unit-testable without env/module mocking.
 */
export type InvitePolicy = { ttlDays: number; maxUses: number }

export function applyInvitePolicyDefaults(
  input: {
    maxUses?: number
    expiresInHours?: number
  },
  policy: InvitePolicy = config.invites
): { maxUses: number; expiresInHours: number } {
  return {
    maxUses: input.maxUses ?? policy.maxUses,
    expiresInHours: input.expiresInHours ?? policy.ttlDays * 24,
  }
}

export async function createInvite(input: {
  workspaceId: string
  createdByWorkspaceMemberId: string
  trustLevel?: InviteTrustLevel
  maxUses?: number
  /**
   * Relative TTL in hours. The absolute `expires_at` is derived here from the
   * SERVER clock — the client clock is never trusted to mint an authoritative
   * expiry. Omitted (and maxUses omitted) values fall back to the deployment
   * invite policy (applyInvitePolicyDefaults) — invites are never unlimited.
   */
  expiresInHours?: number
}): Promise<WorkspaceInviteRecord | null> {
  const defaults = applyInvitePolicyDefaults({
    maxUses: input.maxUses,
    expiresInHours: input.expiresInHours,
  })
  const { expiresInHours, ...rest } = input
  const expiresAt = dateToIsoInstant(
    new Date(Date.now() + defaults.expiresInHours * 3_600_000)
  )
  return (
    (await insertInvite({ ...rest, maxUses: defaults.maxUses, expiresAt })) ??
    null
  )
}

export async function listWorkspaceInvites(
  workspaceId: string
): Promise<WorkspaceInviteRecord[]> {
  return listActiveInvitesByWorkspace(workspaceId)
}

export async function revokeInvite(
  inviteId: string,
  workspaceId: string
): Promise<WorkspaceInviteRecord | null> {
  return (await updateInviteRevoked(inviteId, workspaceId)) ?? null
}

/**
 * Public (unauthenticated) invite info lookup. Validates liveness as a business
 * rule and returns a discriminated result the controller maps to HTTP status.
 */
export async function getPublicInviteInfo(
  token: string
): Promise<InvitePublicLookup> {
  const record = await findInviteWithWorkspaceName(token)
  if (!record || record.isRevoked) return { ok: false, reason: "not_found" }
  if (record.expiresAt) {
    // expiresAt is a DB `Date | null` column. A corrupt (Invalid) Date makes
    // `NaN < now` false (fail-open); treat unparseable as already expired
    // (fail-closed) so a garbage expiry can never grant access.
    const expMs = Number.isNaN(record.expiresAt.getTime())
      ? 0
      : record.expiresAt.getTime()
    if (expMs < Date.now()) {
      return { ok: false, reason: "expired" }
    }
  }
  if (record.maxUses !== null && record.useCount >= record.maxUses) {
    return { ok: false, reason: "max_uses" }
  }
  return { ok: true, record }
}

export async function redeemInvite(
  token: string,
  userId: string
): Promise<WorkspaceInviteRedeemRecord> {
  return redeemInviteTx(token, userId)
}

// Re-export so existing in-module importers (e.g. service.ts seeding paths) keep
// a single entry point for the invite record type without reaching into repo.
export type { WorkspaceInviteRecord, WorkspaceInviteWithWorkspaceNameRecord }
