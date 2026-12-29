import {
  AUTOMATION_SCHEDULE_KINDS,
  describeAutomationDelivery,
  describeAutomationPolicy,
  describeAutomationTrigger,
  textResult,
} from "@synapse/shared"
import { rethrowToolExecutionError, throwToolError } from "../tool-errors.js"
import { registerToolPlugin } from "../tool-plugins.js"
import {
  parseCancelAutomationToolInput,
  parseScheduleSelfWakeupToolInput,
  parseSubscribeEventToolInput,
  parseViewEventSourceHistoryToolInput,
} from "../session-tools-input-codec.js"
import { getSession } from "../../session/service.js"
import {
  createAutomationRule,
  deleteAutomationRule,
  listAutomationEventSources,
  listAutomationOccurrences,
  listAutomationRules,
} from "../../automation/service.js"
import {
  getToolExecutionContext,
  requireCurrentAutomationParticipant,
} from "./context.js"

async function listCurrentSessionAutomationRules(params: {
  workspaceId: string
  sessionId: string
  actorId?: string
}) {
  const session = await getSession(params.sessionId)
  if (!session) {
    throwToolError("Session not found")
  }
  const participant = await requireCurrentAutomationParticipant({
    conversationId: session.conversationId,
    actorId: params.actorId,
  })
  const rules = await listAutomationRules(params.workspaceId, {
    conversationId: session.conversationId,
  })
  return rules.filter((rule) => rule.createdByParticipantId === participant.id)
}

