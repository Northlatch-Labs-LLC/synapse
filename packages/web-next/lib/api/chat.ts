import {
  isChatTaskResolveConflictResponse,
  normalizeConversationCatalogEntry,
  type ActorRuntimeTurnActivityDetail,
  type ChatBootstrapResponse,
  type ChatClientInstanceCreateInput,
  type ChatClientInstanceRegistrationResponse,
  type ChatClientInstanceTouchInput,
  type ChatConversationCreateInput,
  type ChatConversationCreateResponse,
  type ChatConversationMessagesPage,
  type ChatConversationMessagesQuery,
  type ChatConversationReadWatermarkInput,
  type ChatConversationReadWatermarkResponse,
  type ChatConversationSendMessageInput,
  type ChatConversationSendMessageResponse,
  type ChatSyncResponse,
  type ChatTaskResolveInput,
  type ChatTaskResolveResponse,
  type ConversationCatalogEntry,
} from "@synapse/shared"
import { ApiClientBase, ApiError } from "./shared"

export class ChatApiMethods extends ApiClientBase {
  async setConversationArchived(
    wsId: string,
    conversationId: string,
    archived: boolean
  ): Promise<void> {
    await this.fetch(
      `/workspaces/${wsId}/chat/conversations/${conversationId}`,
      {
        method: "PATCH",
        body: JSON.stringify({ archived }),
      }
    )
  }

  // Actor lanes
  async retryConversationMessage(
    workspaceId: string,
    conversationId: string,
    itemId: string
  ) {
    const res = await this.fetch(
      `/workspaces/${workspaceId}/chat/conversations/${conversationId}/messages/${itemId}/retry`,
      {
        method: "POST",
      }
    )
    return res.data
  }

  async getChatBootstrap(workspaceId: string): Promise<ChatBootstrapResponse> {
    const res = await this.fetch(`/workspaces/${workspaceId}/chat/bootstrap`)
    return res.data
  }

  async loadConversationCatalog(
    workspaceId: string
  ): Promise<ConversationCatalogEntry[]> {
    const bootstrap = await this.getChatBootstrap(workspaceId)
    return bootstrap.conversations.map(normalizeConversationCatalogEntry)
  }

  async getChatSync(
    workspaceId: string,
    input?: { cursor?: number; limit?: number }
  ): Promise<ChatSyncResponse> {
    const params = new URLSearchParams()
    if (typeof input?.cursor === "number") {
      params.set("cursor", String(input.cursor))
    }
    if (typeof input?.limit === "number") {
      params.set("limit", String(input.limit))
    }
    const query = params.toString()

    const res = await this.fetch(
      `/workspaces/${workspaceId}/chat/sync${query ? `?${query}` : ""}`
    )
    return res.data
  }

  async createChatClientInstance(
    workspaceId: string,
    input?: ChatClientInstanceCreateInput
  ): Promise<ChatClientInstanceRegistrationResponse> {
    const res = await this.fetch(
      `/workspaces/${workspaceId}/chat/client-instances`,
      {
        method: "POST",
        body: JSON.stringify({
          platform: input?.platform,
          deviceLabel: input?.deviceLabel,
          metadata: input?.metadata,
        }),
      }
    )
    return res.data
  }

  async touchChatClientInstance(
    workspaceId: string,
    clientInstanceId: string,
    input?: ChatClientInstanceTouchInput
  ): Promise<ChatClientInstanceRegistrationResponse> {
    const res = await this.fetch(
      `/workspaces/${workspaceId}/chat/client-instances/${clientInstanceId}`,
      {
        method: "PUT",
        body: JSON.stringify({
          platform: input?.platform,
          deviceLabel: input?.deviceLabel,
          metadata: input?.metadata,
        }),
      }
    )
    return res.data
  }

  async createChatConversation(
    workspaceId: string,
    input: ChatConversationCreateInput
  ): Promise<ChatConversationCreateResponse> {
    const res = await this.fetch(
      `/workspaces/${workspaceId}/chat/conversations`,
      {
        method: "POST",
        body: JSON.stringify({
          clientRequestId: input.clientRequestId,
          kind: input.kind,
          title: input.title,
          workspaceMemberIds: input.workspaceMemberIds ?? [],
          actorIds: input.actorIds ?? [],
          remoteAgentIds: input.remoteAgentIds ?? [],
          metadata: input.metadata,
        }),
      }
    )
    return res.data
  }

