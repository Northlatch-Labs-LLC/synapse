import { TASK_INPUT_QUESTION_TYPES, textResult } from "@synapse/shared"
import type {
  TaskInputOption,
  TaskInputQuestionDefinition,
  TaskInputQuestionType,
} from "@synapse/shared/types"
import { throwToolError } from "../tool-errors.js"
import { registerToolPlugin } from "../tool-plugins.js"
import { buildRequestUserInputToolDescription } from "../session-tool-guidance.js"
import {
  buildUserTaskTargetCandidatesFromEntries,
  buildUserTaskTargetCandidatesFromRows,
} from "../session-tool-user-task-targets.js"
import { parseRequestUserInputToolInput } from "../session-tools-input-codec.js"
import { getSession } from "../../session/service.js"
import { listConversationParticipantsUseCase as listConversationParticipants } from "../../chat/participant-roster.js"
import { cancelToolCallTask } from "../../tool-call-tasks/service.js"
import { createUserInputTaskRequest } from "../../tasks/service.js"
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

type ToolUserInputOptionInput = {
  id?: string
  label?: string
  description?: string
  preview?: string
}

type ToolUserInputQuestionInput = {
  id?: string
  header?: string
  type?: string
  prompt?: string
  description?: string
  required?: boolean
  options?: Array<string | ToolUserInputOptionInput>
  allowOther?: boolean
  placeholder?: string
  minSelections?: number
  maxSelections?: number
  secret?: boolean
}

const userInputQuestionTypeOptions = [...TASK_INPUT_QUESTION_TYPES]

function normalizeUserInputQuestionType(
  value: unknown
): TaskInputQuestionType | null {
  if (typeof value !== "string") return null
  switch (value.trim().toLowerCase()) {
    case "single_select":
    case "single":
    case "radio":
      return "single_select"
    case "multi_select":
    case "multiple":
    case "checkbox":
      return "multi_select"
    case "text":
    case "input":
    case "textarea":
      return "text"
    default:
      return null
  }
}

function buildUserInputOptionDefinitions(
  questionId: string,
  rawOptions: ToolUserInputQuestionInput["options"]
): TaskInputOption[] {
  const options: TaskInputOption[] = []
  const usedIds = new Set<string>()

  for (const [index, rawOption] of (rawOptions || []).entries()) {
    if (typeof rawOption === "string") {
      const label = rawOption.trim()
      if (!label) continue
      const id = `${questionId}_option_${index + 1}`
      usedIds.add(id)
      options.push({ id, label })
      continue
    }
    if (!rawOption || typeof rawOption !== "object") continue
    const label =
      typeof rawOption.label === "string" ? rawOption.label.trim() : ""
    if (!label) continue
    let id = typeof rawOption.id === "string" ? rawOption.id.trim() : ""
    if (!id || usedIds.has(id)) {
      id = `${questionId}_option_${index + 1}`
    }
    usedIds.add(id)
    options.push({
      id,
      label,
      description:
        typeof rawOption.description === "string"
          ? rawOption.description.trim() || undefined
          : undefined,
      preview:
        typeof rawOption.preview === "string"
          ? rawOption.preview.trim() || undefined
          : undefined,
    })
  }

  return options
}

function buildUserInputQuestionDefinition(
  rawQuestion: ToolUserInputQuestionInput,
  fallbackIndex: number
): { question: TaskInputQuestionDefinition | null; error?: string } {
  const prompt = String(rawQuestion.prompt || "").trim()
  if (!prompt) {
    return {
      question: null,
      error: `Question ${fallbackIndex + 1} is missing a prompt.`,
    }
  }

  const normalizedType = normalizeUserInputQuestionType(rawQuestion.type)
  const type =
    normalizedType ||
    (Array.isArray(rawQuestion.options) ? "single_select" : "text")
  const id =
    String(rawQuestion.id || `question_${fallbackIndex + 1}`).trim() ||
    `question_${fallbackIndex + 1}`
  const question: TaskInputQuestionDefinition = {
    id,
    header:
      typeof rawQuestion.header === "string"
        ? rawQuestion.header.trim() || `Q${fallbackIndex + 1}`
        : `Q${fallbackIndex + 1}`,
    type,
    prompt,
    description:
      typeof rawQuestion.description === "string"
        ? rawQuestion.description.trim() || undefined
        : undefined,
    required: rawQuestion.required !== false,
  }

  if (type === "text") {
    question.placeholder =
      typeof rawQuestion.placeholder === "string"
        ? rawQuestion.placeholder.trim() || undefined
        : undefined
    question.secret = rawQuestion.secret === true
    return { question }
  }

  const options = buildUserInputOptionDefinitions(id, rawQuestion.options)
  if (options.length === 0) {
    return {
      question: null,
      error: `"${prompt}" requires at least one option.`,
    }
  }

  question.options = options
  question.allowOther = rawQuestion.allowOther === true

  if (type === "multi_select") {
    if (
      typeof rawQuestion.minSelections === "number" &&
      Number.isFinite(rawQuestion.minSelections)
    ) {
      question.minSelections = Math.max(
        0,
        Math.trunc(rawQuestion.minSelections)
      )
    }
    if (
      typeof rawQuestion.maxSelections === "number" &&
      Number.isFinite(rawQuestion.maxSelections)
    ) {
      question.maxSelections = Math.max(
        1,
        Math.trunc(rawQuestion.maxSelections)
      )
    }
  }

  return { question }
}

