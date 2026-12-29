// Integration-backed automation event sources and webhook binding reconciliation.

import crypto from "node:crypto"
import { v4 as uuidv4 } from "uuid"
import type {
  AutomationEventSourceIntegration,
  AutomationIntegrationProvider,
} from "@synapse/shared"
import { SUBJECT_KIND, WORKSPACE_RESOURCE_KIND } from "@synapse/shared"
import { encrypt } from "../../../infrastructure/crypto/index.js"
import { type DatabaseTransaction } from "../../../infrastructure/database/kysely.js"
import {
  insertAutomationEventSourceRow,
  insertIntegrationBindingRow,
  insertWebhookEndpointRow,
  listActiveIntegrationSourceKeysForBinding as listActiveIntegrationSourceKeysForBindingRepo,
  selectAutomationIntegrationBindingRow,
  selectExistingAutomationIntegrationBindingRow,
  selectIntegrationEventSourceReuseRow,
  softDeleteAutomationEventSource,
  updateAutomationEventSourceRow,
  updateIntegrationBindingExternalSubscriptionId,
  updateIntegrationBindingTargetLabel,
  updateWebhookEndpointStatus,
  withAutomationTransaction,
} from "../repo.js"
import {
  buildIntegrationEventSourceTemplate,
  getIntegrationInstallation,
  integrationWebhookCallbackUrl,
  registerIntegrationWebhook,
  unregisterIntegrationWebhook,
  updateIntegrationWebhook,
} from "../integrations.js"
import {
  insertWorkspaceResourceRoot,
  updateWorkspaceResourceRootDefault,
} from "../../workspace-resources/repo.js"
import { upsertAccessSubjectOnTrx } from "../../access/subject-registry.js"
import type { AutomationIntegrationBindingRow } from "../repo.types.js"
import {
  AutomationDomainError,
  generateSecret,
  getAutomationEventSource,
  loadAutomationWebhookEndpointSecret,
  secretHint,
  type AutomationCreatorInput,
  type AutomationEventSourceIntegrationInput,
  type CreateAutomationEventSourceInput,
} from "./shared.js"

async function getAutomationIntegrationBinding(bindingId: string) {
  return selectAutomationIntegrationBindingRow(bindingId)
}

function integrationEndpointName(
  provider: AutomationIntegrationProvider,
  targetLabel: string
) {
  return `${provider === "github" ? "GitHub" : "GitLab"} ${targetLabel} Endpoint`
}

function integrationWebhookName(
  provider: AutomationIntegrationProvider,
  targetLabel: string
) {
  return `${provider === "github" ? "GitHub" : "GitLab"} Events: ${targetLabel}`
}

function mapIntegrationBindingToSourceIntegration(
  binding: AutomationIntegrationBindingRow
): AutomationEventSourceIntegration {
  return {
    bindingId: binding.id,
    installationId: binding.installation_id,
    provider: binding.provider,
    ingressKind: binding.ingress_kind,
    targetKind: binding.target_kind,
    targetId: binding.target_id,
    targetLabel: binding.target_label,
    endpointId: binding.webhook_endpoint_id || undefined,
    externalSubscriptionId: binding.external_subscription_id || undefined,
  }
}

async function ensureAutomationIntegrationBinding(params: {
  workspaceId: string
  creator: AutomationCreatorInput
  installation: Awaited<ReturnType<typeof getIntegrationInstallation>>
  integration: AutomationEventSourceIntegrationInput
}) {
  const ingressKind = params.integration.ingressKind || "webhook"
  const targetId = params.integration.targetId.trim()
  const targetLabel = params.integration.targetLabel?.trim() || targetId
  const existing = await selectExistingAutomationIntegrationBindingRow({
    workspaceId: params.workspaceId,
    installationId: params.installation.id,
    provider: params.integration.provider,
    ingressKind,
    targetKind: params.integration.targetKind,
    targetId,
  })
  if (existing) {
    if (existing.target_label !== targetLabel) {
      await updateIntegrationBindingTargetLabel(existing.id, targetLabel)
      return getAutomationIntegrationBinding(existing.id)
    }
    return existing
  }

  const bindingId = uuidv4()
  const endpointId = ingressKind === "webhook" ? uuidv4() : null
  const pathToken =
    ingressKind === "webhook" ? crypto.randomBytes(18).toString("hex") : null
  const secret = ingressKind === "webhook" ? generateSecret() : null

  await withAutomationTransaction(async (trx) => {
    if (endpointId && pathToken && secret) {
      await insertWebhookEndpointRow(trx, {
        id: endpointId,
        workspaceId: params.workspaceId,
        name: integrationEndpointName(params.integration.provider, targetLabel),
        status: "disabled",
        pathToken: pathToken,
        secretCiphertext: encrypt(secret),
        secretHint: secretHint(secret),
        metadata: JSON.stringify({
          managedBy: "integration_binding",
          integrationProvider: params.integration.provider,
          integrationTargetKind: params.integration.targetKind,
          integrationTargetId: targetId,
          integrationTargetLabel: targetLabel,
        }),
        createdByWorkspaceMemberId: params.creator.workspaceMemberId || null,
      })
    }

    await insertIntegrationBindingRow(trx, {
      id: bindingId,
      workspaceId: params.workspaceId,
      installationId: params.installation.id,
      provider: params.integration.provider,
      ingressKind: ingressKind,
      targetKind: params.integration.targetKind,
      targetId: targetId,
      targetLabel: targetLabel,
      webhookEndpointId: endpointId,
      externalSubscriptionId: null,
      metadata: JSON.stringify({
        integrationProvider: params.integration.provider,
        integrationTargetKind: params.integration.targetKind,
      }),
    })
  })

  return getAutomationIntegrationBinding(bindingId)
}

