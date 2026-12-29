import type {
  PendingConversationRead,
  StoredChatQueueState,
} from "@/lib/chat-persistence"
import type {
  ActorRuntimeState,
  CanonicalContentBlock,
  ChatConversationItem,
  ChatConversationReadWatermarkResponse,
  ChatConversationView,
  ChatSyncEvent,
  ConversationEntityRef,
  ConversationFeedEventPayloadMap,
  RemoteAgentRuntimeState,
  ServerToolCall,
  TaskSummary,
} from "@synapse/shared"
import {
  ACTOR_RUNTIME_HEALTH,
  CONVERSATION_KIND,
  CONVERSATION_MESSAGE_SUBTYPE,
  CONVERSATION_PARTICIPANT_TYPE,
  CONVERSATION_STATUS,
  extractText,
  normalizeCanonicalContentBlocks,
  summarizeConversationEvent,
  textBlocks,
} from "@synapse/shared"
import {
  clearConversationTombstone,
  upsertConversationWithTombstoneGuard,
} from "../chat-store-queue"
import type {
  ActorAvatarStatus,
  ChatState,
  ChatWorkspaceSnapshot,
  ConversationMember,
  ConversationParticipant,
  ConversationRuntimeMap,
  ConversationSummary,
  FeedMessage,
  OutboxEntry,
  RemoteAgentAvatarStatus,
  ThinkingPhase,
} from "./types"

export function normalizeContentBlocks(
  blocks: unknown
): CanonicalContentBlock[] {
  if (!Array.isArray(blocks)) {
    return []
  }
  return normalizeCanonicalContentBlocks(blocks)
}

export function sortRawConversations(conversations: ChatConversationView[]) {
  return [...conversations].sort((left, right) => {
    const leftPinned = left.pinnedSortKey
      ? new Date(left.pinnedSortKey).getTime()
      : 0
    const rightPinned = right.pinnedSortKey
      ? new Date(right.pinnedSortKey).getTime()
      : 0

    if (leftPinned !== rightPinned) {
      return rightPinned - leftPinned
    }

    const leftAt = left.lastItem?.createdAt ?? left.updatedAt ?? left.createdAt
    const rightAt =
      right.lastItem?.createdAt ?? right.updatedAt ?? right.createdAt

    return new Date(rightAt).getTime() - new Date(leftAt).getTime()
  })
}

export function upsertRawConversation(
  conversations: ChatConversationView[],
  incoming: ChatConversationView
) {
  const next = conversations.filter(
    (conversation) => conversation.conversationId !== incoming.conversationId
  )
  next.push(incoming)
  return sortRawConversations(next)
}

/**
 * Remove a conversation from a snapshot and record a tombstone at `removedSeq`.
 * Pure data helper shared by the membership.updated reducer and the bootstrap
 * authoritative prune. Also purges the conversation's pendingReads + outbox so
 * the flusher won't keep POSTing to a conversation the member was removed from
 * (those would 403/404 forever). selected/visible/loadedMessageItems are NOT in
 * the snapshot — createStateFromSnapshot clears them automatically once the
 * conversation leaves snapshot.conversations.
 *
 * `removedSeq` is the member_seq boundary: a later but lower-seq stale upsert
 * (memberSeq <= removedSeq) is refused by upsertConversationWithTombstoneGuard,
 * so the conversation cannot resurrect until a fresh re-add clears the tombstone.
 */
export function pruneConversationFromSnapshot(
  snapshot: ChatWorkspaceSnapshot,
  conversationId: string,
  removedSeq: number
): ChatWorkspaceSnapshot {
  const nextPendingReads = { ...snapshot.pendingReads }
  delete nextPendingReads[conversationId]
  const nextOutbox = Object.fromEntries(
    Object.entries(snapshot.outbox).filter(
      ([, entry]) => entry.conversationId !== conversationId
    )
  )
  const existing = snapshot.tombstones[conversationId]
  const nextTombstones = {
    ...snapshot.tombstones,
    [conversationId]: {
      conversationId,
      removedSeq: Math.max(removedSeq, existing?.removedSeq ?? 0),
    },
  }
  return {
    ...snapshot,
    conversations: snapshot.conversations.filter(
      (conversation) => conversation.conversationId !== conversationId
    ),
    pendingReads: nextPendingReads,
    outbox: nextOutbox,
    tombstones: nextTombstones,
  }
}

