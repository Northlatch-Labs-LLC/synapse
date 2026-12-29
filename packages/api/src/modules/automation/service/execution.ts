// Automation scheduler, execution processing, notice creation, and wakeups.

import { v4 as uuidv4 } from "uuid"
import type {
  AutomationExecutionStatus,
  AutomationOccurrence,
  AutomationRule,
  Timestamp,
} from "@synapse/shared"
import { parseInstantString } from "../../../infrastructure/datetime.js"
import {
  applyAutomationPolicyAfterTrigger as applyAutomationPolicyAfterTriggerRepo,
  claimPendingAutomationExecutionRow,
  clearAutomationRuleError,
  existsAutomationExecution,
  insertAutomationExecutionTarget,
  listAutomationExecutionRows,
  lockDueAutomationScheduleRows,
  markAutomationExecutionCompleted,
  markAutomationExecutionFailed,
  markAutomationExecutionSkipped,
  markAutomationRuleTriggered,
  normalizeAutomationExecutionWithOccurrenceRow,
  normalizeAutomationOccurrenceRow,
  selectAutomationOccurrenceRow,
  updateAutomationRuleError,
  updateAutomationTriggerSchedule,
  withAutomationTransaction,
} from "../repo.js"
import { createConversationEvent } from "../../chat/event-write.js"
import { listConversationParticipantsUseCase as listConversationParticipants } from "../../chat/participant-roster.js"
import { enqueueSessionWakeup } from "../../session/runtime.js"
import {
  presentDueScheduleRowDates,
  presentExecution,
  presentOccurrence,
} from "../presenter.js"
import {
  MAX_SCHEDULER_BATCH_SIZE,
  computeNextFireAt,
  log,
  type ProcessAutomationExecutionResult,
  type ScheduleDueRulesResult,
} from "./shared.js"
import {
  createAutomationExecution,
  createAutomationOccurrence,
  syncAutomationRuleLiveness,
} from "./ingestion.js"
import { getAutomationRule } from "./rules.js"

async function recordExecutionTarget(params: {
  executionId: string
  conversationId?: string
  targetParticipantId?: string
  sessionId?: string
  targetActorId?: string
  createdItemId?: string
  wakeupId?: string
  status: AutomationExecutionStatus
  metadata?: Record<string, unknown>
}) {
  await insertAutomationExecutionTarget({
    id: uuidv4(),
    executionId: params.executionId,
    conversationId: params.conversationId || null,
    targetParticipantId: params.targetParticipantId || null,
    sessionId: params.sessionId || null,
    targetActorId: params.targetActorId || null,
    createdItemId: params.createdItemId || null,
    wakeupId: params.wakeupId || null,
    status: params.status,
    metadata: params.metadata || {},
  })
}

function buildAutomationNoticePayload(params: {
  rule: AutomationRule
  executionId: string
  occurrence: AutomationOccurrence
}) {
  return {
    automationId: params.rule.id,
    executionId: params.executionId,
    occurrenceId: params.occurrence.id,
    category: params.rule.category,
    sourceKind: params.occurrence.sourceKind,
    eventSourceId: params.occurrence.eventSourceId,
    eventSourceName:
      params.occurrence.eventSourceName || params.rule.trigger.eventSourceName,
    sourceLabel:
      params.occurrence.displayTitle ||
      params.occurrence.eventSourceName ||
      params.rule.trigger.eventSourceName ||
      params.occurrence.matchKey ||
      params.occurrence.sourceLocator ||
      params.occurrence.sourceKind,
    sourceTitle: params.occurrence.displayTitle,
    sourceSummary: params.occurrence.displaySummary,
    sourceDescription: params.occurrence.displayDescription,
    occurredAt: params.occurrence.occurredAt,
    message: params.rule.delivery.messageText,
    messageBlocks: params.rule.delivery.messageBlocks,
  }
}

async function resolveDeliveryTargets(rule: AutomationRule) {
  const members = await listConversationParticipants(rule.conversationId)
  const activeParticipants = members.filter(
    (member: any) => member.state === "active"
  )
  if (rule.delivery.targetPolicy === "all_members") {
    return {
      restrictedAudienceParticipantIds: activeParticipants.map(
        (member: any) => member.id as string
      ),
      targetParticipants: activeParticipants,
    }
  }

  const configuredTargetIds = new Set(rule.delivery.targetParticipantIds)
  const targetParticipants = activeParticipants.filter((member: any) =>
    configuredTargetIds.has(member.id as string)
  )

  return {
    restrictedAudienceParticipantIds: targetParticipants.map(
      (member: any) => member.id as string
    ),
    targetParticipants,
  }
}

