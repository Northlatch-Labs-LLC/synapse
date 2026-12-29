import { AsyncLocalStorage } from "node:async_hooks"
import {
  isThreadConversationKind,
  type ToolResolveContext,
} from "@synapse/shared"
import type { CapabilityInvocationContext } from "@synapse/shared/types"
import { throwToolError } from "../tool-errors.js"
import { getConversationParticipantUseCase as getConversationParticipant } from "../../chat/participant-roster.js"

export type ToolExecutionContext = CapabilityInvocationContext & {
  sessionId: string
  actorId: string
  workspaceId: string
}

const contextStorage = new AsyncLocalStorage<ToolExecutionContext>()

/**
 * Run `fn` with the given tool execution context bound via AsyncLocalStorage.
 */
export function runWithToolContext<T>(
  ctx: ToolExecutionContext,
  fn: () => T
): T {
  return contextStorage.run(ctx, fn)
}

export function getToolExecutionContext(): ToolExecutionContext | null {
  return contextStorage.getStore() ?? null
}

export function getToolContextConversationId(ctx: ToolResolveContext) {
  return ctx.conversationId
}

export function getToolContextConversationKind(ctx: ToolResolveContext) {
  return ctx.conversationKind
}

export function getToolContextIsImConversation(ctx: ToolResolveContext) {
  return ctx.isImConversation ?? false
}

export function getToolContextConversationParticipants(
  ctx: ToolResolveContext
) {
  return ctx.conversationParticipants
}

export function getThreadConversationId(
  session:
    | {
        conversationId?: string
        conversationKind?: string
      }
    | null
    | undefined
) {
  return isThreadConversationKind(session?.conversationKind)
    ? session?.conversationId || null
    : null
}

export async function requireCurrentAutomationParticipant(params: {
  conversationId: string
  actorId?: string
}) {
  if (!params.actorId) {
    throwToolError("Automation tools require an actor session")
  }

  const participant = await getConversationParticipant({
    conversationId: params.conversationId,
    actorId: params.actorId,
  })
  if (!participant || participant.state !== "active") {
    throwToolError(
      "Current actor is not an active participant in this conversation"
    )
  }
  return participant
}
