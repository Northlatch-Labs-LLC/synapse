import {
  CONVERSATION_PARTICIPANT_TYPE,
  TASK_REQUEST_KIND,
} from "@synapse/shared"
import type {
  ConversationFeedEventPayloadMap,
  ConversationFeedItem,
  TaskSummary,
} from "@synapse/shared/types"
import { deliverResolvedToolCallTask } from "../../tool-call-tasks/service.js"
import { updateSessionCollaboration } from "../../session/service.js"
import { userSubject } from "../../access/service.js"
import { authorizeActionDefault } from "../../access/guards.js"
import { presentTaskSummary } from "../presenter.js"
import {
  clearRemoteAgentConversationContextOnResolve,
  decodeTaskResolutionPayload,
  findRemoteAgentGroupTaskGrant,
  findSessionPlanRowOn,
  findViewerConversationMembership,
  getTaskRowByIdForUpdate,
  isActiveTargetParticipantForUser,
  taskViewableByUser,
  updateResolvedTaskRequestRow,
  updateTaskResolutionPayload,
  withTaskTransaction,
} from "../repo.js"
import { buildRuntimeAuthorizationSupersededNotice } from "./notices.js"
import {
  appendTaskUpdatedSyncEvent,
  getTaskSummary,
  isOpenTaskLifecycle,
  syncTaskEventPayload,
} from "./shared.js"

export async function getTaskSummaryByTaskId(taskId: string) {
  return getTaskSummary(taskId)
}

export async function cancelTaskRequestByTaskId(taskId: string, note?: string) {
  const task = await getTaskSummaryByTaskId(taskId)
  if (!task) {
    return null
  }
  return cancelTaskRequest(task.id, note)
}

export async function cancelTaskRequest(taskId: string, note?: string) {
  const task = await withTaskTransaction(async (client) => {
    const locked = await getTaskRowByIdForUpdate(taskId, client)
    if (!locked) {
      throw new Error("Task request not found")
    }

    if (!isOpenTaskLifecycle(locked.lifecycleStatus)) {
      return presentTaskSummary(locked)
    }

    if (locked.kind === TASK_REQUEST_KIND.PLAN_APPROVAL) {
      if (locked.remoteAgentRunId && locked.requesterRemoteAgentId) {
        await clearRemoteAgentConversationContextOnResolve(client, {
          remoteAgentId: locked.requesterRemoteAgentId,
          conversationId: locked.conversationId,
          approved: true,
        })
      } else if (locked.sessionId) {
        const sessionRow = await findSessionPlanRowOn(client, locked.sessionId)
        if (sessionRow && sessionRow.activePlanApprovalTaskId === locked.id) {
          await updateSessionCollaboration(
            {
              sessionId: locked.sessionId,
              collaborationMode: "default",
              collaborationState: {},
              activePlanApprovalTaskId: null,
            },
            client
          )
        }
      }
    }

    const resolutionPayload = decodeTaskResolutionPayload(locked)
    await updateResolvedTaskRequestRow(client, taskId, {
      lifecycleStatus: "cancelled",
    })

    const payload = {
      ...resolutionPayload,
      note: note?.trim() || resolutionPayload.note,
      cancelled: true,
    }

    await updateTaskResolutionPayload(client, taskId, payload)
    const nextTask = await getTaskSummary(taskId, client)
    if (!nextTask) {
      throw new Error("Failed to reload cancelled task")
    }
    await syncTaskEventPayload(nextTask, client)
    await appendTaskUpdatedSyncEvent(client, nextTask)
    return nextTask
  })

  return task
}

export async function canUserViewTask(params: {
  taskId: string
  userId: string
}) {
  return taskViewableByUser(params)
}

export async function canUserResolveTask(params: {
  task: TaskSummary
  userId: string
}) {
  const { task, userId } = params
  if (!isOpenTaskLifecycle(task.lifecycleStatus)) {
    return false
  }

  if (
    task.kind !== TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION &&
    task.target?.participantId
  ) {
    const targetParticipantId = task.target?.participantId
    return isActiveTargetParticipantForUser({
      targetParticipantId,
      userId,
    })
  }

  if (
    task.kind !== TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION &&
    task.requester?.participantType ===
      CONVERSATION_PARTICIPANT_TYPE.REMOTE_AGENT &&
    task.requester.remoteAgentId
  ) {
    const viewerMembership = await findViewerConversationMembership({
      conversationId: task.conversationId,
      userId,
    })

    if (!viewerMembership?.workspaceMemberId) {
      return false
    }

    if (viewerMembership.conversationKind === "direct") {
      return true
    }

    return findRemoteAgentGroupTaskGrant({
      remoteAgentId: task.requester.remoteAgentId,
      workspaceMemberId: viewerMembership.workspaceMemberId,
    })
  }

  const runtimeId = task.runtimeAuthorization?.runtimeId
  const runtimeCapabilityId = task.runtimeAuthorization?.runtimeCapabilityId
  if (!runtimeId || !runtimeCapabilityId) {
    return false
  }

  return authorizeActionDefault({
    subject: userSubject(userId),
    action: "runtime_capability.request_runtime_authorization",
    resourceId: runtimeCapabilityId,
  })
}

export async function enrichTaskForUser(
  task: TaskSummary,
  userId?: string
): Promise<TaskSummary> {
  if (!userId) {
    return {
      ...task,
      viewerCanResolve: task.viewerCanResolve ?? false,
    }
  }

  return {
    ...task,
    viewerCanResolve: await canUserResolveTask({
      task,
      userId,
    }),
  }
}

export async function enrichFeedItemTasksForUser(
  item: ConversationFeedItem,
  userId?: string
): Promise<ConversationFeedItem> {
  if (item.kind !== "event" || item.eventType !== "task_requested") {
    return item
  }

  const payload =
    item.payload as ConversationFeedEventPayloadMap["task_requested"]
  const task =
    payload.task && typeof payload.task === "object"
      ? (payload.task as TaskSummary)
      : null
  if (!task) {
    return item
  }

  return {
    ...item,
    payload: {
      ...payload,
      task: await enrichTaskForUser(task, userId),
    },
  }
}

export async function markRuntimeAuthorizationTaskSuperseded(
  taskId: string,
  note?: string
) {
  const { task, transitioned } = await withTaskTransaction(async (client) => {
    const locked = await getTaskRowByIdForUpdate(taskId, client)
    if (!locked) {
      throw new Error("Task request not found")
    }
    if (
      locked.kind !== TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION ||
      !isOpenTaskLifecycle(locked.lifecycleStatus)
    ) {
      return {
        task: presentTaskSummary(locked),
        transitioned: false,
      }
    }

    const resolutionPayload = decodeTaskResolutionPayload(locked)
    await updateResolvedTaskRequestRow(client, taskId, {
      lifecycleStatus: "cancelled",
    })
    await updateTaskResolutionPayload(client, taskId, {
      ...resolutionPayload,
      note: note?.trim() || resolutionPayload.note,
      superseded: true,
    })
    const nextTask = await getTaskSummary(taskId, client)
    if (!nextTask) {
      throw new Error("Failed to reload superseded task")
    }
    await syncTaskEventPayload(nextTask, client)
    await appendTaskUpdatedSyncEvent(client, nextTask)
    return { task: nextTask, transitioned: true }
  })
  // Lifecycle already flipped to cancelled in-tx; deliver the supersede notice.
  if (transitioned) {
    await deliverResolvedToolCallTask(task.id, "cancelled", {
      ...buildRuntimeAuthorizationSupersededNotice(task),
    })
  }
  return task
}