async function createAutomationNotice(params: {
  rule: AutomationRule
  executionId: string
  occurrence: AutomationOccurrence
  restrictedAudienceParticipantIds: string[]
}) {
  const payload = buildAutomationNoticePayload(params)
  const timelinePolicy =
    params.rule.delivery.targetPolicy === "specified_members"
      ? "targeted_members"
      : "all_members"
  const contextPolicy =
    params.rule.delivery.targetPolicy === "specified_members"
      ? "targeted_members"
      : "shared"
  const created = await createConversationEvent({
    workspaceId: params.rule.workspaceId,
    conversationId: params.rule.conversationId,
    eventType: "automation_notice",
    timelinePolicy,
    contextPolicy,
    metadata: {
      automationId: params.rule.id,
      executionId: params.executionId,
      occurrenceId: params.occurrence.id,
    },
    eventPayload: payload,
    restrictedAudienceParticipantIds:
      timelinePolicy === "targeted_members"
        ? params.restrictedAudienceParticipantIds
        : undefined,
    contextTargetParticipantIds:
      contextPolicy === "targeted_members"
        ? params.restrictedAudienceParticipantIds
        : undefined,
  })
  return created.item.id as string
}

async function wakeAutomationTargets(params: {
  rule: AutomationRule
  executionId: string
  occurrence: AutomationOccurrence
  createdItemId: string
  targetParticipants: any[]
}) {
  let wakeupCount = 0

  for (const participant of params.targetParticipants) {
    let wakeupId: string | undefined
    const actorId = participant.actorId as string | undefined
    const sessionId =
      participant.sessionId && participant.state === "active"
        ? (participant.sessionId as string)
        : undefined

    if (actorId && sessionId) {
      const wakeup = await enqueueSessionWakeup({
        sessionId,
        actorId,
        workspaceId: params.rule.workspaceId,
        sourceType: "automation",
        sourceItemId: params.createdItemId,
        sourceParticipantType: "system",
        sourceName: params.rule.name,
        summary: params.rule.delivery.messageText || params.rule.name,
        reasonText:
          params.rule.delivery.wakeReasonText ||
          params.rule.delivery.messageText ||
          params.rule.name,
        automationExecutionId: params.executionId,
        automationOccurrenceId: params.occurrence.id,
        trigger: "automation",
        metadata: {
          automationId: params.rule.id,
        },
      })
      wakeupId = wakeup.id as string
      wakeupCount += 1
    }

    await recordExecutionTarget({
      executionId: params.executionId,
      conversationId: params.rule.conversationId,
      targetParticipantId: participant.id as string,
      sessionId,
      targetActorId: actorId,
      createdItemId: params.createdItemId,
      wakeupId,
      status: "completed",
      metadata: {
        targetActive: participant.state === "active",
        wakeupScheduled: Boolean(wakeupId),
      },
    })
  }

  return wakeupCount
}

export async function scheduleDueAutomationExecutions(
  limit = MAX_SCHEDULER_BATCH_SIZE
): Promise<ScheduleDueRulesResult> {
  const scheduledExecutions: string[] = []
  // Poison rows (invalid schedule) collected during the batch and parked AFTER
  // it in independent transactions (MF-8).
  const poisonRules: { ruleId: string; lastFiredAt: Date | null }[] = []
  const batchSize = Math.max(1, Math.min(limit, MAX_SCHEDULER_BATCH_SIZE))

  await withAutomationTransaction(async (trx) => {
    await syncAutomationRuleLiveness({ client: trx })

    const dueRows = await lockDueAutomationScheduleRows(trx, batchSize)

    for (const row of dueRows) {
      const rowDates = presentDueScheduleRowDates(row)

      // Compute the next fire time FIRST and isolate per-row failures. A poison
      // row (invalid cron / IANA tz / interval that slipped past create-time
      // validation via a migration or direct write) must NOT roll back the
      // whole batch and then re-fire every cycle (the M3 scheduler deadlock).
      // Park it: clear next_fire_at so it leaves the due set, log loudly, and
      // continue with the rest of the batch.
      let nextFireAt: Timestamp | null
      try {
        nextFireAt = computeNextFireAt({
          scheduleKind: row.scheduleKind,
          scheduleExpr: row.scheduleExpr || undefined,
          scheduleTimezone: row.scheduleTimezone || undefined,
          intervalSeconds: row.intervalSeconds || undefined,
          startsAt: rowDates.startsAt ?? null,
          activeFrom: rowDates.activeFrom ?? null,
          activeUntil: rowDates.activeUntil ?? null,
          baseTime: row.nextFireAt,
          lastFiredAt: rowDates.nextFireAt,
        })
      } catch (err) {
        // Poison row (invalid cron/tz/interval that slipped past create-time
        // validation). Record it for parking in an INDEPENDENT transaction
        // AFTER this batch (MF-8): parking inside this shared batch txn would be
        // rolled back if a LATER row in the batch fails, re-arming the poison
        // loop. Skip it here so the rest of the batch still commits.
        log.error(
          { err, ruleId: row.ruleId, workspaceId: row.workspaceId },
          "automation.scheduler.compute_next_fire_failed_parking_rule"
        )
        poisonRules.push({ ruleId: row.ruleId, lastFiredAt: row.nextFireAt })
        continue
      }

      const occurrence = await createAutomationOccurrence({
        workspaceId: row.workspaceId,
        sourceKind: "clock",
        sourceLocator: row.scheduleTimezone || "UTC",
        // Canonical, timezone-independent idempotency key (M8): the raw Date's
        // toString() varies with process TZ/locale, so two API replicas could
        // derive different keys for the same fire and double-create.
        dedupeKey: `${row.ruleId}:${rowDates.nextFireAt}`,
        sourceSnapshot: {
          ruleId: row.ruleId,
          ruleName: row.ruleName,
          scheduleKind: row.scheduleKind,
          scheduleExpr: row.scheduleExpr,
          scheduleTimezone: row.scheduleTimezone,
          intervalSeconds: row.intervalSeconds,
          startsAt: rowDates.startsAt,
          activeFrom: rowDates.activeFrom,
          activeUntil: rowDates.activeUntil,
          scheduledAt: rowDates.nextFireAt,
        },
        payload: {},
        occurredAt: rowDates.nextFireAt,
        client: trx,
      })

      const { execution, isNew } = await createAutomationExecution({
        workspaceId: row.workspaceId,
        ruleId: row.ruleId,
        occurrenceId: occurrence.id,
        client: trx,
      })

      await updateAutomationTriggerSchedule(trx, row.ruleId, {
        lastFiredAt: row.nextFireAt,
        nextFireAt: nextFireAt ? parseInstantString(nextFireAt) : null,
      })
      if (isNew) {
        scheduledExecutions.push(execution.id)
      }
    }
  })

  // Park poison rows out-of-band (MF-8): clear next_fire_at so they leave the
  // due set even if the batch above partially failed and rolled back. Each park
  // is its own transaction so one failure can't block the others or re-arm the
  // poison loop.
  for (const { ruleId, lastFiredAt } of poisonRules) {
    try {
      await withAutomationTransaction((trx) =>
        updateAutomationTriggerSchedule(trx, ruleId, {
          lastFiredAt,
          nextFireAt: null,
        })
      )
      // Record an error so a parked rule is observable (not a silent zombie
      // that is still active but never fires). nextFireAt stays null above.
      await updateAutomationRuleError(ruleId, "schedule compute failed; parked")
    } catch (err) {
      log.error({ err, ruleId }, "automation.scheduler.park_poison_rule_failed")
    }
  }

  return { scheduledExecutions }
}

