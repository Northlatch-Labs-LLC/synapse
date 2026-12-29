// Automation rule CRUD and trigger/delivery validation.

import { v4 as uuidv4 } from "uuid"
import type {
  AutomationCategory,
  AutomationRule,
  AutomationStatus,
  Timestamp,
} from "@synapse/shared"
import { AUTOMATION_RULE_CATEGORY } from "@synapse/shared"
import {
  mergeAutomationRuleUpdatePayload,
  validateAutomationRuleCreatePayload,
} from "@synapse/shared/automation"
import { parseInstantString } from "../../../infrastructure/datetime.js"
import {
  insertAutomationDeliveryRow,
  insertAutomationPolicyRow,
  insertAutomationRuleRow,
  insertAutomationTriggerRow,
  listAutomationRuleIds,
  persistAutomationDeliveryTargets,
  softDeleteAutomationRule,
  updateAutomationDeliveryRow,
  updateAutomationPolicyRow,
  updateAutomationRuleRow,
  updateAutomationTriggerRow,
  withAutomationTransaction,
} from "../repo.js"
import {
  getConversationParticipantUseCase as getConversationParticipant,
  listConversationParticipantsUseCase as listConversationParticipants,
} from "../../chat/participant-roster.js"
import { buildNormalizedMessageContent } from "../../chat/message-content.js"
import type {
  AutomationDeliveryRow,
  AutomationTriggerRow,
} from "../repo.types.js"
import {
  AutomationDomainError,
  badScheduleInput,
  buildEventSourceLocator,
  computeNextFireAt,
  createAutomationValidationError,
  ensureEventSourceIsSubscribable,
  eventSourceMatchKey,
  getAutomationEventSource,
  loadAutomationRulesByIds,
  loadConversationWithImFlag,
  mergeUniqueIds,
  normalizePolicyInput,
  type AutomationCreatorInput,
  type AutomationDeliveryInput,
  type AutomationOperatorInput,
  type AutomationPolicyInput,
  type AutomationTriggerInput,
  type CreateAutomationRuleInput,
  type UpdateAutomationRuleInput,
} from "./shared.js"
import { assertAutomationEventSourceAccessible } from "./event-source-access.js"
import { syncAutomationRuleLiveness } from "./ingestion.js"

async function normalizeTriggerInput(params: {
  workspaceId: string
  input: AutomationTriggerInput
  policy?: AutomationPolicyInput
  conversation: Record<string, unknown>
  creatorActorId?: string | null
}): Promise<Omit<AutomationTriggerRow, "rule_id">> {
  if (params.input.triggerKind === "schedule") {
    const input = params.input
    const inferredScheduleKind = (() => {
      if (input.startsAt) return "at"
      if (input.intervalSeconds) return "interval"
      return "cron"
    })()
    const scheduleKind = input.scheduleKind || inferredScheduleKind
    // Bad cron / IANA timezone / interval input must fail as a clean 400 at the
    // create/update boundary, not as an uncaught 500 (and must never reach the
    // scheduler as a poison row).
    let nextFireAt: Timestamp | null
    try {
      nextFireAt = computeNextFireAt({
        scheduleKind,
        scheduleExpr: input.scheduleExpr,
        scheduleTimezone: input.scheduleTimezone,
        intervalSeconds: input.intervalSeconds,
        startsAt: input.startsAt || null,
        activeFrom: params.policy?.activeFrom || null,
        activeUntil: params.policy?.activeUntil || null,
      })
    } catch (err) {
      throw badScheduleInput(
        err instanceof Error ? err.message : "Invalid schedule configuration"
      )
    }
    return {
      trigger_kind: "schedule",
      source_kind: "clock",
      event_source_id: null,
      source_locator: input.sourceLocator || null,
      match_key: null,
      matcher: input.matcher || {},
      schedule_kind: scheduleKind,
      schedule_expr: input.scheduleExpr || null,
      schedule_timezone: input.scheduleTimezone || "UTC",
      interval_seconds:
        scheduleKind === "interval" ? input.intervalSeconds || null : null,
      starts_at: input.startsAt ? parseInstantString(input.startsAt) : null,
      next_fire_at: nextFireAt ? parseInstantString(nextFireAt) : null,
      last_fired_at: null,
      metadata: {},
    }
  }

  const input = params.input
  if (!input.eventSourceId?.trim()) {
    throw new AutomationDomainError(400, "event trigger requires eventSourceId")
  }
  const eventSource = await getAutomationEventSource(
    params.workspaceId,
    input.eventSourceId.trim()
  )
  if (!eventSource) {
    throw new AutomationDomainError(
      404,
      `Event source ${input.eventSourceId} not found`
    )
  }
  ensureEventSourceIsSubscribable(eventSource)
  await assertAutomationEventSourceAccessible({
    workspaceId: params.workspaceId,
    eventSourceId: eventSource.id,
    conversation: params.conversation,
    actorId: params.creatorActorId || null,
  })

  return {
    trigger_kind: "event",
    source_kind: eventSource.providerKind,
    event_source_id: eventSource.id,
    source_locator: buildEventSourceLocator(eventSource),
    match_key: eventSourceMatchKey(eventSource),
    matcher: input.matcher || {},
    schedule_kind: null,
    schedule_expr: null,
    schedule_timezone: null,
    interval_seconds: null,
    starts_at: null,
    next_fire_at: null,
    last_fired_at: null,
    metadata: {},
  }
}

