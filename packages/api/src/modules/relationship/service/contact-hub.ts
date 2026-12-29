import { v4 as uuidv4 } from "uuid"
import type {
  ContactHubDetailRecord,
  ContactHubRecord,
  DirectConversationOpenRecord,
} from "../presenter.js"
import {
  CONTACT_DIRECT_STATE,
  CONTACT_HUB_KIND,
  CONVERSATION_KIND,
  CONVERSATION_PARTICIPANT_TYPE,
  CONTACT_TARGET_TYPE,
  DIRECT_CONVERSATION_OPEN_STATUS,
  RELATIONSHIP_APPROVAL_MODE,
  RELATIONSHIP_PROFILE_SUBJECT_TYPE,
  SUBJECT_KIND,
  type ContactHubKind,
} from "@synapse/shared"
import { upsertAccessSubjectDefault } from "../../access/guards.js"
import { createChatConversation } from "../../chat/create-conversation.js"
import { listWorkspaceConversationViews } from "../../chat/app-read.js"
import { getWorkspaceMemberIdentity } from "../../chat/workspace-identity.js"
import {
  canonicalizeDirectConversationPair,
  directConversationIdentityKey,
  type DirectConversationIdentity,
} from "../../chat/direct-binding.js"
import { mapConversationSummaryView } from "../../chat/summary-view.js"
import * as repo from "../repo.js"
import {
  type ActorSummary,
  type ContactHubEntry,
  type RemoteAgentSummary,
  asActorRole,
  workspaceSummary,
  getWorkspaceById,
  getWorkspaceMemberSummaryByUser,
  getWorkspaceMemberSummaryById,
  getActorSummary,
  getRemoteAgentSummary,
  mapMemberFriendEntry,
  mapActorFriendEntry,
  mapRemoteAgentFriendEntry,
  mapWorkspaceMemberEntry,
  mapWorkspaceActorEntry,
  mapWorkspaceRemoteAgentEntry,
  ensureRelationshipProfile,
  isUniqueViolation,
} from "./shared.js"
import {
  grantActorContactVisibilityToMember,
  grantRemoteAgentContactVisibilityToMember,
  hasWorkspaceResourceContactVisible,
  createActorAccessRequest,
  createRemoteAgentAccessRequest,
  getActorAccessState,
  getRemoteAgentAccessState,
  listActorAccessRequests,
  listRemoteAgentAccessRequests,
} from "./access-requests.js"
import { listFriendRequests } from "./friends.js"

export async function loadViewerDirectConversationMap(
  workspaceMemberId: string
) {
  // P1b: filter by the viewer's workspace_member subject_id (resolved via
  // upsertAccessSubject), not the dropped participant_*_workspace_member_id
  // columns.
  const viewerSubjectId = await upsertAccessSubjectDefault({
    kind: SUBJECT_KIND.WORKSPACE_MEMBER,
    workspaceMemberId: workspaceMemberId,
  })
  const rows =
    await repo.selectDirectConversationBindingsForSubject(viewerSubjectId)

  const viewerIdentity: DirectConversationIdentity = {
    kind: "workspace_member",
    workspaceMemberId,
  }
  const map = new Map<string, string>()
  for (const row of rows) {
    const peer = await repo.directConversationBindingPeerDefault(
      {
        participant_one_subject_id: row.participantOneSubjectId,
        participant_two_subject_id: row.participantTwoSubjectId,
      },
      viewerIdentity
    )
    if (!peer) continue
    map.set(directConversationIdentityKey(peer), row.conversationId)
  }
  return map
}

export async function findDirectConversationId(
  left: DirectConversationIdentity,
  right: DirectConversationIdentity
) {
  const pair = canonicalizeDirectConversationPair(left, right)
  const values = await repo.directConversationBindingValuesDefault(pair)
  return repo.selectDirectConversationIdByPair(values)
}

