import {
  DEFAULT_CONVERSATION_TYPE_MASK,
  actorRef,
  conversationRef,
  maskAllowsConversationTypeKey,
  normalizeConversationTypeMask,
  remoteAgentRef,
  resolveConversationTypeKey,
  resolveEffectiveConversationTypeMask,
  resolveNarrowedConversationTypeMask,
  subjectScopeLabel,
  workspaceMemberRef,
  workspaceRef,
  type AvailableSkillSummary,
  type CapabilityAccessTarget,
  type RuntimeBindingScope,
  type ScopedSubjectTarget,
  type WorkspaceResourceGrantTargetInput,
} from "@synapse/shared"
import { ACCESS_ACTIONS } from "../../access/actions.js"
import { insertWorkspaceResourceGrant } from "../../workspace-resources/grant-storage.js"
import { type Executor } from "../../../infrastructure/database/kysely.js"
import {
  loadSkillSnapshotFilesMap,
  loadInstalledSkillRows,
  getInstalledSkillRowForWorkspace,
  loadGrantsBySkillIds,
  findSkillIdsByBindingFilter as findSkillIdsByBindingFilterRepo,
} from "../repo.js"
import {
  getWorkspaceCapabilityConversationTypeMask,
  getWorkspaceCapabilityConversationTypePolicyMap,
} from "../../capabilities/conversation-type-policies.js"
import { type AutomationEventSourceGrantTarget } from "../../access/grant-target.js"
import { resolveAccessGrantTarget } from "../../access/access-target-resolver.js"
import { upsertAccessSubjectOn } from "../../access/subject-registry.js"
import { buildSyntheticSkillFilesFromSnapshot } from "../mirror-import.js"
import {
  presentSkillAccessGrant,
  type InstalledSkillPresentationRecord,
} from "../presenter.js"
import type {
  InstalledSkillRow,
  SkillAccessRow,
  SkillSnapshotFileRow,
  VisibleSkillRow,
} from "../repo.types.js"
import {
  type SkillAccessSuggestion,
  type SkillScopeTarget,
  type SkillUseScope,
  SkillError,
  scopedTargetFromSkillUseScope,
  skillUseScopeFromTarget,
  normalizeScopeTarget,
  frontmatterFromSnapshotRow,
  bodyBlocksFromSnapshotRow,
  descriptionBlockFromSnapshotRow,
} from "./shared.js"

export function resolvePublicUseScope(
  row: SkillAccessRow
): SkillAccessSuggestion {
  if (row.bindScope === "actor" && row.conversationId) {
    return "actor_conversation"
  }
  if (row.bindScope === "remote_agent" && row.conversationId) {
    return "remote_agent_conversation"
  }
  switch (row.bindScope) {
    case "workspace":
    case "conversation":
    case "actor":
    case "remote_agent":
      return row.bindScope
    case "workspace_member":
      // workspace_member-scoped skill bindings are individual approvals.
      // For UI grouping purposes treat them as workspace-level visibility.
      return "workspace"
    default:
      return "workspace"
  }
}

export function skillAccessCreatedAtMs(row: SkillAccessRow): number {
  return row.createdAt.getTime()
}

export function compareBindingPriority(
  left: SkillAccessRow,
  right: SkillAccessRow
) {
  const statusOrder: Record<SkillAccessRow["status"], number> = {
    active: 0,
    revoked: 1,
  }
  const scopeOrder: Record<RuntimeBindingScope, number> = {
    actor: 0,
    remote_agent: 0,
    workspace_member: 2,
    conversation: 3,
    workspace: 4,
  }

  if (statusOrder[left.status] !== statusOrder[right.status]) {
    return statusOrder[left.status] - statusOrder[right.status]
  }
  if (scopeOrder[left.bindScope] !== scopeOrder[right.bindScope]) {
    return scopeOrder[left.bindScope] - scopeOrder[right.bindScope]
  }
  return skillAccessCreatedAtMs(right) - skillAccessCreatedAtMs(left)
}

export function compareVisibleBindingPriority(
  left: SkillAccessRow,
  right: SkillAccessRow
) {
  const statusOrder: Record<SkillAccessRow["status"], number> = {
    active: 0,
    revoked: 1,
  }
  const scopeOrder: Record<RuntimeBindingScope, number> = {
    actor: 0,
    remote_agent: 0,
    workspace_member: 2,
    conversation: 3,
    workspace: 4,
  }

  if (statusOrder[left.status] !== statusOrder[right.status]) {
    return statusOrder[left.status] - statusOrder[right.status]
  }
  if (scopeOrder[left.bindScope] !== scopeOrder[right.bindScope]) {
    return scopeOrder[left.bindScope] - scopeOrder[right.bindScope]
  }
  return skillAccessCreatedAtMs(right) - skillAccessCreatedAtMs(left)
}

