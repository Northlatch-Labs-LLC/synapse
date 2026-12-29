// Automation rule liveness sync, occurrence/execution creation, and event/webhook ingestion.

import { v4 as uuidv4 } from "uuid"
import type {
  AutomationEventProviderKind,
  AutomationExecution,
  AutomationOccurrence,
  AutomationSourceKind,
  Timestamp,
} from "@synapse/shared"
import { assertIsoInstant, nowIsoInstant } from "@synapse/shared/datetime"
import { decrypt } from "../../../infrastructure/crypto/index.js"
import {
  expireAutomationRuleRows,
  insertAutomationExecutionReturningRow,
  insertAutomationOccurrenceReturningRow,
  listAutomationOccurrenceRows,
  listIntegrationAutomationEventSourceRowsByWebhookPathToken,
  normalizeAutomationOccurrenceRow,
  pauseAutomationRuleRowsForInactiveCreators,
  selectActiveAutomationEventSourceId,
  selectActiveAutomationRuleEventMatchers,
  selectAutomationExecutionRowByRuleOccurrence,
  selectAutomationOccurrenceRowByDedupeKey,
  selectWebhookAutomationEventSourceByPathToken,
  touchAutomationEventSourceTriggered,
  touchWebhookReceived,
} from "../repo.js"
import {
  listIntegrationSourceKeysForWebhookIngress,
  normalizeIntegrationWebhookIngress,
} from "../integrations.js"
import {
  decorateOccurrenceDisplay,
  presentEventSource,
  presentExecution,
  presentOccurrence,
} from "../presenter.js"
import {
  AutomationDomainError,
  buildEventSourceLocator,
  ensureEventSourceIsEmittable,
  eventSourceMatchKey,
  getAutomationEventSource,
  subsetMatch,
  verifyPresentedSecret,
  type AutomationEventEnvelope,
  type Executor,
} from "./shared.js"

async function getAutomationEventSourceByWebhookPathToken(
  pathToken: string,
  sourceKey: string
) {
  return selectWebhookAutomationEventSourceByPathToken({
    pathToken,
    sourceKey,
  })
}

async function listIntegrationEventSourcesByWebhookPathToken(
  pathToken: string
) {
  return listIntegrationAutomationEventSourceRowsByWebhookPathToken({
    pathToken,
  })
}

async function expireAutomationRules(params: {
  referenceTime?: Timestamp
  workspaceId?: string
  client?: Executor
}) {
  // datetime-ok: liveness evaluation defaults to "now" when no reference time
  // is supplied — a deliberate evaluation-time default, not a bad-value mask.
  const referenceTime = params.referenceTime || nowIsoInstant()
  await expireAutomationRuleRows({
    referenceTime,
    workspaceId: params.workspaceId,
    executor: params.client,
  })
}

async function pauseAutomationRulesForInactiveCreators(params: {
  workspaceId?: string
  client?: Executor
}) {
  await pauseAutomationRuleRowsForInactiveCreators({
    workspaceId: params.workspaceId,
    executor: params.client,
  })
}

export async function syncAutomationRuleLiveness(params: {
  referenceTime?: Timestamp
  workspaceId?: string
  client?: Executor
}) {
  await expireAutomationRules(params)
  await pauseAutomationRulesForInactiveCreators({
    workspaceId: params.workspaceId,
    client: params.client,
  })
}

async function resolveAutomationRulesForEvent(params: {
  workspaceId: string
  eventSourceId: string
  payload: Record<string, unknown>
  occurredAt: Timestamp
}) {
  const candidates = await selectActiveAutomationRuleEventMatchers(params)
  return candidates.filter((entry) =>
    subsetMatch(entry.matcher, params.payload)
  )
}

export async function createAutomationOccurrence(params: {
  workspaceId: string
  sourceKind: AutomationSourceKind
  eventSourceId?: string
  eventSourceKey?: string
  eventSourceName?: string
  sourceLocator?: string
  matchKey?: string
  dedupeKey?: string
  sourceSnapshot?: Record<string, unknown>
  payload?: Record<string, unknown>
  occurredAt?: Timestamp
  client?: Executor
}) {
  // datetime-ok: a manually-created occurrence defaults its occurredAt to "now"
  // when the caller supplies none — a deliberate default, not a bad-value mask.
  const occurredAt = params.occurredAt || nowIsoInstant()
  const dedupeKey = params.dedupeKey?.trim() || null

  if (dedupeKey) {
    const existing = await selectAutomationOccurrenceRowByDedupeKey({
      workspaceId: params.workspaceId,
      sourceKind: params.sourceKind,
      eventSourceId: params.eventSourceId,
      dedupeKey,
      executor: params.client,
    })
    if (existing) {
      return presentOccurrence(normalizeAutomationOccurrenceRow(existing))
    }
  }

  const row = await insertAutomationOccurrenceReturningRow({
    id: uuidv4(),
    workspaceId: params.workspaceId,
    sourceKind: params.sourceKind,
    eventSourceId: params.eventSourceId,
    sourceLocator: params.sourceLocator,
    matchKey: params.matchKey,
    dedupeKey,
    sourceSnapshot: params.sourceSnapshot || {},
    payload: params.payload || {},
    occurredAt,
    executor: params.client,
  })

  return presentOccurrence(normalizeAutomationOccurrenceRow(row))
}

