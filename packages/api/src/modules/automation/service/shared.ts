// Shared types, errors, helpers, and event-source/rule loaders for automation service.

import crypto from "node:crypto"
import cronParser from "cron-parser"
import {
  dateToIsoInstant,
  fromExternalRfc3339,
  nowIsoInstant,
} from "@synapse/shared/datetime"
import { parseInstantString } from "../../../infrastructure/datetime.js"
import type {
  AutomationCompletionStatus,
  AutomationEventProviderKind,
  AutomationEventSource,
  AutomationEventSourceStatus,
  AutomationExecutionStatus,
  AutomationIntegrationIngressKind,
  AutomationIntegrationProvider,
  AutomationIntegrationTargetKind,
  AutomationRule,
  AutomationSourceKind,
  AutomationStatus,
  AutomationTargetPolicy,
  AutomationTriggerKind,
  CanonicalContentBlockInput,
  Timestamp,
} from "@synapse/shared"
import { createLogger } from "../../../infrastructure/logger/index.js"
import { type Executor } from "../../../infrastructure/database/kysely.js"
import {
  getAutomationEventSourceRow,
  listAutomationEventSourceRows,
  loadAutomationRuleComponentRows,
  normalizeAutomationDeliveryRow,
  normalizeAutomationEventSourceRow,
  normalizeAutomationPolicyRow,
  normalizeAutomationRuleRow,
  normalizeAutomationTriggerRow,
  normalizeAutomationWebhookEndpointRow,
  pauseActiveAutomationRule,
  pauseAutomationRuleRowsForEventSource,
  selectAutomationWebhookEndpointRow,
} from "./../repo.js"
import { AUTOMATION_RULE_CATEGORY } from "@synapse/shared"
import { decrypt } from "../../../infrastructure/crypto/index.js"
import { getConversation } from "../../chat/conversation-record.js"
import { hasConversationTransportBinding } from "../../im/service/bindings.js"
import { type AutomationEventSourceGrantJoinedRow } from "../../access/grant-target.js"
import type { AutomationPolicyRow } from "../repo.types.js"
import {
  presentDelivery,
  presentEventSource,
  presentPolicy,
  presentRule,
  presentTrigger,
  presentWebhookEndpoint,
} from "../presenter.js"

export const log = createLogger("automation")

export const AUTOMATION_SCHEDULER_INTERVAL_MS = 15_000
export const MAX_SCHEDULER_BATCH_SIZE = 50

export type AutomationTargetRow = {
  id: string
  execution_id: string
  conversation_id: string | null
  target_participant_id: string | null
  session_id: string | null
  target_actor_id: string | null
  created_item_id: string | null
  wakeup_id: string | null
  status: AutomationExecutionStatus
  metadata: Record<string, unknown> | string | null
  created_at: Date
  updated_at: Date
}

export type AutomationEventSourceAccessRow = AutomationEventSourceGrantJoinedRow

export type AutomationEventSourceAccessContext = {
  conversationId: string
  actorId?: string | null
}

export class AutomationDomainError extends Error {
  readonly statusCode: 400 | 401 | 403 | 404
  readonly code: string
  readonly issues?: { path: string; message: string }[]

  constructor(
    statusCode: 400 | 401 | 403 | 404,
    message: string,
    opts?: {
      code?: string
      issues?: { path: string; message: string }[]
    }
  ) {
    super(message)
    this.name = "AutomationDomainError"
    this.statusCode = statusCode
    this.code = opts?.code || defaultAutomationErrorCode(statusCode)
    this.issues = opts?.issues
  }
}

function defaultAutomationErrorCode(statusCode: 400 | 401 | 403 | 404): string {
  switch (statusCode) {
    case 400:
      return "invalid_request"
    case 401:
      return "unauthorized"
    case 403:
      return "forbidden"
    case 404:
      return "not_found"
  }
}

export type AutomationValidationError = AutomationDomainError & {
  issues: { path: string; message: string }[]
  statusCode: 400
}

export function createAutomationValidationError(
  issues: { path: string; message: string }[]
): AutomationValidationError {
  const error = new AutomationDomainError(
    400,
    issues[0]?.message || "Invalid automation configuration",
    { issues }
  ) as AutomationValidationError
  error.name = "AutomationValidationError"
  return error
}

export interface AutomationCreatorInput {
  // §4.1: the creator kind is no longer persisted on the detail row — owner /
  // created_by are derived from workspaceMemberId / actorId and minted as
  // access_subjects on the workspace_resources root. Kept on the input so existing
  // callers stay source-compatible.
  kind: "workspace_member" | "session" | "system"
  workspaceMemberId?: string
  actorId?: string
  sessionId?: string
}