  async getChatConversationMessages(
    workspaceId: string,
    conversationId: string,
    input: ChatConversationMessagesQuery
  ): Promise<ChatConversationMessagesPage> {
    const params = new URLSearchParams()
    if (typeof input.afterSequence === "number") {
      params.set("afterSequence", String(input.afterSequence))
    }
    if (typeof input.beforeSequence === "number") {
      params.set("beforeSequence", String(input.beforeSequence))
    }
    if (typeof input.limit === "number") {
      params.set("limit", String(input.limit))
    }
    params.set("clientInstanceId", input.clientInstanceId)
    const query = params.toString()

    const res = await this.fetch(
      `/workspaces/${workspaceId}/chat/conversations/${conversationId}/messages${query ? `?${query}` : ""}`
    )
    return res.data
  }

  async getChatConversationRuntimeTurnDetail(
    workspaceId: string,
    conversationId: string,
    actorId: string,
    turnId: string
  ): Promise<ActorRuntimeTurnActivityDetail> {
    const res = await this.fetch(
      `/workspaces/${workspaceId}/chat/conversations/${conversationId}/actors/${actorId}/runtime-turns/${turnId}`
    )
    return res.data
  }

  async sendChatConversationMessage(
    workspaceId: string,
    conversationId: string,
    input: ChatConversationSendMessageInput
  ): Promise<ChatConversationSendMessageResponse> {
    const res = await this.fetch(
      `/workspaces/${workspaceId}/chat/conversations/${conversationId}/messages`,
      {
        method: "POST",
        body: JSON.stringify({
          clientMessageId: input.clientMessageId,
          contentBlocks: input.contentBlocks,
          replyToItemId: input.replyToItemId,
          clientInstanceId: input.clientInstanceId,
          metadata: input.metadata,
        }),
      }
    )
    return res.data
  }

  async updateChatConversationReadWatermark(
    workspaceId: string,
    conversationId: string,
    input: ChatConversationReadWatermarkInput
  ): Promise<ChatConversationReadWatermarkResponse> {
    const res = await this.fetch(
      `/workspaces/${workspaceId}/chat/conversations/${conversationId}/read-watermark`,
      {
        method: "POST",
        body: JSON.stringify({
          readUpToSequence: input.readUpToSequence,
          lastVisibleSequence: input.lastVisibleSequence,
          clientInstanceId: input.clientInstanceId,
        }),
      }
    )
    return res.data
  }

  async sendChatTypingState(
    workspaceId: string,
    conversationId: string,
    state: "started" | "stopped"
  ) {
    const res = await this.fetch(
      `/workspaces/${workspaceId}/chat/conversations/${conversationId}/typing`,
      { method: "POST", body: JSON.stringify({ state }) }
    )
    return res.data
  }

  async registerChatPushToken(
    workspaceId: string,
    input: {
      platform: "ios" | "android" | "web"
      token: string
      deviceLabel?: string
      metadata?: Record<string, unknown>
    }
  ) {
    const res = await this.fetch(
      `/workspaces/${workspaceId}/chat/push-tokens`,
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    )
    return res.data
  }

  async listChatPushTokens(workspaceId: string) {
    const res = await this.fetch(`/workspaces/${workspaceId}/chat/push-tokens`)
    return res.data
  }

  async deleteChatPushToken(workspaceId: string, tokenId: string) {
    const res = await this.fetch(
      `/workspaces/${workspaceId}/chat/push-tokens/${tokenId}`,
      { method: "DELETE" }
    )
    return res.data
  }

  resolveChatTask(
    workspaceId: string,
    conversationId: string,
    taskId: string,
    data: ChatTaskResolveInput
  ): Promise<ChatTaskResolveResponse> {
    return this.fetch(
      `/workspaces/${workspaceId}/chat/conversations/${conversationId}/tasks/${taskId}/respond`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    )
      .then((res) => res.data)
      .catch((error) => {
        if (
          error instanceof ApiError &&
          error.status === 409 &&
          isChatTaskResolveConflictResponse(error.details)
        ) {
          return error.details
        }
        throw error
      })
  }
}