export function mergeRawItems(
  existing: ChatConversationItem[],
  incoming: ChatConversationItem[]
) {
  const byId = new Map<string, ChatConversationItem>()

  for (const item of existing) {
    byId.set(item.id, item)
  }
  for (const item of incoming) {
    byId.set(item.id, item)
  }

  return [...byId.values()].sort((left, right) => {
    if (left.sequence !== right.sequence) {
      return left.sequence - right.sequence
    }
    return (
      new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime()
    )
  })
}

export function patchTaskInRawItem(
  item: ChatConversationItem,
  payload: ChatSyncEvent<"task.updated">["payload"]
) {
  if (
    item.itemType !== "event" ||
    item.subtype !== "task_requested" ||
    !item.eventPayload ||
    typeof item.eventPayload !== "object"
  ) {
    return item
  }

  const currentTask =
    "task" in item.eventPayload
      ? (item.eventPayload.task as TaskSummary | undefined)
      : undefined

  if (item.id !== payload.itemId && currentTask?.id !== payload.taskId) {
    return item
  }

  return {
    ...item,
    eventPayload: {
      ...(item.eventPayload as ConversationFeedEventPayloadMap["task_requested"]),
      task: payload.task,
    },
  }
}

export function patchTaskInRawItems(
  items: ChatConversationItem[],
  payload: ChatSyncEvent<"task.updated">["payload"]
) {
  return mergeRawItems(
    [],
    items.map((item) => patchTaskInRawItem(item, payload))
  )
}

export function applyTaskUpdatedToSnapshot(
  snapshot: ChatWorkspaceSnapshot,
  payload: ChatSyncEvent<"task.updated">["payload"]
) {
  const currentConversation = snapshot.conversations.find(
    (conversation) => conversation.conversationId === payload.conversationId
  )
  if (!currentConversation) {
    return snapshot
  }

  const nextLastItem =
    payload.itemId && currentConversation.lastItem?.itemId === payload.itemId
      ? {
          ...currentConversation.lastItem,
          previewText: summarizeConversationEvent("task_requested", {
            task: payload.task,
          }),
        }
      : currentConversation.lastItem

  return {
    ...snapshot,
    conversations: upsertRawConversation(snapshot.conversations, {
      ...currentConversation,
      lastItem: nextLastItem,
    }),
  }
}

export function sortMessages(messages: FeedMessage[]) {
  return [...messages].sort((left, right) => {
    if (left.sequence !== right.sequence) {
      return left.sequence - right.sequence
    }
    return (
      new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime()
    )
  })
}

export function sumConversationUnread(conversations: ConversationSummary[]) {
  return conversations.reduce(
    (sum, conversation) => sum + conversation.unreadCount,
    0
  )
}

export function getViewerParticipant(
  conversation: ChatConversationView | undefined,
  workspaceMemberId?: string | null
) {
  if (!conversation || !workspaceMemberId) {
    return undefined
  }

  return conversation.participants.find(
    (participant) =>
      participant.participantType ===
        CONVERSATION_PARTICIPANT_TYPE.WORKSPACE_MEMBER &&
      participant.workspaceMemberId === workspaceMemberId
  )
}

export function getPeerParticipant(
  conversation: ChatConversationView,
  workspaceMemberId?: string | null
) {
  return (
    conversation.participants.find(
      (participant) =>
        participant.state === "active" &&
        !(
          participant.participantType ===
            CONVERSATION_PARTICIPANT_TYPE.WORKSPACE_MEMBER &&
          participant.workspaceMemberId === workspaceMemberId
        )
    ) ?? conversation.participants[0]
  )
}

