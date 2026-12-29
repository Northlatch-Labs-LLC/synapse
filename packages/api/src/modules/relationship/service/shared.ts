import { v4 as uuidv4 } from "uuid"
import type {
  ContactHubEntryRecord,
  RelationshipActorSummaryRecord,
  RelationshipMemberSummaryRecord,
  RelationshipRemoteAgentSummaryRecord,
} from "../presenter.js"
import {
  ACTOR_ROLES,
  CONTACT_DIRECT_STATE,
  CONTACT_HUB_KIND,
  RELATIONSHIP_PROFILE_SUBJECT_TYPE,
  SUBJECT_KIND,
  type ActorRole,
  type ContactTargetType,
  type RelationshipApprovalMode,
  type SubjectRef,
} from "@synapse/shared"
import { getFileUrlById } from "../../files/service.js"
import { upsertAccessSubjectDefault } from "../../access/guards.js"
import * as repo from "../repo.js"

/**
 * P1b: translate a relationship target type (`member` | `actor` | `remote_agent`)
 * into a SubjectRef. Used by friend_entries / friend_requests / relationship_profiles
 * to populate their `*_subject_id` columns.
 */
export function buildRelationshipPeerSubjectRef(input: {
  peerType: ContactTargetType
  peerWorkspaceMemberId?: string | null
  peerActorId?: string | null
  peerRemoteAgentId?: string | null
}): SubjectRef {
  switch (input.peerType) {
    case "workspace_member":
      if (!input.peerWorkspaceMemberId) {
        throw new Error("peerWorkspaceMemberId required for member peer type")
      }
      return {
        kind: SUBJECT_KIND.WORKSPACE_MEMBER,
        workspaceMemberId: input.peerWorkspaceMemberId,
      }
    case "actor":
      if (!input.peerActorId) {
        throw new Error("peerActorId required for actor peer type")
      }
      return { kind: SUBJECT_KIND.ACTOR, actorId: input.peerActorId }
    case "remote_agent":
      if (!input.peerRemoteAgentId) {
        throw new Error("peerRemoteAgentId required for remote_agent peer type")
      }
      return {
        kind: SUBJECT_KIND.REMOTE_AGENT,
        remoteAgentId: input.peerRemoteAgentId,
      }
  }
}

export function subjectKindToRelationshipPeerType(
  kind: SubjectRef["kind"]
): ContactTargetType {
  switch (kind) {
    case SUBJECT_KIND.WORKSPACE_MEMBER:
      return "workspace_member"
    case SUBJECT_KIND.ACTOR:
      return "actor"
    case SUBJECT_KIND.REMOTE_AGENT:
      return "remote_agent"
    default:
      throw new Error(`Unsupported subject kind for relationship peer: ${kind}`)
  }
}

export type ApprovalMode = RelationshipApprovalMode

export type WorkspaceSummary = {
  id: string
  name: string
  slug: string
}

export type WorkspaceMemberSummary = RelationshipMemberSummaryRecord
export type ActorSummary = RelationshipActorSummaryRecord
export type RemoteAgentSummary = RelationshipRemoteAgentSummaryRecord
export type ContactHubEntry = ContactHubEntryRecord

export const IDENTITY_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{3,31})$/

export function isUniqueViolation(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  )
}

export function normalizeIdentityId(value: string) {
  return value.trim().toLowerCase()
}

export function validateIdentityId(value: string) {
  const normalized = normalizeIdentityId(value)
  if (!IDENTITY_ID_PATTERN.test(normalized)) {
    throw new Error(
      "Identity ID must be 4-32 characters using letters, numbers, dot, underscore, or hyphen."
    )
  }
  return normalized
}

export function workspaceSummary(row: {
  workspaceId?: string
  workspaceName?: string
  workspaceSlug?: string
  id?: string
  name?: string
  slug?: string
}) {
  return {
    id: row.workspaceId || row.id || "",
    name: row.workspaceName || row.name || "Unknown workspace",
    slug: row.workspaceSlug || row.slug || "",
  }
}

export function asActorRole(value: string | null | undefined): ActorRole {
  if (value && (ACTOR_ROLES as readonly string[]).includes(value)) {
    return value as ActorRole
  }
  throw new Error(`Unexpected actor role: ${value ?? "<empty>"}`)
}

export async function getWorkspaceById(
  workspaceId: string
): Promise<WorkspaceSummary | null> {
  const row = await repo.selectWorkspaceById(workspaceId)
  return row ? workspaceSummary(row) : null
}

export async function getWorkspaceMemberSummaryByUser(
  workspaceId: string,
  userId: string
): Promise<WorkspaceMemberSummary | null> {
  const row = await repo.selectWorkspaceMemberSummaryByUser(workspaceId, userId)
  if (!row) return null
  return {
    workspace: workspaceSummary(row),
    workspaceMemberId: row.workspaceMemberId,
    userId: row.userId,
    trustLevel: row.trustLevel,
    name: row.name,
    email: row.email,
    avatarFileId: row.avatarFileId,
  }
}