export async function processAutomationExecution(
  executionId: string
): Promise<ProcessAutomationExecutionResult> {
  const executionRow = await claimPendingAutomationExecutionRow(executionId)
  if (!executionRow) {
    const exists = await existsAutomationExecution(executionId)
    if (!exists) {
      throw new Error(`Automation execution ${executionId} not found`)
    }
    return {
      executionId,
      wakeupCount: 0,
    }
  }

  const execution = presentExecution(executionRow)
  const occurrenceRow = await selectAutomationOccurrenceRow(
    execution.occurrenceId
  )
  const occurrence = occurrenceRow
    ? presentOccurrence(normalizeAutomationOccurrenceRow(occurrenceRow))
    : null
  if (!occurrence) {
    throw new Error(`Automation occurrence ${execution.occurrenceId} not found`)
  }

  await syncAutomationRuleLiveness({ workspaceId: execution.workspaceId })
  const rule = await getAutomationRule(execution.workspaceId, execution.ruleId)
  if (!rule) {
    throw new Error(`Automation rule ${execution.ruleId} not found`)
  }

  try {
    if (rule.status !== "active") {
      await markAutomationExecutionSkipped(
        executionId,
        `Automation rule is ${rule.status}`
      )
      return {
        executionId,
        wakeupCount: 0,
      }
    }

    const { restrictedAudienceParticipantIds, targetParticipants } =
      await resolveDeliveryTargets(rule)
    if (targetParticipants.length === 0) {
      await markAutomationExecutionSkipped(
        executionId,
        "No active target participants matched this automation"
      )
      await clearAutomationRuleError(rule.id)
      return {
        executionId,
        wakeupCount: 0,
      }
    }

    const createdItemId = await createAutomationNotice({
      rule,
      executionId,
      occurrence,
      restrictedAudienceParticipantIds,
    })

    const wakeupCount = await wakeAutomationTargets({
      rule,
      executionId,
      occurrence,
      createdItemId,
      targetParticipants,
    })

    await markAutomationExecutionCompleted(executionId)
    await markAutomationRuleTriggered(rule.id)
    await applyAutomationPolicyAfterTriggerRepo({
      ruleId: rule.id,
      completeNow:
        rule.trigger.triggerKind === "schedule" && !rule.trigger.nextFireAt,
    })
    return {
      executionId,
      createdItemId,
      wakeupCount,
    }
  } catch (error: any) {
    const message = error instanceof Error ? error.message : String(error)
    await markAutomationExecutionFailed(executionId, message)
    await updateAutomationRuleError(rule.id, message)
    throw error
  }
}

export async function listAutomationExecutions(
  workspaceId: string,
  ruleId: string,
  limit = 50
) {
  const rows = await listAutomationExecutionRows({ workspaceId, ruleId, limit })

  return rows.map(normalizeAutomationExecutionWithOccurrenceRow)
}
