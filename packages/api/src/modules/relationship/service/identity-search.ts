import {
  CONTACT_DIRECT_STATE,
  IDENTITY_SEARCH_MATCH_STATE,
  IDENTITY_SEARCH_OUTCOME,
  RELATIONSHIP_APPROVAL_MODE,
  RELATIONSHIP_PROFILE_SUBJECT_TYPE,
  RELATIONSHIP_SCAN_OUTCOME,
  type IdentitySearchMatchState,
  type IdentitySearchOutcome,
} from "@synapse/shared"
import { getFileUrlById } from "../../files/service.js"
import { directConversationIdentityKey } from "../../chat/direct-binding.js"
import { getWorkspaceMemberIdentity } from "../../chat/workspace-identity.js"
import * as repo from "../repo.js"
import {
  type ApprovalMode,
  IDENTITY_ID_PATTERN,
  normalizeIdentityId,
  workspaceSummary,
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
import {
  grantActorContactVisibilityToMember,
  grantRemoteAgentContactVisibilityToMember,
  hasWorkspaceResourceContactVisible,
  createActorAccessRequest,
  createRemoteAgentAccessRequest,
  getActorAccessState,
  getRemoteAgentAccessState,
} from "./access-requests.js"
import {
  findDirectConversationId,
  loadViewerDirectConversationMap,
} from "./contact-hub.js"
import { resolveMemberRelationshipProfile } from "./profiles.js"

export async function searchRelationshipsByIdentity(params: {
  workspaceId: string
  userId: string
  query: string
}) {
  const normalizedQuery = normalizeIdentityId(params.query)
  if (!normalizedQuery) {
    return {
      query: normalizedQuery,
      outcome: "empty" as IdentitySearchOutcome,
      matches: [],
    }
  }
  if (!IDENTITY_ID_PATTERN.test(normalizedQuery)) {
    return {
      query: normalizedQuery,
      outcome: "invalid" as IdentitySearchOutcome,
      matches: [],
    }
  }

  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }

  const profile =
    await repo.selectSearchableProfileByIdentityId(normalizedQuery)
  if (!profile) {
    return {
      query: normalizedQuery,
      outcome: "not_found" as IdentitySearchOutcome,
      matches: [],
    }
  }

  const directConversationMap = await loadViewerDirectConversationMap(
    viewerWorkspaceMember.workspaceMemberId
  )

  if (profile.subjectType === "workspace_member") {
    if (
      profile.subjectWorkspaceMemberId ===
      viewerWorkspaceMember.workspaceMemberId
    ) {
      return {
        query: normalizedQuery,
        outcome: "self" as IdentitySearchOutcome,
        matches: [],
      }
    }

    const member = profile.subjectWorkspaceMemberId
      ? await getWorkspaceMemberSummaryById(profile.subjectWorkspaceMemberId)
      : null
    if (!member) {
      return {
        query: normalizedQuery,
        outcome: "not_found" as IdentitySearchOutcome,
        matches: [],
      }
    }

    const conversationId = directConversationMap.get(
      directConversationIdentityKey({
        kind: "workspace_member",
        workspaceMemberId: member.workspaceMemberId,
      })
    )

    if (member.workspace.id === params.workspaceId) {
      return {
        query: normalizedQuery,
        outcome: "found" as IdentitySearchOutcome,
        matches: [
          {
            profileId: profile.id,
            targetType: "workspace_member" as const,
            title: member.name || member.email || "Unknown member",
            subtitle: `${member.workspace.name} · ${member.email}`,
            avatarUrl: member.avatarFileId
              ? getFileUrlById(member.avatarFileId)
              : undefined,
            workspace: member.workspace,
            workspaceMemberId: member.workspaceMemberId,
            userId: member.userId,
            state: "same_workspace_member" as IdentitySearchMatchState,
            contact: {
              kind: "workspace-member" as const,
              id: member.workspaceMemberId,
            },
            conversationId,
          },
        ],
      }
    }

    const existingFriend = await findExistingFriendEntry({
      workspaceId: params.workspaceId,
      ownerWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      peerType: "workspace_member",
      peerWorkspaceMemberId: member.workspaceMemberId,
    })
    if (existingFriend) {
      return {
        query: normalizedQuery,
        outcome: "found" as IdentitySearchOutcome,
        matches: [
          {
            profileId: profile.id,
            targetType: "workspace_member" as const,
            title: member.name || member.email || "Unknown member",
            subtitle: `${member.workspace.name} · ${member.email}`,
            avatarUrl: member.avatarFileId
              ? getFileUrlById(member.avatarFileId)
              : undefined,
            workspace: member.workspace,
            workspaceMemberId: member.workspaceMemberId,
            userId: member.userId,
            state: "friend" as IdentitySearchMatchState,
            contact: {
              kind: "friend-member" as const,
              id: existingFriend.id,
            },
            conversationId,
          },
        ],
      }
    }

    const pendingRequest = await findPendingFriendRequest({
      requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      targetType: "workspace_member",
      targetWorkspaceMemberId: member.workspaceMemberId,
    })
    return {
      query: normalizedQuery,
      outcome: "found" as IdentitySearchOutcome,
      matches: [
        {
          profileId: profile.id,
          targetType: "workspace_member" as const,
          title: member.name || member.email || "Unknown member",
          subtitle: `${member.workspace.name} · ${member.email}`,
          avatarUrl: member.avatarFileId
            ? getFileUrlById(member.avatarFileId)
            : undefined,
          workspace: member.workspace,
          workspaceMemberId: member.workspaceMemberId,
          userId: member.userId,
          state: pendingRequest
            ? ("pending_request" as IdentitySearchMatchState)
            : ("requestable" as IdentitySearchMatchState),
          requestId: pendingRequest?.id,
        },
      ],
    }
  }

  if (profile.subjectType === "remote_agent") {
    const remoteAgent = profile.subjectRemoteAgentId
      ? await getRemoteAgentSummary(profile.subjectRemoteAgentId)
      : null
    if (!remoteAgent) {
      return {
        query: normalizedQuery,
        outcome: "not_found" as IdentitySearchOutcome,
        matches: [],
      }
    }

    const conversationId = directConversationMap.get(
      directConversationIdentityKey({
        kind: "remote_agent",
        remoteAgentId: remoteAgent.remoteAgentId,
      })
    )

    if (remoteAgent.workspace.id === params.workspaceId) {
      const pendingRemoteAgentRequest =
        await repo.selectPendingRemoteAgentResourceGrantRequestId({
          workspaceId: params.workspaceId,
          workspaceResourceId: remoteAgent.remoteAgentId,
          requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
        })
      const accessState = await getRemoteAgentAccessState({
        workspaceId: params.workspaceId,
        userId: params.userId,
        remoteAgent,
        conversationId,
        pendingRequestRemoteAgentIds: new Set(
          pendingRemoteAgentRequest ? [remoteAgent.remoteAgentId] : []
        ),
      })
      return {
        query: normalizedQuery,
        outcome: "found" as IdentitySearchOutcome,
        matches: [
          {
            profileId: profile.id,
            targetType: "remote_agent" as const,
            title: remoteAgent.displayName,
            subtitle: `${remoteAgent.workspace.name} · ${remoteAgent.title}`,
            avatarUrl: remoteAgent.avatarFileId
              ? getFileUrlById(remoteAgent.avatarFileId)
              : undefined,
            avatarEmoji: remoteAgent.avatarEmoji || undefined,
            workspace: remoteAgent.workspace,
            remoteAgentId: remoteAgent.remoteAgentId,
            state: accessState,
            contact: {
              kind: "workspace-remote-agent" as const,
              id: remoteAgent.remoteAgentId,
            },
            conversationId,
            requestId: pendingRemoteAgentRequest?.id,
          },
        ],
      }
    }

    const existingFriend = await findExistingFriendEntry({
      workspaceId: params.workspaceId,
      ownerWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      peerType: "remote_agent",
      peerRemoteAgentId: remoteAgent.remoteAgentId,
    })
    if (existingFriend) {
      return {
        query: normalizedQuery,
        outcome: "found" as IdentitySearchOutcome,
        matches: [
          {
            profileId: profile.id,
            targetType: "remote_agent" as const,
            title: remoteAgent.displayName,
            subtitle: `${remoteAgent.workspace.name} · ${remoteAgent.title}`,
            avatarUrl: remoteAgent.avatarFileId
              ? getFileUrlById(remoteAgent.avatarFileId)
              : undefined,
            avatarEmoji: remoteAgent.avatarEmoji || undefined,
            workspace: remoteAgent.workspace,
            remoteAgentId: remoteAgent.remoteAgentId,
            state: "friend" as const,
            contact: {
              kind: "friend-remote-agent" as const,
              id: existingFriend.id,
            },
            conversationId,
          },
        ],
      }
    }

    const pendingRequest = await findPendingFriendRequest({
      requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      targetType: "remote_agent",
      targetRemoteAgentId: remoteAgent.remoteAgentId,
    })
    return {
      query: normalizedQuery,
      outcome: "found" as IdentitySearchOutcome,
      matches: [
        {
          profileId: profile.id,
          targetType: "remote_agent" as const,
          title: remoteAgent.displayName,
          subtitle: `${remoteAgent.workspace.name} · ${remoteAgent.title}`,
          avatarUrl: remoteAgent.avatarFileId
            ? getFileUrlById(remoteAgent.avatarFileId)
            : undefined,
          avatarEmoji: remoteAgent.avatarEmoji || undefined,
          workspace: remoteAgent.workspace,
          remoteAgentId: remoteAgent.remoteAgentId,
          state: pendingRequest
            ? ("pending_request" as const)
            : ("requestable" as const),
          requestId: pendingRequest?.id,
        },
      ],
    }
  }

  const actor = profile.subjectActorId
    ? await getActorSummary(profile.subjectActorId)
    : null
  if (!actor) {
    return {
      query: normalizedQuery,
      outcome: "not_found" as IdentitySearchOutcome,
      matches: [],
    }
  }

  const conversationId = directConversationMap.get(
    directConversationIdentityKey({
      kind: "actor",
      actorId: actor.actorId,
    })
  )

  if (actor.workspace.id === params.workspaceId) {
    const pendingActorRequest =
      await repo.selectPendingActorResourceGrantRequestId({
        workspaceId: params.workspaceId,
        workspaceResourceId: actor.actorId,
        requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      })
    const accessState = await getActorAccessState({
      workspaceId: params.workspaceId,
      userId: params.userId,
      actor,
      conversationId,
      pendingRequestActorIds: new Set(
        pendingActorRequest ? [actor.actorId] : []
      ),
    })
    return {
      query: normalizedQuery,
      outcome: "found" as IdentitySearchOutcome,
      matches: [
        {
          profileId: profile.id,
          targetType: "actor" as const,
          title: actor.displayName,
          subtitle: `${actor.workspace.name} · ${actor.title}`,
          avatarUrl: actor.avatarFileId
            ? getFileUrlById(actor.avatarFileId)
            : undefined,
          avatarEmoji: actor.avatarEmoji || undefined,
          workspace: actor.workspace,
          actorId: actor.actorId,
          state: accessState,
          contact: {
            kind: "workspace-actor" as const,
            id: actor.actorId,
          },
          conversationId,
          requestId: pendingActorRequest?.id,
        },
      ],
    }
  }

  const existingFriend = await findExistingFriendEntry({
    workspaceId: params.workspaceId,
    ownerWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    peerType: "actor",
    peerActorId: actor.actorId,
  })
  if (existingFriend) {
    return {
      query: normalizedQuery,
      outcome: "found" as IdentitySearchOutcome,
      matches: [
        {
          profileId: profile.id,
          targetType: "actor" as const,
          title: actor.displayName,
          subtitle: `${actor.workspace.name} · ${actor.title}`,
          avatarUrl: actor.avatarFileId
            ? getFileUrlById(actor.avatarFileId)
            : undefined,
          avatarEmoji: actor.avatarEmoji || undefined,
          workspace: actor.workspace,
          actorId: actor.actorId,
          state: "friend" as const,
          contact: {
            kind: "friend-actor" as const,
            id: existingFriend.id,
          },
          conversationId,
        },
      ],
    }
  }

  const pendingRequest = await findPendingFriendRequest({
    requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    targetType: "actor",
    targetActorId: actor.actorId,
  })
  return {
    query: normalizedQuery,
    outcome: "found" as IdentitySearchOutcome,
    matches: [
      {
        profileId: profile.id,
        targetType: "actor" as const,
        title: actor.displayName,
        subtitle: `${actor.workspace.name} · ${actor.title}`,
        avatarUrl: actor.avatarFileId
          ? getFileUrlById(actor.avatarFileId)
          : undefined,
        avatarEmoji: actor.avatarEmoji || undefined,
        workspace: actor.workspace,
        actorId: actor.actorId,
        state: pendingRequest
          ? ("pending_request" as const)
          : ("requestable" as const),
        requestId: pendingRequest?.id,
      },
    ],
  }
}

