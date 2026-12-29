import { TASK_REQUEST_KIND, textBlocks, type SubjectRef } from "@synapse/shared"
import type { CanonicalContentBlock, TaskSummary } from "@synapse/shared/types"
import type { RuntimeAuthorizationGrantRecord } from "../../runtime-authorizations/service.js"
import { autoDispatchRuntimeAuthorizationRetry } from "../../runtime-authorizations/auto-retry.js"
import { buildRuntimePrincipalContextDefault } from "../repo.js"

function summarizeUserInputAnswers(
  userInput: TaskSummary["userInput"]
): string {
  if (!userInput) {
    return "a response"
  }

  const parts: string[] = []
  for (const question of userInput.questions) {
    const answer = question.answer
    if (!answer) continue
    const valueParts: string[] = []
    if (answer.selectedOptionLabels?.length) {
      valueParts.push(answer.selectedOptionLabels.join(", "))
    }
    if (answer.otherText) {
      valueParts.push(answer.otherText)
    }
    if (answer.text) {
      valueParts.push(answer.text)
    }
    if (valueParts.length === 0) {
      continue
    }
    parts.push(
      userInput.questions.length === 1
        ? valueParts.join(", ")
        : `${question.prompt}: ${valueParts.join(", ")}`
    )
  }

  if (parts.length === 0) {
    return "a response"
  }
  return parts.join(" | ")
}

export function buildUserInputAsyncNotice(task: TaskSummary) {
  const prompt = task.userInput?.title?.trim() || "Input request"
  const answer = summarizeUserInputAnswers(task.userInput)
  const targetName = task.target?.name || "A user"
  const resolutionNote = task.resolutionNote?.trim()
  const summary = `${targetName} answered "${prompt}".`
  const lines = [
    summary,
    `Answer: ${answer}.`,
    resolutionNote ? `Note: ${resolutionNote}` : "",
  ].filter(Boolean)
  const messageBlocks = textBlocks(lines.join("\n"))

  return {
    summary,
    messageBlocks,
    finalResultPayload: {
      content: messageBlocks,
      structuredContent: {
        taskId: task.id,
        task,
      },
      isError: false,
    },
    metadata: {
      taskId: task.id,
      taskKind: task.kind,
      taskLifecycleStatus: task.lifecycleStatus,
      taskOutcome: task.outcome,
    },
  }
}

export function buildPlanApprovalApprovedNotice(task: TaskSummary) {
  const resolverName = task.resolvedBy?.name || "A user"
  const title = task.planApproval?.title?.trim() || "Plan"
  const summary = `${resolverName} approved "${title}".`
  const lines = [
    summary,
    task.resolutionNote?.trim() ? `Note: ${task.resolutionNote.trim()}` : "",
  ].filter(Boolean)
  const messageBlocks = textBlocks(lines.join("\n"))

  return {
    summary,
    messageBlocks,
    finalResultPayload: {
      content: messageBlocks,
      structuredContent: {
        taskId: task.id,
        task,
      },
      isError: false,
    },
    metadata: {
      taskId: task.id,
      taskKind: task.kind,
      taskLifecycleStatus: task.lifecycleStatus,
      taskOutcome: task.outcome,
    },
  }
}

export function buildPlanApprovalRevisionNotice(task: TaskSummary) {
  const resolverName = task.resolvedBy?.name || "A user"
  const title = task.planApproval?.title?.trim() || "Plan"
  const summary = `${resolverName} requested revisions for "${title}".`
  const lines = [
    summary,
    task.resolutionNote?.trim()
      ? `Feedback: ${task.resolutionNote.trim()}`
      : "",
  ].filter(Boolean)
  const messageBlocks = textBlocks(lines.join("\n"))

  return {
    summary,
    messageBlocks,
    finalResultPayload: {
      content: messageBlocks,
      structuredContent: {
        taskId: task.id,
        task,
      },
      isError: true,
    },
    finalErrorPayload: {
      taskId: task.id,
      reason: "plan_revision_requested",
    },
    metadata: {
      taskId: task.id,
      taskKind: task.kind,
      taskLifecycleStatus: task.lifecycleStatus,
      taskOutcome: task.outcome,
    },
  }
}