export function getConversationDisplayName(
  conversation: ChatConversationView,
  workspaceMemberId?: string | null
) {
  if (conversation.kind === CONVERSATION_KIND.DIRECT) {
    const peer = getPeerParticipant(conversation, workspaceMemberId)
    return peer?.name?.trim() || conversation.title?.trim() || "Direct chat"
  }

  return conversation.title?.trim() || "Group chat"
}

export function resolveConversationAvatarUrl(
  conversation: ChatConversationView,
  workspaceMemberId?: string | null
) {
  if (conversation.presentation?.avatarUrl) {
    return conversation.presentation.avatarUrl
  }

  const peer = getPeerParticipant(conversation, workspaceMemberId)
  return peer?.avatarUrl
}

export function resolveConversationTransportKind(
  conversation: ChatConversationView
) {
  return conversation.participants.find(
    (participant) => participant.transportKind
  )?.transportKind
}

export function toConversationMember(
  participant: ChatConversationView["participants"][number]
): ConversationMember {
  const id =
    participant.actorId ||
    participant.remoteAgentId ||
    participant.workspaceMemberId ||
    participant.externalUserKey ||
    participant.participantId

  return {
    participantId: participant.participantId,
    participantType: participant.participantType,
    id,
    workspaceMemberId: participant.workspaceMemberId,
    remoteAgentId: participant.remoteAgentId,
    name: participant.name || "Unknown",
    role: participant.role || participant.roleKey,
    title: participant.title,
    emoji: participant.avatarEmoji,
    avatarUrl: participant.avatarUrl,
    sessionStatus: participant.sessionStatus,
    externalUserKey: participant.externalUserKey,
    transportKind: participant.transportKind,
    transportAddressId: participant.transportAddressId,
  }
}

export function toConversationParticipant(
  participant: ChatConversationView["participants"][number]
): ConversationParticipant {
  return {
    id:
      participant.actorId ||
      participant.workspaceMemberId ||
      participant.externalUserKey ||
      participant.participantId,
    name: participant.name || "Unknown",
    role:
      participant.role || participant.roleKey || participant.participantType,
    emoji: participant.avatarEmoji,
    avatarUrl: participant.avatarUrl,
    title: participant.title,
  }
}

export function deriveLastMessageRole(
  author?: ConversationEntityRef,
  itemType?: "message" | "event" | "summary" | "control"
) {
  if (itemType === "event") {
    return "system"
  }
  if (
    author?.participantType === CONVERSATION_PARTICIPANT_TYPE.WORKSPACE_MEMBER
  ) {
    return "user"
  }
  if (author?.participantType === CONVERSATION_PARTICIPANT_TYPE.ACTOR) {
    return "assistant"
  }
  if (author?.participantType === CONVERSATION_PARTICIPANT_TYPE.REMOTE_AGENT) {
    return "assistant"
  }
  return "system"
}

export function getAdjustedUnreadCount(
  conversation: ChatConversationView,
  pendingRead?: PendingConversationRead
) {
  if (!pendingRead) {
    return conversation.unreadCount
  }

  const latestSequence = conversation.lastItem?.sequence ?? 0
  if (pendingRead.readUpToSequence >= latestSequence) {
    return 0
  }

  return conversation.unreadCount
}

