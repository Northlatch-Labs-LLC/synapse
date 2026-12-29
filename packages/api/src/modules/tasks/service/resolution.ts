import {
  CONVERSATION_KIND,
  TASK_REQUEST_KIND,
  type SubjectRef,
} from "@synapse/shared"
import {
  isGroupConversationKind,
  isPlanAwaitingApprovalCollaborationMode,
} from "@synapse/shared/utils"
import type {
  ChatTaskResolveInput,
  ChatTaskResolveOutcome,
  TaskInputAnswer,
  TaskInputOption,
  TaskInputQuestionDefinition,
  TaskSummary,
} from "@synapse/shared/types"
import {
  deliverResolvedToolCallTask,
  recoverUndeliveredResolvedTask,
} from "../../tool-call-tasks/service.js"
import { updateSessionCollaboration } from "../../session/service.js"
import { getConversationParticipantUseCase } from "../../chat/participant-roster.js"
import { workspaceMemberSubject } from "../../access/service.js"
import { authorizeActionDefault } from "../../access/guards.js"
import {
  createRuntimeAuthorizationGrant,
  type RuntimeAuthorizationGrantRecord,
} from "../../runtime-authorizations/service.js"
import {
  buildSessionPlanDraftState,
  parseSessionCollaborationState,
} from "../../session/collaboration-state.js"
import {
  parseUserInputQuestionDefinitions,
  presentTaskSummary,
  toRevisionNumber,
} from "../presenter.js"
import {
  clearRemoteAgentConversationContextOnResolve,
  decodeTaskPromptPayload,
  findConversationKindOn,
  findRemoteAgentGroupTaskGrant,
  findSessionPlanRowOn,
  findWorkspaceMemberTrustLevelOn,
  getTaskCommandRow,
  getTaskRowByIdForUpdate,
  insertTaskCommandRow,
  updateResolvedTaskRequestRow,
  updateTaskResolutionPayload,
  withTaskTransaction,
} from "../repo.js"
import {
  buildPlanApprovalApprovedNotice,
  buildPlanApprovalRevisionNotice,
  buildRuntimeAuthorizationApprovedNotice,
  buildRuntimeAuthorizationRejectedNotice,
  buildUserInputAsyncNotice,
  maybeAutoRetryAfterApproval,
} from "./notices.js"
import {
  appendTaskUpdatedSyncEvent,
  getTaskSummary,
  isOpenTaskLifecycle,
  parseStoredTaskResolvePayload,
  stableJsonStringify,
  syncTaskEventPayload,
  taskResolutionStatusToFields,
  TaskResolverTrustLevelError,
  type StoredTaskResolvePayload,
  type TaskResolutionStatus,
} from "./shared.js"

export type ResolveTaskRequestParams = ChatTaskResolveInput & {
  taskId: string
  resolverWorkspaceMemberId: string
  resolverParticipantId: string
}

export interface ResolveTaskRequestResult {
  outcome: ChatTaskResolveOutcome
  task: TaskSummary
  createdGrant?: RuntimeAuthorizationGrantRecord
  createdGrants?: RuntimeAuthorizationGrantRecord[]
}

function buildSubmittedUserInputAnswers(
  params: ResolveTaskRequestParams,
  questions: TaskInputQuestionDefinition[]
): TaskInputAnswer[] {
  if (Array.isArray(params.answers) && params.answers.length > 0) {
    return params.answers.map((answer) => ({
      questionId: String(answer.questionId || "").trim(),
      selectedOptionIds: Array.isArray(answer.selectedOptionIds)
        ? Array.from(
            new Set(
              answer.selectedOptionIds
                .map((optionId: string) => String(optionId || "").trim())
                .filter((optionId: string) => optionId.length > 0)
            )
          )
        : undefined,
      otherText:
        typeof answer.otherText === "string"
          ? answer.otherText.trim() || undefined
          : undefined,
      text:
        typeof answer.text === "string"
          ? answer.text.trim() || undefined
          : undefined,
    }))
  }
  return questions.map((question) => ({
    questionId: question.id,
  }))
}

