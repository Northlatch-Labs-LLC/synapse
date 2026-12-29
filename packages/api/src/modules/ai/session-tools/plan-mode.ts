import { nowIsoInstant } from "@synapse/shared/datetime"
import { textResult } from "@synapse/shared"
import type { PlanChecklistStep } from "@synapse/shared/types"
import { throwToolError } from "../tool-errors.js"
import { registerToolPlugin } from "../tool-plugins.js"
import {
  buildEnterPlanModeToolDescription,
  buildExitPlanModeToolDescription,
  buildUpdatePlanToolDescription,
} from "../session-tool-guidance.js"
import {
  assertPlanModeConversationKind,
  canEnterPlanMode,
  canExitPlanMode,
  canUpdatePlan,
} from "../session-plan-mode.js"
import {
  buildUserTaskTargetCandidatesFromEntries,
  buildUserTaskTargetCandidatesFromRows,
} from "../session-tool-user-task-targets.js"
import {
  parseEnterPlanModeToolInput,
  parseExitPlanModeToolInput,
  parseUpdatePlanToolInput,
} from "../session-tools-input-codec.js"
import {
  getSession,
  updateSessionCollaboration,
} from "../../session/service.js"
import {
  buildSessionPlanDraftState,
  requireSessionPlanDraftState,
} from "../../session/collaboration-state.js"
import { listConversationParticipantsUseCase as listConversationParticipants } from "../../chat/participant-roster.js"
import { cancelToolCallTask } from "../../tool-call-tasks/service.js"
import { createPlanApprovalTaskRequest } from "../../tasks/service.js"
import {
  getThreadConversationId,
  getToolContextConversationId,
  getToolContextConversationKind,
  getToolContextConversationParticipants,
  getToolExecutionContext,
} from "./context.js"
import {
  buildUserTaskTargetDirectory,
  createGovernedToolCallTask,
  resolveHumanTaskTarget,
} from "./human-tasks.js"

function parsePlanChecklist(rawPlan: unknown): {
  checklist: PlanChecklistStep[]
  error?: string
} {
  if (!Array.isArray(rawPlan)) {
    return { checklist: [], error: "plan must be an array." }
  }

  const checklist: PlanChecklistStep[] = []
  for (const [index, rawItem] of rawPlan.entries()) {
    if (!rawItem || typeof rawItem !== "object") {
      return {
        checklist: [],
        error: `plan item ${index + 1} is invalid.`,
      }
    }
    const step =
      typeof (rawItem as { step?: unknown }).step === "string"
        ? (rawItem as { step: string }).step.trim()
        : ""
    const status =
      typeof (rawItem as { status?: unknown }).status === "string"
        ? (rawItem as { status: string }).status.trim()
        : ""
    if (!step) {
      return {
        checklist: [],
        error: `plan item ${index + 1} is missing step.`,
      }
    }
    if (
      status !== "pending" &&
      status !== "in_progress" &&
      status !== "completed"
    ) {
      return {
        checklist: [],
        error: `plan item ${index + 1} has invalid status.`,
      }
    }
    checklist.push({
      step,
      status: status as PlanChecklistStep["status"],
    })
  }

  return { checklist }
}

