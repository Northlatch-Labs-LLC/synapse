// Automation event-source access grants and conversation-type mask evaluation.

import type { AutomationEventSourceAccessStateSchemaType } from "@synapse/shared"
import {
  AUTOMATION_RULE_CATEGORY,
  DEFAULT_CONVERSATION_TYPE_MASK,
  WORKSPACE_RESOURCE_GRANT_PERMISSION,
  maskAllowsConversationType,
  resolveNarrowedConversationTypeMask,
} from "@synapse/shared"
import {
  listActiveEventSubscriptionRuleRowsByEventSource,
  loadAutomationEventSourceAccessGrantRows,
  normalizeAutomationRuleRow,
  revokeAutomationEventSourceAccessGrantById,
} from "../repo.js"
import { getConversationParticipantUseCase as getConversationParticipant } from "../../chat/participant-roster.js"
import { readAutomationEventSourceAccessGrantTarget } from "../../access/grant-target.js"
import { listWorkspaceResourceGrantPresentationRows } from "../../workspace-resources/repo.js"
import { presentGrant } from "../../workspace-resources/presenter.js"
import {
  AutomationDomainError,
  getAutomationEventSource,
  loadConversationWithImFlag,
  pauseAutomationRule,
  type AutomationEventSourceAccessContext,
  type AutomationEventSourceAccessRow,
  type AutomationOperatorInput,
} from "./shared.js"

function resolveAutomationEventSourceConversationMask(
  conversationTypeMaskOverride?: number | null
) {
  return resolveNarrowedConversationTypeMask(
    DEFAULT_CONVERSATION_TYPE_MASK,
    conversationTypeMaskOverride
  )
}

function bindingAllowsConversationType(params: {
  conversation: Record<string, unknown>
  conversationTypeMaskOverride?: number | null
}) {
  return maskAllowsConversationType(
    resolveAutomationEventSourceConversationMask(
      params.conversationTypeMaskOverride
    ),
    typeof params.conversation.kind === "string"
      ? params.conversation.kind
      : null,
    Boolean(params.conversation.is_im)
  )
}

export async function loadAutomationEventSourceAccessRows(
  workspaceId: string,
  eventSourceIds: string[],
  includeRevoked = false
) {
  const uniqueIds = Array.from(new Set(eventSourceIds.filter(Boolean)))
  if (uniqueIds.length === 0) {
    return new Map<string, AutomationEventSourceAccessRow[]>()
  }

  // P3: delegate the SELECT to the repo helper, which reads use-permission rows
  // from `workspace_resource_grants` joined to `access_subjects`. It returns
  // normalized AutomationEventSourceGrantJoinedRow rows; this function only has
  // to bucket them by event source.
  const rows = await loadAutomationEventSourceAccessGrantRows({
    resourceType: "automation_event_source",
    resourceIds: uniqueIds,
    workspaceId,
    includeRevoked,
  })

  const rowsBySource = new Map<string, AutomationEventSourceAccessRow[]>()
  for (const row of rows) {
    const existing = rowsBySource.get(row.resourceId) || []
    existing.push(row)
    rowsBySource.set(row.resourceId, existing)
  }
  return rowsBySource
}

async function listAutomationEventSourceAccessRows(
  workspaceId: string,
  eventSourceId: string,
  includeRevoked = false
) {
  const rowsBySource = await loadAutomationEventSourceAccessRows(
    workspaceId,
    [eventSourceId],
    includeRevoked
  )
  return rowsBySource.get(eventSourceId) || []
}

// Exported for characterization tests (plan §5: the matcher is the load-bearing
// item that must逐位 preserve semantics — actor LIVE, workspace LIVE,
// workspace_member / remote_agent INERT). Pure predicate over a decoded grant
// row + runtime context.
export function automationEventSourceGrantApplies(params: {
  row: AutomationEventSourceAccessRow
  context: AutomationEventSourceAccessContext
  conversation: Record<string, unknown>
}) {
  if (
    !bindingAllowsConversationType({
      conversation: params.conversation,
      conversationTypeMaskOverride: params.row.conversationTypeMaskOverride,
    })
  ) {
    return false
  }

  const target = readAutomationEventSourceAccessGrantTarget(params.row)
  const subject = target.subject
  const scope = target.scope
  switch (subject.kind) {
    case "workspace":
      return (
        ((subject as { workspaceId: string }).workspaceId || null) ===
          ((params.conversation.workspaceId as string | null | undefined) ||
            null) ||
        ((subject as { workspaceId: string }).workspaceId || null) ===
          (params.row.workspaceId || null)
      )
    case "conversation":
      return (
        (subject as { conversationId: string }).conversationId ===
        params.context.conversationId
      )
    case "actor":
      if (scope?.kind === "conversation") {
        return (
          Boolean(params.context.actorId) &&
          (subject as { actorId: string }).actorId ===
            (params.context.actorId || null) &&
          (scope as { conversationId: string }).conversationId ===
            params.context.conversationId
        )
      }
      return (
        Boolean(params.context.actorId) &&
        (subject as { actorId: string }).actorId ===
          (params.context.actorId || null)
      )
    default:
      return false
  }
}

