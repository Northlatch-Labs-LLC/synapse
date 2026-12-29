import { v4 as uuidv4 } from "uuid"
import type {
  ActorAccessRequestListRecord,
  RemoteAgentAccessRequestListRecord,
} from "../presenter.js"
import {
  CONTACT_DIRECT_STATE,
  RELATIONSHIP_REQUEST_STATUS,
  SUBJECT_KIND,
  WORKSPACE_RESOURCE_KIND,
  WORKSPACE_RESOURCE_GRANT_PERMISSION,
} from "@synapse/shared"
import {
  authorizeActionDefault,
  resolveWorkspaceAccessSubjectDefault,
  upsertAccessSubjectDefault,
} from "../../access/guards.js"
import { resolveWorkspaceResourceGrantRequest } from "../../workspace-resources/grant-storage.js"
import { getWorkspaceMemberIdentity } from "../../chat/workspace-identity.js"
import * as repo from "../repo.js"
import {
  type ActorSummary,
  type RemoteAgentSummary,
  isUniqueViolation,
  workspaceSummary,
  getActorSummary,
  getRemoteAgentSummary,
  getWorkspaceMemberSummaryById,
} from "./shared.js"

export async function grantActorContactVisibilityToMember(params: {
  workspaceId: string
  actorId: string
  requesterWorkspaceMemberId: string
  createdByWorkspaceMemberId: string
}) {
  try {
    await repo.insertWorkspaceResourceGrantDefault({
      workspaceId: params.workspaceId,
      workspaceResourceId: params.actorId,
      target: {
        subject: {
          kind: SUBJECT_KIND.WORKSPACE_MEMBER,
          workspaceMemberId: params.requesterWorkspaceMemberId,
        },
      },
      permissions: [WORKSPACE_RESOURCE_GRANT_PERMISSION.CONTACT_VISIBLE],
      source: "approval",
      createdByWorkspaceMemberId: params.createdByWorkspaceMemberId,
    })
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
  }
}

export async function grantRemoteAgentContactVisibilityToMember(params: {
  workspaceId: string
  remoteAgentId: string
  requesterWorkspaceMemberId: string
  createdByWorkspaceMemberId?: string
}) {
  try {
    await repo.insertWorkspaceResourceGrantDefault({
      workspaceId: params.workspaceId,
      workspaceResourceId: params.remoteAgentId,
      target: {
        subject: {
          kind: SUBJECT_KIND.WORKSPACE_MEMBER,
          workspaceMemberId: params.requesterWorkspaceMemberId,
        },
      },
      permissions: [WORKSPACE_RESOURCE_GRANT_PERMISSION.CONTACT_VISIBLE],
      source: "approval",
      createdByWorkspaceMemberId: params.createdByWorkspaceMemberId ?? null,
    })
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
  }
}

export async function createActorAccessRequest(params: {
  workspaceId: string
  actorId: string
  requesterWorkspaceMemberId: string
}) {
  const existing = await repo.selectPendingResourceGrantRequest({
    workspaceId: params.workspaceId,
    workspaceResourceId: params.actorId,
    requesterWorkspaceMemberId: params.requesterWorkspaceMemberId,
  })
  if (existing) {
    return {
      request: { ...existing, actor_id: params.actorId },
      created: false as const,
    }
  }

  try {
    const created = await repo.insertWorkspaceResourceGrantRequestDefault({
      workspaceId: params.workspaceId,
      workspaceResourceId: params.actorId,
      grantee: {
        subject: {
          kind: SUBJECT_KIND.WORKSPACE_MEMBER,
          workspaceMemberId: params.requesterWorkspaceMemberId,
        },
      },
      requestedPermissions: [
        WORKSPACE_RESOURCE_GRANT_PERMISSION.CONTACT_VISIBLE,
      ],
      requesterWorkspaceMemberId: params.requesterWorkspaceMemberId,
    })
    return {
      request: { ...created, actor_id: params.actorId },
      created: true as const,
    }
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    const retry = await repo.selectPendingResourceGrantRequest({
      workspaceId: params.workspaceId,
      workspaceResourceId: params.actorId,
      requesterWorkspaceMemberId: params.requesterWorkspaceMemberId,
    })
    if (!retry) throw error
    return {
      request: { ...retry, actor_id: params.actorId },
      created: false as const,
    }
  }
}