export function registerPlanModeToolPlugins(): void {
  registerToolPlugin({
    name: "enter_plan_mode",
    definition: {
      name: "enter_plan_mode",
      description: buildEnterPlanModeToolDescription(),
      parameters: {
        type: "object",
        properties: {
          summary: {
            type: "string",
            description: "Optional short summary of what the plan will cover.",
          },
        },
        required: [],
      },
    },
    resolve: (ctx) => ({
      active:
        Boolean(getToolContextConversationId(ctx)) &&
        canEnterPlanMode(
          ctx.collaborationMode,
          getToolContextConversationKind(ctx)
        ),
      definition: {
        name: "enter_plan_mode",
        description: buildEnterPlanModeToolDescription(),
        parameters: {
          type: "object",
          properties: {
            summary: {
              type: "string",
              description:
                "Optional short summary of what the plan will cover.",
            },
          },
          required: [],
        },
      },
    }),
    execute: async (input) => {
      const context = getToolExecutionContext()
      if (!context) {
        throwToolError("No session context available")
      }

      const session = await getSession(context.sessionId)
      if (!session || !getThreadConversationId(session)) {
        throwToolError(
          "Current session is not attached to a thread conversation"
        )
      }
      assertPlanModeConversationKind(session.conversationKind)
      if (session.collaborationMode !== "default") {
        throwToolError(
          "enter_plan_mode is only available when the session is in default mode."
        )
      }

      const { summary } = parseEnterPlanModeToolInput(input)

      await updateSessionCollaboration({
        sessionId: context.sessionId,
        collaborationMode: "plan_drafting",
        collaborationState: {
          planDraft: buildSessionPlanDraftState({
            summary,
            checklist: [],
            enteredAt: nowIsoInstant(),
          }),
        },
        activePlanApprovalTaskId: null,
      })

      return textResult(
        JSON.stringify({
          success: true,
          collaborationMode: "plan_drafting",
          message: "Plan mode enabled.",
        })
      )
    },
  })

  registerToolPlugin({
    name: "update_plan",
    definition: {
      name: "update_plan",
      description: buildUpdatePlanToolDescription(),
      parameters: {
        type: "object",
        properties: {
          explanation: {
            type: "string",
            description:
              "Optional short explanation for the latest plan update.",
          },
          plan: {
            type: "array",
            description: "Checklist steps to store for the current plan.",
            items: {
              type: "object",
              properties: {
                step: { type: "string" },
                status: {
                  type: "string",
                  enum: ["pending", "in_progress", "completed"],
                },
              },
              required: ["step", "status"],
            } as any,
          },
        },
        required: ["plan"],
      },
    },
    resolve: (ctx) => ({
      active: canUpdatePlan(
        ctx.collaborationMode,
        getToolContextConversationKind(ctx)
      ),
      definition: {
        name: "update_plan",
        description: buildUpdatePlanToolDescription(),
        parameters: {
          type: "object",
          properties: {
            explanation: {
              type: "string",
              description:
                "Optional short explanation for the latest plan update.",
            },
            plan: {
              type: "array",
              description: "Checklist steps to store for the current plan.",
              items: {
                type: "object",
                properties: {
                  step: { type: "string" },
                  status: {
                    type: "string",
                    enum: ["pending", "in_progress", "completed"],
                  },
                },
                required: ["step", "status"],
              } as any,
            },
          },
          required: ["plan"],
        },
      },
    }),
    execute: async (input) => {
      const context = getToolExecutionContext()
      if (!context) {
        throwToolError("No session context available")
      }

      const session = await getSession(context.sessionId)
      if (!session) {
        throwToolError("Session not found")
      }
      assertPlanModeConversationKind(session.conversationKind)
      if (session.collaborationMode !== "plan_drafting") {
        throwToolError("update_plan is only available while drafting a plan.")
      }

      const rawInput = parseUpdatePlanToolInput(input)
      const { checklist, error } = parsePlanChecklist(rawInput.plan)
      if (error) {
        throwToolError(error)
      }
      const existingDraft = requireSessionPlanDraftState(session)

      await updateSessionCollaboration({
        sessionId: context.sessionId,
        collaborationState: {
          planDraft: buildSessionPlanDraftState({
            summary: existingDraft.summary,
            checklist,
            explanation: rawInput.explanation,
            enteredAt: existingDraft.enteredAt,
          }),
        },
      })

      return textResult(
        JSON.stringify({
          success: true,
          collaborationMode: "plan_drafting",
          checklist,
        })
      )
    },
  })

  registerToolPlugin({
    name: "exit_plan_mode",
    definition: {
      name: "exit_plan_mode",
      description: buildExitPlanModeToolDescription({ kind: "generic" }),
      parameters: {
        type: "object",
        properties: {
          targetParticipantId: {
            type: "string",
            description:
              "Required in group conversations. Omit in a direct conversation with one user.",
          },
          title: {
            type: "string",
            description: "Short title shown on the approval card.",
          },
          summary: {
            type: "string",
            description: "Optional one-line plan summary.",
          },
          planMarkdown: {
            type: "string",
            description: "The plan content to approve, in Markdown.",
          },
          checklist: {
            type: "array",
            description:
              "Optional checklist snapshot. Omit to reuse the current plan checklist from update_plan.",
            items: {
              type: "object",
              properties: {
                step: { type: "string" },
                status: {
                  type: "string",
                  enum: ["pending", "in_progress", "completed"],
                },
              },
              required: ["step", "status"],
            } as any,
          },
        },
        required: ["title", "planMarkdown"],
      },
    },
    resolve: (ctx) => {
      const conversationParticipants =
        getToolContextConversationParticipants(ctx)
      if (
        !canExitPlanMode(
          ctx.collaborationMode,
          getToolContextConversationKind(ctx)
        ) ||
        !getToolContextConversationId(ctx) ||
        !conversationParticipants?.length
      ) {
        return { active: false, definition: null as any }
      }
      const candidates = buildUserTaskTargetCandidatesFromEntries(
        conversationParticipants
      )
      if (candidates.length === 0) {
        return { active: false, definition: null as any }
      }
      const isDirectConversation =
        getToolContextConversationKind(ctx) === "direct" &&
        candidates.length === 1
      const candidateDirectory = buildUserTaskTargetDirectory(candidates)
      return {
        active: true,
        definition: {
          name: "exit_plan_mode",
          description: isDirectConversation
            ? buildExitPlanModeToolDescription({
                kind: "direct",
                recipientLabel: candidates[0]!.label,
              })
            : buildExitPlanModeToolDescription({
                kind: "group",
                candidateDirectory,
              }),
          parameters: {
            type: "object",
            properties: {
              ...(isDirectConversation
                ? {}
                : {
                    targetParticipantId: {
                      type: "string",
                      description:
                        "The exact participant ID of the target user.",
                      enum: candidates.map(
                        (candidate) => candidate.participantId
                      ),
                    },
                  }),
              title: {
                type: "string",
                description: "Short title shown on the approval card.",
              },
              summary: {
                type: "string",
                description: "Optional one-line plan summary.",
              },
              planMarkdown: {
                type: "string",
                description: "The plan content to approve, in Markdown.",
              },
              checklist: {
                type: "array",
                description:
                  "Optional checklist snapshot. Omit to reuse the current plan checklist from update_plan.",
                items: {
                  type: "object",
                  properties: {
                    step: { type: "string" },
                    status: {
                      type: "string",
                      enum: ["pending", "in_progress", "completed"],
                    },
                  },
                  required: ["step", "status"],
                } as any,
              },
            },
            required: ["title", "planMarkdown"],
          },
        },
      }
    },
    execute: async (input) => {
      const context = getToolExecutionContext()
      if (!context) {
        throwToolError("No session context available")
      }

      const session = await getSession(context.sessionId)
      const conversationId = getThreadConversationId(session)
      if (!session || !conversationId) {
        throwToolError(
          "Current session is not attached to a thread conversation"
        )
      }
      assertPlanModeConversationKind(session.conversationKind)
      if (session.collaborationMode !== "plan_drafting") {
        throwToolError(
          "exit_plan_mode is only available while drafting a plan."
        )
      }

      const allMembers = await listConversationParticipants(conversationId)
      const requesterMember = allMembers.find(
        (member) =>
          member.actorId === context.actorId && member.state === "active"
      )
      if (!requesterMember) {
        throwToolError(
          "Current actor is not an active participant of this conversation"
        )
      }

      const candidates = buildUserTaskTargetCandidatesFromRows(allMembers)
      if (candidates.length === 0) {
        throwToolError(
          "There are no active user participants in this conversation"
        )
      }

      const rawInput = parseExitPlanModeToolInput(input)
      const resolution = resolveHumanTaskTarget({
        requestedParticipantId: rawInput.targetParticipantId,
        conversationKind: session.conversationKind,
        candidates,
      })
      if (!resolution.candidate) {
        throwToolError(resolution.error || "Target user not found")
      }

      if (!rawInput.title) {
        throwToolError("title is required")
      }
      if (!rawInput.planMarkdown) {
        throwToolError("planMarkdown is required")
      }

      let checklist: PlanChecklistStep[] | undefined
      if (Array.isArray(rawInput.checklist)) {
        const parsed = parsePlanChecklist(rawInput.checklist)
        if (parsed.error) {
          throwToolError(parsed.error)
        }
        checklist = parsed.checklist
      } else {
        checklist = requireSessionPlanDraftState(session).checklist
      }
      const existingDraft = requireSessionPlanDraftState(session)

      const task = await createGovernedToolCallTask({
        context,
        executorKind: "plan_approval",
        supportsCancel: true,
        requestPayload: {
          targetParticipantId: resolution.candidate.participantId,
          title: rawInput.title,
          summary: rawInput.summary,
          planMarkdown: rawInput.planMarkdown,
          checklist,
        },
        summary: `Waiting for ${resolution.candidate.name} to review "${rawInput.title}".`,
      })

      try {
        await createPlanApprovalTaskRequest({
          workspaceId: context.workspaceId,
          conversationId,
          sessionId: context.sessionId,
          taskId: task.id,
          requesterParticipantId: requesterMember.id,
          targetParticipantId: resolution.candidate.participantId,
          title: rawInput.title,
          summary: rawInput.summary,
          planMarkdown: rawInput.planMarkdown,
          checklist,
          collaborationState: {
            planDraft: buildSessionPlanDraftState({
              summary: existingDraft.summary,
              checklist: checklist || [],
              explanation: existingDraft.explanation,
              enteredAt: existingDraft.enteredAt,
            }),
          },
        })
      } catch (error) {
        await cancelToolCallTask(task.id, {
          summary: `Plan approval request for ${resolution.candidate.name} failed before dispatch.`,
          finalErrorPayload: {
            message: error instanceof Error ? error.message : String(error),
          },
          notifyActor: false,
        })
        throw error
      }

      return textResult(
        JSON.stringify({
          success: true,
          taskId: task.id,
          collaborationMode: "plan_awaiting_approval",
          targetMember: resolution.candidate.name,
          message: `Plan submitted to ${resolution.candidate.name} for approval.`,
        })
      )
    },
  })
}