export async function getWorkspaceMemberSummaryById(
  workspaceMemberId: string
): Promise<WorkspaceMemberSummary | null> {
  const row = await repo.selectWorkspaceMemberSummaryById(workspaceMemberId)
  if (!row) return null
  return {
    workspace: workspaceSummary(row),
    workspaceMemberId: row.workspaceMemberId,
    userId: row.userId,
    trustLevel: row.trustLevel,
    name: row.name,
    email: row.email,
    avatarFileId: row.avatarFileId,
  }
}

export async function getMemberRelationshipProfileRow(
  workspaceMemberId: string
) {
  const subjectId = await upsertAccessSubjectDefault({
    kind: SUBJECT_KIND.WORKSPACE_MEMBER,
    workspaceMemberId: workspaceMemberId,
  })
  const row = await repo.selectMemberRelationshipProfileBySubjectId(subjectId)
  if (!row) {
    throw new Error("Relationship profile not found")
  }
  return row
}

export async function getActorSummary(
  actorId: string
): Promise<ActorSummary | null> {
  const row = await repo.selectActorSummaryRow(actorId)
  if (!row) return null
  const requiresContactApproval =
    await repo.deriveRequiresContactApprovalDefault(
      "actor",
      row.actorId,
      row.workspaceId
    )
  return {
    workspace: workspaceSummary(row),
    actorId: row.actorId,
    displayName: row.displayName,
    title: row.title,
    role: asActorRole(row.role),
    avatarFileId: row.avatarFileId,
    avatarEmoji: row.avatarEmoji,
    requiresContactApproval,
    isPublicShared: Boolean(row.isPublicShared),
  }
}

export async function getRemoteAgentSummary(
  remoteAgentId: string
): Promise<RemoteAgentSummary | null> {
  const row = await repo.selectRemoteAgentSummaryRow(remoteAgentId)
  if (!row) return null
  const requiresContactApproval =
    await repo.deriveRequiresContactApprovalDefault(
      "remote_agent",
      row.remoteAgentId,
      row.workspaceId
    )
  return {
    workspace: workspaceSummary(row),
    remoteAgentId: row.remoteAgentId,
    displayName: row.displayName,
    title: row.title,
    runtimeKind: row.runtimeKind,
    avatarFileId: row.avatarFileId,
    avatarEmoji: row.avatarEmoji,
    requiresContactApproval,
    isPublicShared: Boolean(row.isPublicShared),
  }
}

export function mapMemberFriendEntry(params: {
  entryId: string
  peer: WorkspaceMemberSummary
  conversationId?: string
}): ContactHubEntry {
  return {
    kind: CONTACT_HUB_KIND.FRIEND_MEMBER,
    id: params.entryId,
    targetType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.MEMBER,
    title: params.peer.name || params.peer.email || "Unknown member",
    subtitle: `${params.peer.workspace.name} · ${params.peer.email}`,
    avatarUrl: params.peer.avatarFileId
      ? getFileUrlById(params.peer.avatarFileId)
      : undefined,
    workspace: params.peer.workspace,
    workspaceMemberId: params.peer.workspaceMemberId,
    userId: params.peer.userId,
    relationLabel: "Friend",
    directState: params.conversationId
      ? {
          status: CONTACT_DIRECT_STATE.EXISTING,
          conversationId: params.conversationId,
        }
      : { status: CONTACT_DIRECT_STATE.AVAILABLE },
  }
}

export function mapActorFriendEntry(params: {
  entryId: string
  actor: ActorSummary
  conversationId?: string
}): ContactHubEntry {
  return {
    kind: CONTACT_HUB_KIND.FRIEND_ACTOR,
    id: params.entryId,
    targetType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.ACTOR,
    title: params.actor.displayName,
    subtitle: `${params.actor.workspace.name} · ${params.actor.title}`,
    avatarUrl: params.actor.avatarFileId
      ? getFileUrlById(params.actor.avatarFileId)
      : undefined,
    avatarEmoji: params.actor.avatarEmoji || undefined,
    workspace: params.actor.workspace,
    actorId: params.actor.actorId,
    relationLabel: "Friend",
    directState: params.conversationId
      ? {
          status: CONTACT_DIRECT_STATE.EXISTING,
          conversationId: params.conversationId,
        }
      : { status: CONTACT_DIRECT_STATE.AVAILABLE },
  }
}