export function rawConversationToSummary(
  conversation: ChatConversationView,
  snapshot: ChatWorkspaceSnapshot
): ConversationSummary {
  const activeParticipants = conversation.participants.filter(
    (participant) => participant.state === "active"
  )
  const title = getConversationDisplayName(
    conversation,
    snapshot.workspaceMemberId ?? null
  )

  return {
    id: conversation.conversationId,
    status: conversation.status,
    transportKind: resolveConversationTransportKind(conversation),
    participants: activeParticipants.map(toConversationParticipant),
    members: activeParticipants.map(toConversationMember),
    lastMessage: conversation.lastItem
      ? {
          content: conversation.lastItem.previewText,
          role: deriveLastMessageRole(
            conversation.lastItem.author,
            conversation.lastItem.itemType
          ),
          actorName:
            conversation.lastItem.author?.participantType ===
            CONVERSATION_PARTICIPANT_TYPE.ACTOR
              ? conversation.lastItem.author.name
              : undefined,
          createdAt: conversation.lastItem.createdAt,
        }
      : undefined,
    unreadCount: getAdjustedUnreadCount(
      conversation,
      snapshot.pendingReads[conversation.conversationId]
    ),
    createdAt: conversation.createdAt,
    title,
    name: title,
    avatarUrl: resolveConversationAvatarUrl(
      conversation,
      snapshot.workspaceMemberId ?? null
    ),
    permissions: {
      canManage: conversation.permissions.canManageConversation,
      canManageMembers: conversation.permissions.canManageParticipants,
    },
  }
}

export function buildMessagePreview(item: FeedMessage) {
  const text = item.content.trim()
  if (text) {
    return text
  }

  if (item.contentBlocks.some((block) => block.type === "file_ref")) {
    return "Attachment"
  }

  return item.kind === "event" ? "System event" : ""
}

export function outboxEntryToMessage(
  entry: OutboxEntry,
  conversation: ChatConversationView | undefined,
  workspaceMemberId?: string | null
): FeedMessage {
  const viewer = getViewerParticipant(conversation, workspaceMemberId)
  const author = viewer
    ? ({
        participantId: viewer.participantId,
        participantType: viewer.participantType,
        workspaceMemberId: viewer.workspaceMemberId,
        actorId: viewer.actorId,
        externalUserKey: viewer.externalUserKey,
        transportAddressId: viewer.transportAddressId,
        transportKind: viewer.transportKind,
        name: viewer.name,
        title: viewer.title,
        role: viewer.role,
        avatarUrl: viewer.avatarUrl,
        avatarEmoji: viewer.avatarEmoji,
      } satisfies ConversationEntityRef)
    : undefined

  return {
    id: `local:${entry.clientMessageId}`,
    kind: "message",
    conversationId: entry.conversationId,
    sequence: entry.optimisticSequence,
    sessionId: "",
    role: "user",
    messageType: CONVERSATION_MESSAGE_SUBTYPE.CHAT_MESSAGE,
    content: extractText(entry.contentBlocks),
    contentBlocks: entry.contentBlocks,
    author,
    fromWorkspaceMemberId: viewer?.workspaceMemberId,
    createdAt: entry.createdAt,
    clientMessageId: entry.clientMessageId,
    deliveryStatus: entry.status,
    replyToItemId: entry.replyToItemId,
    replyTo: entry.replyTo,
  }
}