function validateUserInputAnswers(
  questions: TaskInputQuestionDefinition[],
  submittedAnswers: TaskInputAnswer[]
) {
  const questionMap = new Map(
    questions.map((question) => [question.id, question])
  )
  const answerMap = new Map<string, TaskInputAnswer>()

  for (const answer of submittedAnswers) {
    if (!answer.questionId) {
      throw new Error("Each answer requires a questionId")
    }
    if (!questionMap.has(answer.questionId)) {
      throw new Error(`Unknown question "${answer.questionId}"`)
    }
    if (answerMap.has(answer.questionId)) {
      throw new Error(`Duplicate answer for question "${answer.questionId}"`)
    }
    answerMap.set(answer.questionId, answer)
  }

  const normalized: TaskInputAnswer[] = []

  for (const question of questions) {
    const answer = answerMap.get(question.id)
    const required = question.required !== false

    if (question.type === "text") {
      const text = answer?.text?.trim() || undefined
      if (required && !text) {
        throw new Error(`"${question.prompt}" requires a response`)
      }
      if (text) {
        normalized.push({
          questionId: question.id,
          text,
        })
      }
      continue
    }

    const allowedOptions = question.options || []
    const selectedOptionIds = Array.from(
      new Set(
        (answer?.selectedOptionIds || []).filter((optionId: string) => optionId)
      )
    )
    for (const selectedOptionId of selectedOptionIds) {
      if (
        !allowedOptions.some(
          (option: TaskInputOption) => option.id === selectedOptionId
        )
      ) {
        throw new Error(`"${question.prompt}" contains an invalid option`)
      }
    }

    const otherText = answer?.otherText?.trim() || undefined
    if (otherText && !question.allowOther) {
      throw new Error(`"${question.prompt}" does not allow other input`)
    }

    const effectiveCount = selectedOptionIds.length + (otherText ? 1 : 0)
    const requiredDefaultSelections = required ? 1 : 0
    let minSelections: number
    if (question.type === "multi_select") {
      minSelections = question.minSelections ?? requiredDefaultSelections
    } else {
      minSelections = requiredDefaultSelections
    }
    const maxSelections =
      question.type === "multi_select"
        ? (question.maxSelections ?? Number.MAX_SAFE_INTEGER)
        : 1

    if (maxSelections < minSelections) {
      throw new Error(`"${question.prompt}" has an invalid selection range`)
    }
    if (effectiveCount < minSelections) {
      throw new Error(`"${question.prompt}" requires more selections`)
    }
    if (effectiveCount > maxSelections) {
      throw new Error(`"${question.prompt}" has too many selections`)
    }
    if (question.type === "single_select" && effectiveCount > 1) {
      throw new Error(`"${question.prompt}" only allows one response`)
    }

    if (effectiveCount > 0) {
      normalized.push({
        questionId: question.id,
        selectedOptionIds:
          selectedOptionIds.length > 0 ? selectedOptionIds : undefined,
        selectedOptionLabels:
          selectedOptionIds.length > 0
            ? selectedOptionIds.map(
                (selectedOptionId) =>
                  allowedOptions.find(
                    (option: TaskInputOption) => option.id === selectedOptionId
                  )?.label || selectedOptionId
              )
            : undefined,
        otherText,
      })
    }
  }

  return normalized
}

function normalizeTaskCommandAnswers(
  answers?: TaskInputAnswer[]
): TaskInputAnswer[] | undefined {
  if (!Array.isArray(answers) || answers.length === 0) {
    return undefined
  }
  return answers
    .map((answer) => ({
      questionId: String(answer.questionId || "").trim(),
      selectedOptionIds: Array.isArray(answer.selectedOptionIds)
        ? Array.from(
            new Set(
              answer.selectedOptionIds
                .map((optionId) => String(optionId || "").trim())
                .filter((optionId) => optionId.length > 0)
            )
          ).sort()
        : undefined,
      otherText:
        typeof answer.otherText === "string"
          ? answer.otherText.trim() || undefined
          : undefined,
      text:
        typeof answer.text === "string"
          ? answer.text.trim() || undefined
          : undefined,
    }))
    .sort((left, right) => left.questionId.localeCompare(right.questionId))
}