export type AutomationOperatorInput = {
  workspaceMemberId?: string
  actorId?: string
}

export interface AutomationTriggerInput {
  triggerKind: AutomationTriggerKind
  eventSourceId?: string
  sourceKind?: AutomationSourceKind
  sourceLocator?: string
  matchKey?: string
  matcher?: Record<string, unknown>
  scheduleKind?: "cron" | "at" | "interval"
  scheduleExpr?: string
  scheduleTimezone?: string
  intervalSeconds?: number
  startsAt?: Timestamp
}

export interface AutomationPolicyInput {
  activeFrom?: Timestamp
  activeUntil?: Timestamp
  maxTriggerCount?: number
  completionStatus?: AutomationCompletionStatus
}

export interface AutomationDeliveryInput {
  message?: string
  wakeReason?: string
  messageBlocks?: CanonicalContentBlockInput[]
  targetPolicy?: AutomationTargetPolicy
  targetParticipantIds?: string[]
}

export interface CreateAutomationRuleInput {
  name: string
  description?: string
  status?: AutomationStatus
  conversationId: string
  trigger: AutomationTriggerInput
  policy?: AutomationPolicyInput
  delivery: AutomationDeliveryInput
  metadata?: Record<string, unknown>
}

export interface UpdateAutomationRuleInput extends Partial<
  Omit<CreateAutomationRuleInput, "trigger" | "delivery">
> {
  trigger?: Partial<AutomationTriggerInput>
  delivery?: Partial<AutomationDeliveryInput>
}

export interface AutomationEventEnvelope {
  workspaceId: string
  eventSourceId: string
  payload?: Record<string, unknown>
  sourceSnapshot?: Record<string, unknown>
  occurredAt?: Timestamp
  dedupeKey?: string
}

export interface AutomationEventSourceIntegrationInput {
  installationId: string
  provider: AutomationIntegrationProvider
  ingressKind?: AutomationIntegrationIngressKind
  targetKind: AutomationIntegrationTargetKind
  targetId: string
  targetLabel?: string
}

export interface CreateAutomationEventSourceInput {
  providerKind: AutomationEventProviderKind
  providerRef?: string
  integration?: AutomationEventSourceIntegrationInput
  sourceKey?: string
  name?: string
  description?: string
  recommendedUsage?: string
  payloadSchema?: Record<string, unknown>
  examplePayload?: Record<string, unknown>
  status?: AutomationEventSourceStatus
  metadata?: Record<string, unknown>
}

export interface UpdateAutomationEventSourceInput {
  providerRef?: string
  name?: string
  description?: string
  recommendedUsage?: string
  payloadSchema?: Record<string, unknown>
  examplePayload?: Record<string, unknown>
  status?: AutomationEventSourceStatus
  metadata?: Record<string, unknown>
}

export interface ScheduleDueRulesResult {
  scheduledExecutions: string[]
}

export interface ProcessAutomationExecutionResult {
  executionId: string
  createdItemId?: string
  wakeupCount: number
}

export function mergeUniqueIds(values: string[] | undefined) {
  return Array.from(new Set((values || []).filter(Boolean)))
}

export function generateSecret(length = 48) {
  return crypto.randomBytes(length).toString("base64url")
}

export function secretHint(secret: string) {
  return secret.slice(0, 8)
}

export function verifyPresentedSecret(secret: string, expectedSecret: string) {
  const provided = Buffer.from(secret, "utf8")
  const expected = Buffer.from(expectedSecret, "utf8")
  if (provided.length !== expected.length) {
    return false
  }
  return crypto.timingSafeEqual(provided, expected)
}

export function buildWebhookSourceLocator(endpointId: string) {
  return `webhook:${endpointId}`
}

export function buildEventSourceLocator(
  source: Pick<
    AutomationEventSource,
    "providerKind" | "providerRef" | "id" | "integration"
  >
) {
  if (source.providerKind === "integration" && source.integration) {
    return `integration:${source.integration.provider}:${source.integration.targetKind}:${source.integration.targetId}`
  }
  if (source.providerKind === "webhook" && source.providerRef) {
    return buildWebhookSourceLocator(source.providerRef)
  }
  if (source.providerRef) {
    return `${source.providerKind}:${source.providerRef}`
  }
  return `${source.providerKind}:${source.id}`
}