export function selectInitialSkillGrant(accessRows: SkillAccessRow[]) {
  const activeRows = accessRows.filter((row) => row.status === "active")
  return [...activeRows].sort(
    (left, right) =>
      skillAccessCreatedAtMs(left) - skillAccessCreatedAtMs(right)
  )[0]
}

export function matchesScopeTarget(
  binding: SkillAccessRow,
  filter?: SkillScopeTarget
) {
  if (!filter) {
    return true
  }
  return (
    binding.bindScope === filter.bindScope &&
    binding.actorId === filter.actorId &&
    binding.conversationId === filter.conversationId &&
    // Round 13 review (P3): comparing only (bind_scope, actor_id,
    // conversation_id) means two grants on the same skill with
    // different workspace_member targets (A vs B) both match a query
    // for A and the preferred-binding selection is arbitrary. Same
    // hazard exists for remote_agent grants — bring both ids into the
    // discriminator now so a future remote_agent list filter doesn't
    // repeat the same bug.
    binding.workspaceMemberId === filter.workspaceMemberId &&
    binding.remoteAgentId === filter.remoteAgentId
  )
}

export function resolveInstalledSkillSourceConversationTypeMask(
  row: InstalledSkillRow
) {
  return row.sourceDefaultConversationTypeMask || DEFAULT_CONVERSATION_TYPE_MASK
}

export function resolveInstalledSkillEffectiveConversationTypeMask(row: {
  workspaceConversationTypeMask: number
  conversationTypeMaskOverride: number | null
}) {
  return resolveNarrowedConversationTypeMask(
    row.workspaceConversationTypeMask,
    row.conversationTypeMaskOverride
  )
}

/**
 * Collapse the label switch into a direct
 * call to readAutomationEventSourceAccessGrantTarget. The old switch fell back to
 * `workspace` for any unrecognized `bind_scope`. The mapper feeds into
 * `validateConversationScopedAccessTarget` and
 * `assertGrantConversationTypeOverrideAllowed` from
 * updateInstalledSkill / updateInstalledSkillGrant — so a
 * remote_agent grant being updated would silently
 * decode as workspace, skipping the conversation-scoped policy check
 * and the active-participant check.
 *
 * The row at runtime carries the bindingRowSelectFor `subject_kind` +
 * `subject_*_via_join` + `scope_kind` + `scope_*_via_join` projection
 * that readAutomationEventSourceAccessGrantTarget needs (loadGrantsBySkillIds runs
 * the full SELECT). SkillAccessRow's type doesn't expose those fields,
 * hence the `as any` cast.
 */
export function skillBindingToAccessTarget(
  binding: SkillAccessRow,
  _fallbackWorkspaceId: string
): WorkspaceResourceGrantTargetInput {
  switch (binding.bindScope) {
    case "workspace":
      return { subject: workspaceRef(binding.workspaceId) }
    case "workspace_member":
      if (!binding.workspaceMemberId) {
        throw new Error(
          "workspace_member skill binding missing workspace_member_id"
        )
      }
      return { subject: workspaceMemberRef(binding.workspaceMemberId) }
    case "conversation":
      if (!binding.conversationId) {
        throw new Error("conversation skill binding missing conversation_id")
      }
      return { subject: conversationRef(binding.conversationId) }
    case "actor":
      if (!binding.actorId) {
        throw new Error("actor skill binding missing actor_id")
      }
      return {
        subject: actorRef(binding.actorId),
        ...(binding.conversationId
          ? { scope: conversationRef(binding.conversationId) }
          : {}),
      }
    case "remote_agent":
      if (!binding.remoteAgentId) {
        throw new Error("remote_agent skill binding missing remote_agent_id")
      }
      return {
        subject: remoteAgentRef(binding.remoteAgentId),
        ...(binding.conversationId
          ? { scope: conversationRef(binding.conversationId) }
          : {}),
      }
  }
}

export function buildAvailableSkillPayload(
  row: VisibleSkillRow
): AvailableSkillSummary {
  return {
    instanceId: row.skillId,
    packageId: row.skillId,
    revisionId: row.currentSkillVersionId,
    name: row.displayName,
    description: row.description,
    version: row.sourceVersionValue || `local-${row.currentVersion}`,
    accessTarget: visibleRowToAccessTarget(row),
    sourcePackageSlug: row.sourceSlug || undefined,
    sourceKind: "installed",
  }
}

