import type {
  PendingConversationRead,
  PendingOutboxMessage,
  StoredChatQueueState,
} from "@/lib/chat-persistence"
import type {
  ActorRuntimeState,
  CanonicalContentBlock,
  ChatConversationItem,
  ChatConversationView,
  ChatSyncEvent,
  ConversationEntityRef,
  ConversationFeedEventPayloadMap,
  ConversationFeedEventType,
  ConversationFeedItemSubtype,
  ConversationMessageTransportContext,
  ConversationMessageTransportDelivery,
  ConversationParticipantType,
  ConversationReplyRef,
  RemoteAgentRuntimeState,
  ServerToolCall,
  TaskSummary,
  Timestamp,
  TransportKind,
} from "@synapse/shared"

export interface ConversationParticipant {
  id: string
  name: string
  role: string
  emoji?: string
  avatarUrl?: string
  title?: string
}

export interface ConversationMember {
  participantId: string
  participantType: ConversationParticipantType
  id: string
  workspaceMemberId?: string
  remoteAgentId?: string
  name: string
  role?: string
  title?: string
  emoji?: string
  avatarUrl?: string
  sessionStatus?: string
  externalUserKey?: string
  transportKind?: TransportKind
  transportAddressId?: string
  linkedWorkspaceMemberId?: string
  linkedWorkspaceMemberName?: string
  linkedUserAvatarUrl?: string
}

export interface ConversationSummary {
  id: string
  status: ChatConversationView["status"] | "failed"
  transportKind?: TransportKind
  participants: ConversationParticipant[]
  members: ConversationMember[]
  lastMessage?: {
    content: string
    role: string
    actorName?: string
    createdAt: Timestamp
  }
  unreadCount: number
  createdAt: Timestamp
  title?: string
  name?: string
  avatarUrl?: string
  archived?: boolean
  permissions?: {
    canManage?: boolean
    canManageMembers?: boolean
  }
}

export interface FeedMessage {
  id: string
  kind: "message" | "event"
  conversationId: string
  sequence: number
  sessionId: string
  role: string
  messageType?: ConversationFeedItemSubtype
  content: string
  contentBlocks: CanonicalContentBlock[]
  author?: ConversationEntityRef
  fromActorId?: string
  fromWorkspaceMemberId?: string
  actorName?: string
  actorRole?: string
  actorEmoji?: string
  createdAt: Timestamp
  clientMessageId?: string
  deliveryStatus?: "sending" | "retrying" | "sent"
  metadata?: Record<string, unknown>
  replyToItemId?: string
  replyTo?: ConversationReplyRef
  toolsUsed?: string[]
  serverToolCalls?: ServerToolCall[]
  citationSources?: Record<string, { url: string; title: string }>
  coordination?: boolean
  restrictedAudienceParticipantIds?: string[]
  transport?: ConversationMessageTransportContext
  transportDeliveries?: ConversationMessageTransportDelivery[]
  eventType?: ConversationFeedEventType
  eventPayload?: ConversationFeedEventPayloadMap[ConversationFeedEventType]
  task?: TaskSummary
}

export type ThinkingPhase = "thinking" | "tool" | "responding" | "error"
export type ActorAvatarStatus = "idle" | ThinkingPhase
export type RemoteAgentAvatarStatus = RemoteAgentRuntimeState["state"]
export type ConversationRuntimeMap = Record<
  string,
  Record<string, ActorRuntimeState>
>

export type OutboxEntry = PendingOutboxMessage
export interface ChatWorkspaceSnapshot extends StoredChatQueueState {
  conversations: ChatConversationView[]
}

export interface ChatState {
  activeWorkspaceId: string | null
  workspaceMemberId: string | null
  clientInstanceId: string | null
  selectedConversationId: string | null
  visibleConversationId: string | null
  conversations: ConversationSummary[]
  messages: FeedMessage[]
  outbox: Record<string, OutboxEntry>
  pendingReads: Record<string, PendingConversationRead>
  loadingConversations: boolean
  loadingMessages: boolean
  syncing: boolean
  runtimeMap: ConversationRuntimeMap
  remoteAgentRuntimeMap: Record<string, RemoteAgentRuntimeState>
  runtimeSeqMap: Record<string, number>
  totalUnread: number
  /**
   * Active typing participants per conversation.
   * key = conversationId; value = { workspaceMemberId: expireAtMs }
   * Entries auto-expire 5s after the last `started` event with no follow-up
   * `stopped` — checked at read time, no separate timer.
   */
  typingByConversation: Record<string, Record<string, number>>

  snapshot: ChatWorkspaceSnapshot | null
  loadedMessageItems: ChatConversationItem[]

  deactivate: () => void
  loadConversations: (
    workspaceId: string,
    options?: { silent?: boolean }
  ) => Promise<void>
  reloadPersistedSnapshot: (workspaceId: string) => Promise<void>
  selectConversation: (conversationId: string | null) => void
  setVisibleConversation: (conversationId: string | null) => void
  loadMessages: (workspaceId: string, conversationId: string) => Promise<void>
  loadOlderMessages: (
    workspaceId: string,
    conversationId: string,
    beforeSequence: number,
    limit?: number
  ) => Promise<{ items: FeedMessage[]; hasMoreBefore: boolean } | null>
  sendMessage: (
    workspaceId: string,
    conversationId: string,
    input: {
      contentBlocks: CanonicalContentBlock[]
      replyToItemId?: string
      replyTo?: ConversationReplyRef
    }
  ) => Promise<void>
  hydrateOutbox: (workspaceId: string) => Promise<void>
  flushOutbox: (workspaceId?: string) => Promise<void>
  syncFromServer: (workspaceId?: string) => Promise<void>
  createWorkspaceThread: (
    workspaceId: string,
    kind: "direct" | "group",
    actorIds: string[],
    options?: {
      title?: string
      workspaceMemberIds?: string[]
      remoteAgentIds?: string[]
      metadata?: Record<string, unknown>
    }
  ) => Promise<string>
  markConversationRead: (
    conversationId: string,
    readUpToSequence: number,
    lastVisibleSequence?: number
  ) => Promise<void>

  handleSyncEvent: (event: ChatSyncEvent) => void
  handleRuntimeUpdated: (payload: {
    conversationId: string
    runtimeSeq: number
    snapshot: ActorRuntimeState
  }) => void
  handleTypingEvent: (payload: {
    conversationId: string
    fromWorkspaceMemberId: string
    state: "started" | "stopped"
    occurredAt: Timestamp
  }) => void
  sendTypingState: (
    conversationId: string,
    state: "started" | "stopped"
  ) => Promise<void>
  handleTaskUpdated: (payload: {
    conversationId: string
    taskId: string
    itemId?: string
    task: TaskSummary
  }) => void
}
