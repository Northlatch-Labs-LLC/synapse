import { textBlocks, textResult } from "@synapse/shared"
import { throwToolError } from "../tool-errors.js"
import { registerToolPlugin } from "../tool-plugins.js"
import {
  parseCancelTaskToolInput,
  parseGetTaskStatusToolInput,
  parseListTasksToolInput,
  parseTailTaskOutputToolInput,
  taskOutputStreamValues,
  taskStatusFilterValues,
} from "../session-tools-input-codec.js"
import {
  deliverResolvedToolCallTask,
  getToolCallTaskForSession,
  getToolCallTaskOutput,
  listToolCallTasksForSession,
  type ToolCallTaskRecord,
} from "../../tool-call-tasks/service.js"
import {
  cancelTaskRequestByTaskId,
  getTaskSummaryByTaskId,
} from "../../tasks/service.js"
import { getToolExecutionContext } from "./context.js"

function serializeTaskSummary(task: ToolCallTaskRecord) {
  return {
    taskId: task.id,
    toolName: task.sourceToolName,
    executorKind: task.executorKind,
    deliveryKind: task.deliveryKind,
    humanSurface: task.humanSurface,
    lifecycleStatus: task.lifecycleStatus,
    outcome: task.outcome,
    statusMessage: task.statusMessage,
    supportsCancel: task.supportsCancel,
    supportsOutputTail: task.supportsOutputTail,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    completedAt: task.completedAt,
    cancelRequestedAt: task.cancelRequestedAt,
    cancelReason: task.cancelReason,
    lastOutputSeq: task.lastOutputSeq,
    lastOutputAt: task.lastOutputAt,
  }
}

function serializeTaskDetails(task: ToolCallTaskRecord) {
  return {
    ...serializeTaskSummary(task),
    requestPayload: task.requestPayload,
    finalResultPayload: task.finalResultPayload,
    finalErrorPayload: task.finalErrorPayload,
    metadata: task.metadata,
  }
}

async function loadSessionTaskOrThrow(sessionId: string, taskId: string) {
  const task = await getToolCallTaskForSession(sessionId, taskId)
  if (!task) {
    throwToolError(`Task "${taskId}" was not found in this session.`)
  }
  return task
}

async function cancelHumanTask(task: ToolCallTaskRecord, reason?: string) {
  const note = reason?.trim()
  // cancelTaskRequestByTaskId flips lifecycle=cancelled in-tx; here we
  // just persist the cancellation payload (the agent is the canceller, so no
  // self-wakeup is needed → notifyActor:false).
  const cancelledTask = await cancelTaskRequestByTaskId(task.id, note)
  const summary =
    note ||
    `Cancelled ${task.sourceToolName.replace(/_/g, " ")} before it completed.`

  return deliverResolvedToolCallTask(task.id, "cancelled", {
    summary,
    finalResultPayload: {
      content: textBlocks(summary),
      isError: true,
    },
    finalErrorPayload: {
      code: "operation_cancelled",
      message: summary,
      taskId: cancelledTask?.id,
    },
    metadata: cancelledTask?.id
      ? {
          taskId: cancelledTask.id,
        }
      : undefined,
    notifyActor: false,
  })
}