export function chatItemToFeedMessage(item: ChatConversationItem): FeedMessage {
  if (item.itemType === "event") {
    const blocks =
      Array.isArray(item.contentBlocks) && item.contentBlocks.length > 0
        ? item.contentBlocks
        : textBlocks(
            summarizeConversationEvent(item.subtype, item.eventPayload)
          )
    const content =
      typeof item.content === "string" && item.content.length > 0
        ? item.content
        : summarizeConversationEvent(item.subtype, item.eventPayload)
    const task =
      item.subtype === "task_requested" &&
      item.eventPayload &&
      typeof item.eventPayload === "object" &&
      "task" in item.eventPayload
        ? (item.eventPayload.task as TaskSummary)
        : undefined

    return {
      id: item.id,
      kind: "event",
      conversationId: item.conversationId,
      sequence: item.sequence,
      sessionId: item.sessionId || "",
      role: "system",
      messageType: item.subtype,
      content,
      contentBlocks: blocks,
      author: item.author,
      fromActorId: item.author?.actorId,
      fromWorkspaceMemberId: item.author?.workspaceMemberId,
      actorName:
        item.author?.participantType === CONVERSATION_PARTICIPANT_TYPE.ACTOR
          ? item.author.name
          : undefined,
      actorRole: item.author?.role,
      actorEmoji: item.author?.avatarEmoji,
      createdAt: item.createdAt,
      deliveryStatus: "sent",
      eventType: item.subtype,
      eventPayload: item.eventPayload,
      task,
    }
  }

  const metadata = item.metadata || {}

  return {
    id: item.id,
    kind: "message",
    conversationId: item.conversationId,
    sequence: item.sequence,
    sessionId: item.sessionId || "",
    role: item.role,
    messageType: item.subtype,
    content: item.content,
    contentBlocks: normalizeContentBlocks(item.contentBlocks),
    author: item.author,
    fromActorId: item.author?.actorId,
    fromWorkspaceMemberId: item.author?.workspaceMemberId,
    actorName:
      item.author?.participantType === CONVERSATION_PARTICIPANT_TYPE.ACTOR
        ? item.author.name
        : undefined,
    actorRole: item.author?.role,
    actorEmoji: item.author?.avatarEmoji,
    createdAt: item.createdAt,
    clientMessageId: item.clientMessageId,
    deliveryStatus: "sent",
    metadata,
    replyToItemId: item.replyToItemId,
    replyTo: item.replyTo,
    toolsUsed: metadata.toolsUsed as string[] | undefined,
    serverToolCalls: metadata.serverToolCalls as ServerToolCall[] | undefined,
    citationSources: metadata.citationSources as
      | Record<string, { url: string; title: string }>
      | undefined,
    coordination: Boolean(metadata.coordination),
    restrictedAudienceParticipantIds: item.restrictedAudienceParticipantIds,
    transport: item.transport,
    transportDeliveries: item.transportDeliveries,
  }
}

export function mergeMessagesWithOutbox(
  loadedItems: ChatConversationItem[],
  snapshot: ChatWorkspaceSnapshot,
  conversationId: string
) {
  let nextMessages = sortMessages(loadedItems.map(chatItemToFeedMessage))
  const conversation = snapshot.conversations.find(
    (entry) => entry.conversationId === conversationId
  )

  const pendingEntries = Object.values(snapshot.outbox)
    .filter((entry) => entry.conversationId === conversationId)
    .sort((left, right) => left.optimisticSequence - right.optimisticSequence)

  for (const entry of pendingEntries) {
    const hasServerMessage = nextMessages.some(
      (message) =>
        message.clientMessageId &&
        message.clientMessageId === entry.clientMessageId &&
        message.id !== `local:${entry.clientMessageId}`
    )

    if (hasServerMessage) {
      continue
    }

    nextMessages = sortMessages([
      ...nextMessages.filter(
        (message) => message.clientMessageId !== entry.clientMessageId
      ),
      outboxEntryToMessage(
        entry,
        conversation,
        snapshot.workspaceMemberId ?? null
      ),
    ])
  }

  return nextMessages
}

export function applyFeedMessageToConversation(
  conversation: ConversationSummary,
  item: FeedMessage
) {
  return {
    ...conversation,
    lastMessage: {
      content: buildMessagePreview(item),
      role: item.role,
      actorName: item.actorName,
      createdAt: item.createdAt,
    },
  }
}

