import type { RelationshipProfileRecord } from "../presenter.js"
import {
  RELATIONSHIP_APPROVAL_MODE,
  RELATIONSHIP_PROFILE_SUBJECT_TYPE,
} from "@synapse/shared"
import { authorizeActionDefault } from "../../access/guards.js"
import { getWorkspaceMemberIdentity } from "../../chat/workspace-identity.js"
import * as repo from "../repo.js"
import {
  type ApprovalMode,
  isUniqueViolation,
  validateIdentityId,
  ensureRelationshipProfile,
  getWorkspaceMemberSummaryById,
  getActorSummary,
  getRemoteAgentSummary,
} from "./shared.js"
import {
  findExistingFriendEntry,
  findPendingFriendRequest,
  createFriendRequest,
  createOrApproveFriendship,
} from "./friends.js"

export async function resolveMemberRelationshipProfile(params: {
  workspaceId: string
  userId: string
  viewerWorkspaceMemberId: string
  profile: {
    id: string
    workspaceId: string
    subjectType: string
    subjectWorkspaceMemberId: string | null
    approvalMode: ApprovalMode
  }
}) {
  if (
    !params.profile.subjectWorkspaceMemberId ||
    params.profile.subjectWorkspaceMemberId === params.viewerWorkspaceMemberId
  ) {
    return { outcome: "self_scan" as const }
  }

  const member = await getWorkspaceMemberSummaryById(
    params.profile.subjectWorkspaceMemberId
  )
  if (!member) {
    throw new Error("Relationship profile target not found")
  }

  if (params.profile.workspaceId === params.workspaceId) {
    return {
      outcome: "same_workspace_member" as const,
      contact: {
        kind: "workspace-member" as const,
        id: member.workspaceMemberId,
      },
    }
  }

  const existingFriend = await findExistingFriendEntry({
    workspaceId: params.workspaceId,
    ownerWorkspaceMemberId: params.viewerWorkspaceMemberId,
    peerType: "workspace_member",
    peerWorkspaceMemberId: params.profile.subjectWorkspaceMemberId,
  })
  if (existingFriend) {
    return {
      outcome: "friend_active" as const,
      contact: {
        kind: "friend-member" as const,
        id: existingFriend.id,
      },
    }
  }

  if (params.profile.approvalMode === RELATIONSHIP_APPROVAL_MODE.AUTO) {
    await createOrApproveFriendship({
      requesterWorkspaceMemberId: params.viewerWorkspaceMemberId,
      targetType: "workspace_member",
      targetWorkspaceMemberId: params.profile.subjectWorkspaceMemberId,
    })
    const entry = await findExistingFriendEntry({
      workspaceId: params.workspaceId,
      ownerWorkspaceMemberId: params.viewerWorkspaceMemberId,
      peerType: "workspace_member",
      peerWorkspaceMemberId: params.profile.subjectWorkspaceMemberId,
    })
    return {
      outcome: "friend_active" as const,
      contact: entry
        ? {
            kind: "friend-member" as const,
            id: entry.id,
          }
        : undefined,
    }
  }

  const requestResult = await createFriendRequest({
    requesterWorkspaceMemberId: params.viewerWorkspaceMemberId,
    targetType: "workspace_member",
    targetWorkspaceMemberId: params.profile.subjectWorkspaceMemberId,
    profileId: params.profile.id,
  })
  return {
    outcome: requestResult.created
      ? ("friend_request_created" as const)
      : ("friend_request_pending" as const),
    requestId: requestResult.request.id,
  }
}

export async function getMemberRelationshipProfile(params: {
  workspaceId: string
  userId: string
}): Promise<RelationshipProfileRecord> {
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }
  const profile = await ensureRelationshipProfile({
    workspaceId: params.workspaceId,
    createdByWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.MEMBER,
    subjectWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
  })
  return {
    subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.MEMBER,
    approvalMode: profile.approvalMode,
    qrToken: profile.qrToken,
    identityId: profile.identityId,
    identitySearchEnabled: profile.identitySearchEnabled,
    requiresContactApproval: false,
  }
}

export async function updateMemberRelationshipProfile(params: {
  workspaceId: string
  userId: string
  approvalMode: ApprovalMode
  identityId?: string
  identitySearchEnabled?: boolean
}): Promise<RelationshipProfileRecord> {
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }
  const profile = await ensureRelationshipProfile({
    workspaceId: params.workspaceId,
    createdByWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.MEMBER,
    subjectWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
  })
  try {
    const updated = await repo.updateRelationshipProfile(profile.id, {
      approvalMode: params.approvalMode,
      identityId:
        typeof params.identityId === "string"
          ? validateIdentityId(params.identityId)
          : profile.identityId,
      identitySearchEnabled:
        typeof params.identitySearchEnabled === "boolean"
          ? params.identitySearchEnabled
          : profile.identitySearchEnabled,
    })
    if (!updated) {
      throw new Error("Failed to update relationship profile")
    }
    return {
      subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.MEMBER,
      approvalMode: updated.approvalMode,
      qrToken: updated.qrToken,
      identityId: updated.identityId,
      identitySearchEnabled: updated.identitySearchEnabled,
      requiresContactApproval: false,
    }
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new Error("This identity ID is already taken.")
    }
    throw error
  }
}

