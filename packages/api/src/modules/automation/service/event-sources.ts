// Automation event-source CRUD and webhook endpoints.

import crypto from "node:crypto"
import { v4 as uuidv4 } from "uuid"
import type {
  AutomationEventProviderKind,
  AutomationEventSourceStatus,
  AutomationWebhookEndpointCreateResult,
} from "@synapse/shared"
import { WORKSPACE_RESOURCE_KIND, slugify } from "@synapse/shared"
import { encrypt } from "../../../infrastructure/crypto/index.js"
import {
  existsAutomationEventSourceKey,
  insertAutomationEventSourceRow,
  insertAutomationWebhookEndpointReturningRow,
  listAutomationWebhookEndpointRows,
  normalizeAutomationWebhookEndpointRow,
  selectActiveWebhookEndpointId,
  selectAutomationEventSourceReuseRow,
  setAutomationEventSourceStatus,
  updateAutomationEventSourceRow,
  withAutomationTransaction,
} from "../repo.js"
import {
  insertWorkspaceResourceRoot,
  updateWorkspaceResourceRootDefault,
} from "../../workspace-resources/repo.js"
import { presentWebhookEndpoint } from "../presenter.js"
import {
  AutomationDomainError,
  generateSecret,
  getAutomationEventSource,
  listAutomationEventSourceRowsOnly,
  loadConversationWithImFlag,
  pauseAutomationRulesForEventSource,
  secretHint,
  type AutomationCreatorInput,
  type AutomationEventSourceAccessContext,
  type AutomationOperatorInput,
  type CreateAutomationEventSourceInput,
  type UpdateAutomationEventSourceInput,
} from "./shared.js"
import {
  automationEventSourceGrantApplies,
  loadAutomationEventSourceAccessRows,
} from "./event-source-access.js"
import {
  createIntegrationAutomationEventSource,
  reconcileIntegrationBindingWebhook,
  resolveAutomationEventSourceRootSubjects,
} from "./integration-sources.js"

async function validateAutomationEventSourceProvider(
  workspaceId: string,
  providerKind: AutomationEventProviderKind,
  providerRef?: string
) {
  if (providerKind === "webhook") {
    const normalizedRef = providerRef?.trim()
    if (!normalizedRef) {
      throw new AutomationDomainError(
        400,
        "webhook event sources require providerRef"
      )
    }
    const endpointId = await selectActiveWebhookEndpointId(
      workspaceId,
      normalizedRef
    )
    if (!endpointId) {
      throw new AutomationDomainError(
        404,
        `Webhook endpoint ${normalizedRef} not found or inactive`
      )
    }
    return {
      providerRef: normalizedRef,
      webhookEndpointId: normalizedRef,
    }
  }

  if (providerKind === "device") {
    const normalizedRef = providerRef?.trim()
    if (!normalizedRef) {
      throw new AutomationDomainError(
        400,
        "device event sources require providerRef"
      )
    }
    return {
      providerRef: normalizedRef,
      webhookEndpointId: null,
    }
  }

  return {
    providerRef: providerRef?.trim() || null,
    webhookEndpointId: null,
  }
}

function slugifyAutomationEventSourceKey(value: string) {
  return slugify(value, { separator: ".", maxLength: 96, fallback: "source" })
}

async function allocateAutomationEventSourceKey(params: {
  workspaceId: string
  providerKind: AutomationEventProviderKind
  providerRef?: string | null
  name: string
  explicitKey?: string
}) {
  const requestedKey = params.explicitKey?.trim()
  if (requestedKey) {
    return requestedKey
  }

  const baseKey = slugifyAutomationEventSourceKey(params.name)
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate =
      attempt === 0
        ? baseKey
        : `${baseKey}.${crypto.randomBytes(2).toString("hex")}`
    const exists = await existsAutomationEventSourceKey({
      workspaceId: params.workspaceId,
      providerKind: params.providerKind,
      providerRef: params.providerRef,
      sourceKey: candidate,
    })
    if (!exists) {
      return candidate
    }
  }

  return `${baseKey}.${crypto.randomBytes(4).toString("hex")}`
}

export async function listAutomationEventSources(
  workspaceId: string,
  filters?: {
    status?: AutomationEventSourceStatus
    providerKind?: AutomationEventProviderKind
    providerRef?: string
    sourceKey?: string
  },
  accessContext?: AutomationEventSourceAccessContext
) {
  const sources = await listAutomationEventSourceRowsOnly(workspaceId, filters)
  if (!accessContext) {
    return sources
  }

  const conversation = await loadConversationWithImFlag(
    accessContext.conversationId
  )
  if (!conversation) {
    return []
  }
  const accessRowsBySource = await loadAutomationEventSourceAccessRows(
    workspaceId,
    sources.map((source) => source.id)
  )

  return sources.filter((source) =>
    (accessRowsBySource.get(source.id) || []).some((row) =>
      automationEventSourceGrantApplies({
        row,
        context: accessContext,
        conversation,
      })
    )
  )
}