export async function resolveContactReference(params: {
  workspaceId: string
  userId: string
  contactKind: ContactHubKind
  contactId: string
}) {
  const viewer = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )

  if (params.contactKind === "workspace-member") {
    const member = await getWorkspaceMemberSummaryById(params.contactId)
    if (!member || member.workspace.id !== params.workspaceId) {
      throw new Error("Workspace member not found")
    }
    if (viewer && member.workspaceMemberId === viewer.workspaceMemberId) {
      throw new Error("Cannot open a direct conversation with yourself")
    }
    return {
      kind: params.contactKind,
      member,
      peerIdentity: {
        kind: "workspace_member" as const,
        workspaceMemberId: member.workspaceMemberId,
      },
    }
  }

  if (params.contactKind === "workspace-actor") {
    const actor = await getActorSummary(params.contactId)
    if (!actor || actor.workspace.id !== params.workspaceId) {
      throw new Error("Actor not found")
    }
    return {
      kind: params.contactKind,
      actor,
      peerIdentity: {
        kind: "actor" as const,
        actorId: actor.actorId,
      },
    }
  }

  if (params.contactKind === "workspace-remote-agent") {
    const remoteAgent = await getRemoteAgentSummary(params.contactId)
    if (!remoteAgent || remoteAgent.workspace.id !== params.workspaceId) {
      throw new Error("Remote agent not found")
    }
    return {
      kind: params.contactKind,
      remoteAgent,
      peerIdentity: {
        kind: "remote_agent" as const,
        remoteAgentId: remoteAgent.remoteAgentId,
      },
    }
  }

  const friendEntry = await repo.selectFriendEntryById({
    workspaceId: params.workspaceId,
    ownerWorkspaceMemberId: viewer?.workspaceMemberId || "",
    id: params.contactId,
  })
  if (!friendEntry) {
    throw new Error("Friend not found")
  }

  if (params.contactKind === "friend-member") {
    if (!friendEntry.peerWorkspaceMemberId) {
      throw new Error("Friend not found")
    }
    const member = await getWorkspaceMemberSummaryById(
      friendEntry.peerWorkspaceMemberId
    )
    if (!member) {
      throw new Error("Friend not found")
    }
    return {
      kind: params.contactKind,
      friendEntry,
      member,
      peerIdentity: {
        kind: "workspace_member" as const,
        workspaceMemberId: member.workspaceMemberId,
      },
    }
  }

  if (params.contactKind === "friend-remote-agent") {
    if (!friendEntry.peerRemoteAgentId) {
      throw new Error("Friend not found")
    }
    const remoteAgent = await getRemoteAgentSummary(
      friendEntry.peerRemoteAgentId
    )
    if (!remoteAgent) {
      throw new Error("Friend not found")
    }
    return {
      kind: params.contactKind,
      friendEntry,
      remoteAgent,
      peerIdentity: {
        kind: "remote_agent" as const,
        remoteAgentId: remoteAgent.remoteAgentId,
      },
    }
  }

  if (!friendEntry.peerActorId) {
    throw new Error("Friend not found")
  }
  const actor = await getActorSummary(friendEntry.peerActorId)
  if (!actor) {
    throw new Error("Friend not found")
  }
  return {
    kind: params.contactKind,
    friendEntry,
    actor,
    peerIdentity: {
      kind: "actor" as const,
      actorId: actor.actorId,
    },
  }
}