function buildUserInputQuestionDefinitions(rawQuestions: unknown): {
  questions: TaskInputQuestionDefinition[]
  error?: string
} {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return {
      questions: [],
      error: "questions must contain at least one question.",
    }
  }
  if (rawQuestions.length > 4) {
    return {
      questions: [],
      error: "questions supports at most 4 items.",
    }
  }

  const questions: TaskInputQuestionDefinition[] = []
  const usedIds = new Set<string>()

  for (const [index, rawQuestion] of rawQuestions.entries()) {
    if (!rawQuestion || typeof rawQuestion !== "object") {
      return { questions: [], error: `Question ${index + 1} is invalid.` }
    }
    const { question, error } = buildUserInputQuestionDefinition(
      rawQuestion as ToolUserInputQuestionInput,
      index
    )
    if (!question) {
      return {
        questions: [],
        error: error || `Question ${index + 1} is invalid.`,
      }
    }
    if (usedIds.has(question.id)) {
      return {
        questions: [],
        error: `Question id "${question.id}" is duplicated.`,
      }
    }
    usedIds.add(question.id)
    questions.push(question)
  }

  return { questions }
}

export function registerUserInputToolPlugins(): void {
  registerToolPlugin({
    name: "request_user_input",
    definition: {
      name: "request_user_input",
      description: buildRequestUserInputToolDescription({ kind: "generic" }),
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
            description: "Short title for the overall input request.",
          },
          instructions: {
            type: "string",
            description: "Optional short instructions for the user.",
          },
          questions: {
            type: "array",
            description: "One to four questions shown to the user.",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                header: { type: "string" },
                type: {
                  type: "string",
                  enum: [...userInputQuestionTypeOptions],
                },
                prompt: { type: "string" },
                description: { type: "string" },
                required: { type: "boolean" },
                options: {
                  type: "array",
                  items: {
                    anyOf: [
                      { type: "string" },
                      {
                        type: "object",
                        properties: {
                          id: { type: "string" },
                          label: { type: "string" },
                          description: { type: "string" },
                          preview: { type: "string" },
                        },
                        required: ["label"],
                      },
                    ],
                  },
                },
                allowOther: { type: "boolean" },
                placeholder: { type: "string" },
                minSelections: { type: "number" },
                maxSelections: { type: "number" },
                secret: { type: "boolean" },
              },
              required: ["prompt"],
            } as any,
          },
        },
        required: ["title", "questions"],
      },
    },
    resolve: (ctx) => {
      const conversationParticipants =
        getToolContextConversationParticipants(ctx)
      if (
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
          name: "request_user_input",
          description: isDirectConversation
            ? buildRequestUserInputToolDescription({
                kind: "direct",
                recipientLabel: candidates[0]!.label,
              })
            : buildRequestUserInputToolDescription({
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
                description: "Short title for the overall input request.",
              },
              instructions: {
                type: "string",
                description: "Optional short instructions for the user.",
              },
              questions: {
                type: "array",
                description: "One to four questions shown to the user.",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    header: { type: "string" },
                    type: {
                      type: "string",
                      enum: [...userInputQuestionTypeOptions],
                    },
                    prompt: { type: "string" },
                    description: { type: "string" },
                    required: { type: "boolean" },
                    options: {
                      type: "array",
                      items: {
                        anyOf: [
                          { type: "string" },
                          {
                            type: "object",
                            properties: {
                              id: { type: "string" },
                              label: { type: "string" },
                              description: { type: "string" },
                              preview: { type: "string" },
                            },
                            required: ["label"],
                          },
                        ],
                      },
                    },
                    allowOther: { type: "boolean" },
                    placeholder: { type: "string" },
                    minSelections: { type: "number" },
                    maxSelections: { type: "number" },
                    secret: { type: "boolean" },
                  },
                  required: ["prompt"],
                } as any,
              },
            },
            required: ["title", "questions"],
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

      const rawInput = parseRequestUserInputToolInput(input)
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

      const { questions, error } = buildUserInputQuestionDefinitions(
        rawInput.questions
      )
      if (error) {
        throwToolError(error)
      }

      const task = await createGovernedToolCallTask({
        context,
        executorKind: "user_input",
        supportsCancel: true,
        requestPayload: {
          targetParticipantId: resolution.candidate.participantId,
          title: rawInput.title,
          instructions: rawInput.instructions || undefined,
          questions,
        },
        summary: `Waiting for ${resolution.candidate.name} to complete "${rawInput.title}".`,
      })

      try {
        await createUserInputTaskRequest({
          workspaceId: context.workspaceId,
          conversationId,
          taskId: task.id,
          requesterParticipantId: requesterMember.id,
          targetParticipantId: resolution.candidate.participantId,
          title: rawInput.title,
          instructions: rawInput.instructions || undefined,
          questions,
        })
      } catch (error) {
        await cancelToolCallTask(task.id, {
          summary: `Input request for ${resolution.candidate.name} failed before dispatch.`,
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
          targetMember: resolution.candidate.name,
          message: `Input request sent to ${resolution.candidate.name}. Only that participant can answer it.`,
        })
      )
    },
  })
}