export function applyOutboxToConversations(
  conversations: ConversationSummary[],
  snapshot: ChatWorkspaceSnapshot,
  runtimeMap: ConversationRuntimeMap
) {
  let nextConversations = conversations
  const pendingEntries = Object.values(snapshot.outbox).sort(
    (left, right) =>
      new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime()
  )

  for (const entry of pendingEntries) {
    const rawConversation = snapshot.conversations.find(
      (conversation) => conversation.conversationId === entry.conversationId
    )
    const optimisticMessage = outboxEntryToMessage(
      entry,
      rawConversation,
      snapshot.workspaceMemberId ?? null
    )

    nextConversations = sortConversations(
      nextConversations.map((conversation) =>
        conversation.id === entry.conversationId &&
        (!conversation.lastMessage ||
          new Date(entry.createdAt).getTime() >=
            new Date(conversation.lastMessage.createdAt).getTime())
          ? applyRuntimeMapToConversation(
              applyFeedMessageToConversation(conversation, optimisticMessage),
              runtimeMap[conversation.id]
            )
          : conversation
      )
    )
  }

  return nextConversations
}

export function sortConversations(conversations: ConversationSummary[]) {
  return [...conversations].sort((left, right) => {
    const leftAt = left.lastMessage?.createdAt || left.createdAt
    const rightAt = right.lastMessage?.createdAt || right.createdAt
    return new Date(rightAt).getTime() - new Date(leftAt).getTime()
  })
}

export function runtimePhaseToBadgePhase(
  runtime?: ActorRuntimeState
): ThinkingPhase | undefined {
  if (!runtime) return undefined
  if (
    runtime.health === ACTOR_RUNTIME_HEALTH.ERROR ||
    runtime.phase === "error"
  )
    return "error"
  if (runtime.phase === "tool") return "tool"
  if (runtime.phase === "responding") return "responding"
  if (
    runtime.phase === "thinking" ||
    runtime.laneState === "running" ||
    runtime.laneState === "queued"
  ) {
    return "thinking"
  }
  return undefined
}

export function runtimeToAvatarStatus(
  runtime?: ActorRuntimeState
): ActorAvatarStatus | undefined {
  if (!runtime) return undefined
  return runtimePhaseToBadgePhase(runtime) || "idle"
}

export function remoteAgentRuntimeToAvatarStatus(
  runtime?: RemoteAgentRuntimeState
): RemoteAgentAvatarStatus | undefined {
  return runtime?.state
}

export function applyRuntimeToConversationMembers(
  conversation: ConversationSummary,
  runtime: ActorRuntimeState
): ConversationSummary {
  return {
    ...conversation,
    members: conversation.members.map((member) =>
      member.participantType === CONVERSATION_PARTICIPANT_TYPE.ACTOR &&
      member.id === runtime.actorId
        ? { ...member, sessionStatus: runtime.laneState }
        : member
    ),
  }
}

export function deriveConversationStatus(
  conversation: ConversationSummary,
  runtimesForConversation?: Record<string, ActorRuntimeState>
) {
  const actorMembers = conversation.members.filter(
    (member) => member.participantType === CONVERSATION_PARTICIPANT_TYPE.ACTOR
  )
  if (actorMembers.length === 0) return CONVERSATION_STATUS.COMPLETED
  const hasOpenLane = actorMembers.some((member) => {
    const runtime = runtimesForConversation?.[member.id]
    const laneState = runtime?.laneState || member.sessionStatus
    return laneState !== "closed"
  })
  return hasOpenLane
    ? CONVERSATION_STATUS.ACTIVE
    : CONVERSATION_STATUS.COMPLETED
}

export function applyRuntimeMapToConversation(
  conversation: ConversationSummary,
  runtimesForConversation?: Record<string, ActorRuntimeState>
): ConversationSummary {
  if (!runtimesForConversation) {
    return {
      ...conversation,
      status: deriveConversationStatus(conversation, undefined),
    }
  }

  let nextConversation = conversation
  for (const runtime of Object.values(runtimesForConversation)) {
    nextConversation = applyRuntimeToConversationMembers(
      nextConversation,
      runtime
    )
  }

  return {
    ...nextConversation,
    status: deriveConversationStatus(nextConversation, runtimesForConversation),
  }
}