export function buildRuntimeAuthorizationRejectedNotice(task: TaskSummary) {
  const resolverName = task.resolvedBy?.name || "An authorized user"
  const runtimeName =
    task.runtimeAuthorization?.runtimeDisplayName || "the runtime"
  const summary = `${resolverName} rejected access for ${runtimeName}.`
  const lines = [
    summary,
    task.resolutionNote?.trim() ? `Note: ${task.resolutionNote.trim()}` : "",
  ].filter(Boolean)
  const messageBlocks = textBlocks(lines.join("\n"))

  return {
    summary,
    messageBlocks,
    finalResultPayload: {
      content: messageBlocks,
      structuredContent: {
        taskId: task.id,
        task,
      },
      isError: true,
    },
    finalErrorPayload: {
      taskId: task.id,
      reason: "rejected_by_user",
    },
    metadata: {
      taskId: task.id,
      taskKind: task.kind,
      taskLifecycleStatus: task.lifecycleStatus,
      taskOutcome: task.outcome,
    },
  }
}

export function buildRuntimeAuthorizationApprovedNotice(task: TaskSummary) {
  const resolverName = task.resolvedBy?.name || "An authorized user"
  const runtimeName =
    task.runtimeAuthorization?.runtimeDisplayName || "the runtime"
  const approvedPreset =
    task.runtimeAuthorization?.approvedPreset || "conversation"
  const summary = `${resolverName} approved ${approvedPreset} access for ${runtimeName}.`
  const lines = [
    summary,
    task.resolutionNote?.trim() ? `Note: ${task.resolutionNote.trim()}` : "",
  ].filter(Boolean)
  const messageBlocks = textBlocks(lines.join("\n"))

  return {
    summary,
    messageBlocks,
    finalResultPayload: {
      content: messageBlocks,
      structuredContent: {
        taskId: task.id,
        task,
      },
      isError: false,
    },
    metadata: {
      taskId: task.id,
      taskKind: task.kind,
      taskLifecycleStatus: task.lifecycleStatus,
      taskOutcome: task.outcome,
    },
  }
}

/**
 * After a runtime_authorization task is approved, try to re-issue
 * the original tool call server-side using the persisted args + the grant
 * that was just created. The result becomes the task's finalResultPayload
 * so the model sees the actual tool output instead of a placeholder
 * "approved by ..." string. Returns null when the auto-retry can't be
 * performed (no source args persisted, device offline, etc.) — caller
 * falls back to buildRuntimeAuthorizationApprovedNotice.
 *
 * This is the load-bearing fix that makes runtime_authorization not depend
 * on the model "noticing" the approval and "guessing" a magic retry_nonce
 * arg. The dispatch envelope carries retry_nonce as a structured field
 * (envelope.runtime_authorization.retry_nonce) so the device can match
 * the once-grant safely.
 */