export async function buildContactHubEntryMap(params: {
  workspaceId: string
  userId: string
}) {
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  const directConversationMap = viewerWorkspaceMember
    ? await loadViewerDirectConversationMap(
        viewerWorkspaceMember.workspaceMemberId
      )
    : new Map<string, string>()
  const [
    members,
    actors,
    remoteAgents,
    friendEntries,
    pendingActorAccessRows,
    pendingRemoteAgentAccessRows,
  ] = await Promise.all([
    repo.selectWorkspaceMembersForHub(params.workspaceId, params.userId),
    repo.selectWorkspaceActorsForHub(params.workspaceId),
    repo.selectWorkspaceRemoteAgentsForHub(params.workspaceId),
    viewerWorkspaceMember
      ? repo.selectFriendEntriesForOwner({
          workspaceId: params.workspaceId,
          ownerWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
        })
      : repo.selectFriendEntriesForOwner({
          workspaceId: params.workspaceId,
          ownerWorkspaceMemberId: "",
        }),
    viewerWorkspaceMember
      ? repo
          .selectPendingResourceGrantRequestIdsByKind({
            workspaceId: params.workspaceId,
            requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
            kind: "actor",
          })
          .then((rows) =>
            rows.map((row) => ({ actorId: row.workspaceResourceId }))
          )
      : Promise.resolve([] as { actorId: string | null }[]),
    viewerWorkspaceMember
      ? repo
          .selectPendingResourceGrantRequestIdsByKind({
            workspaceId: params.workspaceId,
            requesterWorkspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
            kind: "remote_agent",
          })
          .then((rows) =>
            rows.map((row) => ({ remoteAgentId: row.workspaceResourceId }))
          )
      : Promise.resolve([] as { remoteAgentId: string | null }[]),
  ])

  const pendingActorAccessIds = new Set(
    pendingActorAccessRows
      .map((row) => row.actorId)
      .filter((id): id is string => !!id)
  )
  const pendingRemoteAgentAccessIds = new Set(
    pendingRemoteAgentAccessRows
      .map((row) => row.remoteAgentId)
      .filter((id): id is string => !!id)
  )

  const workspaceMembers = members.map((row) =>
    mapWorkspaceMemberEntry({
      member: {
        workspace: workspaceSummary(row),
        workspaceMemberId: row.workspaceMemberId,
        userId: row.userId,
        trustLevel: row.trustLevel,
        name: row.name,
        email: row.email,
        avatarFileId: row.avatarFileId,
      },
      conversationId: directConversationMap.get(
        directConversationIdentityKey({
          kind: "workspace_member",
          workspaceMemberId: row.workspaceMemberId,
        })
      ),
    })
  )

  const actorApprovalRequirements =
    await repo.deriveRequiresContactApprovalManyDefault(
      "actor",
      params.workspaceId,
      actors.map((row) => row.actorId)
    )
  const workspaceActors: ContactHubEntry[] = []
  for (const row of actors) {
    const actor: ActorSummary = {
      workspace: workspaceSummary(row),
      actorId: row.actorId,
      displayName: row.displayName,
      title: row.title,
      role: asActorRole(row.role),
      avatarFileId: row.avatarFileId,
      avatarEmoji: row.avatarEmoji,
      requiresContactApproval:
        actorApprovalRequirements.get(row.actorId) ?? true,
      isPublicShared: Boolean(row.isPublicShared),
    }
    const conversationId = directConversationMap.get(
      directConversationIdentityKey({
        kind: "actor",
        actorId: actor.actorId,
      })
    )
    const accessState = await getActorAccessState({
      workspaceId: params.workspaceId,
      userId: params.userId,
      actor,
      conversationId,
      pendingRequestActorIds: pendingActorAccessIds,
    })
    workspaceActors.push(
      mapWorkspaceActorEntry({
        actor,
        conversationId,
        accessState,
      })
    )
  }

  const remoteAgentApprovalRequirements =
    await repo.deriveRequiresContactApprovalManyDefault(
      "remote_agent",
      params.workspaceId,
      remoteAgents.map((row) => row.remoteAgentId)
    )
  const workspaceRemoteAgents: ContactHubEntry[] = []
  for (const row of remoteAgents) {
    const remoteAgent: RemoteAgentSummary = {
      workspace: workspaceSummary(row),
      remoteAgentId: row.remoteAgentId,
      displayName: row.displayName,
      title: row.title,
      runtimeKind: row.runtimeKind,
      avatarFileId: row.avatarFileId,
      avatarEmoji: row.avatarEmoji,
      requiresContactApproval:
        remoteAgentApprovalRequirements.get(row.remoteAgentId) ?? true,
      isPublicShared: Boolean(row.isPublicShared),
    }
    const conversationId = directConversationMap.get(
      directConversationIdentityKey({
        kind: "remote_agent",
        remoteAgentId: remoteAgent.remoteAgentId,
      })
    )
    const accessState = await getRemoteAgentAccessState({
      workspaceId: params.workspaceId,
      userId: params.userId,
      remoteAgent,
      conversationId,
      pendingRequestRemoteAgentIds: pendingRemoteAgentAccessIds,
    })
    workspaceRemoteAgents.push(
      mapWorkspaceRemoteAgentEntry({
        remoteAgent,
        conversationId,
        accessState,
      })
    )
  }

  const friends: ContactHubEntry[] = []
  for (const entry of friendEntries) {
    if (entry.peerKind === "workspace_member" && entry.peerWorkspaceMemberId) {
      const peer = await getWorkspaceMemberSummaryById(
        entry.peerWorkspaceMemberId
      )
      if (!peer) continue
      friends.push(
        mapMemberFriendEntry({
          entryId: entry.id,
          peer,
          conversationId: directConversationMap.get(
            directConversationIdentityKey({
              kind: "workspace_member",
              workspaceMemberId: peer.workspaceMemberId,
            })
          ),
        })
      )
      continue
    }
    if (entry.peerKind === "actor" && entry.peerActorId) {
      const actor = await getActorSummary(entry.peerActorId)
      if (!actor) continue
      friends.push(
        mapActorFriendEntry({
          entryId: entry.id,
          actor,
          conversationId: directConversationMap.get(
            directConversationIdentityKey({
              kind: "actor",
              actorId: entry.peerActorId,
            })
          ),
        })
      )
      continue
    }
    if (entry.peerKind === "remote_agent" && entry.peerRemoteAgentId) {
      const remoteAgent = await getRemoteAgentSummary(entry.peerRemoteAgentId)
      if (!remoteAgent) continue
      friends.push(
        mapRemoteAgentFriendEntry({
          entryId: entry.id,
          remoteAgent,
          conversationId: directConversationMap.get(
            directConversationIdentityKey({
              kind: "remote_agent",
              remoteAgentId: entry.peerRemoteAgentId,
            })
          ),
        })
      )
    }
  }

  return {
    workspaceMembers,
    workspaceActors,
    workspaceRemoteAgents,
    friends,
  }
}