async function normalizeDeliveryInput(input: AutomationDeliveryInput): Promise<
  Omit<AutomationDeliveryRow, "rule_id"> & {
    targetParticipantIds: string[]
  }
> {
  const normalizedMessage = await buildNormalizedMessageContent({
    content: input.message || "",
    contentBlocks: input.messageBlocks || [],
  })
  const targetParticipantIds = mergeUniqueIds(input.targetParticipantIds)

  const targetPolicy =
    input.targetPolicy ||
    (targetParticipantIds.length > 0 ? "specified_members" : "all_members")
  if (
    targetPolicy === "specified_members" &&
    targetParticipantIds.length === 0
  ) {
    throw new AutomationDomainError(
      400,
      "specified_members requires at least one target participant"
    )
  }

  return {
    message_text: normalizedMessage.normalizedContent,
    wake_reason_text:
      input.wakeReason?.trim() || normalizedMessage.normalizedContent || null,
    message_blocks: normalizedMessage.contentBlocks,
    target_policy: targetPolicy,
    metadata: normalizedMessage.normalizedMetadata,
    targetParticipantIds,
  }
}

async function resolveCreatorParticipant(rule: AutomationRule) {
  return getConversationParticipant({
    conversationId: rule.conversationId,
    participantId: rule.createdByParticipantId,
  })
}

async function resolveConversationCreatorParticipant(
  creator: AutomationCreatorInput | AutomationOperatorInput,
  conversationId: string
) {
  if (creator.actorId) {
    const actorParticipant = await getConversationParticipant({
      conversationId,
      actorId: creator.actorId,
    })
    if (actorParticipant?.id && actorParticipant.state === "active") {
      return actorParticipant
    }
  }

  if (creator.workspaceMemberId) {
    const memberParticipant = await getConversationParticipant({
      conversationId,
      workspaceMemberId: creator.workspaceMemberId,
    })
    if (memberParticipant?.id && memberParticipant.state === "active") {
      return memberParticipant
    }
  }

  throw new AutomationDomainError(
    400,
    "Creator must be an active participant in the target conversation"
  )
}

async function validateAutomationDeliveryTargets(params: {
  conversationId: string
  creatorParticipant: any
  delivery: Awaited<ReturnType<typeof normalizeDeliveryInput>>
}) {
  const activeParticipants = (
    await listConversationParticipants(params.conversationId)
  ).filter((participant: any) => participant.state === "active")
  const participantsById = new Map(
    activeParticipants.map((participant: any) => [
      participant.id as string,
      participant,
    ])
  )

  for (const targetParticipantId of params.delivery.targetParticipantIds) {
    if (!participantsById.has(targetParticipantId)) {
      throw new AutomationDomainError(
        400,
        `Target participant ${targetParticipantId} is not in conversation ${params.conversationId}`
      )
    }
  }

  if (params.creatorParticipant.participant_type === "actor") {
    if (params.delivery.target_policy !== "specified_members") {
      throw new AutomationDomainError(
        400,
        "Actor-created automations must target the creator actor only"
      )
    }
    if (
      params.delivery.targetParticipantIds.length !== 1 ||
      params.delivery.targetParticipantIds[0] !== params.creatorParticipant.id
    ) {
      throw new AutomationDomainError(
        400,
        "Actor-created automations must target the creator actor only"
      )
    }
  }
}