export async function createAutomationExecution(params: {
  workspaceId: string
  ruleId: string
  occurrenceId: string
  client?: Executor
}) {
  const existing = await selectAutomationExecutionRowByRuleOccurrence({
    ruleId: params.ruleId,
    occurrenceId: params.occurrenceId,
    executor: params.client,
  })
  if (existing) {
    return {
      execution: presentExecution(existing),
      isNew: false,
    }
  }

  const row = await insertAutomationExecutionReturningRow({
    id: uuidv4(),
    workspaceId: params.workspaceId,
    ruleId: params.ruleId,
    occurrenceId: params.occurrenceId,
    executor: params.client,
  })
  return {
    execution: presentExecution(row),
    isNew: true,
  }
}

export async function listAutomationOccurrences(
  workspaceId: string,
  filters?: {
    eventSourceId?: string
    limit?: number
  }
) {
  const rows = await listAutomationOccurrenceRows({ workspaceId, filters })

  return rows.map((row) =>
    presentOccurrence(normalizeAutomationOccurrenceRow(row))
  )
}

export async function ingestAutomationProviderEvent(params: {
  workspaceId: string
  providerKind: AutomationEventProviderKind
  providerRef?: string
  sourceKey: string
  payload?: Record<string, unknown>
  sourceSnapshot?: Record<string, unknown>
  dedupeKey?: string
  occurredAt?: Timestamp
}) {
  const eventSourceId = await selectActiveAutomationEventSourceId({
    workspaceId: params.workspaceId,
    providerKind: params.providerKind,
    providerRef: params.providerRef || null,
    sourceKey: params.sourceKey,
  })
  if (!eventSourceId) {
    return null
  }

  return ingestAutomationEvent({
    workspaceId: params.workspaceId,
    eventSourceId: eventSourceId,
    payload: params.payload,
    sourceSnapshot: params.sourceSnapshot,
    dedupeKey: params.dedupeKey,
    occurredAt: params.occurredAt,
  })
}

export async function ingestAutomationEvent(input: AutomationEventEnvelope) {
  const eventSource = await getAutomationEventSource(
    input.workspaceId,
    input.eventSourceId
  )
  if (!eventSource) {
    throw new AutomationDomainError(
      404,
      `Event source ${input.eventSourceId} not found`
    )
  }
  ensureEventSourceIsEmittable(eventSource)

  const payload = input.payload || {}
  const storedOccurrence = await createAutomationOccurrence({
    workspaceId: input.workspaceId,
    sourceKind: eventSource.providerKind,
    eventSourceId: eventSource.id,
    sourceLocator: buildEventSourceLocator(eventSource),
    matchKey: eventSourceMatchKey(eventSource),
    dedupeKey: input.dedupeKey,
    sourceSnapshot: {
      eventSourceId: eventSource.id,
      eventSourceName: eventSource.name,
      providerKind: eventSource.providerKind,
      providerRef: eventSource.providerRef || null,
      sourceKey: eventSource.sourceKey,
      ...(eventSource.integration
        ? {
            integrationInstallationId: eventSource.integration.installationId,
            integrationProvider: eventSource.integration.provider,
            integrationIngressKind: eventSource.integration.ingressKind,
            integrationTargetKind: eventSource.integration.targetKind,
            integrationTargetId: eventSource.integration.targetId,
            integrationTargetLabel: eventSource.integration.targetLabel,
            integrationEndpointId: eventSource.integration.endpointId || null,
            externalSubscriptionId:
              eventSource.integration.externalSubscriptionId || null,
          }
        : {}),
      ...(input.sourceSnapshot || {}),
    },
    payload,
    occurredAt: input.occurredAt,
  })
  const occurrence: AutomationOccurrence = {
    ...storedOccurrence,
    eventSourceId: eventSource.id,
    eventSourceKey: eventSource.sourceKey,
    eventSourceName: eventSource.name,
    eventSourceIntegration: eventSource.integration,
    sourceKind: eventSource.providerKind,
    sourceLocator: buildEventSourceLocator(eventSource),
    matchKey: eventSource.sourceKey,
  }
  const decoratedOccurrence = decorateOccurrenceDisplay(occurrence, {
    eventProviderRef: eventSource.providerRef,
  })

  await syncAutomationRuleLiveness({
    workspaceId: input.workspaceId,
    referenceTime: occurrence.occurredAt,
  })
  const matches = await resolveAutomationRulesForEvent({
    workspaceId: input.workspaceId,
    eventSourceId: eventSource.id,
    payload,
    occurredAt: occurrence.occurredAt,
  })

  const executions = [] as AutomationExecution[]
  for (const match of matches) {
    const { execution, isNew } = await createAutomationExecution({
      workspaceId: input.workspaceId,
      ruleId: match.ruleId,
      occurrenceId: occurrence.id,
    })
    if (!isNew) {
      continue
    }
    executions.push(execution)
  }

  await touchAutomationEventSourceTriggered(eventSource.id)
  return {
    occurrence: decoratedOccurrence,
    executions,
  }
}