export async function listFriends(params: {
  workspaceId: string
  userId: string
}) {
  const entries = (await buildContactHubEntryMap(params)).friends
  return { friends: entries }
}

export async function getContactHub(params: {
  workspaceId: string
  userId: string
}): Promise<ContactHubRecord> {
  const viewerWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!viewerWorkspaceMember) {
    throw new Error("Workspace member not found")
  }
  const [
    { incoming: friendIncoming },
    { incoming: actorIncoming },
    { incoming: remoteAgentIncoming },
    entries,
  ] = await Promise.all([
    listFriendRequests(params),
    listActorAccessRequests(params),
    listRemoteAgentAccessRequests(params),
    buildContactHubEntryMap(params),
  ])
  const threads = await listWorkspaceConversationViews({
    workspaceId: params.workspaceId,
    workspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
  })
  const groups = await Promise.all(
    threads
      .filter((thread) => thread.kind === CONVERSATION_KIND.GROUP)
      .map((thread) =>
        mapConversationSummaryView(
          {
            id: thread.conversationId,
            kind: thread.kind,
            is_im: thread.isIm,
            title: thread.title,
            unread_count: thread.unreadCount,
            createdAt: thread.createdAt,
            transport_kind: undefined,
          },
          {
            workspaceMemberId: viewerWorkspaceMember.workspaceMemberId,
          }
        )
      )
  )

  return {
    requestSummary: {
      friendPendingCount: friendIncoming.length,
      actorAccessPendingCount: actorIncoming.length,
      remoteAgentAccessPendingCount: remoteAgentIncoming.length,
      totalPendingCount:
        friendIncoming.length +
        actorIncoming.length +
        remoteAgentIncoming.length,
    },
    workspaceActors: entries.workspaceActors,
    workspaceRemoteAgents: entries.workspaceRemoteAgents,
    workspaceMembers: entries.workspaceMembers,
    friends: entries.friends,
    groups,
  }
}

