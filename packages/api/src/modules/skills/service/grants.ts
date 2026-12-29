import {
  normalizeConversationTypeMask,
  resolveEffectiveConversationTypeMask,
  resolveNarrowedConversationTypeMask,
  subjectScopeLabel,
  workspaceRef,
  type CapabilityAccessTarget,
  type RuntimeBindingScope,
  type WorkspaceResourceGrantPermission,
} from "@synapse/shared"
import { ACCESS_ACTIONS } from "../../access/actions.js"
import { resolveAccessGrantTarget } from "../../access/access-target-resolver.js"
import { presentSkillAccessGrant } from "../presenter.js"
import type { SkillAccessRow } from "../repo.types.js"
import {
  withSkillsTransaction,
  updateInstalledSkillGrantConversationTypeMaskOverride,
  revokeWorkspaceResourceGrantDefault,
  validateConversationScopedAccessTargetDefault,
} from "../repo.js"
import {
  insertWorkspaceResourceGrant,
  listActiveWorkspaceResourceGrants,
} from "../../workspace-resources/grant-storage.js"
import { getWorkspaceCapabilityConversationTypeMask } from "../../capabilities/conversation-type-policies.js"
import {
  assertConversationTypeMaskWithinParent,
  assertGrantConversationTypeOverrideAllowed,
} from "../../access/policy.js"
import {
  type SkillAccessSuggestion,
  SkillError,
  normalizeScopeTarget,
} from "./shared.js"
import {
  listSkillAccessRows,
  loadInstalledSkillForUpdate,
  ensureSkillBinding,
  selectInitialSkillGrant,
  resolvePublicUseScope,
  resolveInstalledSkillSourceConversationTypeMask,
  resolveInstalledSkillEffectiveConversationTypeMask,
  skillBindingToAccessTarget,
} from "./bindings.js"

export async function getInstalledSkillGrantState(
  workspaceId: string,
  installedSkillId: string
) {
  const skillRow = await loadInstalledSkillForUpdate(
    workspaceId,
    installedSkillId
  )
  if (!skillRow) {
    throw new SkillError(404, "Installed skill not found")
  }

  const workspaceConversationTypeMask =
    await getWorkspaceCapabilityConversationTypeMask(
      skillRow.workspaceId,
      "installed_skill"
    )
  const accessRows = await listSkillAccessRows(installedSkillId)
  const grants = accessRows.map((row) =>
    presentSkillAccessGrant(row, {
      workspaceConversationTypeMask,
      instanceConversationTypeMaskOverride:
        skillRow.conversationTypeMaskOverride ?? null,
    })
  )
  const initialGrant = selectInitialSkillGrant(accessRows)
  const suggestedGrantScope = initialGrant
    ? resolvePublicUseScope(initialGrant)
    : ("workspace" as SkillAccessSuggestion)

  return {
    grants,
    summary: {
      requiredPermissions: [ACCESS_ACTIONS["installed_skill.use"].permission],
      suggestedAccessTargetType: suggestedGrantScope,
      sourceDefaultConversationTypeMask:
        resolveInstalledSkillSourceConversationTypeMask(skillRow),
      workspaceConversationTypeMask,
      conversationTypeMaskOverride:
        skillRow.conversationTypeMaskOverride ?? null,
      effectiveConversationTypeMask:
        resolveInstalledSkillEffectiveConversationTypeMask({
          workspaceConversationTypeMask,
          conversationTypeMaskOverride: skillRow.conversationTypeMaskOverride,
        }),
      reason: "Choose who can use this installed skill.",
      effectivePermissions:
        grants.length > 0
          ? [ACCESS_ACTIONS["installed_skill.use"].permission]
          : [],
      isVisible: grants.length > 0,
      isAuthorized: grants.length > 0,
      matchingGrantIds: grants.map((grant) => grant.id),
    },
  }
}