export async function getActorRelationshipProfile(params: {
  workspaceId: string
  actorId: string
  userId: string
}): Promise<RelationshipProfileRecord> {
  const actor = await getActorSummary(params.actorId)
  if (!actor || actor.workspace.id !== params.workspaceId) {
    throw new Error("Actor not found")
  }
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }
  const profile = await ensureRelationshipProfile({
    workspaceId: params.workspaceId,
    createdByWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.ACTOR,
    subjectActorId: params.actorId,
  })
  return {
    subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.ACTOR,
    approvalMode: profile.approvalMode,
    qrToken: profile.qrToken,
    identityId: profile.identityId,
    identitySearchEnabled: profile.identitySearchEnabled,
    requiresContactApproval: actor.requiresContactApproval,
    isPublicShared: actor.isPublicShared,
  }
}

export async function getRemoteAgentRelationshipProfile(params: {
  workspaceId: string
  remoteAgentId: string
  userId: string
}): Promise<RelationshipProfileRecord> {
  const remoteAgent = await getRemoteAgentSummary(params.remoteAgentId)
  if (!remoteAgent || remoteAgent.workspace.id !== params.workspaceId) {
    throw new Error("Remote agent not found")
  }
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }
  const profile = await ensureRelationshipProfile({
    workspaceId: params.workspaceId,
    createdByWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.REMOTE_AGENT,
    subjectRemoteAgentId: params.remoteAgentId,
  })
  return {
    subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.REMOTE_AGENT,
    approvalMode: profile.approvalMode,
    qrToken: profile.qrToken,
    identityId: profile.identityId,
    identitySearchEnabled: profile.identitySearchEnabled,
    requiresContactApproval: remoteAgent.requiresContactApproval,
    isPublicShared: remoteAgent.isPublicShared,
  }
}

export async function updateActorRelationshipProfile(params: {
  workspaceId: string
  actorId: string
  userId: string
  approvalMode: ApprovalMode
  identityId?: string
  identitySearchEnabled?: boolean
  isPublicShared?: boolean
}): Promise<RelationshipProfileRecord> {
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }
  const profile = await ensureRelationshipProfile({
    workspaceId: params.workspaceId,
    createdByWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.ACTOR,
    subjectActorId: params.actorId,
  })

  let updatedProfile
  try {
    updatedProfile = await repo.updateRelationshipProfile(profile.id, {
      approvalMode: params.approvalMode,
      identityId:
        typeof params.identityId === "string"
          ? validateIdentityId(params.identityId)
          : profile.identityId,
      identitySearchEnabled:
        typeof params.identitySearchEnabled === "boolean"
          ? params.identitySearchEnabled
          : profile.identitySearchEnabled,
    })
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new Error("This identity ID is already taken.")
    }
    throw error
  }
  if (!updatedProfile) {
    throw new Error("Failed to update relationship profile")
  }

  const actorSummary = await getActorSummary(params.actorId)
  const requiresContactApproval = actorSummary?.requiresContactApproval ?? false
  let isPublicShared = actorSummary?.isPublicShared ?? false
  if (typeof params.isPublicShared === "boolean") {
    const actorResult = await repo.updateActorPublicShared(
      params.actorId,
      params.workspaceId,
      params.isPublicShared
    )
    if (!actorResult) {
      throw new Error("Actor not found")
    }
    isPublicShared = Boolean(actorResult.isPublicShared)
  }

  return {
    subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.ACTOR,
    approvalMode: updatedProfile.approvalMode,
    qrToken: updatedProfile.qrToken,
    identityId: updatedProfile.identityId,
    identitySearchEnabled: updatedProfile.identitySearchEnabled,
    requiresContactApproval,
    isPublicShared,
  }
}

export async function updateRemoteAgentRelationshipProfile(params: {
  workspaceId: string
  remoteAgentId: string
  userId: string
  approvalMode: ApprovalMode
  identityId?: string
  identitySearchEnabled?: boolean
  isPublicShared?: boolean
}): Promise<RelationshipProfileRecord> {
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }
  const profile = await ensureRelationshipProfile({
    workspaceId: params.workspaceId,
    createdByWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.REMOTE_AGENT,
    subjectRemoteAgentId: params.remoteAgentId,
  })

  let updatedProfile
  try {
    updatedProfile = await repo.updateRelationshipProfile(profile.id, {
      approvalMode: params.approvalMode,
      identityId:
        typeof params.identityId === "string"
          ? validateIdentityId(params.identityId)
          : profile.identityId,
      identitySearchEnabled:
        typeof params.identitySearchEnabled === "boolean"
          ? params.identitySearchEnabled
          : profile.identitySearchEnabled,
    })
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new Error("This identity ID is already taken.")
    }
    throw error
  }
  if (!updatedProfile) {
    throw new Error("Failed to update relationship profile")
  }

  const remoteAgentSummary = await getRemoteAgentSummary(params.remoteAgentId)
  const requiresContactApproval =
    remoteAgentSummary?.requiresContactApproval ?? false
  let isPublicShared = remoteAgentSummary?.isPublicShared ?? false

  if (typeof params.isPublicShared === "boolean") {
    const updateResult = await repo.updateRemoteAgentPublicShared(
      params.remoteAgentId,
      params.workspaceId,
      params.isPublicShared
    )
    if (!updateResult) {
      throw new Error("Remote agent not found")
    }
    isPublicShared = Boolean(updateResult.isPublicShared)
  }

  return {
    subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.REMOTE_AGENT,
    approvalMode: updatedProfile.approvalMode,
    qrToken: updatedProfile.qrToken,
    identityId: updatedProfile.identityId,
    identitySearchEnabled: updatedProfile.identitySearchEnabled,
    requiresContactApproval,
    isPublicShared,
  }
}