export async function getContactHubDetail(params: {
  workspaceId: string
  userId: string
  contactKind: ContactHubKind
  contactId: string
}): Promise<ContactHubDetailRecord> {
  const hub = await getContactHub({
    workspaceId: params.workspaceId,
    userId: params.userId,
  })
  const entry = [
    ...hub.workspaceActors,
    ...((hub as any).workspaceRemoteAgents ?? []),
    ...hub.workspaceMembers,
    ...hub.friends,
  ].find(
    (item) => item.kind === params.contactKind && item.id === params.contactId
  )
  if (!entry) {
    throw new Error("Contact not found")
  }

  const relatedGroups = hub.groups.filter((conversation) => {
    if (entry.actorId) {
      return conversation.participants.some(
        (participant) =>
          participant.participantType === CONVERSATION_PARTICIPANT_TYPE.ACTOR &&
          participant.actorId === entry.actorId
      )
    }
    if (entry.remoteAgentId) {
      return conversation.participants.some(
        (participant) =>
          participant.participantType ===
            CONVERSATION_PARTICIPANT_TYPE.REMOTE_AGENT &&
          participant.remoteAgentId === entry.remoteAgentId
      )
    }
    if (entry.workspaceMemberId) {
      return conversation.participants.some(
        (participant) =>
          participant.participantType ===
            CONVERSATION_PARTICIPANT_TYPE.WORKSPACE_MEMBER &&
          participant.workspaceMemberId === entry.workspaceMemberId
      )
    }
    return false
  })

  return {
    contact: entry,
    groups: relatedGroups,
  }
}

