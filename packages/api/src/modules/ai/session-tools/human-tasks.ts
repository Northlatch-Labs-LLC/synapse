import type { Timestamp } from "@synapse/shared"
import { throwToolError } from "../tool-errors.js"
import type { UserTaskTargetCandidate } from "../session-tool-user-task-targets.js"
import { upsertAccessSubjectDefault } from "../../access/guards.js"
import { createToolCallTaskDeduped } from "../../tool-call-tasks/service.js"
import type { ToolExecutionContext } from "./context.js"

export function buildUserTaskTargetDirectory(
  candidates: UserTaskTargetCandidate[]
) {
  return candidates
    .map((candidate) => `\`${candidate.participantId}\`: ${candidate.label}`)
    .join(", ")
}

export function resolveUserTaskTargetCandidate(
  requestedParticipantId: string,
  candidates: UserTaskTargetCandidate[]
) {
  const candidate =
    candidates.find(
      (entry) => entry.participantId === requestedParticipantId
    ) || null
  if (candidate) {
    return { candidate, error: null }
  }

  return {
    candidate: null,
    error: `targetParticipantId must be one of: ${candidates.map((entry) => entry.participantId).join(", ")}`,
  }
}

export function resolveHumanTaskTarget(params: {
  requestedParticipantId?: string
  conversationKind?: string
  candidates: UserTaskTargetCandidate[]
}) {
  const requestedParticipantId = params.requestedParticipantId?.trim() || ""
  const isDirectConversation =
    params.conversationKind === "direct" && params.candidates.length === 1

  if (isDirectConversation) {
    const implicitCandidate = params.candidates[0] || null
    if (!implicitCandidate) {
      return {
        candidate: null,
        error: "There is no active user participant available.",
      }
    }
    if (
      requestedParticipantId &&
      requestedParticipantId !== implicitCandidate.participantId
    ) {
      return {
        candidate: null,
        error: `targetParticipantId must be omitted or set to ${implicitCandidate.participantId} in a direct conversation.`,
      }
    }
    return { candidate: implicitCandidate, error: null }
  }

  if (!requestedParticipantId) {
    return {
      candidate: null,
      error: "targetParticipantId is required in this conversation.",
    }
  }

  return resolveUserTaskTargetCandidate(
    requestedParticipantId,
    params.candidates
  )
}

export async function createGovernedToolCallTask(params: {
  context: ToolExecutionContext
  executorKind: "user_input" | "plan_approval" | "runtime_authorization"
  requestPayload: Record<string, unknown>
  summary: string
  expiresAt?: Timestamp
  supportsCancel?: boolean
}) {
  const { context } = params
  if (!context.toolCallId || !context.toolName) {
    throwToolError("No tool call context available for task governance")
  }
  if (!context.conversationId) {
    throwToolError(
      "Current tool call is not attached to a conversation that supports deferred follow-up"
    )
  }
  if (!context.actorId) {
    throwToolError("No actor context available for task governance")
  }

  try {
    // The waiter is the in-session actor → session_wakeup delivery, and these
    // are all human-answerable → needs_response. The principal subject is the
    // actor's access_subjects row (the delivery key). request_key is derived
    // from the originating tool call so a retried turn dedupes onto one task.
    const principalSubjectId = await upsertAccessSubjectDefault({
      kind: "actor",
      actorId: context.actorId,
    })
    // Deduped mint: a retried turn with the same source tool-call dedupes onto
    // the existing live task (partial-unique on request_key) instead of erroring
    // on the unique constraint. user_input / plan_approval have no CTI detail
    // table, so no onCreatedInTx callback is needed.
    const { task } = await createToolCallTaskDeduped({
      workspaceId: context.workspaceId,
      conversationId: context.conversationId,
      executorKind: params.executorKind,
      deliveryKind: "session_wakeup",
      humanSurface: "needs_response",
      principalSubjectId,
      sessionId: context.sessionId,
      turnId: context.turnId,
      sourceToolCallId: context.toolCallId,
      sourceToolName: context.toolName,
      requestKey: `tool-call:${context.toolCallId}`,
      lifecycleStatus: "input_required",
      statusMessage: params.summary,
      supportsCancel: params.supportsCancel === true,
      requestPayload: params.requestPayload,
      deadlineAt: params.expiresAt,
      expiresAt: params.expiresAt,
    })
    return task
  } catch (error) {
    throwToolError(
      error instanceof Error ? error.message : "Failed to create tool-call task"
    )
  }
}