export function visibleRowToAccessTarget(
  row: VisibleSkillRow
): WorkspaceResourceGrantTargetInput {
  switch (row.accessBindScope) {
    case "workspace":
      return { subject: workspaceRef(row.workspaceId) }
    case "workspace_member":
      return row.workspaceMemberId
        ? { subject: workspaceMemberRef(row.workspaceMemberId) }
        : { subject: workspaceRef(row.workspaceId) }
    case "actor":
      return row.actorId
        ? {
            subject: actorRef(row.actorId),
            ...(row.conversationId
              ? { scope: conversationRef(row.conversationId) }
              : {}),
          }
        : { subject: workspaceRef(row.workspaceId) }
    case "remote_agent":
      return row.remoteAgentId
        ? {
            subject: remoteAgentRef(row.remoteAgentId),
            ...(row.conversationId
              ? { scope: conversationRef(row.conversationId) }
              : {}),
          }
        : { subject: workspaceRef(row.workspaceId) }
    case "conversation":
      return row.conversationId
        ? { subject: conversationRef(row.conversationId) }
        : { subject: workspaceRef(row.workspaceId) }
    default:
      return { subject: workspaceRef(row.workspaceId) }
  }
}

// D3: legacy `legacyCapabilityAccessTargetOrThrow` / `legacyAccessGrantTargetOrThrow`
// helpers removed — all CapabilityAccessTarget values are now ScopedSubjectTarget.

export function buildSkillAccessRow(row: SkillAccessRow): SkillAccessRow {
  const target = skillBindingToAccessTarget(row, row.workspaceId)
  const label = subjectScopeLabel(target)
  let bindScope: RuntimeBindingScope
  switch (label) {
    case "workspace":
    case "workspace_member":
    case "conversation":
    case "actor":
    case "remote_agent":
      bindScope = label
      break
    default:
      bindScope = "workspace"
  }
  const actorId =
    target.subject.kind === "actor"
      ? (target.subject as { actorId: string }).actorId
      : null
  const remoteAgentId =
    target.subject.kind === "remote_agent"
      ? (target.subject as { remoteAgentId: string }).remoteAgentId
      : null
  const conversationIdFromSubject =
    target.subject.kind === "conversation"
      ? (target.subject as { conversationId: string }).conversationId
      : null
  const conversationId =
    target.scope?.kind === "conversation"
      ? (target.scope as { conversationId: string }).conversationId
      : conversationIdFromSubject
  const workspaceMemberId =
    target.subject.kind === "workspace_member"
      ? (target.subject as { workspaceMemberId: string }).workspaceMemberId
      : null
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    skillId: row.skillId,
    bindScope: bindScope,
    conversationId: conversationId,
    actorId: actorId,
    remoteAgentId: remoteAgentId,
    workspaceMemberId: workspaceMemberId,
    conversationTypeMaskOverride: row.conversationTypeMaskOverride,
    status: row.status,
    source: row.source as SkillAccessRow["source"],
    createdByWorkspaceMemberId: row.createdByWorkspaceMemberId,
    reason: row.reason,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
  }
}

export async function loadGrantsBySkillIdsForContext(
  skillIds: string[],
  context: {
    contextWorkspaceId: string
    workspaceMemberId?: string
    actorId?: string
    remoteAgentId?: string
    conversationId?: string
  }
) {
  if (skillIds.length === 0) return new Map<string, SkillAccessRow[]>()
  const bindings = await loadGrantsBySkillIds(skillIds)

  const map = new Map<string, SkillAccessRow[]>()
  for (const [skillId, rows] of bindings.entries()) {
    const filtered = rows.filter((row) => {
      switch (row.bindScope) {
        case "workspace":
          return true
        case "workspace_member":
          return row.workspaceMemberId === (context.workspaceMemberId || null)
        case "conversation":
          return row.conversationId === (context.conversationId || null)
        case "actor":
          return (
            row.actorId === (context.actorId || null) &&
            (!row.conversationId ||
              row.conversationId === (context.conversationId || null))
          )
        case "remote_agent":
          return (
            row.remoteAgentId === (context.remoteAgentId || null) &&
            (!row.conversationId ||
              row.conversationId === (context.conversationId || null))
          )
      }
    })
    if (filtered.length > 0) {
      map.set(skillId, filtered)
    }
  }
  return map
}

export async function listSkillAccessRows(
  skillId: string,
  includeRevoked = false
) {
  const rows = await loadGrantsBySkillIds([skillId], includeRevoked)
  return rows.get(skillId) || []
}

export async function loadInstalledSkillForUpdate(
  workspaceId: string,
  skillId: string
) {
  const rows = await loadInstalledSkillRows({
    workspaceId,
    skillIds: [skillId],
  })
  return rows[0] || null
}

export async function loadInstalledSkillById(skillId: string) {
  const rows = await loadInstalledSkillRows({
    skillIds: [skillId],
  })
  return rows[0] || null
}