export function registerTaskToolPlugins(): void {
  registerToolPlugin({
    name: "list_tasks",
    definition: {
      name: "list_tasks",
      description:
        "List task-backed tool calls created in this session, including pending ask-user flows and async device command execution.",
      parameters: {
        type: "object",
        properties: {
          statuses: {
            type: "array",
            description:
              "Optional status filter. Omit it to list tasks of all statuses.",
            items: {
              type: "string",
              enum: [...taskStatusFilterValues],
            },
          },
          limit: {
            type: "number",
            description: "Optional maximum number of tasks to return.",
          },
        },
        required: [],
      },
    },
    execute: async (input) => {
      const context = getToolExecutionContext()
      if (!context) {
        throwToolError("No session context available")
      }

      const { statuses, limit } = parseListTasksToolInput(input)

      const tasks = await listToolCallTasksForSession({
        sessionId: context.sessionId,
        statuses,
        limit,
      })

      return textResult(
        JSON.stringify({
          success: true,
          tasks: tasks.map((task) => serializeTaskSummary(task)),
        })
      )
    },
  })

  registerToolPlugin({
    name: "get_task_status",
    definition: {
      name: "get_task_status",
      description:
        "Get the current status and final result metadata for one task in this session.",
      parameters: {
        type: "object",
        properties: {
          taskId: {
            type: "string",
            description:
              "The exact task ID returned by a previous task-backed tool call.",
          },
        },
        required: ["taskId"],
      },
    },
    execute: async (input) => {
      const context = getToolExecutionContext()
      if (!context) {
        throwToolError("No session context available")
      }

      const { taskId } = parseGetTaskStatusToolInput(input)

      const task = await loadSessionTaskOrThrow(context.sessionId, taskId)
      const requestTask =
        task.executorKind === "user_input" ||
        task.executorKind === "plan_approval" ||
        task.executorKind === "runtime_authorization"
          ? await getTaskSummaryByTaskId(task.id)
          : null

      return textResult(
        JSON.stringify({
          success: true,
          task: serializeTaskDetails(task),
          requestTask,
        })
      )
    },
  })

  registerToolPlugin({
    name: "cancel_task",
    definition: {
      name: "cancel_task",
      description:
        "Request cancellation for a task in this session. Human-facing request tasks cancel immediately; device command tasks cancel best-effort.",
      parameters: {
        type: "object",
        properties: {
          taskId: {
            type: "string",
            description:
              "The exact task ID returned by a previous task-backed tool call.",
          },
          reason: {
            type: "string",
            description:
              "Optional reason to record with the cancellation request.",
          },
        },
        required: ["taskId"],
      },
    },
    execute: async (input) => {
      const context = getToolExecutionContext()
      if (!context) {
        throwToolError("No session context available")
      }

      const { taskId, reason } = parseCancelTaskToolInput(input)
      const task = await loadSessionTaskOrThrow(context.sessionId, taskId)

      if (
        task.lifecycleStatus === "completed" ||
        task.lifecycleStatus === "failed" ||
        task.lifecycleStatus === "cancelled"
      ) {
        return textResult(
          JSON.stringify({
            success: true,
            alreadyTerminal: true,
            task: serializeTaskDetails(task),
          })
        )
      }

      if (!task.supportsCancel) {
        throwToolError(`Task "${task.id}" does not support cancellation.`)
      }

      // Only human-facing request tasks (runtime_authorization, user_input,
      // plan_approval) are created with supportsCancel: true. device_mcp tasks
      // never set supportsCancel and are rejected by the guard before this point.
      const updated = await cancelHumanTask(task, reason)
      const current = await loadSessionTaskOrThrow(context.sessionId, task.id)
      const requestTask =
        current.executorKind === "user_input" ||
        current.executorKind === "plan_approval" ||
        current.executorKind === "runtime_authorization"
          ? await getTaskSummaryByTaskId(current.id)
          : null

      return textResult(
        JSON.stringify({
          success: true,
          message:
            updated?.lifecycleStatus === "cancelled"
              ? `Task ${task.id} was cancelled.`
              : `Cancellation requested for task ${task.id}.`,
          task: serializeTaskDetails(current),
          requestTask,
        })
      )
    },
  })

  registerToolPlugin({
    name: "tail_task_output",
    definition: {
      name: "tail_task_output",
      description:
        "Read the latest output chunks from a task-backed device command execution in this session.",
      parameters: {
        type: "object",
        properties: {
          taskId: {
            type: "string",
            description:
              "The exact task ID returned by a previous async device command call.",
          },
          afterSeq: {
            type: "number",
            description:
              "Optional cursor. Only return output chunks with seq greater than this value.",
          },
          limit: {
            type: "number",
            description: "Optional maximum number of output chunks to return.",
          },
          stream: {
            type: "string",
            description: "Optional output stream filter.",
            enum: [...taskOutputStreamValues],
          },
        },
        required: ["taskId"],
      },
    },
    execute: async (input) => {
      const context = getToolExecutionContext()
      if (!context) {
        throwToolError("No session context available")
      }

      const { taskId, afterSeq, limit, stream } =
        parseTailTaskOutputToolInput(input)

      const task = await loadSessionTaskOrThrow(context.sessionId, taskId)
      if (!task.supportsOutputTail) {
        throwToolError(`Task "${task.id}" does not expose output tailing.`)
      }

      const chunks = await getToolCallTaskOutput({
        taskId: task.id,
        afterSeq,
        limit,
        stream,
      })

      return textResult(
        JSON.stringify({
          success: true,
          task: serializeTaskSummary(task),
          chunks,
          combinedText: chunks.map((chunk) => chunk.text).join("\n"),
          nextAfterSeq:
            chunks.length > 0 ? chunks[chunks.length - 1]!.seq : afterSeq,
        })
      )
    },
  })
}