export function mapRemoteAgentFriendEntry(params: {
  entryId: string
  remoteAgent: RemoteAgentSummary
  conversationId?: string
}): ContactHubEntry {
  return {
    kind: CONTACT_HUB_KIND.FRIEND_REMOTE_AGENT,
    id: params.entryId,
    targetType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.REMOTE_AGENT,
    title: params.remoteAgent.displayName,
    subtitle: `${params.remoteAgent.workspace.name} · ${params.remoteAgent.title}`,
    avatarUrl: params.remoteAgent.avatarFileId
      ? getFileUrlById(params.remoteAgent.avatarFileId)
      : undefined,
    avatarEmoji: params.remoteAgent.avatarEmoji || undefined,
    workspace: params.remoteAgent.workspace,
    remoteAgentId: params.remoteAgent.remoteAgentId,
    relationLabel: "Friend",
    directState: params.conversationId
      ? {
          status: CONTACT_DIRECT_STATE.EXISTING,
          conversationId: params.conversationId,
        }
      : { status: CONTACT_DIRECT_STATE.AVAILABLE },
  }
}

export function mapWorkspaceMemberEntry(params: {
  member: WorkspaceMemberSummary
  conversationId?: string
}): ContactHubEntry {
  return {
    kind: CONTACT_HUB_KIND.WORKSPACE_MEMBER,
    id: params.member.workspaceMemberId,
    targetType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.MEMBER,
    title: params.member.name || params.member.email || "Unknown member",
    subtitle: `${params.member.email} · ${params.member.trustLevel || "member"}`,
    avatarUrl: params.member.avatarFileId
      ? getFileUrlById(params.member.avatarFileId)
      : undefined,
    workspace: params.member.workspace,
    workspaceMemberId: params.member.workspaceMemberId,
    userId: params.member.userId,
    relationLabel: "Workspace member",
    directState: params.conversationId
      ? {
          status: CONTACT_DIRECT_STATE.EXISTING,
          conversationId: params.conversationId,
        }
      : { status: CONTACT_DIRECT_STATE.AVAILABLE },
  }
}

export function mapWorkspaceActorEntry(params: {
  actor: ActorSummary
  conversationId?: string
  accessState: ContactHubEntry["directState"]["status"]
}): ContactHubEntry {
  return {
    kind: CONTACT_HUB_KIND.WORKSPACE_ACTOR,
    id: params.actor.actorId,
    targetType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.ACTOR,
    title: params.actor.displayName,
    subtitle: params.actor.title,
    avatarUrl: params.actor.avatarFileId
      ? getFileUrlById(params.actor.avatarFileId)
      : undefined,
    avatarEmoji: params.actor.avatarEmoji || undefined,
    workspace: params.actor.workspace,
    actorId: params.actor.actorId,
    relationLabel: "Workspace actor",
    directState:
      params.accessState === CONTACT_DIRECT_STATE.EXISTING
        ? {
            status: CONTACT_DIRECT_STATE.EXISTING,
            conversationId: params.conversationId,
          }
        : { status: params.accessState },
  }
}

export function mapWorkspaceRemoteAgentEntry(params: {
  remoteAgent: RemoteAgentSummary
  conversationId?: string
  accessState: ContactHubEntry["directState"]["status"]
}): ContactHubEntry {
  return {
    kind: CONTACT_HUB_KIND.WORKSPACE_REMOTE_AGENT,
    id: params.remoteAgent.remoteAgentId,
    targetType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.REMOTE_AGENT,
    title: params.remoteAgent.displayName,
    subtitle: params.remoteAgent.title,
    avatarUrl: params.remoteAgent.avatarFileId
      ? getFileUrlById(params.remoteAgent.avatarFileId)
      : undefined,
    avatarEmoji: params.remoteAgent.avatarEmoji || undefined,
    workspace: params.remoteAgent.workspace,
    remoteAgentId: params.remoteAgent.remoteAgentId,
    relationLabel: "Workspace agent",
    directState:
      params.accessState === CONTACT_DIRECT_STATE.EXISTING
        ? {
            status: CONTACT_DIRECT_STATE.EXISTING,
            conversationId: params.conversationId,
          }
        : { status: params.accessState },
  }
}

export async function ensureRelationshipProfile(params: {
  workspaceId: string
  createdByWorkspaceMemberId: string
  subjectType: ContactTargetType
  subjectWorkspaceMemberId?: string
  subjectActorId?: string
  subjectRemoteAgentId?: string
}) {
  const subjectRef = buildRelationshipPeerSubjectRef({
    peerType: params.subjectType,
    peerWorkspaceMemberId: params.subjectWorkspaceMemberId,
    peerActorId: params.subjectActorId,
    peerRemoteAgentId: params.subjectRemoteAgentId,
  })
  const subjectId = await upsertAccessSubjectDefault(subjectRef)
  const existing = await repo.selectRelationshipProfileByWorkspaceAndSubject(
    params.workspaceId,
    subjectId
  )
  if (existing) return existing

  const inserted = await repo.insertRelationshipProfile({
    workspaceId: params.workspaceId,
    subjectId: subjectId,
    qrToken: uuidv4(),
    createdByWorkspaceMemberId: params.createdByWorkspaceMemberId,
  })
  if (!inserted) {
    throw new Error("Failed to create relationship profile")
  }
  return inserted
}