async function listActiveIntegrationSourceKeysForBinding(bindingId: string) {
  return listActiveIntegrationSourceKeysForBindingRepo(bindingId)
}

export async function reconcileIntegrationBindingWebhook(
  bindingId: string
): Promise<AutomationIntegrationBindingRow | null> {
  const binding = await getAutomationIntegrationBinding(bindingId)
  if (!binding) {
    return null
  }
  if (binding.ingress_kind !== "webhook" || !binding.webhook_endpoint_id) {
    return binding
  }

  const sourceKeys = await listActiveIntegrationSourceKeysForBinding(binding.id)
  const { endpoint, secret } = await loadAutomationWebhookEndpointSecret(
    binding.webhook_endpoint_id
  )
  const integration = mapIntegrationBindingToSourceIntegration(binding)

  if (sourceKeys.length === 0) {
    if (binding.external_subscription_id) {
      const installation = await getIntegrationInstallation(
        binding.workspace_id,
        binding.installation_id,
        binding.provider,
        { allowInactive: true }
      )
      await unregisterIntegrationWebhook({
        installation,
        integration,
      })
    }
    await updateIntegrationBindingExternalSubscriptionId(binding.id, null)
    await updateWebhookEndpointStatus(endpoint.id, "disabled")
    return getAutomationIntegrationBinding(binding.id)
  }

  const installation = await getIntegrationInstallation(
    binding.workspace_id,
    binding.installation_id,
    binding.provider,
    { allowInactive: true }
  )
  const callbackUrl = integrationWebhookCallbackUrl(endpoint.pathToken)
  const name = integrationWebhookName(binding.provider, binding.target_label)
  const description = `Managed ${binding.provider} automation webhook for ${binding.target_label}.`
  let externalSubscriptionId = binding.external_subscription_id || null

  if (externalSubscriptionId) {
    try {
      await updateIntegrationWebhook({
        installation,
        integration,
        sourceKeys,
        callbackUrl,
        secret,
        name,
        description,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!message.includes("404")) {
        throw error
      }
      externalSubscriptionId = await registerIntegrationWebhook({
        installation,
        sourceKeys,
        targetKind: binding.target_kind,
        targetId: binding.target_id,
        targetLabel: binding.target_label,
        callbackUrl,
        secret,
        name,
        description,
      })
    }
  } else {
    externalSubscriptionId = await registerIntegrationWebhook({
      installation,
      sourceKeys,
      targetKind: binding.target_kind,
      targetId: binding.target_id,
      targetLabel: binding.target_label,
      callbackUrl,
      secret,
      name,
      description,
    })
  }

  await updateIntegrationBindingExternalSubscriptionId(
    binding.id,
    externalSubscriptionId
  )
  await updateWebhookEndpointStatus(endpoint.id, "active")
  return getAutomationIntegrationBinding(binding.id)
}

/**
 * §4.1: resolve the (ownerSubjectId, createdBySubjectId) pair for a new
 * automation event-source root row. owner = the creating member's subject when
 * member-created (else null for actor/session-created sources); creator = the
 * member subject when present, otherwise the actor subject (NOT NULL — there is
 * always a member or actor creator). Subjects are minted on the same trx so the
 * root insert commits atomically with them.
 */
export async function resolveAutomationEventSourceRootSubjects(
  trx: DatabaseTransaction,
  creator: AutomationCreatorInput
): Promise<{ ownerSubjectId: string | null; createdBySubjectId: string }> {
  const ownerSubjectId = creator.workspaceMemberId
    ? await upsertAccessSubjectOnTrx(trx, {
        kind: SUBJECT_KIND.WORKSPACE_MEMBER,
        workspaceMemberId: creator.workspaceMemberId,
      })
    : null
  let createdBySubjectId = ownerSubjectId
  if (!createdBySubjectId) {
    if (!creator.actorId) {
      throw new AutomationDomainError(
        400,
        "automation event source creator must be a workspace member or actor"
      )
    }
    createdBySubjectId = await upsertAccessSubjectOnTrx(trx, {
      kind: SUBJECT_KIND.ACTOR,
      actorId: creator.actorId,
    })
  }
  return { ownerSubjectId, createdBySubjectId }
}

export async function createIntegrationAutomationEventSource(
  workspaceId: string,
  creator: AutomationCreatorInput,
  input: CreateAutomationEventSourceInput
) {
  if (!input.integration) {
    throw new AutomationDomainError(
      400,
      "integration event sources require integration configuration"
    )
  }
  const integration = input.integration

  const installation = await getIntegrationInstallation(
    workspaceId,
    integration.installationId,
    integration.provider
  )
  const normalizedSourceKey = input.sourceKey?.trim()
  if (!normalizedSourceKey) {
    throw new AutomationDomainError(
      400,
      "integration event sources require sourceKey"
    )
  }

  const binding = await ensureAutomationIntegrationBinding({
    workspaceId,
    creator,
    installation,
    integration,
  })
  if (!binding) {
    throw new AutomationDomainError(
      400,
      "Failed to resolve automation integration binding"
    )
  }

  const targetId = binding.target_id
  const targetLabel = binding.target_label
  const initialStatus = input.status || "active"
  const template = buildIntegrationEventSourceTemplate({
    provider: integration.provider,
    sourceKey: normalizedSourceKey,
    targetKind: integration.targetKind,
    targetId,
    targetLabel,
  })

  const existing = await selectIntegrationEventSourceReuseRow({
    workspaceId,
    bindingId: binding.id,
    sourceKey: normalizedSourceKey,
  })

  if (existing) {
    const nextStatus = input.status || "active"
    const reusedName = input.name?.trim() || template.name
    // §4.1: display_name + status live on the workspace_resources root now.
    // Clear any soft-delete tombstone: the reuse probe can match a previously
    // soft-deleted source (its unique slot is still occupied), so resurrecting
    // it must make it visible to *_live reads again instead of dead-ending.
    await updateWorkspaceResourceRootDefault({
      id: existing.id,
      displayName: reusedName,
      status: nextStatus,
      deletedAt: null,
    })
    await updateAutomationEventSourceRow({
      workspaceId,
      eventSourceId: existing.id,
      values: {
        description: input.description?.trim() || template.description,
        recommendedUsage:
          input.recommendedUsage?.trim() || template.recommendedUsage || "",
        payloadSchema: JSON.stringify(
          input.payloadSchema || template.payloadSchema || {}
        ),
        examplePayload: JSON.stringify(
          input.examplePayload || template.examplePayload || {}
        ),
        metadata: JSON.stringify({
          ...existing.metadata,
          ...(template.metadata || {}),
          ...(input.metadata || {}),
        }),
      },
    })

    if (
      binding.ingress_kind === "webhook" &&
      (((existing.status === "disabled" || existing.status === "archived") &&
        (nextStatus === "active" || nextStatus === "deprecated")) ||
        ((existing.status === "active" || existing.status === "deprecated") &&
          (nextStatus === "disabled" || nextStatus === "archived")))
    ) {
      await reconcileIntegrationBindingWebhook(binding.id)
    }

    const updated = await getAutomationEventSource(workspaceId, existing.id)
    if (!updated) {
      throw new Error(
        `Automation event source ${existing.id} was not found after reuse`
      )
    }
    return updated
  }

  const sourceId = uuidv4()
  const eventSourceName = input.name?.trim() || template.name
  await withAutomationTransaction(async (trx) => {
    // §4.1: the source's root row carries display_name/status/owner/creator;
    // it MUST be inserted first since automation_event_sources.id FK→
    // workspace_resources.id.
    const { ownerSubjectId, createdBySubjectId } =
      await resolveAutomationEventSourceRootSubjects(trx, creator)
    await insertWorkspaceResourceRoot(trx, {
      id: sourceId,
      workspaceId,
      kind: WORKSPACE_RESOURCE_KIND.AUTOMATION_EVENT_SOURCE,
      displayName: eventSourceName,
      status: initialStatus,
      ownerSubjectId,
      createdBySubjectId,
    })
    await insertAutomationEventSourceRow(
      {
        id: sourceId,
        workspaceId: workspaceId,
        providerKind: "integration",
        providerRef: null,
        webhookEndpointId: null,
        integrationBindingId: binding.id,
        sourceKey: normalizedSourceKey,
        description: input.description?.trim() || template.description,
        recommendedUsage:
          input.recommendedUsage?.trim() || template.recommendedUsage || "",
        payloadSchema: JSON.stringify(
          input.payloadSchema || template.payloadSchema || {}
        ),
        examplePayload: JSON.stringify(
          input.examplePayload || template.examplePayload || {}
        ),
        metadata: JSON.stringify({
          ...(template.metadata || {}),
          ...(input.metadata || {}),
        }),
      },
      trx
    )
  })

  try {
    if (
      binding.ingress_kind === "webhook" &&
      initialStatus !== "disabled" &&
      initialStatus !== "archived"
    ) {
      await reconcileIntegrationBindingWebhook(binding.id)
    }
  } catch (error) {
    // Saga compensating rollback: the just-created event source never became
    // usable. Soft-delete it (hard delete forbidden by sd_reject_delete); an
    // offline purge reclaims the tombstone later.
    await softDeleteAutomationEventSource(workspaceId, sourceId)
    throw error
  }

  const created = await getAutomationEventSource(workspaceId, sourceId)
  if (!created) {
    throw new Error(`Automation event source ${sourceId} was not persisted`)
  }
  return created
}