export function eventSourceMatchKey(
  source: Pick<AutomationEventSource, "sourceKey">
) {
  return source.sourceKey
}

// Exported for the D3 runtime-status characterization test: only `active`
// sources are subscribable (deprecated/disabled/archived stop authorizing).
export function ensureEventSourceIsSubscribable(source: AutomationEventSource) {
  if (source.status !== "active") {
    throw new AutomationDomainError(
      400,
      `Event source ${source.id} is not active`
    )
  }
}

export function ensureEventSourceIsEmittable(source: AutomationEventSource) {
  if (source.status === "disabled" || source.status === "archived") {
    throw new AutomationDomainError(
      400,
      `Event source ${source.id} is not available for emission`
    )
  }
}

export function subsetMatch(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>
): boolean {
  return Object.entries(expected).every(([key, value]) => {
    if (isObjectRecord(value)) {
      const actualValue = actual[key]
      if (!isObjectRecord(actualValue)) {
        return false
      }
      return subsetMatch(value, actualValue)
    }
    return actual[key] === value
  })
}

export function isObjectRecord(
  value: unknown
): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

export function normalizePolicyInput(
  input?: AutomationPolicyInput
): Omit<AutomationPolicyRow, "rule_id"> {
  return {
    active_from: input?.activeFrom
      ? parseInstantString(input.activeFrom)
      : null,
    active_until: input?.activeUntil
      ? parseInstantString(input.activeUntil)
      : null,
    max_trigger_count: input?.maxTriggerCount || null,
    trigger_count: 0,
    completion_status: input?.completionStatus || "completed",
    completed_at: null,
    metadata: {},
  }
}

/** Tag an error so the controller maps it to HTTP 400 instead of a 500. */
export function badScheduleInput(message: string): AutomationDomainError {
  return new AutomationDomainError(400, message)
}

export function computeNextFireAt(input: {
  scheduleKind: "cron" | "at" | "interval"
  scheduleExpr?: string
  scheduleTimezone?: string
  intervalSeconds?: number
  startsAt?: Timestamp | null
  activeFrom?: Timestamp | null
  activeUntil?: Timestamp | null
  baseTime?: Date
  lastFiredAt?: Timestamp | null
}): Timestamp | null {
  // datetime-ok: schedule base defaults to the evaluation time ("now") when no
  // explicit baseTime is supplied — a deliberate default, not a bad-value mask.
  const baseTime = input.baseTime || new Date()
  // startsAt/activeFrom/activeUntil are canonical Timestamps (schema-validated);
  // parse via the single canonical parser (no second hand-rolled `new Date`).
  const startsAt = input.startsAt ? parseInstantString(input.startsAt) : null
  const activeFrom = input.activeFrom
    ? parseInstantString(input.activeFrom)
    : null
  const activeUntil = input.activeUntil
    ? parseInstantString(input.activeUntil)
    : null
  const currentBase =
    activeFrom && activeFrom.getTime() > baseTime.getTime()
      ? activeFrom
      : baseTime

  if (input.scheduleKind === "at") {
    // scheduleExpr is a raw, NON-canonical wire string here (schema only checks
    // length), so parse it through fromExternalRfc3339 — garbage throws and is
    // mapped to a 400 at create / parks the rule at schedule time, never a
    // silent null next-fire.
    const candidate =
      startsAt ||
      (input.scheduleExpr
        ? new Date(fromExternalRfc3339(input.scheduleExpr))
        : null)
    if (!candidate) return null
    if (candidate.getTime() <= baseTime.getTime()) return null
    if (activeFrom && candidate.getTime() < activeFrom.getTime()) return null
    if (activeUntil && candidate.getTime() > activeUntil.getTime()) return null
    return dateToIsoInstant(candidate)
  }

  if (input.scheduleKind === "interval") {
    const intervalSeconds = input.intervalSeconds || 0
    if (intervalSeconds <= 0) {
      throw new AutomationDomainError(
        400,
        "intervalSeconds must be greater than 0"
      )
    }
    const anchor = input.lastFiredAt
      ? parseInstantString(input.lastFiredAt)
      : startsAt ||
        (activeFrom && activeFrom.getTime() > baseTime.getTime()
          ? activeFrom
          : new Date(baseTime.getTime() + intervalSeconds * 1000))
    const next = input.lastFiredAt
      ? new Date(anchor.getTime() + intervalSeconds * 1000)
      : anchor
    if (activeUntil && next.getTime() > activeUntil.getTime()) return null
    return dateToIsoInstant(next)
  }

  if (!input.scheduleExpr) {
    throw new AutomationDomainError(
      400,
      "scheduleExpr is required for cron triggers"
    )
  }

  const parsed = cronParser.parseExpression(input.scheduleExpr, {
    currentDate: currentBase,
    tz: input.scheduleTimezone || "UTC",
  })
  const next = parsed.next().toDate()
  if (activeUntil && next.getTime() > activeUntil.getTime()) return null
  return dateToIsoInstant(next)
}

