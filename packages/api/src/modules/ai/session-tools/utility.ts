import { z } from "zod"
import { dateToIsoInstant } from "@synapse/shared/datetime"
import { textResult } from "@synapse/shared"
import { rethrowToolExecutionError, throwToolError } from "../tool-errors.js"
import { registerToolPlugin } from "../tool-plugins.js"
import {
  parseMemorySearchToolInput,
  parseReadSkillToolInput,
  parseSleepToolInput,
} from "../session-tools-input-codec.js"
import { getSession } from "../../session/service.js"
import { runMemorySearch } from "../../memory/service.js"
import { sortAvailableSkillsForDiscovery } from "../../skills/discovery-order.js"
import { readVisibleSkill } from "../../skills/service.js"
import {
  getToolContextConversationId,
  getToolExecutionContext,
  requireCurrentAutomationParticipant,
} from "./context.js"

const currentTimeInputSchema = z.strictObject({
  timeZone: z.string().trim().min(1).max(100).optional(),
})

function formatUtcTimestamp(date: Date) {
  return `${dateToIsoInstant(date).slice(0, 19).replace("T", " ")} UTC`
}

function formatDateTimeInZone(date: Date, timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZoneName: "short",
  })
  const parts = formatter.formatToParts(date)
  const valueFor = (type: string) =>
    parts.find((part) => part.type === type)?.value || ""

  return `${valueFor("year")}-${valueFor("month")}-${valueFor("day")} ${valueFor("hour")}:${valueFor("minute")}:${valueFor("second")} ${valueFor("timeZoneName")}`.trim()
}

function formatWeekdayInZone(date: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
  }).format(date)
}