export async function createInstalledSkillGrant(input: {
  workspaceId: string
  installedSkillId: string
  accessTarget?: CapabilityAccessTarget
  conversationTypeMaskOverride?: number | null
  createdByWorkspaceMemberId?: string
  reason?: string
}) {
  const skillRow = await loadInstalledSkillForUpdate(
    input.workspaceId,
    input.installedSkillId
  )
  if (!skillRow) {
    throw new SkillError(404, "Installed skill not found")
  }
  const workspaceConversationTypeMask =
    await getWorkspaceCapabilityConversationTypeMask(
      skillRow.workspaceId,
      "installed_skill"
    )

  const accessRows = await listSkillAccessRows(input.installedSkillId)
  const initialGrant = selectInitialSkillGrant(accessRows)
  const accessTargetInput =
    input.accessTarget ||
    (initialGrant
      ? skillBindingToAccessTarget(initialGrant, input.workspaceId)
      : ({
          subject: workspaceRef(input.workspaceId),
        } satisfies CapabilityAccessTarget))

  const accessTarget = await resolveAccessGrantTarget({
    workspaceId: input.workspaceId,
    target: accessTargetInput,
  })
  const instanceConversationTypeMask = resolveNarrowedConversationTypeMask(
    workspaceConversationTypeMask,
    skillRow.conversationTypeMaskOverride ?? null
  )
  const effectiveConversationTypeMask =
    assertGrantConversationTypeOverrideAllowed({
      target: accessTarget,
      parentConversationTypeMask: instanceConversationTypeMask,
      conversationTypeMaskOverride: input.conversationTypeMaskOverride,
      buildError: (message) => new SkillError(400, message),
      invalidMaskMessage:
        "Skill access grant conversation policy must allow at least one conversation type from the installed skill policy.",
    })
  await validateConversationScopedAccessTargetDefault({
    target: accessTarget,
    effectiveConversationTypeMask,
    buildError: (message) => new SkillError(400, message),
  })

  // P2/P3 fix: include workspace_member_id in the dedupe key. Without it, two
  // different members both look like {workspace_member, null, null} and the
  // second grant is incorrectly treated as already-existing — silently
  // dropping the new member's binding.
  //
  // Round 9 review (P2): include remote_agent_id for the same reason. Two
  // remote_agent grants for different remote agents both have
  // bind_scope="remote_agent" and were silently deduped against each
  // other before this fix.
  const accessTargetLabel = subjectScopeLabel(accessTarget)
  const accessTargetActorId =
    accessTarget.subject.kind === "actor"
      ? (accessTarget.subject as { actorId: string }).actorId
      : null
  const accessTargetRemoteAgentId =
    accessTarget.subject.kind === "remote_agent"
      ? (accessTarget.subject as { remoteAgentId: string }).remoteAgentId
      : null
  const accessTargetConversationIdFromSubject =
    accessTarget.subject.kind === "conversation"
      ? (accessTarget.subject as { conversationId: string }).conversationId
      : null
  const accessTargetConversationId =
    accessTarget.scope?.kind === "conversation"
      ? (accessTarget.scope as { conversationId: string }).conversationId
      : accessTargetConversationIdFromSubject
  const accessTargetWorkspaceMemberId =
    accessTarget.subject.kind === "workspace_member"
      ? (accessTarget.subject as { workspaceMemberId: string })
          .workspaceMemberId
      : null
  const existing = accessRows.find(
    (row) =>
      row.status === "active" &&
      row.bindScope === accessTargetLabel &&
      row.actorId === accessTargetActorId &&
      row.remoteAgentId === accessTargetRemoteAgentId &&
      row.conversationId === accessTargetConversationId &&
      row.workspaceMemberId === accessTargetWorkspaceMemberId
  )
  if (existing) {
    return presentSkillAccessGrant(existing, {
      workspaceConversationTypeMask,
      instanceConversationTypeMaskOverride:
        skillRow.conversationTypeMaskOverride ?? null,
    })
  }

  const result = await withSkillsTransaction(async (client) => {
    const inserted = await insertWorkspaceResourceGrant(client as any, {
      workspaceId: input.workspaceId,
      workspaceResourceId: input.installedSkillId,
      target: accessTarget,
      permissions: ["use"],
      conversationTypeMaskOverride: input.conversationTypeMaskOverride ?? null,
      createdByWorkspaceMemberId: input.createdByWorkspaceMemberId || null,
      reason: input.reason || null,
    })
    return {
      accessRow: {
        id: inserted.id,
        workspaceId: inserted.workspaceId,
        skillId: inserted.workspaceResourceId,
        bindScope: accessTarget.subject.kind as RuntimeBindingScope,
        conversationId: accessTargetConversationId,
        actorId:
          accessTarget.subject.kind === "actor"
            ? accessTarget.subject.actorId
            : null,
        remoteAgentId:
          accessTarget.subject.kind === "remote_agent"
            ? accessTarget.subject.remoteAgentId
            : null,
        workspaceMemberId:
          accessTarget.subject.kind === "workspace_member"
            ? accessTarget.subject.workspaceMemberId
            : null,
        conversationTypeMaskOverride: inserted.conversationTypeMaskOverride,
        status: inserted.status,
        source: inserted.source,
        createdByWorkspaceMemberId: inserted.createdByWorkspaceMemberId,
        reason: inserted.reason,
        createdAt: inserted.createdAt,
        revokedAt: inserted.revokedAt,
      } satisfies SkillAccessRow,
    }
  })

  return presentSkillAccessGrant(result.accessRow, {
    workspaceConversationTypeMask,
    instanceConversationTypeMaskOverride:
      skillRow.conversationTypeMaskOverride ?? null,
  })
}

