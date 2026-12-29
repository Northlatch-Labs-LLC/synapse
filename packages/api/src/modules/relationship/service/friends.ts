import { v4 as uuidv4 } from "uuid"
import type { FriendRequestListRecord } from "../presenter.js"
import {
  CONTACT_DIRECT_STATE,
  CONTACT_TARGET_TYPE,
  RELATIONSHIP_REQUEST_STATUS,
  type ContactTargetType,
} from "@synapse/shared"
import {
  authorizeActionDefault,
  resolveWorkspaceAccessSubjectDefault,
  upsertAccessSubjectDefault,
} from "../../access/guards.js"
import { getWorkspaceMemberIdentity } from "../../chat/workspace-identity.js"
import * as repo from "../repo.js"
import {
  buildRelationshipPeerSubjectRef,
  subjectKindToRelationshipPeerType,
  isUniqueViolation,
  workspaceSummary,
  getWorkspaceMemberSummaryById,
  getActorSummary,
  getRemoteAgentSummary,
  mapMemberFriendEntry,
  mapActorFriendEntry,
  mapRemoteAgentFriendEntry,
} from "./shared.js"

export async function ensureFriendEntry(params: {
  workspaceId: string
  ownerWorkspaceMemberId: string
  peerType: ContactTargetType
  peerWorkspaceMemberId?: string
  peerActorId?: string
  peerRemoteAgentId?: string
  sourceRequestId?: string
}) {
  const peerSubjectRef = buildRelationshipPeerSubjectRef({
    peerType: params.peerType,
    peerWorkspaceMemberId: params.peerWorkspaceMemberId,
    peerActorId: params.peerActorId,
    peerRemoteAgentId: params.peerRemoteAgentId,
  })
  const peerSubjectId = await upsertAccessSubjectDefault(peerSubjectRef)
  await repo.insertFriendEntry({
    workspaceId: params.workspaceId,
    ownerWorkspaceMemberId: params.ownerWorkspaceMemberId,
    peerSubjectId: peerSubjectId,
    sourceRequestId: params.sourceRequestId || null,
  })
}

export async function findExistingFriendEntry(params: {
  workspaceId: string
  ownerWorkspaceMemberId: string
  peerType: ContactTargetType
  peerWorkspaceMemberId?: string
  peerActorId?: string
  peerRemoteAgentId?: string
}) {
  const peerSubjectRef = buildRelationshipPeerSubjectRef({
    peerType: params.peerType,
    peerWorkspaceMemberId: params.peerWorkspaceMemberId,
    peerActorId: params.peerActorId,
    peerRemoteAgentId: params.peerRemoteAgentId,
  })
  const peerSubjectId = await upsertAccessSubjectDefault(peerSubjectRef)
  return repo.selectFriendEntryByPeerSubject({
    workspaceId: params.workspaceId,
    ownerWorkspaceMemberId: params.ownerWorkspaceMemberId,
    peerSubjectId,
  })
}

export async function findPendingFriendRequest(params: {
  requesterWorkspaceMemberId: string
  targetType: ContactTargetType
  targetWorkspaceMemberId?: string
  targetActorId?: string
  targetRemoteAgentId?: string
}) {
  const targetSubjectRef = buildRelationshipPeerSubjectRef({
    peerType: params.targetType,
    peerWorkspaceMemberId: params.targetWorkspaceMemberId,
    peerActorId: params.targetActorId,
    peerRemoteAgentId: params.targetRemoteAgentId,
  })
  const targetSubjectId = await upsertAccessSubjectDefault(targetSubjectRef)
  return repo.selectPendingFriendRequestByTarget({
    requesterWorkspaceMemberId: params.requesterWorkspaceMemberId,
    targetSubjectId,
  })
}