function buildNormalizedTaskCommandPayload(
  params: ResolveTaskRequestParams
): Record<string, unknown> {
  return {
    answers: normalizeTaskCommandAnswers(params.answers),
    decision: params.decision,
    preset: params.preset,
    selectedGrantOptionId:
      typeof params.selectedGrantOptionId === "string"
        ? params.selectedGrantOptionId.trim() || undefined
        : undefined,
    note:
      typeof params.note === "string"
        ? params.note.trim() || undefined
        : undefined,
  }
}

export async function resolveTaskRequest(
  params: ResolveTaskRequestParams
): Promise<ResolveTaskRequestResult> {
  const normalizedCommandPayload = buildNormalizedTaskCommandPayload(params)

  const result = await withTaskTransaction(async (client) => {
    const locked = await getTaskRowByIdForUpdate(params.taskId, client)
    if (!locked) {
      throw new Error("Task request not found")
    }

    const existingCommand = await getTaskCommandRow(
      params.taskId,
      params.commandId,
      client
    )
    if (existingCommand) {
      if (
        stableJsonStringify(existingCommand.requestPayload) !==
        stableJsonStringify(normalizedCommandPayload)
      ) {
        throw new Error(
          `commandId ${params.commandId} was already used with a different task payload`
        )
      }

      const storedPayload = parseStoredTaskResolvePayload(
        existingCommand.responsePayload,
        `Task command ${existingCommand.id} response_payload`
      )
      return {
        outcome:
          storedPayload.outcome === "applied"
            ? ("duplicate" as const)
            : storedPayload.outcome,
        task: storedPayload.task,
        createdGrant: undefined,
      }
    }

    const resolverParticipant = await getConversationParticipantUseCase({
      conversationId: locked.conversationId,
      participantId: params.resolverParticipantId,
      workspaceMemberId: params.resolverWorkspaceMemberId,
      queryable: client,
    })
    if (!resolverParticipant || resolverParticipant.state !== "active") {
      throw new Error("You are not an active participant in this conversation")
    }

    if (
      locked.kind !== TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION &&
      locked.targetParticipantId &&
      locked.targetParticipantId !== params.resolverParticipantId
    ) {
      throw new Error("Only the targeted user can resolve this task")
    }

    // G-S1 ledger RBAC: runtime-authorization grants (filesystem / browser /
    // cua / commandline capability) may only be approved or rejected by
    // members at trust level admin or member — guests can request, never
    // grant. Checked inside the lock so a concurrent trust-level demotion
    // cannot race an in-flight approval.
    if (locked.kind === TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION) {
      const trustLevel = await findWorkspaceMemberTrustLevelOn(
        client,
        params.resolverWorkspaceMemberId,
        locked.workspaceId
      )
      if (!trustLevel || trustLevel === "guest") {
        throw new TaskResolverTrustLevelError(
          "Guests cannot approve runtime-authorization requests"
        )
      }
    }

    if (
      locked.kind !== TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION &&
      !locked.targetParticipantId &&
      locked.requesterRemoteAgentId
    ) {
      const conversationRow = await findConversationKindOn(
        client,
        locked.conversationId
      )
      if (!conversationRow) {
        throw new Error(`Conversation ${locked.conversationId} not found`)
      }
      if (conversationRow.kind !== CONVERSATION_KIND.DIRECT) {
        const hasGrant = await findRemoteAgentGroupTaskGrant(
          {
            remoteAgentId: locked.requesterRemoteAgentId,
            workspaceMemberId: params.resolverWorkspaceMemberId,
          },
          client
        )
        if (!hasGrant) {
          throw new Error(
            "You are not allowed to resolve this remote agent task"
          )
        }
      }
    }

    if (locked.kind === TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION) {
      const runtimeId = locked.runtimeId || ""
      if (!runtimeId) {
        throw new Error(`Task ${locked.id} is missing runtime_id`)
      }
      const runtimeCapabilityId = locked.runtimeCapabilityId || ""
      if (!runtimeCapabilityId) {
        throw new Error(`Task ${locked.id} is missing runtime_capability_id`)
      }
      const canResolveRuntimeAuthorization = await authorizeActionDefault({
        subject: workspaceMemberSubject(params.resolverWorkspaceMemberId),
        action: "runtime_capability.request_runtime_authorization",
        resourceId: runtimeCapabilityId,
      })
      if (!canResolveRuntimeAuthorization) {
        throw new Error(
          "You are not allowed to resolve this runtime authorization task"
        )
      }
    }

    const lockedRevision = toRevisionNumber(
      locked.revision,
      `Task ${locked.id} revision`
    )
    if (
      !isOpenTaskLifecycle(locked.lifecycleStatus) ||
      lockedRevision !== params.baseRevision
    ) {
      const currentTask = presentTaskSummary(locked)
      const responsePayload: StoredTaskResolvePayload = {
        outcome: "conflict",
        task: currentTask,
      }
      await insertTaskCommandRow(client, {
        taskId: params.taskId,
        commandId: params.commandId,
        baseRevision: params.baseRevision,
        outcome: "conflict",
        requestPayload: normalizedCommandPayload,
        responsePayload,
        createdByWorkspaceMemberId: params.resolverWorkspaceMemberId,
      })
      return {
        outcome: "conflict" as const,
        task: currentTask,
        createdGrant: undefined,
      }
    }

    let nextStatus: TaskResolutionStatus
    let resolutionPayload: Record<string, unknown>
    let createdGrant: RuntimeAuthorizationGrantRecord | undefined
    let lockedPrincipalSubjectForReturn: SubjectRef | undefined

    if (locked.kind === TASK_REQUEST_KIND.USER_INPUT) {
      const promptPayload = decodeTaskPromptPayload(locked)
      const questions = parseUserInputQuestionDefinitions(promptPayload)
      if (questions.length === 0) {
        throw new Error("User input request is invalid")
      }
      const submittedAnswers = buildSubmittedUserInputAnswers(params, questions)
      const answers = validateUserInputAnswers(questions, submittedAnswers)
      if (answers.length === 0) {
        throw new Error("A valid response is required")
      }

      nextStatus = "answered"
      resolutionPayload = {
        answers,
        note: params.note?.trim() || undefined,
      }
    } else if (locked.kind === TASK_REQUEST_KIND.PLAN_APPROVAL) {
      if (params.decision !== "approve" && params.decision !== "revise") {
        throw new Error("decision must be approve or revise")
      }

      nextStatus = params.decision === "approve" ? "approved" : "rejected"
      resolutionPayload = {
        decision: params.decision,
        note: params.note?.trim() || undefined,
      }

      if (locked.remoteAgentRunId && locked.requesterRemoteAgentId) {
        await clearRemoteAgentConversationContextOnResolve(client, {
          remoteAgentId: locked.requesterRemoteAgentId,
          conversationId: locked.conversationId,
          approved: nextStatus === "approved",
        })
      } else {
        // Task unification: locked IS the task row, so sessionId is on it.
        if (!locked.sessionId) {
          throw new Error(`Task ${locked.id} is missing task governance`)
        }
        const taskRow = { sessionId: locked.sessionId }
        const sessionRow = await findSessionPlanRowOn(client, taskRow.sessionId)
        if (!sessionRow) {
          throw new Error(`Session ${taskRow.sessionId} not found`)
        }
        if (isGroupConversationKind(sessionRow.conversationKind)) {
          throw new Error(
            "Plan mode is only available in direct conversations."
          )
        }
        if (
          !isPlanAwaitingApprovalCollaborationMode(sessionRow.collaborationMode)
        ) {
          throw new Error(
            `Session ${taskRow.sessionId} must be in plan_awaiting_approval before resolving plan approval.`
          )
        }
        if (!sessionRow.activePlanApprovalTaskId) {
          throw new Error(
            `Session ${taskRow.sessionId} is missing active_plan_approval_task_id`
          )
        }
        if (sessionRow.activePlanApprovalTaskId !== locked.id) {
          throw new Error(
            `Session ${taskRow.sessionId} points to ${sessionRow.activePlanApprovalTaskId}, not ${locked.id}`
          )
        }

        const collaborationState = parseSessionCollaborationState(
          sessionRow.collaborationState
        )
        const existingDraft = collaborationState.planDraft
        if (!existingDraft) {
          throw new Error(
            `Session ${taskRow.sessionId} is missing collaborationState.planDraft`
          )
        }

        await updateSessionCollaboration(
          {
            sessionId: taskRow.sessionId,
            collaborationMode:
              nextStatus === "approved" ? "default" : "plan_drafting",
            collaborationState:
              nextStatus === "approved"
                ? {}
                : {
                    planDraft: buildSessionPlanDraftState({
                      summary: existingDraft.summary,
                      checklist: existingDraft.checklist,
                      explanation: existingDraft.explanation,
                      enteredAt: existingDraft.enteredAt,
                    }),
                  },
            activePlanApprovalTaskId: null,
          },
          client
        )
      }
    } else {
      if (params.decision !== "approve" && params.decision !== "reject") {
        throw new Error("decision must be approve or reject")
      }
      if (params.decision === "approve" && !params.preset) {
        throw new Error(
          "preset is required when approving runtime authorization"
        )
      }

      nextStatus = params.decision === "approve" ? "approved" : "rejected"
      resolutionPayload = {
        decision: params.decision,
        approvedPreset:
          params.decision === "approve" ? params.preset : undefined,
        selectedGrantOptionId:
          params.decision === "approve" &&
          typeof params.selectedGrantOptionId === "string" &&
          params.selectedGrantOptionId.trim().length > 0
            ? params.selectedGrantOptionId.trim()
            : undefined,
        note: params.note?.trim() || undefined,
      }

      if (params.decision === "approve") {
        const selectedGrantOptionId =
          typeof params.selectedGrantOptionId === "string"
            ? params.selectedGrantOptionId.trim()
            : ""
        if (!selectedGrantOptionId) {
          throw new Error(
            "selectedGrantOptionId is required when approving runtime authorization"
          )
        }

        const grantOptions = locked.grantOptions ?? []
        const availablePresets = locked.availablePresets ?? []
        if (!availablePresets.includes(params.preset || "once")) {
          throw new Error(
            `preset ${params.preset || "once"} is not allowed for this runtime authorization request`
          )
        }
        const selectedOption = grantOptions.find(
          (candidate) => candidate.id === selectedGrantOptionId
        )
        if (!selectedOption) {
          throw new Error(
            `Unknown runtime authorization option "${selectedGrantOptionId}"`
          )
        }

        // subject-scope-refactor: presetToOwnerScope translates the wire
        // preset + locked request context into the new (subject, scope?,
        // retention) triple that createRuntimeAuthorizationGrant accepts.
        // The principal subject is reconstructed from the locked row, then
        // a FULL RuntimePrincipalContext is rebuilt via the pg-form helper
        // `buildRuntimePrincipalContextOn(client, ...)` so the same Decision-8
        // / active-participant invariants that govern dispatch also govern
        // grant creation at approval time.
        const { presetToOwnerScope } =
          await import("../../runtime-authorizations/service.js")
        const { loadAccessSubjectOn } =
          await import("../../access/subject-registry.js")
        const { buildRuntimePrincipalContextOn } =
          await import("../../access/subject-resolution.js")
        const lockedPrincipalSubject = await loadAccessSubjectOn(
          client,
          locked.principalSubjectId
        )
        if (!lockedPrincipalSubject) {
          throw new Error(
            `task ${locked.id}: principal subject ${locked.principalSubjectId} not found`
          )
        }
        lockedPrincipalSubjectForReturn = lockedPrincipalSubject
        // Rebuild RuntimePrincipalContext inside the SAME pg transaction
        // so subject upserts / participant checks see consistent state and
        // the result reflects current participation (an actor who left the
        // conversation between request and approval gets `activeConversation
        // SubjectId === undefined` here, even if the locked row froze one).
        const rebuiltCtx = await buildRuntimePrincipalContextOn(client, {
          principal: lockedPrincipalSubject,
          workspaceId: locked.workspaceId,
          conversationId: locked.conversationId ?? null,
        })
        // ScopeRebuildMismatchError — explicit equality check between the
        // locked principal_scope_subject_id (frozen at request time) and the
        // rebuilt active conversation scope. Three cases must all match:
        //  (a) locked = null AND rebuilt = undefined  → unscoped, OK
        //  (b) locked = X    AND rebuilt = X          → same scope, OK
        //  (c) locked = X    AND rebuilt = Y or null  → DRIFT, reject
        // Without this gate, an actor that lost their conversation
        // participation between request and approval could still mint a
        // `actor + scope=conversation` grant via the locked snapshot.
        const lockedScopeId = locked.principalScopeSubjectId ?? null
        const rebuiltScopeId = rebuiltCtx.activeConversationSubjectId ?? null
        if (lockedScopeId !== rebuiltScopeId) {
          throw new Error(
            `ScopeRebuildMismatchError: task ${locked.id} locked principal_scope_subject_id=${lockedScopeId ?? "NULL"} but rebuilt activeConversationSubjectId=${rebuiltScopeId ?? "NULL"} — principal scope drifted between request and approval`
          )
        }
        const presetTriple = presetToOwnerScope(
          params.preset || "once",
          rebuiltCtx,
          locked.workspaceId
        )
        createdGrant = await createRuntimeAuthorizationGrant(
          {
            workspaceId: locked.workspaceId,
            runtimeId: locked.runtimeId || "",
            runtimeCapabilityId: locked.runtimeCapabilityId || "",
            runtimeExposureId: locked.runtimeExposureId || "",
            subject: presetTriple.subject,
            scope: presetTriple.scope,
            retention: presetTriple.retention,
            createdByWorkspaceMemberId: params.resolverWorkspaceMemberId,
            sourceTaskId: locked.id || undefined,
            sourceRetryNonce: locked.sourceRetryNonce || undefined,
            sourceRuntimeSessionId: locked.sourceRuntimeSessionId || undefined,
            sourceRequestArgs: locked.sourceRequestArgs ?? {},
            policy: selectedOption.grantSpec,
          },
          client
        )
        resolutionPayload = {
          ...resolutionPayload,
          approvedGrant: createdGrant,
        }
      }
    }

    // Task unification (design §3.4, corrected): flip the task to its terminal
    // lifecycle + outcome IN-TX, so every in-tx-derived view is correct — the
    // reloaded summary, the task.updated broadcast, the HTTP response,
    // and the command-idempotency row all see the resolved state. Delivery
    // (notice + wakeup/push) and runtime-auth auto-retry happen post-commit
    // (auto-retry writes only final_result_payload, which is NOT terminal-
    // guarded, so it lands on the already-terminal row).
    const taskFields = taskResolutionStatusToFields(nextStatus, locked.kind)
    await updateResolvedTaskRequestRow(client, params.taskId, {
      lifecycleStatus: taskFields.lifecycleStatus,
      outcome: taskFields.outcome,
      resolvedByParticipantId: params.resolverParticipantId,
    })

    await updateTaskResolutionPayload(client, params.taskId, resolutionPayload)

    const nextTask = await getTaskSummary(params.taskId, client)
    if (!nextTask) {
      throw new Error("Failed to reload resolved task")
    }

    await syncTaskEventPayload(nextTask, client)
    await appendTaskUpdatedSyncEvent(client, nextTask)

    await insertTaskCommandRow(client, {
      taskId: params.taskId,
      commandId: params.commandId,
      baseRevision: params.baseRevision,
      outcome: "applied",
      requestPayload: normalizedCommandPayload,
      responsePayload: {
        outcome: "applied",
        task: nextTask,
      },
      createdByWorkspaceMemberId: params.resolverWorkspaceMemberId,
    })

    return {
      outcome: "applied" as const,
      task: nextTask,
      createdGrant,
      // Surface the original args + retry_nonce to the outer scope so the
      // post-commit auto-retry path (autoDispatchRuntimeAuthorizationRetry)
      // can re-issue the original tool call without the model having to
      // notice the approval. Drops to undefined for non-runtime-authorization
      // tasks (these fields are only populated when locked.kind is
      // RUNTIME_AUTHORIZATION).
      lockedSourceRequestArgs: locked.sourceRequestArgs ?? undefined,
      lockedSourceRetryNonce: locked.sourceRetryNonce ?? undefined,
      lockedSourceTaskId: locked.id ?? undefined,
      // subject-scope-refactor: skip-task gate is now keyed on
      // principal_subj.kind (resolved via JOIN at SELECT time), not the
      // dropped principal_remote_agent_id column. principal_subject_kind
      // is the legitimate signal; principal_remote_agent_id is kept on
      // the row type only as a derived alias for dashboard consumers.
      lockedPrincipalSubjectKind: locked.principalSubjectKind ?? undefined,
      // subject-scope-refactor: forward the locked principal triple so the
      // post-commit auto-retry can re-build the RuntimePrincipalContext via
      // buildRuntimePrincipalContext (Kysely-form, since the pg transaction
      // is closed by the time we get there) and pass runtimeSubjectIds /
      // runtimeScopeSubjectIds to selectAndClaimRuntimeAuthorizationGrant.
      lockedPrincipalSubjectId: locked.principalSubjectId,
      lockedPrincipalScopeSubjectId:
        locked.principalScopeSubjectId ?? undefined,
      lockedPrincipalSubject: lockedPrincipalSubjectForReturn,
      // Task unification: the decision (task vocabulary) computed in-tx,
      // so the post-commit delivery fan-out can branch on it without relying on
      // the (still non-terminal) lifecycle_status.
      nextStatus,
    }
  })

  if (result.outcome !== "applied") {
    // Crash-recovery (P0): a duplicate-command retry means a prior resolve
    // committed the terminal task but may have crashed before post-commit
    // delivery ran. Re-fire delivery from the persisted task state; it is
    // idempotent (skips if a session_wakeup notice already exists), so a
    // genuinely-already-delivered task is a no-op and a lost wakeup is recovered.
    if (result.task?.id) {
      await recoverUndeliveredResolvedTask(result.task.id).catch(
        () => undefined
      )
    }
    return {
      outcome: result.outcome,
      task: result.task,
    }
  }

  const task = result.task

  // Task unification: the lifecycle/outcome were flipped IN-TX (so result.
  // task already reads resolved). Here we only DELIVER (notice + wakeup
  // for session_wakeup; machine-WS push for remote_agent_channel) — no second
  // flip. P1: a human "no" (plan
  // revision / authz deny) is completed+outcome 'revision_requested'/'denied',
  // never a machinery failure.
  if (task.kind === TASK_REQUEST_KIND.USER_INPUT) {
    await deliverResolvedToolCallTask(task.id, "completed", {
      ...buildUserInputAsyncNotice(task),
      outcome: "answered",
    })
  } else if (task.kind === TASK_REQUEST_KIND.PLAN_APPROVAL) {
    if (result.nextStatus === "approved") {
      await deliverResolvedToolCallTask(task.id, "completed", {
        ...buildPlanApprovalApprovedNotice(task),
        outcome: "approved",
      })
    } else {
      await deliverResolvedToolCallTask(task.id, "completed", {
        ...buildPlanApprovalRevisionNotice(task),
        outcome: "revision_requested",
      })
    }
  } else if (result.nextStatus === "rejected") {
    await deliverResolvedToolCallTask(task.id, "completed", {
      ...buildRuntimeAuthorizationRejectedNotice(task),
      outcome: "denied",
    })
  } else {
    // Approved runtime authorization: re-dispatch the original tool call
    // server-side using the persisted sourceRequestArgs + retry_nonce + the
    // grant we just created (design §3.4: auto-retry runs post-commit; its
    // result drives the completion notice's final_result_payload — written via
    // the unguarded payload update inside deliverResolvedToolCallTask). Falls
    // back to a plain approval notice if auto-retry can't run.
    const approvedRetry = await maybeAutoRetryAfterApproval({
      task,
      sourceRequestArgs: result.lockedSourceRequestArgs,
      sourceRetryNonce: result.lockedSourceRetryNonce,
      sourceTaskId: result.lockedSourceTaskId,
      createdGrant: result.createdGrant,
      lockedPrincipalSubject: result.lockedPrincipalSubject,
      lockedPrincipalScopeSubjectId: result.lockedPrincipalScopeSubjectId,
      resolverWorkspaceMemberId: params.resolverWorkspaceMemberId,
    })
    await deliverResolvedToolCallTask(task.id, "completed", {
      ...(approvedRetry ?? buildRuntimeAuthorizationApprovedNotice(task)),
      outcome: "granted",
    })
  }

  return {
    outcome: result.outcome,
    task,
    createdGrant: result.createdGrant,
    createdGrants: result.createdGrant ? [result.createdGrant] : undefined,
  }
}
