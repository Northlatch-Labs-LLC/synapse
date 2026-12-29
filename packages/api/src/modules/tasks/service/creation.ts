import { TASK_REQUEST_KIND } from "@synapse/shared"
import type {
  PlanChecklistStep,
  RuntimeAuthorizationGrantOption,
  RuntimeAuthorizationPreset,
  RuntimeAuthorizationRequestMode,
  RuntimeAuthorizationRequestedAction,
  SessionCollaborationState,
  TaskInputQuestionDefinition,
  Timestamp,
} from "@synapse/shared/types"
import type { Executor } from "../../../infrastructure/database/kysely.js"
import {
  findLiveToolCallTaskByRequestKey,
  insertToolCallTaskDeduped,
} from "../../tool-call-tasks/service.js"
import { updateSessionCollaboration } from "../../session/service.js"
import { parseSessionCollaborationState } from "../../session/collaboration-state.js"
import { createConversationEvent } from "../../chat/event-write.js"
import {
  findOpenRuntimeAuthorizationTaskId,
  insertRuntimeAuthorizationTaskDetails,
  insertTaskRequest,
  resolveParticipantSubjectId,
  updateTaskConversationItemId,
  upsertRemoteAgentConversationContextForPlan,
  upsertTaskTransportProjection,
  withTaskTransaction,
} from "../repo.js"
import {
  appendTaskUpdatedSyncEvent,
  buildRemoteAgentTaskRequestKey,
  buildRuntimeAuthorizationDedupeKey,
  getTaskSummary,
  syncTaskEventPayload,
} from "./shared.js"

export interface CreateUserInputTaskParams {
  workspaceId: string
  conversationId: string
  taskId: string
  requesterParticipantId: string
  targetParticipantId: string
  title: string
  instructions?: string
  questions: TaskInputQuestionDefinition[]
  expiresAt?: Timestamp
}

export interface CreateRemoteAgentUserInputTaskParams {
  workspaceId: string
  conversationId: string
  remoteAgentRunId: string
  requesterParticipantId: string
  targetParticipantId?: string
  title: string
  instructions?: string
  questions: TaskInputQuestionDefinition[]
  expiresAt?: Timestamp
}

export interface CreatePlanApprovalTaskParams {
  workspaceId: string
  conversationId: string
  sessionId: string
  taskId: string
  requesterParticipantId: string
  targetParticipantId: string
  title: string
  summary?: string
  planMarkdown: string
  checklist?: PlanChecklistStep[]
  collaborationState: SessionCollaborationState
  expiresAt?: Timestamp
}

export interface CreateRemoteAgentPlanApprovalTaskParams {
  workspaceId: string
  conversationId: string
  remoteAgentRunId: string
  requesterParticipantId: string
  targetParticipantId?: string
  title: string
  summary?: string
  planMarkdown: string
  checklist?: PlanChecklistStep[]
  collaborationMode?: string
  collaborationState?: Record<string, unknown>
  expiresAt?: Timestamp
}

export interface CreateRuntimeAuthorizationTaskParams {
  workspaceId: string
  conversationId: string
  /**
   * Optional. Actor principals create a
   * tool_call_task so the approval can drive a chat wakeup; remote_agent
   * principals leave it undefined — the bridged agent retries its own
   * tool call on the next round-trip.
   */
  taskId?: string
  requesterParticipantId: string
  runtimeCapabilityId: string
  runtimeId: string
  runtimeExposureId: string
  requestedToolName: string
  sourceRuntimeSessionId: string
  runtimeToolStableKey: string
  reason: string
  requestedAction: RuntimeAuthorizationRequestedAction
  grantOptions: RuntimeAuthorizationGrantOption[]
  availablePresets: RuntimeAuthorizationPreset[]
  requestMode: RuntimeAuthorizationRequestMode
  sourceRetryNonce?: string
  sourceRequestArgs?: Record<string, unknown>
  expiresAt?: Timestamp
  /**
   * subject-scope-refactor: principalSubjectId (NOT NULL) — the
   * access_subjects row for the principal that triggered the dispatch.
   * Caller resolves via upsertAccessSubject(actor/remote_agent/conversation)
   * before invoking this function.
   */
  principalSubjectId: string
  /**
   * Optional principal scope subject id (the conversation subject when the
   * triggering principal was an active participant); null otherwise.
   */
  principalScopeSubjectId?: string | null
  /**
   * @deprecated kept for transitional callers; not written to the DB.
   * The approval flow now uses principalSubjectId + presetToOwnerScope.
   */
  principalRemoteAgentId?: string
}