export async function createAutomationRule(
  workspaceId: string,
  creator: AutomationCreatorInput,
  input: CreateAutomationRuleInput
) {
  const issues = validateAutomationRuleCreatePayload(input as any)
  if (issues.length > 0) {
    throw createAutomationValidationError(issues)
  }

  const conversation = await loadConversationWithImFlag(input.conversationId, {
    required: true,
  })
  if (!conversation) {
    throw new AutomationDomainError(
      404,
      `Conversation ${input.conversationId} not found`
    )
  }
  const creatorParticipant = await resolveConversationCreatorParticipant(
    creator,
    input.conversationId
  )
  const ruleId = uuidv4()
  const category: AutomationCategory =
    input.trigger.triggerKind === "schedule"
      ? AUTOMATION_RULE_CATEGORY.SCHEDULE
      : AUTOMATION_RULE_CATEGORY.EVENT_SUBSCRIPTION
  const normalizedPolicy = normalizePolicyInput(input.policy)
  const normalizedDelivery = await normalizeDeliveryInput(input.delivery)
  await validateAutomationDeliveryTargets({
    conversationId: input.conversationId,
    creatorParticipant,
    delivery: normalizedDelivery,
  })
  const normalizedTrigger = await normalizeTriggerInput({
    workspaceId,
    input: input.trigger,
    policy: input.policy,
    conversation,
    creatorActorId: creatorParticipant.actorId as string | null | undefined,
  })

  await withAutomationTransaction(async (trx) => {
    await insertAutomationRuleRow(trx, {
      id: ruleId,
      workspaceId: workspaceId,
      conversationId: input.conversationId,
      category,
      status: input.status || "active",
      name: input.name.trim(),
      description: (input.description || "").trim(),
      createdByParticipantId: creatorParticipant.id,
      createdBySessionId: creator.sessionId || null,
      metadata: JSON.stringify(input.metadata || {}),
    })

    await insertAutomationPolicyRow(trx, {
      ruleId: ruleId,
      activeFrom: normalizedPolicy.active_from,
      activeUntil: normalizedPolicy.active_until,
      maxTriggerCount: normalizedPolicy.max_trigger_count,
      triggerCount: normalizedPolicy.trigger_count,
      completionStatus: normalizedPolicy.completion_status,
      completedAt: normalizedPolicy.completed_at,
      metadata: JSON.stringify(normalizedPolicy.metadata),
    })

    await insertAutomationTriggerRow(trx, ruleId, normalizedTrigger)

    await insertAutomationDeliveryRow(trx, {
      ruleId: ruleId,
      messageText: normalizedDelivery.message_text,
      wakeReasonText: normalizedDelivery.wake_reason_text,
      messageBlocks: JSON.stringify(normalizedDelivery.message_blocks),
      targetPolicy: normalizedDelivery.target_policy,
      metadata: JSON.stringify(normalizedDelivery.metadata),
    })

    await persistAutomationDeliveryTargets(
      trx,
      ruleId,
      normalizedDelivery.targetParticipantIds
    )
  })

  const [rule] = await loadAutomationRulesByIds(workspaceId, [ruleId])
  if (!rule) {
    throw new Error(`Automation rule ${ruleId} was not persisted`)
  }
  return rule
}

export async function listAutomationRules(
  workspaceId: string,
  filters?: {
    status?: AutomationStatus
    category?: AutomationCategory
    conversationId?: string
  }
) {
  await syncAutomationRuleLiveness({ workspaceId })

  const ruleIds = await listAutomationRuleIds({ workspaceId, filters })
  return loadAutomationRulesByIds(workspaceId, ruleIds)
}

export async function getAutomationRule(workspaceId: string, ruleId: string) {
  await syncAutomationRuleLiveness({ workspaceId })
  const [rule] = await loadAutomationRulesByIds(workspaceId, [ruleId])
  return rule || null
}