export async function createFriendRequest(params: {
  requesterWorkspaceMemberId: string
  targetType: ContactTargetType
  targetWorkspaceMemberId?: string
  targetActorId?: string
  targetRemoteAgentId?: string
  profileId?: string
}) {
  const existing = await findPendingFriendRequest(params)
  if (existing) {
    return { request: existing, created: false as const }
  }
  try {
    const targetSubjectRef = buildRelationshipPeerSubjectRef({
      peerType: params.targetType,
      peerWorkspaceMemberId: params.targetWorkspaceMemberId,
      peerActorId: params.targetActorId,
      peerRemoteAgentId: params.targetRemoteAgentId,
    })
    const targetSubjectId = await upsertAccessSubjectDefault(targetSubjectRef)
    const created = await repo.insertFriendRequest({
      requesterWorkspaceMemberId: params.requesterWorkspaceMemberId,
      targetSubjectId: targetSubjectId,
      requestedViaProfileId: params.profileId || null,
    })
    if (!created) {
      throw new Error("Failed to create friend request")
    }
    return { request: created, created: true as const }
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    const retry = await findPendingFriendRequest(params)
    if (!retry) throw error
    return { request: retry, created: false as const }
  }
}

export async function createOrApproveFriendship(params: {
  requesterWorkspaceMemberId: string
  targetType: ContactTargetType
  targetWorkspaceMemberId?: string
  targetActorId?: string
  targetRemoteAgentId?: string
  sourceRequestId?: string
}) {
  const requester = await getWorkspaceMemberSummaryById(
    params.requesterWorkspaceMemberId
  )
  if (!requester) {
    throw new Error("Requester workspace member not found")
  }

  await ensureFriendEntry({
    workspaceId: requester.workspace.id,
    ownerWorkspaceMemberId: requester.workspaceMemberId,
    peerType: params.targetType,
    peerWorkspaceMemberId: params.targetWorkspaceMemberId,
    peerActorId: params.targetActorId,
    peerRemoteAgentId: params.targetRemoteAgentId,
    sourceRequestId: params.sourceRequestId,
  })

  if (
    params.targetType === CONTACT_TARGET_TYPE.MEMBER &&
    params.targetWorkspaceMemberId
  ) {
    const target = await getWorkspaceMemberSummaryById(
      params.targetWorkspaceMemberId
    )
    if (!target) {
      throw new Error("Target workspace member not found")
    }
    await ensureFriendEntry({
      workspaceId: target.workspace.id,
      ownerWorkspaceMemberId: target.workspaceMemberId,
      peerType: "workspace_member",
      peerWorkspaceMemberId: requester.workspaceMemberId,
      sourceRequestId: params.sourceRequestId,
    })
  }
}

export async function listFriendRequests(params: {
  workspaceId: string
  userId: string
}): Promise<FriendRequestListRecord> {
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }

  const pendingRows = await repo.selectPendingFriendRequests()
  const outgoingRows = pendingRows.filter(
    (row) =>
      row.requesterWorkspaceMemberId === viewerWorkspaceMember.workspaceMemberId
  )

  const incoming = []
  for (const row of pendingRows) {
    if (row.targetKind === "workspace_member") {
      if (
        row.targetWorkspaceMemberId !== viewerWorkspaceMember.workspaceMemberId
      ) {
        continue
      }
    } else if (row.targetKind === "actor" && row.targetActorId) {
      const targetActor = await getActorSummary(row.targetActorId)
      if (!targetActor || targetActor.workspace.id !== params.workspaceId) {
        continue
      }
      const canApprove = await authorizeActionDefault({
        subject: await resolveWorkspaceAccessSubjectDefault(
          params.workspaceId,
          params.userId
        ),
        action: "actor.grant",
        resourceId: row.targetActorId,
      })
      if (!canApprove) continue
    } else if (row.targetKind === "remote_agent" && row.targetRemoteAgentId) {
      const targetRemoteAgent = await getRemoteAgentSummary(
        row.targetRemoteAgentId
      )
      if (
        !targetRemoteAgent ||
        targetRemoteAgent.workspace.id !== params.workspaceId
      ) {
        continue
      }
      const canApprove = await authorizeActionDefault({
        subject: await resolveWorkspaceAccessSubjectDefault(
          params.workspaceId,
          params.userId
        ),
        action: "remote_agent.grant",
        resourceId: row.targetRemoteAgentId,
      })
      if (!canApprove) continue
    }

    const requester = await getWorkspaceMemberSummaryById(
      row.requesterWorkspaceMemberId
    )
    const targetMember =
      row.targetKind === "workspace_member" && row.targetWorkspaceMemberId
        ? await getWorkspaceMemberSummaryById(row.targetWorkspaceMemberId)
        : null
    const targetActor =
      row.targetKind === "actor" && row.targetActorId
        ? await getActorSummary(row.targetActorId)
        : null
    const targetRemoteAgent =
      row.targetKind === "remote_agent" && row.targetRemoteAgentId
        ? await getRemoteAgentSummary(row.targetRemoteAgentId)
        : null
    incoming.push({
      id: row.id,
      status: RELATIONSHIP_REQUEST_STATUS.PENDING,
      createdAt: row.createdAt,
      requester,
      targetType: subjectKindToRelationshipPeerType(row.targetKind),
      targetMember,
      targetActor,
      targetRemoteAgent,
    })
  }

  const outgoing = []
  for (const row of outgoingRows) {
    const targetMember =
      row.targetKind === "workspace_member" && row.targetWorkspaceMemberId
        ? await getWorkspaceMemberSummaryById(row.targetWorkspaceMemberId)
        : null
    const targetActor =
      row.targetKind === "actor" && row.targetActorId
        ? await getActorSummary(row.targetActorId)
        : null
    const targetRemoteAgent =
      row.targetKind === "remote_agent" && row.targetRemoteAgentId
        ? await getRemoteAgentSummary(row.targetRemoteAgentId)
        : null
    outgoing.push({
      id: row.id,
      status: RELATIONSHIP_REQUEST_STATUS.PENDING,
      createdAt: row.createdAt,
      targetType: subjectKindToRelationshipPeerType(row.targetKind),
      targetMember,
      targetActor,
      targetRemoteAgent,
    })
  }

  return { incoming, outgoing }
}