export interface FindOpenRuntimeAuthorizationTaskParams {
  workspaceId: string
  conversationId: string
  requesterParticipantId: string
  runtimeCapabilityId: string
  runtimeId: string
  runtimeExposureId: string
  requestedToolName: string
  runtimeToolStableKey: string
  requestedAction: RuntimeAuthorizationRequestedAction
  grantOptions: RuntimeAuthorizationGrantOption[]
  availablePresets: RuntimeAuthorizationPreset[]
  requestMode: RuntimeAuthorizationRequestMode
  /**
   * Source Agent session id (chat-runtime session.id). Must match the
   * value the caller would write via createRuntimeAuthorizationTaskRequest's
   * `sourceRuntimeSessionId` field so the dedupe key matches a previously-created
   * row. Pass the empty string when the caller has no session context (the
   * dedupe still works within that single bucket).
   */
  sourceRuntimeSessionId: string
}

async function insertUserInputTaskDetails(
  _client: Executor,
  _params: {
    taskId: string
    promptPayload: Record<string, unknown>
  }
) {
  // No-op under the task unification: the prompt payload lives in
  // tool_call_tasks.request_payload (written at task creation). human_input has
  // no CTI detail table.
}

async function insertPlanApprovalTaskDetails(
  _client: Executor,
  _params: {
    taskId: string
    planPayload: Record<string, unknown>
  }
) {
  // No-op under the task unification: the plan payload lives in
  // tool_call_tasks.request_payload. plan_approval has no CTI detail table.
}

/**
 * Write the runtime_authorization CTI detail row for a freshly-minted task,
 * INSIDE the caller's transaction (createToolCallTaskDeduped's onCreatedInTx).
 * This must run in the same tx as the parent INSERT so the deferred CTI
 * consistency trigger sees exactly one detail row at COMMIT. Computes the
 * content dedupe_key (also used by findOpenRuntimeAuthorizationTask).
 */