export async function ingestAutomationWebhookEvent(params: {
  pathToken: string
  sourceKey: string
  secret?: string
  headers?: Record<string, unknown>
  rawBody?: string
  payload?: Record<string, unknown>
  sourceSnapshot?: Record<string, unknown>
  dedupeKey?: string
  occurredAt?: Timestamp
}) {
  const sourceRow = await getAutomationEventSourceByWebhookPathToken(
    params.pathToken,
    params.sourceKey
  )
  if (!sourceRow) {
    throw new AutomationDomainError(404, "Webhook event source not found")
  }
  if (!sourceRow.endpoint_secret_ciphertext) {
    throw new AutomationDomainError(
      401,
      "Webhook endpoint secret is unavailable"
    )
  }
  const endpointSecret = decrypt(sourceRow.endpoint_secret_ciphertext)

  const payload = params.payload || {}
  const sourceSnapshot: Record<string, unknown> = {
    endpointId: sourceRow.endpoint_id,
    endpointName: sourceRow.endpoint_name,
    ...(params.sourceSnapshot || {}),
  }
  const dedupeKey = params.dedupeKey
  const occurredAt = params.occurredAt

  if (!params.secret || !verifyPresentedSecret(params.secret, endpointSecret)) {
    throw new AutomationDomainError(401, "Invalid webhook secret")
  }

  await touchWebhookReceived(sourceRow.endpoint_id)

  return ingestAutomationEvent({
    workspaceId: sourceRow.workspace_id,
    eventSourceId: sourceRow.id,
    payload,
    sourceSnapshot,
    dedupeKey,
    occurredAt,
  })
}

export async function ingestIntegrationAutomationWebhookEvent(params: {
  pathToken: string
  headers?: Record<string, unknown>
  rawBody?: string
  payload?: Record<string, unknown>
}) {
  const sourceRows = await listIntegrationEventSourcesByWebhookPathToken(
    params.pathToken
  )
  const sourceRow = sourceRows[0]
  if (!sourceRow) {
    throw new AutomationDomainError(
      404,
      "Integration webhook binding not found"
    )
  }
  if (!sourceRow.endpoint_secret_ciphertext) {
    throw new AutomationDomainError(
      401,
      "Webhook endpoint secret is unavailable"
    )
  }

  const endpointSecret = decrypt(sourceRow.endpoint_secret_ciphertext)
  const source = presentEventSource(sourceRow)
  if (!source.integration) {
    throw new AutomationDomainError(
      400,
      "Integration webhook ingress requires integration metadata"
    )
  }

  const normalized = normalizeIntegrationWebhookIngress({
    integration: source.integration,
    secret: endpointSecret,
    headers: params.headers || {},
    rawBody: params.rawBody,
    body: params.payload || {},
  })
  if (normalized.ignore) {
    return {
      ignored: true as const,
      occurrences: [],
      executions: [],
    }
  }

  await touchWebhookReceived(sourceRow.endpoint_id)
  const matchingSourceKeys = listIntegrationSourceKeysForWebhookIngress({
    provider: source.integration.provider,
    headers: params.headers || {},
    payload: normalized.payload,
  })
  const matchingRows = sourceRows.filter((row) =>
    matchingSourceKeys.includes(row.source_key)
  )
  if (matchingRows.length === 0) {
    return {
      ignored: true as const,
      occurrences: [],
      executions: [],
    }
  }

  const sharedSourceSnapshot: Record<string, unknown> = {
    endpointId: sourceRow.endpoint_id,
    endpointName: sourceRow.endpoint_name,
    ...(normalized.sourceSnapshot || {}),
  }
  const occurrences: AutomationOccurrence[] = []
  const executions: AutomationExecution[] = []

  for (const row of matchingRows) {
    const result = await ingestAutomationEvent({
      workspaceId: row.workspace_id,
      eventSourceId: row.id,
      payload: normalized.payload,
      sourceSnapshot: sharedSourceSnapshot,
      dedupeKey: normalized.dedupeKey,
      occurredAt: normalized.occurredAt
        ? assertIsoInstant(normalized.occurredAt)
        : undefined,
    })
    occurrences.push(result.occurrence)
    executions.push(...result.executions)
  }

  return {
    ignored: false as const,
    occurrences,
    executions,
  }
}