export async function updateInstalledSkillGrant(input: {
  workspaceId: string
  installedSkillId: string
  grantId: string
  conversationTypeMaskOverride?: number | null
}) {
  const skillRow = await loadInstalledSkillForUpdate(
    input.workspaceId,
    input.installedSkillId
  )
  if (!skillRow) {
    throw new SkillError(404, "Installed skill not found")
  }

  const workspaceConversationTypeMask =
    await getWorkspaceCapabilityConversationTypeMask(
      skillRow.workspaceId,
      "installed_skill"
    )
  const accessRows = await listSkillAccessRows(input.installedSkillId, true)
  const accessRow = accessRows.find((row) => row.id === input.grantId)
  if (!accessRow || accessRow.workspaceId !== input.workspaceId) {
    throw new SkillError(404, "Access grant not found")
  }
  const instanceConversationTypeMask = resolveNarrowedConversationTypeMask(
    workspaceConversationTypeMask,
    skillRow.conversationTypeMaskOverride ?? null
  )
  const accessRowTarget = skillBindingToAccessTarget(
    accessRow,
    input.workspaceId
  )
  const effectiveConversationTypeMask =
    assertGrantConversationTypeOverrideAllowed({
      target: accessRowTarget,
      parentConversationTypeMask: instanceConversationTypeMask,
      conversationTypeMaskOverride: input.conversationTypeMaskOverride,
      buildError: (message) => new SkillError(400, message),
      invalidMaskMessage:
        "Skill access grant conversation policy must allow at least one conversation type from the installed skill policy.",
    })
  await validateConversationScopedAccessTargetDefault({
    target: accessRowTarget,
    effectiveConversationTypeMask,
    buildError: (message) => new SkillError(400, message),
  })

  if (input.conversationTypeMaskOverride !== undefined) {
    await updateInstalledSkillGrantConversationTypeMaskOverride(
      input.grantId,
      input.workspaceId,
      input.conversationTypeMaskOverride
    )
  }

  const updatedRows = await listSkillAccessRows(input.installedSkillId)
  const updatedRow = updatedRows.find((row) => row.id === input.grantId)
  if (!updatedRow) {
    throw new SkillError(404, "Access grant not found")
  }

  return presentSkillAccessGrant(updatedRow, {
    workspaceConversationTypeMask,
    instanceConversationTypeMaskOverride:
      skillRow.conversationTypeMaskOverride ?? null,
  })
}

export async function revokeInstalledSkillGrant(input: {
  workspaceId: string
  installedSkillId: string
  grantId: string
}) {
  const accessRows = await listSkillAccessRows(input.installedSkillId, true)
  const accessRow = accessRows.find((row) => row.id === input.grantId)
  if (!accessRow || accessRow.workspaceId !== input.workspaceId) {
    throw new SkillError(404, "Access grant not found")
  }
  if (accessRow.status === "revoked") {
    return presentSkillAccessGrant(accessRow)
  }

  await revokeWorkspaceResourceGrantDefault(accessRow.id)

  return { success: true }
}