export async function openDirectConversation(params: {
  workspaceId: string
  userId: string
  contactKind: ContactHubKind
  contactId: string
}): Promise<DirectConversationOpenRecord> {
  const resolved = await resolveContactReference(params)
  const requesterWorkspaceMember = await getWorkspaceMemberIdentity(
    params.workspaceId,
    params.userId
  )
  if (!requesterWorkspaceMember) {
    throw new Error("Workspace member not found")
  }
  const requesterIdentity: DirectConversationIdentity = {
    kind: RELATIONSHIP_PROFILE_SUBJECT_TYPE.MEMBER,
    workspaceMemberId: requesterWorkspaceMember.workspaceMemberId,
  }

  if (resolved.kind === CONTACT_HUB_KIND.WORKSPACE_ACTOR && resolved.actor) {
    const canSee = await hasWorkspaceResourceContactVisible({
      workspaceId: params.workspaceId,
      userId: params.userId,
      workspaceResourceId: resolved.actor.actorId,
    })

    if (!canSee && resolved.actor.requiresContactApproval) {
      const profile = await ensureRelationshipProfile({
        workspaceId: params.workspaceId,
        createdByWorkspaceMemberId: requesterWorkspaceMember.workspaceMemberId,
        subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.ACTOR,
        subjectActorId: resolved.actor.actorId,
      })
      if (profile.approvalMode === RELATIONSHIP_APPROVAL_MODE.AUTO) {
        await grantActorContactVisibilityToMember({
          workspaceId: params.workspaceId,
          actorId: resolved.actor.actorId,
          requesterWorkspaceMemberId:
            requesterWorkspaceMember.workspaceMemberId,
          createdByWorkspaceMemberId:
            requesterWorkspaceMember.workspaceMemberId,
        })
      } else {
        const accessRequest = await createActorAccessRequest({
          workspaceId: params.workspaceId,
          actorId: resolved.actor.actorId,
          requesterWorkspaceMemberId:
            requesterWorkspaceMember.workspaceMemberId,
        })
        return {
          status: DIRECT_CONVERSATION_OPEN_STATUS.PENDING_APPROVAL,
          requestId: accessRequest.request.id,
        }
      }
    }
  }

  if (
    resolved.kind === CONTACT_HUB_KIND.WORKSPACE_REMOTE_AGENT &&
    resolved.remoteAgent
  ) {
    // A direct conversation is a native (non-IM, workspace-scoped) conversation
    // (kind=direct, no transport binding), so its participants must all belong
    // to the
    // requester's workspace. A friend remote agent from another workspace
    // (public-shared discovery makes this reachable) cannot be opened as a
    // direct chat — reject explicitly here rather than letting it surface as a
    // generic invalid_remote_agent / participant-trigger error downstream.
    if (resolved.remoteAgent.workspace.id !== params.workspaceId) {
      throw new Error(
        "Cannot open a direct conversation with a remote agent from another workspace"
      )
    }
    const canSee = await hasWorkspaceResourceContactVisible({
      workspaceId: params.workspaceId,
      userId: params.userId,
      workspaceResourceId: resolved.remoteAgent.remoteAgentId,
    })

    if (!canSee && resolved.remoteAgent.requiresContactApproval) {
      const profile = await ensureRelationshipProfile({
        workspaceId: params.workspaceId,
        createdByWorkspaceMemberId: requesterWorkspaceMember.workspaceMemberId,
        subjectType: RELATIONSHIP_PROFILE_SUBJECT_TYPE.REMOTE_AGENT,
        subjectRemoteAgentId: resolved.remoteAgent.remoteAgentId,
      })
      if (profile.approvalMode === RELATIONSHIP_APPROVAL_MODE.AUTO) {
        await grantRemoteAgentContactVisibilityToMember({
          workspaceId: params.workspaceId,
          remoteAgentId: resolved.remoteAgent.remoteAgentId,
          requesterWorkspaceMemberId:
            requesterWorkspaceMember.workspaceMemberId,
        })
      } else {
        const accessRequest = await createRemoteAgentAccessRequest({
          workspaceId: params.workspaceId,
          remoteAgentId: resolved.remoteAgent.remoteAgentId,
          requesterWorkspaceMemberId:
            requesterWorkspaceMember.workspaceMemberId,
        })
        return {
          status: DIRECT_CONVERSATION_OPEN_STATUS.PENDING_APPROVAL,
          requestId: accessRequest.request.id,
        }
      }
    }
  }

  const existingConversationId = await findDirectConversationId(
    requesterIdentity,
    resolved.peerIdentity
  )
  if (existingConversationId) {
    return {
      status: DIRECT_CONVERSATION_OPEN_STATUS.READY,
      created: false,
      conversationId: existingConversationId,
    }
  }

  try {
    const targetWorkspaceMemberId =
      resolved.peerIdentity.kind === RELATIONSHIP_PROFILE_SUBJECT_TYPE.MEMBER
        ? resolved.member?.workspaceMemberId
        : undefined
    if (
      resolved.peerIdentity.kind === RELATIONSHIP_PROFILE_SUBJECT_TYPE.MEMBER &&
      !targetWorkspaceMemberId
    ) {
      throw new Error("Peer workspace membership not found")
    }
    const created = await createChatConversation({
      workspaceId: params.workspaceId,
      userId: params.userId,
      clientRequestId: uuidv4(),
      kind: CONVERSATION_KIND.DIRECT,
      actorIds:
        resolved.peerIdentity.kind === RELATIONSHIP_PROFILE_SUBJECT_TYPE.ACTOR
          ? [resolved.peerIdentity.actorId]
          : [],
      remoteAgentIds:
        resolved.peerIdentity.kind ===
        RELATIONSHIP_PROFILE_SUBJECT_TYPE.REMOTE_AGENT
          ? [resolved.peerIdentity.remoteAgentId]
          : [],
      workspaceMemberIds: targetWorkspaceMemberId
        ? [targetWorkspaceMemberId]
        : [],
    })

    const directBindingValues =
      await repo.directConversationBindingValuesDefault(
        canonicalizeDirectConversationPair(
          requesterIdentity,
          resolved.peerIdentity
        )
      )
    await repo.insertDirectConversationBinding({
      conversationId: created.conversation.conversationId as string,
      participantOneSubjectId: directBindingValues.participant_one_subject_id,
      participantTwoSubjectId: directBindingValues.participant_two_subject_id,
    })

    return {
      status: DIRECT_CONVERSATION_OPEN_STATUS.READY,
      created: true,
      conversationId: created.conversation.conversationId as string,
    }
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error
    }
    const retryConversationId = await findDirectConversationId(
      requesterIdentity,
      resolved.peerIdentity
    )
    if (!retryConversationId) throw error
    return {
      status: DIRECT_CONVERSATION_OPEN_STATUS.READY,
      created: false,
      conversationId: retryConversationId,
    }
  }
}