export async function createAutomationEventSource(
  workspaceId: string,
  creator: AutomationCreatorInput,
  input: CreateAutomationEventSourceInput
) {
  if (input.providerKind === "integration") {
    return createIntegrationAutomationEventSource(workspaceId, creator, input)
  }

  if (!input.name?.trim() || !input.description?.trim()) {
    throw new AutomationDomainError(400, "name and description are required")
  }

  const providerBinding = await validateAutomationEventSourceProvider(
    workspaceId,
    input.providerKind,
    input.providerRef
  )
  const normalizedSourceKey = await allocateAutomationEventSourceKey({
    workspaceId,
    providerKind: input.providerKind,
    providerRef: providerBinding.providerRef,
    name: input.name,
    explicitKey: input.sourceKey,
  })
  const existing = await selectAutomationEventSourceReuseRow({
    workspaceId,
    providerKind: input.providerKind,
    providerRef: providerBinding.providerRef,
    sourceKey: normalizedSourceKey,
  })

  if (existing) {
    // §4.1: display_name + status live on the workspace_resources root now.
    // Clear any soft-delete tombstone so resurrecting a previously soft-deleted
    // source makes it visible to *_live reads again (see integration path).
    await updateWorkspaceResourceRootDefault({
      id: existing.id,
      displayName: input.name.trim(),
      status: input.status || "active",
      deletedAt: null,
    })
    await updateAutomationEventSourceRow({
      workspaceId,
      eventSourceId: existing.id,
      values: {
        providerRef: providerBinding.providerRef,
        webhookEndpointId: providerBinding.webhookEndpointId,
        description: input.description.trim(),
        recommendedUsage: input.recommendedUsage?.trim() || "",
        payloadSchema: JSON.stringify(input.payloadSchema || {}),
        examplePayload: JSON.stringify(input.examplePayload || {}),
        metadata: JSON.stringify(input.metadata || existing.metadata || {}),
      },
    })

    const updated = await getAutomationEventSource(workspaceId, existing.id)
    if (!updated) {
      throw new Error(
        `Automation event source ${existing.id} was not found after reuse`
      )
    }
    return updated
  }

  const sourceId = uuidv4()
  const initialStatus = input.status || "active"
  const sourceName = input.name.trim()
  const sourceDescription = input.description.trim()

  await withAutomationTransaction(async (trx) => {
    // §4.1: insert the workspace_resources root first (PK FK target for the detail
    // row), carrying display_name/status/owner/creator.
    const { ownerSubjectId, createdBySubjectId } =
      await resolveAutomationEventSourceRootSubjects(trx, creator)
    await insertWorkspaceResourceRoot(trx, {
      id: sourceId,
      workspaceId,
      kind: WORKSPACE_RESOURCE_KIND.AUTOMATION_EVENT_SOURCE,
      displayName: sourceName,
      status: initialStatus,
      ownerSubjectId,
      createdBySubjectId,
    })
    await insertAutomationEventSourceRow(
      {
        id: sourceId,
        workspaceId: workspaceId,
        providerKind: input.providerKind,
        providerRef: providerBinding.providerRef,
        webhookEndpointId: providerBinding.webhookEndpointId,
        sourceKey: normalizedSourceKey,
        description: sourceDescription,
        recommendedUsage: input.recommendedUsage?.trim() || "",
        payloadSchema: JSON.stringify(input.payloadSchema || {}),
        examplePayload: JSON.stringify(input.examplePayload || {}),
        metadata: JSON.stringify(input.metadata || {}),
      },
      trx
    )
  })

  const created = await getAutomationEventSource(workspaceId, sourceId)
  if (!created) {
    throw new Error(`Automation event source ${sourceId} was not persisted`)
  }
  return created
}