export function registerAutomationToolPlugins(): void {
  registerToolPlugin({
    name: "schedule_self_wakeup",
    definition: {
      name: "schedule_self_wakeup",
      description:
        "Create a scheduled automation that wakes this session in the future. The wakeup is delivered as a visible system notice in the current conversation and cannot impersonate a user.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Short automation name." },
          scheduleKind: {
            type: "string",
            description: "Schedule type.",
            enum: [...AUTOMATION_SCHEDULE_KINDS],
          },
          scheduleExpr: {
            type: "string",
            description:
              "Cron expression when scheduleKind is cron, or an ISO timestamp when scheduleKind is at.",
          },
          intervalSeconds: {
            type: "number",
            description: "Interval in seconds when scheduleKind is interval.",
          },
          timezone: {
            type: "string",
            description:
              "IANA timezone for cron schedules, for example Asia/Shanghai.",
          },
          message: {
            type: "string",
            description: "System notice shown when the schedule fires.",
          },
          wakeReason: {
            type: "string",
            description:
              "Optional private wake reason injected into the session context when the schedule fires.",
          },
          activeUntil: {
            type: "string",
            description:
              "Optional ISO timestamp after which the schedule should stop triggering.",
          },
          maxTriggerCount: {
            type: "number",
            description:
              "Optional maximum number of times this schedule may trigger before it completes.",
          },
        },
        required: ["name", "scheduleKind", "message"],
      },
    },
    resolve: (ctx) => ({
      active: Boolean(ctx.sessionId),
      definition: {
        name: "schedule_self_wakeup",
        description:
          "Create a scheduled automation that wakes this session in the future as a visible system notice in the current conversation.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Short automation name." },
            scheduleKind: {
              type: "string",
              description: "Schedule type.",
              enum: [...AUTOMATION_SCHEDULE_KINDS],
            },
            scheduleExpr: {
              type: "string",
              description:
                "Cron expression when scheduleKind is cron, or an ISO timestamp when scheduleKind is at.",
            },
            intervalSeconds: {
              type: "number",
              description: "Interval in seconds when scheduleKind is interval.",
            },
            timezone: {
              type: "string",
              description:
                "IANA timezone for cron schedules, for example Asia/Shanghai.",
            },
            message: {
              type: "string",
              description: "System notice shown when the schedule fires.",
            },
            wakeReason: {
              type: "string",
              description:
                "Optional private wake reason injected into the session context when the schedule fires.",
            },
            activeUntil: {
              type: "string",
              description:
                "Optional ISO timestamp after which the schedule should stop triggering.",
            },
            maxTriggerCount: {
              type: "number",
              description:
                "Optional maximum number of times this schedule may trigger before it completes.",
            },
          },
          required: ["name", "scheduleKind", "message"],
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
      const actorParticipant = await requireCurrentAutomationParticipant({
        conversationId: session.conversationId,
        actorId: context.actorId,
      })

      const {
        name,
        scheduleKind,
        scheduleExpr,
        intervalSeconds,
        timezone,
        message,
        wakeReason,
        activeUntil,
        maxTriggerCount,
        startsAt,
      } = parseScheduleSelfWakeupToolInput(input)

      try {
        const rule = await createAutomationRule(
          context.workspaceId,
          {
            kind: "session",
            workspaceMemberId: context.workspaceMemberId,
            actorId: context.actorId,
            sessionId: context.sessionId,
          },
          {
            name,
            description: `Self-scheduled wakeup for session ${context.sessionId}`,
            conversationId: session.conversationId,
            trigger: {
              triggerKind: "schedule",
              scheduleKind,
              scheduleExpr:
                scheduleKind === "at"
                  ? scheduleExpr
                  : scheduleExpr || undefined,
              scheduleTimezone: timezone || undefined,
              intervalSeconds,
              startsAt,
            },
            policy: {
              activeUntil,
              maxTriggerCount,
            },
            delivery: {
              message,
              wakeReason,
              targetPolicy: "specified_members",
              targetParticipantIds: [actorParticipant.id],
            },
          }
        )

        return textResult(
          JSON.stringify({
            success: true,
            automationId: rule.id,
            nextFireAt: rule.trigger.nextFireAt,
            message: `Scheduled self wakeup created: ${rule.name}.`,
          })
        )
      } catch (err: any) {
        rethrowToolExecutionError(err, "Failed to create schedule")
      }
    },
  })

  registerToolPlugin({
    name: "list_event_sources",
    definition: {
      name: "list_event_sources",
      description:
        "List active automation event sources that this session can subscribe to.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
    resolve: async (ctx) => {
      if (!ctx.sessionId) {
        return { active: false, definition: null as any }
      }
      const sources = await listAutomationEventSources(
        ctx.workspaceId,
        {
          status: "active",
        },
        {
          conversationId: ctx.conversationId!,
          actorId: ctx.actorId,
        }
      )
      if (sources.length === 0) {
        return { active: false, definition: null as any }
      }
      return {
        active: true,
        definition: {
          name: "list_event_sources",
          description: `List active automation event sources. ${sources.length} source(s) available in this workspace.`,
          parameters: {
            type: "object",
            properties: {},
            required: [],
          },
        },
      }
    },
    execute: async () => {
      const context = getToolExecutionContext()
      if (!context?.sessionId) {
        throwToolError("No session context available")
      }
      const session = await getSession(context.sessionId)
      if (!session) {
        throwToolError("Session not found")
      }

      const sources = await listAutomationEventSources(
        context.workspaceId,
        {
          status: "active",
        },
        {
          conversationId: session.conversationId,
          actorId: context.actorId,
        }
      )
      return textResult(
        JSON.stringify({
          success: true,
          eventSources: sources.map((source) => ({
            id: source.id,
            sourceKey: source.sourceKey,
            name: source.name,
            description: source.description,
            recommendedUsage: source.recommendedUsage,
            providerKind: source.providerKind,
            providerRef: source.providerRef,
          })),
        })
      )
    },
  })

  registerToolPlugin({
    name: "subscribe_event",
    definition: {
      name: "subscribe_event",
      description:
        "Subscribe this session to a registered event source. When the event matches, the current session will be woken with a visible system notice in the conversation.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Short subscription name." },
          eventSourceId: {
            type: "string",
            description: "Registered event source ID.",
          },
          matcher: {
            type: "string",
            description:
              "Optional JSON object string used as a subset matcher against the incoming payload.",
          },
          message: {
            type: "string",
            description:
              "System notice shown when the event wakes this session.",
          },
          wakeReason: {
            type: "string",
            description:
              "Optional private wake reason injected into the session context when the event matches.",
          },
          once: {
            type: "boolean",
            description:
              "If true, automatically stop the subscription after the first matching event.",
          },
          activeUntil: {
            type: "string",
            description:
              "Optional ISO timestamp after which the subscription should expire.",
          },
          maxTriggerCount: {
            type: "number",
            description:
              "Optional maximum number of matched events before the subscription completes.",
          },
        },
        required: ["name", "eventSourceId", "message"],
      },
    },
    resolve: async (ctx) => {
      if (!ctx.sessionId) {
        return { active: false, definition: null as any }
      }
      const sources = await listAutomationEventSources(
        ctx.workspaceId,
        {
          status: "active",
        },
        {
          conversationId: ctx.conversationId!,
          actorId: ctx.actorId,
        }
      )
      if (sources.length === 0) {
        return { active: false, definition: null as any }
      }

      const directory = sources
        .map(
          (source) =>
            `\`${source.id}\`: ${source.name} (${source.providerKind}/${source.sourceKey}) - ${source.description}` +
            `${source.recommendedUsage ? ` Suggested usage: ${source.recommendedUsage}` : ""}`
        )
        .join("; ")

      return {
        active: true,
        definition: {
          name: "subscribe_event",
          description: `Subscribe this session to an event source and wake it with a visible system notice when the event matches. Available sources: ${directory}`,
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "Short subscription name." },
              eventSourceId: {
                type: "string",
                description: "Registered event source ID.",
                enum: sources.map((source) => source.id),
              },
              matcher: {
                type: "string",
                description:
                  "Optional JSON object string used as a subset matcher against the incoming payload.",
              },
              message: {
                type: "string",
                description:
                  "System notice shown when the event wakes this session.",
              },
              wakeReason: {
                type: "string",
                description:
                  "Optional private wake reason injected into the session context when the event matches.",
              },
              once: {
                type: "boolean",
                description:
                  "If true, automatically stop the subscription after the first matching event.",
              },
              activeUntil: {
                type: "string",
                description:
                  "Optional ISO timestamp after which the subscription should expire.",
              },
              maxTriggerCount: {
                type: "number",
                description:
                  "Optional maximum number of matched events before the subscription completes.",
              },
            },
            required: ["name", "eventSourceId", "message"],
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
      const actorParticipant = await requireCurrentAutomationParticipant({
        conversationId: session.conversationId,
        actorId: context.actorId,
      })

      const {
        name,
        eventSourceId,
        matcher,
        message,
        wakeReason,
        once,
        activeUntil,
        maxTriggerCount,
      } = parseSubscribeEventToolInput(input)

      try {
        const rule = await createAutomationRule(
          context.workspaceId,
          {
            kind: "session",
            workspaceMemberId: context.workspaceMemberId,
            actorId: context.actorId,
            sessionId: context.sessionId,
          },
          {
            name,
            description: `Self event subscription for session ${context.sessionId}`,
            conversationId: session.conversationId,
            trigger: {
              triggerKind: "event",
              eventSourceId,
              matcher,
            },
            policy: {
              activeUntil,
              maxTriggerCount: once ? 1 : maxTriggerCount,
            },
            delivery: {
              message,
              wakeReason,
              targetPolicy: "specified_members",
              targetParticipantIds: [actorParticipant.id],
            },
          }
        )

        return textResult(
          JSON.stringify({
            success: true,
            automationId: rule.id,
            eventSourceId: rule.trigger.eventSourceId,
            message: `Event subscription created: ${rule.name}.`,
          })
        )
      } catch (err: any) {
        rethrowToolExecutionError(err, "Failed to create event subscription")
      }
    },
  })

  registerToolPlugin({
    name: "view_event_source_history",
    definition: {
      name: "view_event_source_history",
      description:
        "View recent historical occurrences for a registered event source.",
      parameters: {
        type: "object",
        properties: {
          eventSourceId: {
            type: "string",
            description: "Registered event source ID.",
          },
        },
        required: ["eventSourceId"],
      },
    },
    resolve: async (ctx) => {
      if (!ctx.sessionId) {
        return { active: false, definition: null as any }
      }
      const sources = await listAutomationEventSources(
        ctx.workspaceId,
        undefined,
        {
          conversationId: ctx.conversationId!,
          actorId: ctx.actorId,
        }
      )
      if (sources.length === 0) {
        return { active: false, definition: null as any }
      }
      return {
        active: true,
        definition: {
          name: "view_event_source_history",
          description:
            "View recent historical occurrences for a registered event source.",
          parameters: {
            type: "object",
            properties: {
              eventSourceId: {
                type: "string",
                description: "Registered event source ID.",
                enum: sources.map((source) => source.id),
              },
            },
            required: ["eventSourceId"],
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

      const { eventSourceId } = parseViewEventSourceHistoryToolInput(input)
      const accessibleSources = await listAutomationEventSources(
        context.workspaceId,
        undefined,
        {
          conversationId: session.conversationId,
          actorId: context.actorId,
        }
      )
      if (!accessibleSources.some((source) => source.id === eventSourceId)) {
        throwToolError("Event source is not accessible for this session")
      }

      const occurrences = await listAutomationOccurrences(context.workspaceId, {
        eventSourceId,
        limit: 20,
      })
      return textResult(
        JSON.stringify({
          success: true,
          eventSourceId,
          occurrences: occurrences.map((occurrence) => ({
            id: occurrence.id,
            occurredAt: occurrence.occurredAt,
            sourceKind: occurrence.sourceKind,
            eventSourceName: occurrence.eventSourceName,
            title: occurrence.displayTitle,
            summary: occurrence.displaySummary,
            description: occurrence.displayDescription,
            payload: occurrence.payload,
            sourceSnapshot: occurrence.sourceSnapshot,
          })),
        })
      )
    },
  })

  registerToolPlugin({
    name: "list_automations",
    definition: {
      name: "list_automations",
      description: "List the automations owned by the current session.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
    resolve: (ctx) => ({
      active: Boolean(ctx.sessionId),
      definition: {
        name: "list_automations",
        description: "List the automations owned by the current session.",
        parameters: {
          type: "object",
          properties: {},
          required: [],
        },
      },
    }),
    execute: async () => {
      const context = getToolExecutionContext()
      if (!context?.sessionId) {
        throwToolError("No session context available")
      }

      const rules = await listCurrentSessionAutomationRules({
        workspaceId: context.workspaceId,
        sessionId: context.sessionId,
        actorId: context.actorId,
      })
      return textResult(
        JSON.stringify({
          success: true,
          automations: rules.map((rule) => {
            const triggerDisplay = describeAutomationTrigger(rule.trigger)
            const policyDisplay = describeAutomationPolicy(rule.policy)
            const deliveryDisplay = describeAutomationDelivery(rule.delivery)
            return {
              id: rule.id,
              name: rule.name,
              category: rule.category,
              status: rule.status,
              triggerKind: rule.trigger.triggerKind,
              triggerTitle: triggerDisplay.title,
              triggerSummary: triggerDisplay.summary,
              triggerDescription: triggerDisplay.description,
              triggerDetails: triggerDisplay.details,
              policySummary: policyDisplay.summary,
              policyDescription: policyDisplay.description,
              policyDetails: policyDisplay.details,
              deliveryTitle: deliveryDisplay.title,
              deliverySummary: deliveryDisplay.summary,
              deliveryDescription: deliveryDisplay.description,
              deliveryDetails: deliveryDisplay.details,
              eventSourceId: rule.trigger.eventSourceId,
              eventSourceName: rule.trigger.eventSourceName,
              sourceKind: rule.trigger.sourceKind,
              matchKey: rule.trigger.matchKey,
              nextFireAt: rule.trigger.nextFireAt,
              conversationId: rule.conversationId,
              targetParticipantIds: rule.delivery.targetParticipantIds,
            }
          }),
        })
      )
    },
  })

  registerToolPlugin({
    name: "cancel_automation",
    definition: {
      name: "cancel_automation",
      description:
        "Delete one of the automations owned by the current session.",
      parameters: {
        type: "object",
        properties: {
          automationId: {
            type: "string",
            description: "Automation ID to delete.",
          },
        },
        required: ["automationId"],
      },
    },
    resolve: async (ctx) => {
      if (!ctx.sessionId) {
        return { active: false, definition: null as any }
      }
      const rules = await listCurrentSessionAutomationRules({
        workspaceId: ctx.workspaceId,
        sessionId: ctx.sessionId,
        actorId: ctx.actorId,
      })
      if (rules.length === 0) {
        return { active: false, definition: null as any }
      }
      return {
        active: true,
        definition: {
          name: "cancel_automation",
          description:
            "Delete one of the automations owned by the current session.",
          parameters: {
            type: "object",
            properties: {
              automationId: {
                type: "string",
                enum: rules.map((rule) => rule.id),
                description: "Automation ID to delete.",
              },
            },
            required: ["automationId"],
          },
        },
      }
    },
    execute: async (input) => {
      const context = getToolExecutionContext()
      if (!context?.sessionId) {
        throwToolError("No session context available")
      }
      const { automationId } = parseCancelAutomationToolInput(input)

      const rules = await listCurrentSessionAutomationRules({
        workspaceId: context.workspaceId,
        sessionId: context.sessionId,
        actorId: context.actorId,
      })
      const rule = rules.find((entry) => entry.id === automationId)
      if (!rule) {
        throwToolError("Automation not found in this session scope")
      }

      await deleteAutomationRule(context.workspaceId, automationId, {
        workspaceMemberId: context.workspaceMemberId,
        actorId: context.actorId,
      })
      return textResult(
        JSON.stringify({
          success: true,
          automationId,
          message: `Automation deleted: ${rule.name}.`,
        })
      )
    },
  })
}