export async function updateAutomationRule(
  workspaceId: string,
  ruleId: string,
  operator: AutomationOperatorInput,
  input: UpdateAutomationRuleInput
) {
  const existing = await getAutomationRule(workspaceId, ruleId)
  if (!existing) {
    throw new AutomationDomainError(404, "Automation rule not found")
  }

  const mergedInput = mergeAutomationRuleUpdatePayload(existing, input)
  const issues = validateAutomationRuleCreatePayload(mergedInput)
  if (issues.length > 0) {
    throw createAutomationValidationError(issues)
  }
  if (mergedInput.conversationId !== existing.conversationId) {
    throw createAutomationValidationError([
      {
        path: "conversationId",
        message: "Automation rules cannot be moved to another conversation",
      },
    ])
  }

  const creatorParticipant = await resolveCreatorParticipant(existing)
  if (!creatorParticipant?.id) {
    throw new AutomationDomainError(
      400,
      "Automation creator participant no longer exists"
    )
  }
  const conversation = await loadConversationWithImFlag(
    existing.conversationId,
    { required: true }
  )
  if (!conversation) {
    throw new AutomationDomainError(
      404,
      `Conversation ${existing.conversationId} not found`
    )
  }
  const normalizedPolicy = normalizePolicyInput(mergedInput.policy)
  const normalizedDelivery = await normalizeDeliveryInput(mergedInput.delivery)
  await validateAutomationDeliveryTargets({
    conversationId: existing.conversationId,
    creatorParticipant,
    delivery: normalizedDelivery,
  })
  const normalizedTrigger = await normalizeTriggerInput({
    workspaceId,
    input: mergedInput.trigger,
    policy: mergedInput.policy,
    conversation,
    creatorActorId: creatorParticipant.actorId as string | null | undefined,
  })

  await withAutomationTransaction(async (trx) => {
    const nextCategory: AutomationCategory =
      normalizedTrigger.trigger_kind === "schedule"
        ? AUTOMATION_RULE_CATEGORY.SCHEDULE
        : AUTOMATION_RULE_CATEGORY.EVENT_SUBSCRIPTION

    await updateAutomationRuleRow(trx, ruleId, {
      status: mergedInput.status || existing.status,
      category: nextCategory,
      name: mergedInput.name.trim(),
      description: (mergedInput.description || "").trim(),
      metadata: JSON.stringify(mergedInput.metadata || {}),
    })

    await updateAutomationPolicyRow(trx, ruleId, {
      activeFrom: normalizedPolicy.active_from,
      activeUntil: normalizedPolicy.active_until,
      maxTriggerCount: normalizedPolicy.max_trigger_count,
      completionStatus: normalizedPolicy.completion_status,
      completedAt: (() => {
        if (mergedInput.status === "active") return null
        if (existing.policy.completedAt)
          return parseInstantString(existing.policy.completedAt)
        return null
      })(),
      metadata: JSON.stringify(normalizedPolicy.metadata),
    })

    await updateAutomationTriggerRow(trx, ruleId, normalizedTrigger)

    await updateAutomationDeliveryRow(trx, ruleId, {
      messageText: normalizedDelivery.message_text,
      wakeReasonText: normalizedDelivery.wake_reason_text,
      messageBlocks: JSON.stringify(normalizedDelivery.message_blocks),
      targetPolicy: normalizedDelivery.target_policy,
      metadata: JSON.stringify(normalizedDelivery.metadata),
    })

    await persistAutomationDeliveryTargets(
      trx,
      ruleId,
      normalizedDelivery.targetParticipantIds
    )
  })

  const updated = await getAutomationRule(workspaceId, ruleId)
  if (!updated) {
    throw new Error(`Automation rule ${ruleId} was not found after update`)
  }
  return updated
}

export async function deleteAutomationRule(
  workspaceId: string,
  ruleId: string,
  operator: AutomationOperatorInput
) {
  // Soft delete (design §7.4): flip deleted_at (hard delete forbidden by
  // sd_reject_delete).
  await softDeleteAutomationRule(workspaceId, ruleId)
}