export async function updateAutomationEventSource(
  workspaceId: string,
  eventSourceId: string,
  operator: AutomationOperatorInput,
  input: UpdateAutomationEventSourceInput
) {
  const existing = await getAutomationEventSource(workspaceId, eventSourceId)
  if (!existing) {
    throw new AutomationDomainError(404, "Automation event source not found")
  }

  if (
    existing.providerKind === "integration" &&
    input.providerRef !== undefined
  ) {
    throw new AutomationDomainError(
      400,
      "integration event sources do not support providerRef updates"
    )
  }

  const providerBinding =
    existing.providerKind === "integration"
      ? {
          providerRef: existing.providerRef || null,
          webhookEndpointId: null,
        }
      : await validateAutomationEventSourceProvider(
          workspaceId,
          existing.providerKind,
          input.providerRef !== undefined
            ? input.providerRef
            : existing.providerRef
        )
  const nextStatus = input.status || existing.status

  // display_name + status live on the workspace_resources ROOT (the fold moved
  // them off the automation_event_sources detail table); persist them there.
  await updateWorkspaceResourceRootDefault({
    id: eventSourceId,
    displayName: input.name?.trim() || existing.name,
    status: nextStatus,
  })
  await updateAutomationEventSourceRow({
    workspaceId,
    eventSourceId,
    values: {
      providerRef: providerBinding.providerRef,
      webhookEndpointId: providerBinding.webhookEndpointId,
      integrationBindingId: existing.integration?.bindingId || null,
      sourceKey: existing.sourceKey,
      description:
        input.description !== undefined
          ? input.description.trim()
          : existing.description,
      recommendedUsage:
        input.recommendedUsage !== undefined
          ? input.recommendedUsage.trim()
          : existing.recommendedUsage || "",
      payloadSchema: JSON.stringify(
        input.payloadSchema !== undefined
          ? input.payloadSchema
          : existing.payloadSchema
      ),
      examplePayload: JSON.stringify(
        input.examplePayload !== undefined
          ? input.examplePayload
          : existing.examplePayload
      ),
      metadata: JSON.stringify(
        input.metadata !== undefined ? input.metadata : existing.metadata
      ),
    },
  })

  const integrationStatusChanged =
    existing.providerKind === "integration" &&
    existing.integration?.bindingId &&
    existing.integration.ingressKind === "webhook" &&
    existing.status !== nextStatus &&
    (((existing.status === "active" || existing.status === "deprecated") &&
      (nextStatus === "disabled" || nextStatus === "archived")) ||
      ((existing.status === "disabled" || existing.status === "archived") &&
        (nextStatus === "active" || nextStatus === "deprecated")))

  if (integrationStatusChanged) {
    await reconcileIntegrationBindingWebhook(existing.integration!.bindingId!)
  }

  if (
    (nextStatus === "disabled" || nextStatus === "archived") &&
    existing.status !== nextStatus
  ) {
    await pauseAutomationRulesForEventSource(
      eventSourceId,
      `Event source ${eventSourceId} is ${nextStatus}`
    )
  }

  const updated = await getAutomationEventSource(workspaceId, eventSourceId)
  if (!updated) {
    throw new Error(
      `Automation event source ${eventSourceId} was not found after update`
    )
  }
  return updated
}

export async function archiveAutomationEventSource(
  workspaceId: string,
  eventSourceId: string,
  operator: AutomationOperatorInput
) {
  const existing = await getAutomationEventSource(workspaceId, eventSourceId)
  if (!existing) {
    throw new AutomationDomainError(404, "Automation event source not found")
  }

  await setAutomationEventSourceStatus({
    workspaceId,
    eventSourceId,
    status: "archived",
  })

  if (
    existing.providerKind === "integration" &&
    existing.integration?.ingressKind === "webhook" &&
    existing.integration.bindingId
  ) {
    await reconcileIntegrationBindingWebhook(existing.integration.bindingId)
  }

  await pauseAutomationRulesForEventSource(
    eventSourceId,
    `Event source ${eventSourceId} was archived`
  )
}

export async function createAutomationWebhookEndpoint(
  workspaceId: string,
  createdByWorkspaceMemberId: string,
  params: {
    name: string
    metadata?: Record<string, unknown>
  }
): Promise<AutomationWebhookEndpointCreateResult> {
  const secret = generateSecret()
  const row = await insertAutomationWebhookEndpointReturningRow({
    id: uuidv4(),
    workspaceId,
    name: params.name.trim(),
    status: "active",
    pathToken: crypto.randomBytes(18).toString("hex"),
    secretCiphertext: encrypt(secret),
    secretHint: secretHint(secret),
    metadata: params.metadata || {},
    createdByWorkspaceMemberId,
  })

  return {
    endpoint: presentWebhookEndpoint(
      normalizeAutomationWebhookEndpointRow(row)
    ),
    secret,
  }
}

export async function listAutomationWebhookEndpoints(workspaceId: string) {
  const rows = await listAutomationWebhookEndpointRows(workspaceId)
  return rows.map(normalizeAutomationWebhookEndpointRow)
}