export async function createRemoteAgentAccessRequest(params: {
  workspaceId: string
  remoteAgentId: string
  requesterWorkspaceMemberId: string
}) {
  const existing = await repo.selectPendingResourceGrantRequest({
    workspaceId: params.workspaceId,
    workspaceResourceId: params.remoteAgentId,
    requesterWorkspaceMemberId: params.requesterWorkspaceMemberId,
  })
  if (existing) {
    return {
      request: { ...existing, remote_agent_id: params.remoteAgentId },
      created: false as const,
    }
  }

  try {
    const created = await repo.insertWorkspaceResourceGrantRequestDefault({
      workspaceId: params.workspaceId,
      workspaceResourceId: params.remoteAgentId,
      grantee: {
        subject: {
          kind: SUBJECT_KIND.WORKSPACE_MEMBER,
          workspaceMemberId: params.requesterWorkspaceMemberId,
        },
      },
      requestedPermissions: [
        WORKSPACE_RESOURCE_GRANT_PERMISSION.CONTACT_VISIBLE,
      ],
      requesterWorkspaceMemberId: params.requesterWorkspaceMemberId,
    })
    return {
      request: { ...created, remote_agent_id: params.remoteAgentId },
      created: true as const,
    }
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    const retry = await repo.selectPendingResourceGrantRequest({
      workspaceId: params.workspaceId,
      workspaceResourceId: params.remoteAgentId,
      requesterWorkspaceMemberId: params.requesterWorkspaceMemberId,
    })
    if (!retry) throw error
    return {
      request: { ...retry, remote_agent_id: params.remoteAgentId },
      created: false as const,
    }
  }
}

export async function hasWorkspaceResourceContactVisible(params: {
  workspaceId: string
  userId: string
  workspaceResourceId: string
}): Promise<boolean> {
  const viewer = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewer) return false
  const resource = await repo.selectWorkspaceResourceLiveOwnerKind(
    params.workspaceResourceId,
    params.workspaceId
  )
  if (!resource) return false
  if (
    (resource.kind === "actor" || resource.kind === "remote_agent") &&
    resource.ownerWorkspaceMemberId === viewer.workspaceMemberId
  ) {
    return true
  }
  const workspaceSubjectId = await upsertAccessSubjectDefault({
    kind: SUBJECT_KIND.WORKSPACE,
    workspaceId: params.workspaceId,
  })
  const memberSubjectId = await upsertAccessSubjectDefault({
    kind: SUBJECT_KIND.WORKSPACE_MEMBER,
    workspaceMemberId: viewer.workspaceMemberId,
  })
  const grant = await repo.selectWorkspaceResourceContactVisibleGrant({
    workspaceResourceId: params.workspaceResourceId,
    workspaceSubjectId,
    memberSubjectId,
  })
  return Boolean(grant)
}

export async function getActorAccessState(params: {
  workspaceId: string
  userId: string
  actor: ActorSummary
  conversationId?: string
  pendingRequestActorIds: Set<string>
}) {
  if (params.conversationId) return CONTACT_DIRECT_STATE.EXISTING
  if (
    await hasWorkspaceResourceContactVisible({
      workspaceId: params.workspaceId,
      userId: params.userId,
      workspaceResourceId: params.actor.actorId,
    })
  ) {
    return CONTACT_DIRECT_STATE.AVAILABLE
  }
  if (params.pendingRequestActorIds.has(params.actor.actorId)) {
    return CONTACT_DIRECT_STATE.PENDING_APPROVAL
  }
  return CONTACT_DIRECT_STATE.APPROVAL_REQUIRED
}

export async function getRemoteAgentAccessState(params: {
  workspaceId: string
  userId: string
  remoteAgent: RemoteAgentSummary
  conversationId?: string
  pendingRequestRemoteAgentIds: Set<string>
}) {
  if (params.conversationId) return CONTACT_DIRECT_STATE.EXISTING
  if (
    await hasWorkspaceResourceContactVisible({
      workspaceId: params.workspaceId,
      userId: params.userId,
      workspaceResourceId: params.remoteAgent.remoteAgentId,
    })
  ) {
    return CONTACT_DIRECT_STATE.AVAILABLE
  }
  if (
    params.pendingRequestRemoteAgentIds.has(params.remoteAgent.remoteAgentId)
  ) {
    return CONTACT_DIRECT_STATE.PENDING_APPROVAL
  }
  return CONTACT_DIRECT_STATE.APPROVAL_REQUIRED
}

export async function listActorAccessRequests(params: {
  workspaceId: string
  userId: string
}): Promise<ActorAccessRequestListRecord> {
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }
  const [incomingRows, outgoingRows] = await Promise.all([
    repo.selectIncomingActorAccessRequests(params.workspaceId),
    repo.selectOutgoingActorAccessRequests({
      workspaceId: params.workspaceId,
      requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    }),
  ])

  const incoming = []
  for (const row of incomingRows) {
    if (!row.actorId) continue
    const canApprove = await authorizeActionDefault({
      subject: await resolveWorkspaceAccessSubjectDefault(
        params.workspaceId,
        params.userId
      ),
      action: "actor.grant",
      resourceId: row.actorId,
    })
    if (!canApprove) continue
    incoming.push({
      id: row.id,
      status: RELATIONSHIP_REQUEST_STATUS.PENDING,
      createdAt: row.createdAt,
      requester: await getWorkspaceMemberSummaryById(
        row.requesterWorkspaceMemberId
      ),
      actor: await getActorSummary(row.actorId),
    })
  }

  const outgoing = []
  for (const row of outgoingRows) {
    if (!row.actorId) continue
    outgoing.push({
      id: row.id,
      status: RELATIONSHIP_REQUEST_STATUS.PENDING,
      createdAt: row.createdAt,
      actor: await getActorSummary(row.actorId),
    })
  }

  return { incoming, outgoing }
}