export async function writeRuntimeAuthorizationTaskDetailInTx(
  client: Executor,
  params: {
    taskId: string
    runtimeId: string
    runtimeCapabilityId: string
    runtimeExposureId: string
    requestedToolName: string
    runtimeToolStableKey: string
    reason: string
    requestMode: RuntimeAuthorizationRequestMode
    sourceRuntimeSessionId: string
    sourceRetryNonce?: string
    sourceRequestArgs: Record<string, unknown>
    principalSubjectId: string
    principalScopeSubjectId?: string | null
    requestedAction: RuntimeAuthorizationRequestedAction
    grantOptions: RuntimeAuthorizationGrantOption[]
    availablePresets: RuntimeAuthorizationPreset[]
  }
) {
  const dedupeKey = buildRuntimeAuthorizationDedupeKey({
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
  await insertRuntimeAuthorizationTaskDetails(client, {
    taskId: params.taskId,
    runtimeId: params.runtimeId,
    runtimeCapabilityId: params.runtimeCapabilityId,
    runtimeExposureId: params.runtimeExposureId,
    requestedToolName: params.requestedToolName,
    runtimeToolStableKey: params.runtimeToolStableKey,
    reason: params.reason,
    requestMode: params.requestMode,
    sourceRuntimeSessionId: params.sourceRuntimeSessionId,
    sourceRetryNonce: params.sourceRetryNonce,
    sourceRequestArgs: params.sourceRequestArgs || {},
    principalSubjectId: params.principalSubjectId,
    principalScopeSubjectId: params.principalScopeSubjectId,
    requestedAction: params.requestedAction,
    grantOptions: params.grantOptions,
    availablePresets: params.availablePresets,
    dedupeKey,
  })
}

export async function createUserInputTaskRequest(
  params: CreateUserInputTaskParams
) {
  return withTaskTransaction(async (client) => {
    // Task unification: the caller (session-tools createGovernedToolCallTask)
    // already minted the fresh task (deduped at the task layer). Attach the
    // participant fields and create the feed item — no second dedupe.
    const taskId = await insertTaskRequest(client, {
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
      taskId: params.taskId,
      requesterParticipantId: params.requesterParticipantId,
      kind: TASK_REQUEST_KIND.USER_INPUT,
      requestKey: "",
      targetParticipantId: params.targetParticipantId,
      expiresAt: params.expiresAt,
    })
    if (taskId === null) {
      const current = await getTaskSummary(params.taskId, client)
      if (!current) {
        throw new Error(
          "User-input task was concurrently resolved before its detail could be written"
        )
      }
      return current
    }

    await insertUserInputTaskDetails(client, {
      taskId,
      promptPayload: {
        title: params.title,
        instructions: params.instructions,
        questions: params.questions,
      },
    })

    let task = await getTaskSummary(taskId, client)
    if (!task) {
      throw new Error("Failed to load created task request")
    }

    const created = await createConversationEvent({
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
      eventType: "task_requested",
      authorParticipantId: params.requesterParticipantId,
      eventPayload: { task },
      timelinePolicy: "targeted_members",
      contextPolicy: "targeted_members",
      restrictedAudienceParticipantIds: [params.targetParticipantId],
      contextTargetParticipantIds: [params.targetParticipantId],
      queryable: client,
    })

    await updateTaskConversationItemId(client, taskId, created.item.id)

    task = await getTaskSummary(taskId, client)
    if (!task) {
      throw new Error("Failed to reload created task request")
    }
    await syncTaskEventPayload(task, client)
    await appendTaskUpdatedSyncEvent(client, task)
    return task
  })
}

export async function createRemoteAgentUserInputTaskRequest(
  params: CreateRemoteAgentUserInputTaskParams
) {
  return withTaskTransaction(async (client) => {
    const requestKey = buildRemoteAgentTaskRequestKey({
      remoteAgentRunId: params.remoteAgentRunId,
      kind: TASK_REQUEST_KIND.USER_INPUT,
    })
    // Task unification: the remote-agent path has no caller-minted task, so we
    // mint it here with delivery_kind=remote_agent_channel. The principal is the
    // requesting remote_agent (its participant's subject). Dedupe via the task's
    // request_key ON CONFLICT (run-derived).
    const principalSubjectId = await resolveParticipantSubjectId(
      client,
      params.requesterParticipantId
    )
    const minted = await insertToolCallTaskDeduped(client, {
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
      executorKind: "user_input",
      deliveryKind: "remote_agent_channel",
      humanSurface: "needs_response",
      principalSubjectId,
      remoteAgentRunId: params.remoteAgentRunId,
      sourceToolName: "request_user_input",
      requestKey,
      requesterParticipantId: params.requesterParticipantId,
      targetParticipantId: params.targetParticipantId,
      lifecycleStatus: "input_required",
      supportsCancel: true,
      requestPayload: {
        title: params.title,
        instructions: params.instructions,
        questions: params.questions,
      },
      expiresAt: params.expiresAt,
    })
    if (!minted) {
      const winner = await findLiveToolCallTaskByRequestKey(
        client,
        params.workspaceId,
        requestKey
      )
      const existing = winner ? await getTaskSummary(winner.id, client) : null
      if (existing) {
        return existing
      }
      throw new Error(
        "Remote-agent user-input dedupe hit but no live winner found"
      )
    }
    const taskId = minted.id

    await insertUserInputTaskDetails(client, {
      taskId,
      promptPayload: {
        title: params.title,
        instructions: params.instructions,
        questions: params.questions,
      },
    })

    let task = await getTaskSummary(taskId, client)
    if (!task) {
      throw new Error("Failed to load created remote agent input task")
    }

    const targeted = Boolean(params.targetParticipantId)
    const created = await createConversationEvent({
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
      eventType: "task_requested",
      authorParticipantId: params.requesterParticipantId,
      eventPayload: { task },
      timelinePolicy: targeted ? "targeted_members" : "all_members",
      contextPolicy: targeted ? "targeted_members" : "shared",
      restrictedAudienceParticipantIds: targeted
        ? [params.targetParticipantId!]
        : undefined,
      contextTargetParticipantIds: targeted
        ? [params.targetParticipantId!]
        : undefined,
      queryable: client,
    })

    await updateTaskConversationItemId(client, taskId, created.item.id)

    task = await getTaskSummary(taskId, client)
    if (!task) {
      throw new Error("Failed to reload created remote agent input task")
    }
    await syncTaskEventPayload(task, client)
    await appendTaskUpdatedSyncEvent(client, task)
    return task
  })
}

export async function createPlanApprovalTaskRequest(
  params: CreatePlanApprovalTaskParams
) {
  return withTaskTransaction(async (client) => {
    // Task unification: caller already minted the fresh deduped task.
    const taskId = await insertTaskRequest(client, {
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
      taskId: params.taskId,
      requesterParticipantId: params.requesterParticipantId,
      kind: TASK_REQUEST_KIND.PLAN_APPROVAL,
      requestKey: "",
      targetParticipantId: params.targetParticipantId,
      expiresAt: params.expiresAt,
    })
    if (taskId === null) {
      const current = await getTaskSummary(params.taskId, client)
      if (!current) {
        throw new Error(
          "Plan-approval task was concurrently resolved before its detail could be written"
        )
      }
      return current
    }

    await insertPlanApprovalTaskDetails(client, {
      taskId,
      planPayload: {
        title: params.title,
        summary: params.summary,
        planMarkdown: params.planMarkdown,
        checklist: params.checklist,
      },
    })

    let task = await getTaskSummary(taskId, client)
    if (!task) {
      throw new Error("Failed to load created task request")
    }

    const created = await createConversationEvent({
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
      eventType: "task_requested",
      authorParticipantId: params.requesterParticipantId,
      eventPayload: { task },
      timelinePolicy: "targeted_members",
      contextPolicy: "targeted_members",
      restrictedAudienceParticipantIds: [params.targetParticipantId],
      contextTargetParticipantIds: [params.targetParticipantId],
      queryable: client,
    })

    await updateTaskConversationItemId(client, taskId, created.item.id)

    task = await getTaskSummary(taskId, client)
    if (!task) {
      throw new Error("Failed to reload created task request")
    }
    const collaborationState = parseSessionCollaborationState(
      params.collaborationState
    )
    if (!collaborationState.planDraft) {
      throw new Error(
        "Plan approval tasks require collaborationState.planDraft"
      )
    }
    await updateSessionCollaboration(
      {
        sessionId: params.sessionId,
        collaborationMode: "plan_awaiting_approval",
        collaborationState,
        activePlanApprovalTaskId: taskId,
      },
      client
    )
    await syncTaskEventPayload(task, client)
    await appendTaskUpdatedSyncEvent(client, task)
    return task
  })
}

export async function createRemoteAgentPlanApprovalTaskRequest(
  params: CreateRemoteAgentPlanApprovalTaskParams
) {
  return withTaskTransaction(async (client) => {
    const requestKey = buildRemoteAgentTaskRequestKey({
      remoteAgentRunId: params.remoteAgentRunId,
      kind: TASK_REQUEST_KIND.PLAN_APPROVAL,
    })
    // Task unification: mint the remote-agent task (delivery_kind=
    // remote_agent_channel) here; the principal is the requesting remote_agent.
    const principalSubjectId = await resolveParticipantSubjectId(
      client,
      params.requesterParticipantId
    )
    const minted = await insertToolCallTaskDeduped(client, {
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
      executorKind: "plan_approval",
      deliveryKind: "remote_agent_channel",
      humanSurface: "needs_response",
      principalSubjectId,
      remoteAgentRunId: params.remoteAgentRunId,
      sourceToolName: "submit_plan",
      requestKey,
      requesterParticipantId: params.requesterParticipantId,
      targetParticipantId: params.targetParticipantId,
      lifecycleStatus: "input_required",
      supportsCancel: true,
      requestPayload: {
        title: params.title,
        summary: params.summary,
        planMarkdown: params.planMarkdown,
        checklist: params.checklist,
      },
      expiresAt: params.expiresAt,
    })
    if (!minted) {
      const winner = await findLiveToolCallTaskByRequestKey(
        client,
        params.workspaceId,
        requestKey
      )
      const existing = winner ? await getTaskSummary(winner.id, client) : null
      if (existing) {
        return existing
      }
      throw new Error(
        "Remote-agent plan-approval dedupe hit but no live winner found"
      )
    }
    const taskId = minted.id

    await insertPlanApprovalTaskDetails(client, {
      taskId,
      planPayload: {
        title: params.title,
        summary: params.summary,
        planMarkdown: params.planMarkdown,
        checklist: params.checklist,
      },
    })

    let task = await getTaskSummary(taskId, client)
    if (!task) {
      throw new Error("Failed to load created remote agent plan task")
    }

    const targeted = Boolean(params.targetParticipantId)
    const created = await createConversationEvent({
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
      eventType: "task_requested",
      authorParticipantId: params.requesterParticipantId,
      eventPayload: { task },
      timelinePolicy: targeted ? "targeted_members" : "all_members",
      contextPolicy: targeted ? "targeted_members" : "shared",
      restrictedAudienceParticipantIds: targeted
        ? [params.targetParticipantId!]
        : undefined,
      contextTargetParticipantIds: targeted
        ? [params.targetParticipantId!]
        : undefined,
      queryable: client,
    })

    await updateTaskConversationItemId(client, taskId, created.item.id)
    const upsertedRemoteAgentId =
      await upsertRemoteAgentConversationContextForPlan(client, {
        conversationId: params.conversationId,
        collaborationState: params.collaborationState,
        taskId,
        requesterParticipantId: params.requesterParticipantId,
      })
    if (!upsertedRemoteAgentId) {
      throw new Error("Remote agent requester participant is invalid")
    }

    task = await getTaskSummary(taskId, client)
    if (!task) {
      throw new Error("Failed to reload created remote agent plan task")
    }
    await syncTaskEventPayload(task, client)
    await appendTaskUpdatedSyncEvent(client, task)
    return task
  })
}

export async function createRuntimeAuthorizationTaskRequest(
  params: CreateRuntimeAuthorizationTaskParams
) {
  return withTaskTransaction(async (client) => {
    // Task unification: the caller (runtime-authorizations/requests.ts) minted
    // the tool_call_tasks parent AND wrote the runtime_authorization CTI detail
    // row in ONE transaction (createToolCallTaskDeduped's onCreatedInTx
    // callback) so the deferred consistency trigger passes at that commit. Here
    // we only attach the human-facing participant fields and the feed item —
    // neither is CTI-gated, so a separate tx is fine.
    if (!params.taskId) {
      throw new Error("createRuntimeAuthorizationTaskRequest requires a taskId")
    }
    const taskId = await insertTaskRequest(client, {
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
      taskId: params.taskId,
      requesterParticipantId: params.requesterParticipantId,
      kind: TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION,
      requestKey: "",
      expiresAt: params.expiresAt,
    })
    if (taskId === null) {
      // The task was concurrently terminalized (cancelled / expired) between
      // mint and feed-item creation — surface the current summary.
      const current = await getTaskSummary(params.taskId, client)
      if (!current) {
        throw new Error(
          "Runtime authorization task was concurrently resolved before its feed item could be written"
        )
      }
      return current
    }

    let task = await getTaskSummary(taskId, client)
    if (!task) {
      throw new Error("Failed to load created task request")
    }

    const created = await createConversationEvent({
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
      eventType: "task_requested",
      authorParticipantId: params.requesterParticipantId,
      eventPayload: { task },
      timelinePolicy: "all_members",
      contextPolicy: "shared",
      queryable: client,
    })

    await updateTaskConversationItemId(client, taskId, created.item.id)

    task = await getTaskSummary(taskId, client)
    if (!task) {
      throw new Error("Failed to reload created task request")
    }
    await syncTaskEventPayload(task, client)
    await appendTaskUpdatedSyncEvent(client, task)

    // G5: enqueue durable projection so the task can be rendered
    // onto any supporting IM transport (v1: QQ only). The worker
    // consumes this asynchronously; the dashboard / API caller doesn't
    // wait on transport delivery.
    await upsertTaskTransportProjection(client, {
      taskId,
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
    })

    return task
  })
}

export async function findOpenRuntimeAuthorizationTask(
  params: FindOpenRuntimeAuthorizationTaskParams
) {
  const dedupeKey = buildRuntimeAuthorizationDedupeKey({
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
  const taskId = await findOpenRuntimeAuthorizationTaskId({
    workspaceId: params.workspaceId,
    conversationId: params.conversationId,
    requesterParticipantId: params.requesterParticipantId,
    runtimeId: params.runtimeId,
    runtimeCapabilityId: params.runtimeCapabilityId,
    runtimeExposureId: params.runtimeExposureId,
    requestedToolName: params.requestedToolName,
    runtimeToolStableKey: params.runtimeToolStableKey,
    requestMode: params.requestMode,
    dedupeKey,
  })
  if (!taskId) {
    return null
  }
  return getTaskSummary(taskId)
}