export function deriveConversationSummaries(
  snapshot: ChatWorkspaceSnapshot,
  runtimeMap: ConversationRuntimeMap
) {
  const base = sortRawConversations(snapshot.conversations).map(
    (conversation) =>
      applyRuntimeMapToConversation(
        rawConversationToSummary(conversation, snapshot),
        runtimeMap[conversation.conversationId]
      )
  )

  return applyOutboxToConversations(base, snapshot, runtimeMap)
}

export function createStateFromSnapshot(
  currentState: ChatState,
  snapshot: ChatWorkspaceSnapshot,
  input?: {
    selectedConversationId?: string | null
    visibleConversationId?: string | null
    loadedMessageItems?: ChatConversationItem[]
  }
) {
  const candidateSelectedConversationId =
    input?.selectedConversationId === undefined
      ? currentState.selectedConversationId
      : input.selectedConversationId

  const selectedConversationId =
    candidateSelectedConversationId &&
    snapshot.conversations.some(
      (conversation) =>
        conversation.conversationId === candidateSelectedConversationId
    )
      ? candidateSelectedConversationId
      : null

  const loadedMessageItems =
    input?.loadedMessageItems === undefined
      ? selectedConversationId === currentState.selectedConversationId
        ? currentState.loadedMessageItems
        : []
      : input.loadedMessageItems

  const visibleConversationId =
    input?.visibleConversationId === undefined
      ? currentState.visibleConversationId === selectedConversationId
        ? currentState.visibleConversationId
        : null
      : input.visibleConversationId

  const conversations = deriveConversationSummaries(
    snapshot,
    currentState.runtimeMap
  )
  const messages =
    selectedConversationId && loadedMessageItems.length >= 0
      ? mergeMessagesWithOutbox(
          loadedMessageItems,
          snapshot,
          selectedConversationId
        )
      : []

  return {
    snapshot,
    activeWorkspaceId: snapshot.workspaceId,
    workspaceMemberId: snapshot.workspaceMemberId ?? null,
    clientInstanceId: snapshot.clientInstanceId ?? null,
    outbox: snapshot.outbox,
    pendingReads: snapshot.pendingReads,
    conversations,
    messages: selectedConversationId ? messages : [],
    totalUnread: sumConversationUnread(conversations),
    selectedConversationId,
    visibleConversationId,
    loadedMessageItems: selectedConversationId ? loadedMessageItems : [],
  }
}

export function shouldIncrementUnreadCount(
  conversation: ChatConversationView,
  item: ChatConversationItem
) {
  return (
    item.itemType === "message" &&
    item.scope === "shared" &&
    item.surface === "visible" &&
    item.authorParticipantId !== conversation.viewerParticipantId
  )
}

export function applyReadWatermarkAck(
  snapshot: ChatWorkspaceSnapshot,
  response: ChatConversationReadWatermarkResponse
) {
  const pendingReads = { ...snapshot.pendingReads }
  const queued = pendingReads[response.conversationId]
  if (queued && queued.readUpToSequence <= response.readWatermarkSequence) {
    delete pendingReads[response.conversationId]
  }

  return {
    ...snapshot,
    pendingReads,
    conversations: snapshot.conversations.map((conversation) =>
      conversation.conversationId === response.conversationId
        ? { ...conversation, unreadCount: 0 }
        : conversation
    ),
  }
}

export function clearDeliveredOutbox(
  outbox: StoredChatQueueState["outbox"],
  items: ChatConversationItem[]
) {
  const deliveredClientIds = new Set(
    items
      .map((item) => item.clientMessageId)
      .filter((value): value is string => Boolean(value))
  )
  if (deliveredClientIds.size === 0) {
    return outbox
  }

  const nextOutbox = { ...outbox }
  for (const clientMessageId of deliveredClientIds) {
    delete nextOutbox[clientMessageId]
  }
  return nextOutbox
}