export function registerUtilityToolPlugins(): void {
  registerToolPlugin({
    name: "read_skill",
    definition: {
      name: "read_skill",
      description:
        "Read the description or an attachment of an available skill package on demand. Use when a listed skill clearly matches the task and you need its detailed instructions or referenced text resources.",
      parameters: {
        type: "object",
        properties: {
          skillInstanceId: {
            type: "string",
            description: "The available skill instance id to read.",
          },
          path: {
            type: "string",
            description:
              "Optional relative attachment path inside the skill package. Omit it to read the skill description.",
          },
        },
        required: ["skillInstanceId"],
      },
    },
    resolve: (ctx) => {
      const availableSkills = sortAvailableSkillsForDiscovery(
        ctx.availableSkills || []
      )
      if (availableSkills.length === 0) {
        return { active: false, definition: null as any }
      }
      const skillInstanceIds: string[] = Array.from(
        new Set(availableSkills.map((skill) => skill.instanceId))
      )
      const previewSkills = availableSkills
        .slice(0, 12)
        .map((skill) => `\`${skill.name}\` (${skill.instanceId})`)
      const moreCount = skillInstanceIds.length - previewSkills.length
      const availabilityHint =
        moreCount > 0
          ? `${previewSkills.join(", ")}, and ${moreCount} more listed in the Available Skills section.`
          : `${previewSkills.join(", ")}.`
      return {
        active: true,
        definition: {
          name: "read_skill",
          description:
            `Read the contents of an available skill package. ` +
            `Use the exact instance id from the Available Skills section. ` +
            `Currently available: ${availabilityHint}`,
          parameters: {
            type: "object",
            properties: {
              skillInstanceId: {
                type: "string",
                description: "The available skill instance id to read.",
                enum: skillInstanceIds,
              },
              path: {
                type: "string",
                description:
                  "Optional relative attachment path inside the skill package, for example references/checklist.md. Omit it to read the skill description.",
              },
            },
            required: ["skillInstanceId"],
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
      if (!session) {
        throwToolError("Session not found")
      }
      await requireCurrentAutomationParticipant({
        conversationId: session.conversationId,
        actorId: context.actorId,
      })

      const { skillInstanceId, path } = parseReadSkillToolInput(input)

      try {
        const result = await readVisibleSkill({
          workspaceId: context.workspaceId,
          actorId: context.actorId,
          sessionId: context.sessionId,
          conversationId: session.conversationId,
          conversationKind: session.conversationKind,
          isImConversation: session.isImConversation,
          skillInstanceId,
          assetPath: path || undefined,
        })

        return textResult(
          [
            `Skill: ${result.skill.name}`,
            `Instance ID: ${result.skill.instanceId}`,
            `Version: ${result.skill.version}`,
            `Path: ${result.asset.path}`,
            "",
            result.asset.textContent || "",
          ].join("\n")
        )
      } catch (err: any) {
        rethrowToolExecutionError(err, "Failed to read skill")
      }
    },
  })

  registerToolPlugin({
    name: "get_current_time",
    definition: {
      name: "get_current_time",
      description:
        "Get the current wall-clock time. Returns ISO time, UTC time, the resolved timezone, a local formatted time string, weekday, and Unix milliseconds. Use when timing matters.",
      parameters: {
        type: "object",
        properties: {
          timeZone: {
            type: "string",
            description:
              "Optional IANA timezone such as Asia/Shanghai or America/Los_Angeles. Defaults to the server timezone.",
          },
        },
        required: [],
      },
    },
    execute: async (input) => {
      const parsed = currentTimeInputSchema.safeParse(input)
      if (!parsed.success) {
        throwToolError("Invalid input for get_current_time.", {
          details: parsed.error.issues.map((issue) => issue.message),
        })
      }

      const now = new Date()
      const resolvedTimeZone =
        parsed.data.timeZone ||
        Intl.DateTimeFormat().resolvedOptions().timeZone ||
        "UTC"

      try {
        const localTime = formatDateTimeInZone(now, resolvedTimeZone)
        const weekday = formatWeekdayInZone(now, resolvedTimeZone)
        return textResult(
          JSON.stringify({
            nowIso: dateToIsoInstant(now),
            utc: formatUtcTimestamp(now),
            unixMs: now.getTime(),
            timeZone: resolvedTimeZone,
            localTime,
            weekday,
          })
        )
      } catch (error: any) {
        throwToolError(
          `Invalid timeZone "${resolvedTimeZone}". Use an IANA timezone such as Asia/Shanghai or America/Los_Angeles.`,
          {
            details: error?.message ? [error.message] : undefined,
          }
        )
      }
    },
  })

  registerToolPlugin({
    name: "memory_search",
    definition: {
      name: "memory_search",
      description:
        "Search durable memories across all memory spaces you can currently read in this workspace. In direct one-to-one chats with a user, this also searches that user's personal workspace memory. Use when recalled memory is insufficient and you need deeper historical context.",
      parameters: {
        type: "object",
        properties: {
          queryText: {
            type: "string",
            description: "What you want to search for in memory.",
          },
          limit: {
            type: "string",
            description: "Optional result limit from 1 to 10.",
          },
        },
        required: ["queryText"],
      },
    },
    execute: async (input) => {
      const context = getToolExecutionContext()
      if (!context) {
        throwToolError("No session context available")
      }

      const session = await getSession(context.sessionId)
      if (!session) {
        throwToolError("Session not found")
      }

      const { queryText, limit } = parseMemorySearchToolInput(input)

      const result = await runMemorySearch(context.workspaceId, {
        queryText,
        actorId: context.actorId,
        conversationId: session.conversationId,
        limit,
        metadata: {
          sessionId: context.sessionId,
          source: "memory_search_tool",
        },
      })

      return textResult(
        JSON.stringify({
          success: true,
          runId: result.run.id,
          results: result.memories.map((memory) => ({
            id: memory.id,
            ownerKind: memory.owner.kind,
            scopeKind: memory.scope?.kind,
            namespaceKey: memory.namespaceKey,
            category: memory.category,
            textDigest: memory.textDigest,
            tags: memory.tags,
            finalScore: Number(memory.finalScore.toFixed(4)),
            matchedTerms: memory.matchedTerms || [],
          })),
        })
      )
    },
  })

  registerToolPlugin({
    name: "sleep",
    definition: {
      name: "sleep",
      description:
        "Enter idle/sleeping state after completing your current work. You will be woken up when someone sends you a message in this conversation.",
      parameters: {
        type: "object",
        properties: {
          summary: {
            type: "string",
            description:
              "Brief summary of what you accomplished before sleeping",
          },
        },
        required: ["summary"],
      },
    },
    resolve: (ctx) => ({
      active: !!getToolContextConversationId(ctx),
      definition: {
        name: "sleep",
        description:
          "Enter idle/sleeping state after completing your current work. You will be woken up when someone sends you a message in this conversation.",
        parameters: {
          type: "object",
          properties: {
            summary: {
              type: "string",
              description:
                "Brief summary of what you accomplished before sleeping",
            },
          },
          required: ["summary"],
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

      const { summary } = parseSleepToolInput(input)

      return textResult(
        JSON.stringify({
          success: true,
          summary,
          message:
            "Sleep requested. The session will return to idle after this turn completes.",
        })
      )
    },
  })
}