export async function requestRelationshipByIdentityProfile(params: {
  workspaceId: string
  userId: string
  profileId: string
  requireSearchable?: boolean
}) {
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }

  const profile = await repo.selectProfileById(params.profileId)
  if (!profile) {
    throw new Error("Search target not found")
  }
  if (params.requireSearchable !== false && !profile.identitySearchEnabled) {
    throw new Error("Search target not found")
  }

  if (profile.subjectType === "workspace_member") {
    return resolveMemberRelationshipProfile({
      workspaceId: params.workspaceId,
      userId: params.userId,
      viewerWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      profile: {
        id: profile.id,
        workspaceId: profile.workspaceId,
        subjectType: profile.subjectType,
        subjectWorkspaceMemberId: profile.subjectWorkspaceMemberId,
        approvalMode: profile.approvalMode as ApprovalMode,
      },
    })
  }

  if (profile.subjectType === "remote_agent") {
    const remoteAgent = profile.subjectRemoteAgentId
      ? await getRemoteAgentSummary(profile.subjectRemoteAgentId)
      : null
    if (!remoteAgent) {
      throw new Error("Relationship profile target not found")
    }

    if (profile.workspaceId === params.workspaceId) {
      const canSee = await hasWorkspaceResourceContactVisible({
        workspaceId: params.workspaceId,
        userId: params.userId,
        workspaceResourceId: remoteAgent.remoteAgentId,
      })

      if (canSee) {
        return {
          outcome: "remote_agent_access_granted" as const,
          contact: {
            kind: "workspace-remote-agent" as const,
            id: remoteAgent.remoteAgentId,
          },
        }
      }

      if (profile.approvalMode === RELATIONSHIP_APPROVAL_MODE.AUTO) {
        await grantRemoteAgentContactVisibilityToMember({
          workspaceId: params.workspaceId,
          remoteAgentId: remoteAgent.remoteAgentId,
          requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
        })
        return {
          outcome: "remote_agent_access_granted" as const,
          contact: {
            kind: "workspace-remote-agent" as const,
            id: remoteAgent.remoteAgentId,
          },
        }
      }

      const requestResult = await createRemoteAgentAccessRequest({
        workspaceId: params.workspaceId,
        remoteAgentId: remoteAgent.remoteAgentId,
        requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      })
      return {
        outcome: requestResult.created
          ? ("remote_agent_access_request_created" as const)
          : ("remote_agent_access_pending" as const),
        requestId: requestResult.request.id,
        contact: {
          kind: "workspace-remote-agent" as const,
          id: remoteAgent.remoteAgentId,
        },
      }
    }

    const existingFriend = await findExistingFriendEntry({
      workspaceId: params.workspaceId,
      ownerWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      peerType: "remote_agent",
      peerRemoteAgentId: remoteAgent.remoteAgentId,
    })
    if (existingFriend) {
      return {
        outcome: "friend_active" as const,
        contact: {
          kind: "friend-remote-agent" as const,
          id: existingFriend.id,
        },
      }
    }

    if (profile.approvalMode === RELATIONSHIP_APPROVAL_MODE.AUTO) {
      await createOrApproveFriendship({
        requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
        targetType: "remote_agent",
        targetRemoteAgentId: remoteAgent.remoteAgentId,
      })
      const entry = await findExistingFriendEntry({
        workspaceId: params.workspaceId,
        ownerWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
        peerType: "remote_agent",
        peerRemoteAgentId: remoteAgent.remoteAgentId,
      })
      return {
        outcome: "friend_active" as const,
        contact: entry
          ? {
              kind: "friend-remote-agent" as const,
              id: entry.id,
            }
          : undefined,
      }
    }

    const requestResult = await createFriendRequest({
      requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      targetType: "remote_agent",
      targetRemoteAgentId: remoteAgent.remoteAgentId,
      profileId: profile.id,
    })
    return {
      outcome: requestResult.created
        ? ("friend_request_created" as const)
        : ("friend_request_pending" as const),
      requestId: requestResult.request.id,
    }
  }

  const actor = profile.subjectActorId
    ? await getActorSummary(profile.subjectActorId)
    : null
  if (!actor) {
    throw new Error("Relationship profile target not found")
  }

  if (profile.workspaceId === params.workspaceId) {
    const canSee = await hasWorkspaceResourceContactVisible({
      workspaceId: params.workspaceId,
      userId: params.userId,
      workspaceResourceId: actor.actorId,
    })

    if (canSee) {
      return {
        outcome: "actor_access_granted" as const,
        contact: {
          kind: "workspace-actor" as const,
          id: actor.actorId,
        },
      }
    }

    if (profile.approvalMode === RELATIONSHIP_APPROVAL_MODE.AUTO) {
      await grantActorContactVisibilityToMember({
        workspaceId: params.workspaceId,
        actorId: actor.actorId,
        requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
        createdByWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      })
      return {
        outcome: "actor_access_granted" as const,
        contact: {
          kind: "workspace-actor" as const,
          id: actor.actorId,
        },
      }
    }

    const requestResult = await createActorAccessRequest({
      workspaceId: params.workspaceId,
      actorId: actor.actorId,
      requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    })
    return {
      outcome: requestResult.created
        ? ("actor_access_request_created" as const)
        : ("actor_access_pending" as const),
      requestId: requestResult.request.id,
      contact: {
        kind: "workspace-actor" as const,
        id: actor.actorId,
      },
    }
  }

  const existingFriend = await findExistingFriendEntry({
    workspaceId: params.workspaceId,
    ownerWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    peerType: "actor",
    peerActorId: actor.actorId,
  })
  if (existingFriend) {
    return {
      outcome: "friend_active" as const,
      contact: {
        kind: "friend-actor" as const,
        id: existingFriend.id,
      },
    }
  }

  if (profile.approvalMode === RELATIONSHIP_APPROVAL_MODE.AUTO) {
    await createOrApproveFriendship({
      requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      targetType: "actor",
      targetActorId: actor.actorId,
    })
    const entry = await findExistingFriendEntry({
      workspaceId: params.workspaceId,
      ownerWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      peerType: "actor",
      peerActorId: actor.actorId,
    })
    return {
      outcome: "friend_active" as const,
      contact: entry
        ? {
            kind: "friend-actor" as const,
            id: entry.id,
          }
        : undefined,
    }
  }

  const requestResult = await createFriendRequest({
    requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
    targetType: "actor",
    targetActorId: actor.actorId,
    profileId: profile.id,
  })
  return {
    outcome: requestResult.created
      ? ("friend_request_created" as const)
      : ("friend_request_pending" as const),
    requestId: requestResult.request.id,
  }
}

export async function scanRelationshipQr(params: {
  workspaceId: string
  userId: string
  token: string
}) {
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }

  const profile = await repo.selectProfileByQrToken(params.token)
  if (!profile) {
    throw new Error("Relationship QR code not found")
  }

  if (profile.subjectType === "workspace_member") {
    return resolveMemberRelationshipProfile({
      workspaceId: params.workspaceId,
      userId: params.userId,
      viewerWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
      profile: {
        id: profile.id,
        workspaceId: profile.workspaceId,
        subjectType: profile.subjectType,
        subjectWorkspaceMemberId: profile.subjectWorkspaceMemberId,
        approvalMode: profile.approvalMode as ApprovalMode,
      },
    })
  }

  return requestRelationshipByIdentityProfile({
    workspaceId: params.workspaceId,
    userId: params.userId,
    profileId: profile.id,
    requireSearchable: false,
  })
}