async function canAccessAutomationEventSource(params: {
  workspaceId: string
  eventSourceId: string
  conversation: Record<string, unknown>
  actorId?: string | null
}) {
  const rows = await listAutomationEventSourceAccessRows(
    params.workspaceId,
    params.eventSourceId
  )
  return rows.some((row) =>
    automationEventSourceGrantApplies({
      row,
      context: {
        conversationId: params.conversation.id as string,
        actorId: params.actorId || null,
      },
      conversation: params.conversation,
    })
  )
}

export async function assertAutomationEventSourceAccessible(params: {
  workspaceId: string
  eventSourceId: string
  conversation: Record<string, unknown>
  actorId?: string | null
}) {
  const allowed = await canAccessAutomationEventSource(params)
  if (!allowed) {
    throw new AutomationDomainError(
      403,
      `Event source ${params.eventSourceId} is not authorized for this conversation and creator context`
    )
  }
}

export async function listAutomationEventSourceAccessState(
  workspaceId: string,
  eventSourceId: string
): Promise<AutomationEventSourceAccessStateSchemaType> {
  const source = await getAutomationEventSource(workspaceId, eventSourceId)
  if (!source) {
    throw new AutomationDomainError(404, "Automation event source not found")
  }

  // §4.1: automation event-source access is a `use`-permission grant set on the
  // source's workspace_resources root (workspaceResourceId == eventSourceId). Reuse the
  // unified workspace-resources grant presentation path so there is no parallel
  // resource-authz grant shape.
  //
  // The unified presenter returns every grant on the root (use AND manage). The
  // runtime matcher (`automationEventSourceGrantApplies`) is use-only, so a
  // `manage` grant must NOT inflate the reported `isAuthorized` /
  // `effectivePermissions` / `matchingGrantIds`. Filter to `use` grants so this
  // state mirrors what actually gates subscriptions.
  const rows = await listWorkspaceResourceGrantPresentationRows(eventSourceId)
  const grants = rows
    .map(presentGrant)
    .filter((grant) =>
      grant.permissions.includes(WORKSPACE_RESOURCE_GRANT_PERMISSION.USE)
    )
  const effectiveConversationTypeMask =
    resolveAutomationEventSourceConversationMask(null)

  return {
    grants,
    summary: {
      requiredPermissions: ["use"],
      suggestedAccessTargetType: "workspace" as const,
      reason:
        "Automation event source access controls which conversations and actors may create subscriptions.",
      conversationTypeMaskOverride: null,
      effectiveConversationTypeMask,
      effectivePermissions: grants.length > 0 ? ["use"] : [],
      isVisible: grants.length > 0,
      isAuthorized: grants.length > 0,
      matchingGrantIds: grants.map((grant) => grant.id),
      eventSourceId: source.id,
    },
  }
}

async function pauseAutomationRulesMissingEventSourceAccess(
  eventSourceId: string,
  reason: string
) {
  const rows = await listActiveEventSubscriptionRuleRowsByEventSource({
    eventSourceId,
    category: AUTOMATION_RULE_CATEGORY.EVENT_SUBSCRIPTION,
  })

  for (const row of rows.map(normalizeAutomationRuleRow)) {
    const conversation = await loadConversationWithImFlag(row.conversation_id)
    const creatorParticipant = await getConversationParticipant({
      conversationId: row.conversation_id,
      participantId: row.created_by_participant_id,
    })
    const creatorActorId =
      creatorParticipant?.actorId && creatorParticipant.state === "active"
        ? (creatorParticipant.actorId as string)
        : null
    const stillAllowed =
      Boolean(conversation) &&
      (await canAccessAutomationEventSource({
        workspaceId: row.workspace_id,
        eventSourceId,
        conversation: conversation!,
        actorId: creatorActorId,
      }))
    if (!stillAllowed) {
      await pauseAutomationRule({
        ruleId: row.id,
        reason,
      })
    }
  }
}

export async function revokeAutomationEventSourceAccess(input: {
  workspaceId: string
  eventSourceId: string
  grantId: string
  operator: AutomationOperatorInput
}) {
  const accessRows = await listAutomationEventSourceAccessRows(
    input.workspaceId,
    input.eventSourceId,
    true
  )
  const existing = accessRows.find((row) => row.id === input.grantId)
  if (!existing) {
    throw new AutomationDomainError(
      404,
      "Automation event source access grant not found"
    )
  }

  await revokeAutomationEventSourceAccessGrantById({
    grantId: input.grantId,
  })
  await pauseAutomationRulesMissingEventSourceAccess(
    input.eventSourceId,
    `Event source access grant ${input.grantId} was revoked`
  )
}
