import {
  CONVERSATION_PARTICIPANT_TYPE,
  TASK_REQUEST_KIND,
} from "@synapse/shared"
import type {
  ChatTaskResolveOutcome,
  RuntimeAuthorizationGrantOption,
  RuntimeAuthorizationPreset,
  RuntimeAuthorizationRequestMode,
  RuntimeAuthorizationRequestedAction,
  TaskRequestKind,
  TaskSummary,
} from "@synapse/shared/types"
import type { Executor } from "../../../infrastructure/database/kysely.js"
import type {
  ToolCallTaskLifecycleStatus,
  ToolCallTaskOutcome,
} from "../../tool-call-tasks/service.js"
import { updateConversationItemEventPayload } from "../../chat/event-write.js"
import { listConversationRealtimeRecipients } from "../../chat/realtime-recipients.js"
import { appendWorkspaceMemberSyncEvent } from "../../chat/sync-events.js"
import { presentTaskSummary } from "../presenter.js"
import { getTaskRowById } from "../repo.js"

/** G-S1 ledger RBAC: resolver lacks the trust level to approve a grant. */
export class TaskResolverTrustLevelError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TaskResolverTrustLevelError"
  }
}

export type TaskResolutionStatus =
  | "answered"
  | "approved"
  | "rejected"
  | "cancelled"
  | "expired"
  | "superseded"

export type StoredTaskResolvePayload = {
  outcome: ChatTaskResolveOutcome
  task: TaskSummary
}