export function applySyncEventToSnapshot(
  snapshot: ChatWorkspaceSnapshot,
  event: ChatSyncEvent,
  visibleConversationId?: string | null
) {
  // NOTE: the persisted inboxCursor is NOT advanced here. It is the authoritative
  // resume cursor and is advanced ONLY by the contiguous sync drain and by
  // bootstrap (see syncFromServer / bootstrapWorkspaceSnapshot). Live frames
  // advance the in-memory liveCursor separately, in handleSyncEvent, after the
  // ordering check — so a best-effort/out-of-order live frame can never push the
  // durable resume point past an event that was never applied.
  let nextSnapshot: ChatWorkspaceSnapshot = snapshot

  switch (event.eventType) {
    case "conversation.upsert": {
      const payload =
        event.payload as ChatSyncEvent<"conversation.upsert">["payload"]
      nextSnapshot = upsertConversationWithTombstoneGuard(
        nextSnapshot,
        payload.conversation,
        event.memberSeq,
        upsertRawConversation
      )
      break
    }
    case "conversation.membership.updated": {
      const payload =
        event.payload as ChatSyncEvent<"conversation.membership.updated">["payload"]
      if (payload.selfState === "active") {
        nextSnapshot = clearConversationTombstone(
          nextSnapshot,
          payload.conversationId,
          event.memberSeq
        )
      } else {
        nextSnapshot = pruneConversationFromSnapshot(
          nextSnapshot,
          payload.conversationId,
          event.memberSeq
        )
      }
      break
    }
    case "conversation.item.created": {
      const payload =
        event.payload as ChatSyncEvent<"conversation.item.created">["payload"]
      const currentConversation = nextSnapshot.conversations.find(
        (conversation) => conversation.conversationId === payload.conversationId
      )

      nextSnapshot = {
        ...nextSnapshot,
        outbox: clearDeliveredOutbox(nextSnapshot.outbox, [payload.item]),
      }

      if (!currentConversation) {
        break
      }

      const isNewerItem =
        !currentConversation.lastItem ||
        payload.item.sequence > currentConversation.lastItem.sequence
      if (!isNewerItem) {
        break
      }

      nextSnapshot = {
        ...nextSnapshot,
        conversations: upsertRawConversation(nextSnapshot.conversations, {
          ...currentConversation,
          unreadCount:
            visibleConversationId === payload.conversationId
              ? currentConversation.unreadCount
              : shouldIncrementUnreadCount(currentConversation, payload.item)
                ? currentConversation.unreadCount + 1
                : currentConversation.unreadCount,
          updatedAt: payload.item.createdAt,
          lastItem: {
            itemId: payload.item.id,
            sequence: payload.item.sequence,
            itemType: payload.item.itemType,
            subtype: payload.item.subtype,
            previewText:
              extractText(payload.item.contentBlocks).trim() ||
              payload.item.content ||
              (payload.item.itemType === "event"
                ? payload.item.subtype
                : "Attachment"),
            authorParticipantId: payload.item.authorParticipantId,
            author: payload.item.author,
            createdAt: payload.item.createdAt,
          },
        }),
      }
      break
    }
    case "conversation.read.updated": {
      const payload =
        event.payload as ChatSyncEvent<"conversation.read.updated">["payload"]
      if (payload.workspaceMemberId !== nextSnapshot.workspaceMemberId) {
        break
      }

      nextSnapshot = applyReadWatermarkAck(nextSnapshot, {
        conversationId: payload.conversationId,
        workspaceMemberId: payload.workspaceMemberId,
        participantId: payload.participantId,
        readWatermarkSequence: payload.readWatermarkSequence,
        lastReadAt: payload.lastReadAt,
      })
      break
    }
    case "task.updated": {
      const payload = event.payload as ChatSyncEvent<"task.updated">["payload"]
      nextSnapshot = applyTaskUpdatedToSnapshot(nextSnapshot, payload)
      break
    }
  }

  return nextSnapshot
}