export async function maybeAutoRetryAfterApproval(args: {
  task: TaskSummary
  sourceRequestArgs?: Record<string, unknown>
  sourceRetryNonce?: string
  sourceTaskId?: string
  createdGrant?: RuntimeAuthorizationGrantRecord
  lockedPrincipalSubject?: SubjectRef
  lockedPrincipalScopeSubjectId?: string
  resolverWorkspaceMemberId?: string
}) {
  if (args.task.kind !== TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION) {
    return null
  }
  const runtimeAuth = args.task.runtimeAuthorization
  if (!runtimeAuth) return null
  if (!args.createdGrant) return null
  if (!args.sourceRetryNonce) return null
  if (!args.sourceRequestArgs) return null
  if (!args.sourceTaskId) return null
  if (!args.lockedPrincipalSubject) return null

  // subject-scope-refactor: rebuild the principal runtime subject set
  // post-commit (Kysely form — pg transaction is closed). buildRuntime
  // PrincipalContext applies the same active-participant guard the
  // transaction-time rebuild used. If the actor lost participation between
  // approval commit and now, activeConversationSubjectId will be undefined
  // — selectAndClaimRuntimeAuthorizationGrant then refuses to claim any
  // scoped grant and the auto-retry skips (best-effort semantics, not an
  // approval failure since the grant is already in the DB).
  const { deriveOperationPrincipalAudit } =
    await import("../../devices/operations.js")
  let ctx
  try {
    ctx = await buildRuntimePrincipalContextDefault({
      principal: args.lockedPrincipalSubject,
      workspaceId: args.task.workspaceId,
      conversationId: args.task.conversationId ?? null,
    })
  } catch {
    return null
  }
  // Post-commit scope mismatch: same equality rule as the transaction-time
  // gate. Mismatch here is "best-effort skip" rather than throw — the
  // approval already committed; we just don't auto-retry.
  if (
    (args.lockedPrincipalScopeSubjectId ?? null) !==
    (ctx.activeConversationSubjectId ?? null)
  ) {
    return null
  }

  let audit
  try {
    audit = deriveOperationPrincipalAudit(ctx)
  } catch {
    return null
  }

  const visibleToolName =
    runtimeAuth.runtimeToolStableKey || runtimeAuth.requestedToolName
  const retry = await autoDispatchRuntimeAuthorizationRetry({
    runtimeCapabilityId: runtimeAuth.runtimeCapabilityId,
    visibleToolName,
    sourceRequestArgs: args.sourceRequestArgs,
    sourceRetryNonce: args.sourceRetryNonce,
    sourceTaskId: args.sourceTaskId,
    approvedGrant: args.createdGrant,
    runtimeSubjectIds: ctx.runtimeSubjectIds,
    runtimeScopeSubjectIds: ctx.runtimeScopeSubjectIds,
    audit: {
      workspaceId: args.task.workspaceId,
      conversationId: args.task.conversationId,
      principalKind: audit.principalKind,
      principalSubjectId: audit.principalSubjectId,
      // Thread the source Agent session id from the persisted grant
      // (originally written via capability-projection at request creation
      // time). auto-retry's cuaFocusScopeForAutoRetry consumes it to stamp
      // the same cua_focus_scope_id the projection dispatch would have used.
      // Falls back to null for non-cua tools or pre-existing grants missing
      // the field — the helper handles undefined safely.
      initiatedBySessionId: args.createdGrant.sourceRuntimeSessionId ?? null,
      initiatedByWorkspaceMemberId: args.resolverWorkspaceMemberId ?? null,
    },
  }).catch((err) => ({
    ok: false as const,
    errorCode: "runtime_constraint",
    errorMessage: `auto-retry threw: ${(err as Error).message}`,
  }))
  if (!retry.ok || !retry.result) return null
  const contentBlocks = Array.isArray(retry.result.content)
    ? (retry.result.content as CanonicalContentBlock[])
    : []
  const summary = `Authorization approved — re-ran ${visibleToolName}.`
  return {
    summary,
    messageBlocks: contentBlocks,
    finalResultPayload: {
      content: contentBlocks,
      isError: retry.result.isError,
      structuredContent: {
        taskId: args.task.id,
        task: args.task,
        synapseRetry: {
          autoRedispatched: true,
          retryNonce: args.sourceRetryNonce,
          toolName: visibleToolName,
        },
        ...(retry.result.metadata && typeof retry.result.metadata === "object"
          ? { toolMeta: retry.result.metadata }
          : {}),
      },
    },
    metadata: {
      taskId: args.task.id,
      taskKind: args.task.kind,
      taskLifecycleStatus: args.task.lifecycleStatus,
      taskOutcome: args.task.outcome,
      synapseRetry: {
        autoRedispatched: true,
      },
    },
  }
}

export function buildRuntimeAuthorizationSupersededNotice(task: TaskSummary) {
  const summary =
    "This authorization request was superseded by a newer user message."
  const messageBlocks = textBlocks(summary)

  return {
    summary,
    messageBlocks,
    finalResultPayload: {
      content: messageBlocks,
      structuredContent: {
        taskId: task.id,
        task,
      },
      isError: true,
    },
    finalErrorPayload: {
      taskId: task.id,
      reason: "superseded",
    },
    metadata: {
      taskId: task.id,
      taskKind: task.kind,
      taskLifecycleStatus: task.lifecycleStatus,
      taskOutcome: task.outcome,
    },
  }
}