export async function listRemoteAgentAccessRequests(params: {
  workspaceId: string
  userId: string
}): Promise<RemoteAgentAccessRequestListRecord> {
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }

  const [incomingRows, outgoingRows] = await Promise.all([
    repo.selectIncomingRemoteAgentAccessRequests(params.workspaceId),
    repo.selectOutgoingRemoteAgentAccessRequests({
      workspaceId: params.workspaceId,
      requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    }),
  ])

  const incoming = []
  for (const row of incomingRows) {
    if (!row.remoteAgentId) continue
    const remoteAgentId = row.remoteAgentId
    const canApprove = await authorizeActionDefault({
      subject: await resolveWorkspaceAccessSubjectDefault(
        params.workspaceId,
        params.userId
      ),
      action: "remote_agent.grant",
      resourceId: remoteAgentId,
    })
    if (!canApprove) continue
    incoming.push({
      id: row.id,
      status: RELATIONSHIP_REQUEST_STATUS.PENDING,
      createdAt: row.createdAt,
      requester: await getWorkspaceMemberSummaryById(
        row.requesterWorkspaceMemberId
      ),
      remoteAgent: await getRemoteAgentSummary(remoteAgentId),
    })
  }

  const outgoing = []
  for (const row of outgoingRows) {
    if (!row.remoteAgentId) continue
    outgoing.push({
      id: row.id,
      status: RELATIONSHIP_REQUEST_STATUS.PENDING,
      createdAt: row.createdAt,
      remoteAgent: await getRemoteAgentSummary(row.remoteAgentId),
    })
  }

  return { incoming, outgoing }
}

export async function resolveActorAccessRequest(params: {
  workspaceId: string
  userId: string
  requestId: string
  decision: "approve" | "reject"
}) {
  const approverWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!approverWorkspaceMember) {
    throw new Error("Workspace member not found")
  }
  const request = await repo.selectActorAccessRequestForResolve(
    params.requestId
  )
  if (
    !request ||
    request.workspaceId !== params.workspaceId ||
    request.targetKind !== WORKSPACE_RESOURCE_KIND.ACTOR ||
    !request.actorId
  ) {
    throw new Error("Actor access request not found")
  }
  if (request.status !== "pending") {
    throw new Error("Actor access request has already been resolved")
  }
  const canApprove = await authorizeActionDefault({
    subject: await resolveWorkspaceAccessSubjectDefault(
      params.workspaceId,
      params.userId
    ),
    action: "actor.grant",
    resourceId: request.actorId,
  })
  if (!canApprove) {
    throw new Error("Not allowed to resolve this actor access request")
  }

  return resolveWorkspaceResourceGrantRequest({
    workspaceId: params.workspaceId,
    workspaceResourceId: request.actorId,
    requestId: request.id,
    approverWorkspaceMemberId: approverWorkspaceMember.workspaceMemberId,
    decision: params.decision,
  })
}

export async function resolveRemoteAgentAccessRequest(params: {
  workspaceId: string
  userId: string
  requestId: string
  decision: "approve" | "reject"
}) {
  const approverWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!approverWorkspaceMember) {
    throw new Error("Workspace member not found")
  }

  const request = await repo.selectRemoteAgentAccessRequestForResolve(
    params.requestId
  )
  if (
    !request ||
    request.workspaceId !== params.workspaceId ||
    request.targetKind !== WORKSPACE_RESOURCE_KIND.REMOTE_AGENT ||
    !request.remoteAgentId
  ) {
    throw new Error("Remote agent access request not found")
  }
  if (request.status !== "pending") {
    throw new Error("Remote agent access request has already been resolved")
  }

  const canApprove = await authorizeActionDefault({
    subject: await resolveWorkspaceAccessSubjectDefault(
      params.workspaceId,
      params.userId
    ),
    action: "remote_agent.grant",
    resourceId: request.remoteAgentId,
  })
  if (!canApprove) {
    throw new Error("Not allowed to resolve this remote agent access request")
  }

  return resolveWorkspaceResourceGrantRequest({
    workspaceId: params.workspaceId,
    workspaceResourceId: request.remoteAgentId,
    requestId: request.id,
    approverWorkspaceMemberId: approverWorkspaceMember.workspaceMemberId,
    decision: params.decision,
  })
}