export async function loadAutomationRulesByIds(
  workspaceId: string,
  ruleIds: string[]
) {
  if (ruleIds.length === 0) return [] as AutomationRule[]
  const { rules, triggers, policies, deliveries, targetsByRule } =
    await loadAutomationRuleComponentRows(workspaceId, ruleIds)

  const triggerByRule = new Map(
    triggers.map((row) => {
      const triggerRow = normalizeAutomationTriggerRow(row)
      return [triggerRow.rule_id, presentTrigger(triggerRow)]
    })
  )
  const policyByRule = new Map(
    policies.map((row) => {
      const policyRow = normalizeAutomationPolicyRow(row)
      return [policyRow.rule_id, presentPolicy(policyRow)]
    })
  )
  const deliveryByRule = new Map(
    deliveries.map((row) => {
      const deliveryRow = normalizeAutomationDeliveryRow(row)
      return [
        deliveryRow.rule_id,
        presentDelivery(
          deliveryRow,
          targetsByRule.get(deliveryRow.rule_id) || []
        ),
      ]
    })
  )

  return rules
    .map((row) => {
      const ruleRow = normalizeAutomationRuleRow(row)
      const trigger = triggerByRule.get(ruleRow.id)
      const policy = policyByRule.get(ruleRow.id)
      const delivery = deliveryByRule.get(ruleRow.id)
      if (!trigger || !policy || !delivery) return null
      return presentRule(ruleRow, trigger, policy, delivery)
    })
    .filter((rule): rule is AutomationRule => Boolean(rule))
}

export async function pauseAutomationRulesForEventSource(
  eventSourceId: string,
  reason: string
) {
  await pauseAutomationRuleRowsForEventSource({
    eventSourceId,
    reason,
    category: AUTOMATION_RULE_CATEGORY.EVENT_SUBSCRIPTION,
  })
}

/**
 * Load a conversation row and attach `is_im` (derived from the transport
 * binding) so the conversation-type mask check can resolve direct/group vs
 * im_direct/im_group. Returns null when missing unless { required: true }.
 */
export async function loadConversationWithImFlag(
  conversationId: string,
  opts?: { required?: boolean }
): Promise<Record<string, unknown> | null> {
  const conversation = await getConversation(conversationId)
  if (!conversation) {
    if (opts?.required) {
      throw new AutomationDomainError(
        404,
        `Conversation ${conversationId} not found`
      )
    }
    return null
  }
  const isIm = await hasConversationTransportBinding({ conversationId })
  return { ...conversation, is_im: isIm }
}

export async function pauseAutomationRule(params: {
  ruleId: string
  reason: string
}) {
  await pauseActiveAutomationRule(params.ruleId, params.reason)
}

export async function getAutomationEventSource(
  workspaceId: string,
  eventSourceId: string
) {
  const row = await getAutomationEventSourceRow({ workspaceId, eventSourceId })
  return row ? presentEventSource(normalizeAutomationEventSourceRow(row)) : null
}

export async function loadAutomationWebhookEndpointSecret(endpointId: string) {
  const row = await selectAutomationWebhookEndpointRow(endpointId)
  if (!row?.secret_ciphertext) {
    throw new AutomationDomainError(
      404,
      `Webhook endpoint ${endpointId} secret was not found`
    )
  }
  return {
    endpoint: presentWebhookEndpoint(
      normalizeAutomationWebhookEndpointRow(row)
    ),
    secret: decrypt(row.secret_ciphertext),
  }
}

export function getAutomationSchedulerIntervalMs() {
  return AUTOMATION_SCHEDULER_INTERVAL_MS
}

export async function listAutomationEventSourceRowsOnly(
  workspaceId: string,
  filters?: {
    status?: AutomationEventSourceStatus
    providerKind?: AutomationEventProviderKind
    providerRef?: string
    sourceKey?: string
  }
) {
  const rows = await listAutomationEventSourceRows({ workspaceId, filters })
  return rows.map(normalizeAutomationEventSourceRow).map(presentEventSource)
}

export type { Executor }