export async function chooseBindingMap(
  skillIds: string[],
  filters?: {
    accessTargetType?: SkillUseScope
    actorId?: string
    remoteAgentId?: string
    workspaceMemberId?: string
    conversationId?: string
  }
) {
  const bindingsBySkillId = await loadGrantsBySkillIds(skillIds)
  const preferredTarget = filters?.accessTargetType
    ? normalizeScopeTarget({
        useScope: filters.accessTargetType,
        actorId: filters.actorId,
        remoteAgentId: filters.remoteAgentId,
        workspaceMemberId: filters.workspaceMemberId,
        conversationId: filters.conversationId,
      })
    : undefined

  const map = new Map<string, SkillAccessRow | undefined>()
  for (const skillId of skillIds) {
    const candidates = bindingsBySkillId.get(skillId) || []
    const matching = preferredTarget
      ? candidates.filter((binding) =>
          matchesScopeTarget(binding, preferredTarget)
        )
      : candidates
    const chosen = [...(matching.length > 0 ? matching : candidates)].sort(
      compareBindingPriority
    )[0]
    map.set(skillId, chosen)
  }

  return map
}

export async function findSkillIdsByBindingFilter(params: {
  workspaceId: string
  accessTargetType?: SkillUseScope
  actorId?: string
  remoteAgentId?: string
  workspaceMemberId?: string
  conversationId?: string
}) {
  if (
    !params.accessTargetType &&
    !params.actorId &&
    !params.remoteAgentId &&
    !params.workspaceMemberId &&
    !params.conversationId
  ) {
    return null
  }

  const target = params.accessTargetType
    ? await resolveAccessGrantTarget({
        workspaceId: params.workspaceId,
        target: scopedTargetFromSkillUseScope({
          useScope: params.accessTargetType,
          workspaceId: params.workspaceId,
          actorId: params.actorId,
          remoteAgentId: params.remoteAgentId,
          workspaceMemberId: params.workspaceMemberId,
          conversationId: params.conversationId,
        }),
      })
    : null

  return findSkillIdsByBindingFilterRepo({
    workspaceId: params.workspaceId,
    resolvedTarget: target,
    actorId: params.actorId,
    remoteAgentId: params.remoteAgentId,
    workspaceMemberId: params.workspaceMemberId,
    conversationId: params.conversationId,
  })
}

export async function ensureSkillBinding(
  client: Executor,
  input: {
    skillId: string
    workspaceId: string
    target: SkillScopeTarget
    createdByWorkspaceMemberId?: string
  }
) {
  const grantTarget = await resolveAccessGrantTarget({
    workspaceId: input.workspaceId,
    target: scopedTargetFromSkillUseScope({
      useScope: input.target.useScope,
      workspaceId: input.workspaceId,
      actorId: input.target.actorId || undefined,
      remoteAgentId: input.target.remoteAgentId || undefined,
      workspaceMemberId: input.target.workspaceMemberId || undefined,
      conversationId: input.target.conversationId || undefined,
    }),
  })
  const existingRows = await loadGrantsBySkillIds([input.skillId])
  const existingBinding = (existingRows.get(input.skillId) || []).find((row) =>
    matchesScopeTarget(
      row,
      normalizeScopeTarget({
        useScope: input.target.useScope,
        actorId: input.target.actorId,
        remoteAgentId: input.target.remoteAgentId,
        workspaceMemberId: input.target.workspaceMemberId,
        conversationId: input.target.conversationId,
      })
    )
  )

  if (existingBinding) {
    return {
      bindingId: existingBinding.id,
    }
  }

  const inserted = await insertWorkspaceResourceGrant(client as any, {
    workspaceId: input.workspaceId,
    workspaceResourceId: input.skillId,
    target: grantTarget,
    permissions: ["use"],
    createdByWorkspaceMemberId: input.createdByWorkspaceMemberId || null,
  })

  return {
    bindingId: inserted.id,
  }
}

export async function getInstalledSkillRecord(
  workspaceId: string,
  installedSkillId: string
): Promise<InstalledSkillPresentationRecord> {
  const row = await loadInstalledSkillForUpdate(workspaceId, installedSkillId)
  if (!row) {
    throw new SkillError(404, "Installed skill not found")
  }

  const [bindingMap, fileMap] = await Promise.all([
    chooseBindingMap([installedSkillId]),
    loadSkillSnapshotFilesMap([row.currentSnapshotId]),
  ])
  const workspaceConversationTypeMask =
    await getWorkspaceCapabilityConversationTypeMask(
      row.workspaceId,
      "installed_skill"
    )

  return {
    id: row.skillId,
    row,
    binding: bindingMap.get(installedSkillId),
    workspaceConversationTypeMask,
    files: fileMap.get(row.currentSnapshotId) || [],
  }
}