export function stableJsonStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return "null"
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJsonStringify(entry)).join(",")}]`
  }
  if (isJsonObjectRecord(value)) {
    const entries = Object.entries(value).sort(([left], [right]) =>
      left.localeCompare(right)
    )
    return `{${entries
      .map(
        ([key, entry]) => `${JSON.stringify(key)}:${stableJsonStringify(entry)}`
      )
      .join(",")}}`
  }
  return JSON.stringify(value)
}

function isJsonObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/**
 * Build the dedupe key used to merge identical pending runtime-authorization
 * requests. Exported for unit-testing the per-session isolation contract —
 * two callers differing only in sourceRuntimeSessionId MUST produce different
 * keys so concurrent Agent sessions never share a single pending task
 * (and, post-approval, never inherit each other's source_runtime_session_id).
 */
export function buildRuntimeAuthorizationDedupeKey(params: {
  runtimeId: string
  runtimeCapabilityId: string
  runtimeExposureId: string
  requestedToolName: string
  runtimeToolStableKey: string
  requestMode: RuntimeAuthorizationRequestMode
  requestedAction: RuntimeAuthorizationRequestedAction
  grantOptions: RuntimeAuthorizationGrantOption[]
  availablePresets: RuntimeAuthorizationPreset[]
  /**
   * Source Agent session id. Included in the dedupe key so two Agent
   * sessions making the same tool call don't merge into a single pending
   * task — critical for CUA where the per-session focusStore would
   * end up keyed off whichever session wrote the row first, then the
   * auto-retry would stamp the WRONG cua_focus_scope_id into the approved
   * envelope. Non-cua capabilities also benefit from per-session approval
   * isolation (different sessions = different audit-trail intent). Pass
   * the empty string for legacy callers that don't have it; the dedupe
   * still works within that single "no-session" bucket.
   */
  sourceRuntimeSessionId: string
}) {
  return stableJsonStringify({
    runtimeId: params.runtimeId,
    runtimeCapabilityId: params.runtimeCapabilityId,
    runtimeExposureId: params.runtimeExposureId,
    requestedToolName: params.requestedToolName,
    runtimeToolStableKey: params.runtimeToolStableKey,
    requestMode: params.requestMode,
    requestedAction: params.requestedAction,
    grantOptions: params.grantOptions,
    availablePresets: params.availablePresets,
    sourceRuntimeSessionId: params.sourceRuntimeSessionId,
  })
}

export function buildRemoteAgentTaskRequestKey(params: {
  remoteAgentRunId: string
  kind: TaskRequestKind
}) {
  return `remote-agent-run:${params.remoteAgentRunId}:${params.kind}`
}

export function buildRuntimeAuthorizationRequestKey(params: {
  conversationId: string
  requesterParticipantId: string
  dedupeKey: string
}) {
  return stableJsonStringify({
    conversationId: params.conversationId,
    requesterParticipantId: params.requesterParticipantId,
    kind: TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION,
    dedupeKey: params.dedupeKey,
  })
}

export function isOpenTaskLifecycle(
  lifecycle: ToolCallTaskLifecycleStatus
): boolean {
  switch (lifecycle) {
    case "submitted":
    case "working":
    case "input_required":
    case "auth_required":
      return true
    case "completed":
    case "failed":
    case "cancelled":
    case "expired":
      return false
  }
}

function requireTaskResolveOutcome(
  value: unknown,
  label: string
): ChatTaskResolveOutcome {
  if (value === "applied" || value === "duplicate" || value === "conflict") {
    return value
  }
  throw new Error(`${label} is invalid`)
}

export function parseStoredTaskResolvePayload(
  payload: Record<string, unknown>,
  label: string
): StoredTaskResolvePayload {
  const outcome = requireTaskResolveOutcome(payload.outcome, `${label}.outcome`)
  if (!payload.task || typeof payload.task !== "object") {
    throw new Error(`${label}.task is required`)
  }
  return {
    outcome,
    task: payload.task as TaskSummary,
  }
}

export async function appendTaskUpdatedSyncEvent(
  queryable: Executor,
  task: TaskSummary
) {
  const allRecipients = await listConversationRealtimeRecipients(
    task.conversationId,
    queryable
  )
  const recipients =
    task.kind === TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION ||
    (task.requester?.participantType ===
      CONVERSATION_PARTICIPANT_TYPE.REMOTE_AGENT &&
      !task.target)
      ? allRecipients
      : allRecipients.filter(
          (recipient) =>
            recipient.workspaceMemberId === task.target?.workspaceMemberId ||
            recipient.workspaceMemberId === task.requester?.workspaceMemberId
        )
  for (const recipient of recipients) {
    await appendWorkspaceMemberSyncEvent(queryable, {
      workspaceId: recipient.workspaceId,
      workspaceMemberId: recipient.workspaceMemberId,
      conversationId: task.conversationId,
      itemId: task.itemId,
      eventType: "task.updated",
      payload: {
        conversationId: task.conversationId,
        taskId: task.id,
        itemId: task.itemId,
        task,
      },
    })
  }
}

export async function syncTaskEventPayload(
  task: TaskSummary,
  queryable?: Executor
) {
  if (!task.itemId) return
  await updateConversationItemEventPayload(task.itemId, { task }, queryable)
}

/**
 * Translate a resolver's business decision into the task lifecycle/outcome
 * fields stored on tool_call_tasks.
 */
export function taskResolutionStatusToFields(
  status: TaskResolutionStatus,
  kind: TaskRequestKind
): {
  lifecycleStatus: ToolCallTaskLifecycleStatus
  outcome: ToolCallTaskOutcome | null
} {
  switch (status) {
    case "answered":
      return { lifecycleStatus: "completed", outcome: "answered" }
    case "approved":
      return {
        lifecycleStatus: "completed",
        outcome:
          kind === TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION
            ? "granted"
            : "approved",
      }
    case "rejected":
      return {
        lifecycleStatus: "completed",
        outcome:
          kind === TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION
            ? "denied"
            : "revision_requested",
      }
    case "cancelled":
      return { lifecycleStatus: "cancelled", outcome: null }
    case "superseded":
      return { lifecycleStatus: "cancelled", outcome: null }
    case "expired":
      return { lifecycleStatus: "expired", outcome: null }
  }
}

export async function getTaskSummary(taskId: string, queryable?: Executor) {
  const row = await getTaskRowById(taskId, queryable)
  return row ? presentTaskSummary(row) : null
}