export async function resolveFriendRequest(params: {
  workspaceId: string
  userId: string
  requestId: string
  decision: "approve" | "reject"
}) {
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }
  const request = await repo.selectFriendRequestById(params.requestId)
  if (!request) {
    throw new Error("Friend request not found")
  }
  if (request.status !== "pending") {
    throw new Error("Friend request has already been resolved")
  }

  if (request.targetSubjectType === "workspace_member") {
    if (
      request.targetWorkspaceMemberId !==
      viewerWorkspaceMember.workspaceMemberId
    ) {
      throw new Error("Not allowed to resolve this friend request")
    }
  } else if (request.targetSubjectType === "actor" && request.targetActorId) {
    const targetActor = await getActorSummary(request.targetActorId)
    if (!targetActor || targetActor.workspace.id !== params.workspaceId) {
      throw new Error("Friend request not found")
    }
    const canApprove = await authorizeActionDefault({
      subject: await resolveWorkspaceAccessSubjectDefault(
        params.workspaceId,
        params.userId
      ),
      action: "actor.grant",
      resourceId: request.targetActorId,
    })
    if (!canApprove) {
      throw new Error("Not allowed to resolve this friend request")
    }
  } else if (
    request.targetSubjectType === "remote_agent" &&
    request.targetRemoteAgentId
  ) {
    const targetRemoteAgent = await getRemoteAgentSummary(
      request.targetRemoteAgentId
    )
    if (
      !targetRemoteAgent ||
      targetRemoteAgent.workspace.id !== params.workspaceId
    ) {
      throw new Error("Friend request not found")
    }
    const canApprove = await authorizeActionDefault({
      subject: await resolveWorkspaceAccessSubjectDefault(
        params.workspaceId,
        params.userId
      ),
      action: "remote_agent.grant",
      resourceId: request.targetRemoteAgentId,
    })
    if (!canApprove) {
      throw new Error("Not allowed to resolve this friend request")
    }
  }

  if (params.decision === "approve") {
    await createOrApproveFriendship({
      requesterWorkspaceMemberId: request.requesterWorkspaceMemberId,
      targetType: subjectKindToRelationshipPeerType(request.targetSubjectType),
      targetWorkspaceMemberId: request.targetWorkspaceMemberId || undefined,
      targetActorId: request.targetActorId || undefined,
      targetRemoteAgentId: request.targetRemoteAgentId || undefined,
      sourceRequestId: request.id,
    })
  }

  const updated = await repo.updateFriendRequestResolution({
    id: request.id,
    status: params.decision === "approve" ? "approved" : "rejected",
    resolvedByWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
  })

  if (!updated) {
    throw new Error("Failed to resolve friend request")
  }

  return updated
}
