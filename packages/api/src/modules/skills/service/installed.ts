import crypto from "node:crypto"
import {
  type AvailableSkillSummary,
  type CapabilityAccessTarget,
  type WorkspaceResourceGrantPermission,
  type CanonicalContentBlockInput,
} from "@synapse/shared"
import {
  insertWorkspaceResourceRoot,
  updateWorkspaceResourceRoot,
} from "../../workspace-resources/repo.js"
import {
  insertWorkspaceResourceGrant,
  revokeWorkspaceResourceGrantsForResource,
} from "../../workspace-resources/grant-storage.js"
import { resolveAccessGrantTarget } from "../../access/access-target-resolver.js"
import { assertConversationTypeMaskWithinParent } from "../../access/policy.js"
import {
  withSkillsTransaction,
  clientRunner,
  insertSkillSnapshot,
  insertInstalledSkillRecord,
  insertSkillVersionRecord,
  updateInstalledSkillContentState,
  updateInstalledSkillProfileState,
  updateInstalledSkillMarketplaceState,
  insertSkillSourceRefRecord,
  incrementSkillCatalogDownloadCount,
  markSkillSourceRefCustomized,
  updateSkillSourceRefVersion,
  loadSkillSnapshotFilesMap,
  getMarketplaceRowById,
  loadInstalledSkillRows,
  getInstalledSkillRowForWorkspace,
  validateConversationScopedAccessTargetDefault,
} from "../repo.js"
import {
  getWorkspaceCapabilityConversationTypeMask,
  getWorkspaceCapabilityConversationTypePolicyMap,
} from "../../capabilities/conversation-type-policies.js"
import {
  SKILL_ENTRY_PATH,
  buildSyntheticEntryFile,
  buildSkillMarkdown,
  normalizeSkillCommandName,
} from "../manifest.js"
import { buildPreparedSnapshotFromExistingData } from "../mirror-import.js"
import { type InstalledSkillPresentationRecord } from "../presenter.js"
import {
  type SkillAttachmentInput,
  type SkillUseScope,
  SkillError,
  sanitizeSlug,
  skillUseScopeFromTarget,
  normalizeSkillDescription,
  normalizeSkillAttachments,
  assertRequiredSkillFile,
  normalizeScopeTarget,
  descriptionBlockFromStored,
  renderSkillBlocksToText,
  normalizeWorkspaceSkillIconFileId,
  frontmatterFromSnapshotRow,
  bodyBlocksFromSnapshotRow,
  descriptionTextFromInput,
  buildPreparedSnapshotFromInput,
} from "./shared.js"
import {
  buildSkillAccessRow,
  listSkillAccessRows,
  skillBindingToAccessTarget,
  loadGrantsBySkillIdsForContext,
  loadInstalledSkillForUpdate,
  chooseBindingMap,
  findSkillIdsByBindingFilter,
  ensureSkillBinding,
  getInstalledSkillRecord,
} from "./bindings.js"

export async function createWorkspaceSkill(input: {
  workspaceId: string
  name: string
  description?: CanonicalContentBlockInput
  iconFileId?: string
  tags?: string[]
  attachmentFiles?: SkillAttachmentInput[]
  accessTarget?: CapabilityAccessTarget
  grants?: Array<{
    target: CapabilityAccessTarget
    permissions: WorkspaceResourceGrantPermission[]
    conversationTypeMaskOverride?: number | null
    reason?: string
  }>
  installedByWorkspaceMemberId?: string
}) {
  const name = input.name.trim()
  if (!name) {
    throw new SkillError(400, "Skill name is required")
  }

  const attachmentFiles = normalizeSkillAttachments(input.attachmentFiles)
  const preparedSnapshot = buildPreparedSnapshotFromInput({
    fallbackName: name,
    explicitName: name,
    explicitDescription: input.description,
    files: attachmentFiles,
  })
  const iconFileId = input.iconFileId
    ? await normalizeWorkspaceSkillIconFileId(
        input.iconFileId,
        input.workspaceId
      )
    : null
  // D3: input.accessTarget is now a ScopedSubjectTarget; collapse to the
  // legacy SkillUseScope label for downstream SkillScopeTarget bookkeeping.
  // Round 10 review (P2): also extract remoteAgentId so SkillScopeTarget
  // doesn't drop the remote_agent identity when the target subject is
  // a remote agent.
  // Round 11 review (P2): same for workspace_member — without this the
  // workspace_member skill grant path would crash in ensureSkillBinding.
  const accessTargetConversationIdFromSubject =
    input.accessTarget?.subject.kind === "conversation"
      ? (input.accessTarget.subject as { conversationId: string })
          .conversationId
      : null
  const target = input.accessTarget
    ? normalizeScopeTarget({
        useScope: skillUseScopeFromTarget(input.accessTarget),
        actorId:
          input.accessTarget.subject.kind === "actor"
            ? (input.accessTarget.subject as { actorId: string }).actorId
            : null,
        remoteAgentId:
          input.accessTarget.subject.kind === "remote_agent"
            ? (input.accessTarget.subject as { remoteAgentId: string })
                .remoteAgentId
            : null,
        workspaceMemberId:
          input.accessTarget.subject.kind === "workspace_member"
            ? (input.accessTarget.subject as { workspaceMemberId: string })
                .workspaceMemberId
            : null,
        conversationId:
          input.accessTarget.scope?.kind === "conversation"
            ? (input.accessTarget.scope as { conversationId: string })
                .conversationId
            : accessTargetConversationIdFromSubject,
      })
    : null

  const result = await withSkillsTransaction(async (client) => {
    const snapshotId = await insertSkillSnapshot(client, preparedSnapshot)
    const skillId = crypto.randomUUID()
    await insertWorkspaceResourceRoot(client, {
      id: skillId,
      workspaceId: input.workspaceId,
      kind: "installed_skill",
      displayName: preparedSnapshot.frontmatter.name,
      ownerWorkspaceMemberId: input.installedByWorkspaceMemberId || null,
      status: "active",
      conversationTypeMaskOverride: null,
    })
    const insertedSkillId = await insertInstalledSkillRecord(client, {
      id: skillId,
      iconFileId: iconFileId,
      tags: input.tags || [],
      currentVersion: 1,
      currentSnapshotId: snapshotId,
    })

    await insertSkillVersionRecord(client, {
      skillId: insertedSkillId,
      version: 1,
      skillSnapshotId: snapshotId,
      metadata: {},
      createdByWorkspaceMemberId: input.installedByWorkspaceMemberId || null,
    })

    if (input.grants?.length) {
      for (const grant of input.grants) {
        await insertWorkspaceResourceGrant(client as any, {
          workspaceId: input.workspaceId,
          workspaceResourceId: insertedSkillId,
          target: await resolveAccessGrantTarget({
            workspaceId: input.workspaceId,
            target: grant.target,
          }),
          permissions: grant.permissions,
          conversationTypeMaskOverride:
            grant.conversationTypeMaskOverride ?? null,
          createdByWorkspaceMemberId:
            input.installedByWorkspaceMemberId || null,
          reason: grant.reason ?? null,
        })
      }
    } else if (target) {
      await ensureSkillBinding(client, {
        skillId: insertedSkillId,
        workspaceId: input.workspaceId,
        target,
        createdByWorkspaceMemberId: input.installedByWorkspaceMemberId,
      })
    }

    return {
      skillId: insertedSkillId,
    }
  })

  return getInstalledSkillRecord(input.workspaceId, result.skillId)
}

export async function listInstalledSkills(
  workspaceId: string,
  filters?: {
    skillIds?: string[]
    accessTargetType?: SkillUseScope
    actorId?: string
    // Round 12 review (P3): workspace_member filter requires the id so
    // the underlying scopedTargetFromSkillUseScope("workspace_member")
    // call can build a SubjectRef. Previously the filter mode accepted
    // accessTargetType=workspace_member from the controller but the
    // service had no way to receive the id, so the filter crashed at
    // "workspaceMemberId is required for workspace_member scope".
    workspaceMemberId?: string
    conversationId?: string
    remoteAgentId?: string
    sourceSkillId?: string
  }
) {
  const filteredSkillIds = await findSkillIdsByBindingFilter({
    workspaceId,
    accessTargetType: filters?.accessTargetType,
    actorId: filters?.actorId,
    remoteAgentId: filters?.remoteAgentId,
    workspaceMemberId: filters?.workspaceMemberId,
    conversationId: filters?.conversationId,
  })
  if (filteredSkillIds && filteredSkillIds.length === 0) {
    return []
  }

  const rows = await loadInstalledSkillRows({
    workspaceId,
    skillIds: filters?.skillIds || filteredSkillIds || undefined,
    sourceSkillId: filters?.sourceSkillId,
  })
  if (rows.length === 0) return []

  const skillIds = rows.map((row) => row.skillId)
  const [bindingMap, fileMap] = await Promise.all([
    chooseBindingMap(skillIds, {
      accessTargetType: filters?.accessTargetType,
      actorId: filters?.actorId,
      remoteAgentId: filters?.remoteAgentId,
      workspaceMemberId: filters?.workspaceMemberId,
      conversationId: filters?.conversationId,
    }),
    loadSkillSnapshotFilesMap(rows.map((row) => row.currentSnapshotId)),
  ])
  const workspaceConversationTypeMask =
    await getWorkspaceCapabilityConversationTypeMask(
      workspaceId,
      "installed_skill"
    )

  return rows.map(
    (row): InstalledSkillPresentationRecord => ({
      id: row.skillId,
      row,
      binding: bindingMap.get(row.skillId),
      workspaceConversationTypeMask,
      files: fileMap.get(row.currentSnapshotId) || [],
    })
  )
}

export async function getInstalledSkill(
  workspaceId: string,
  installedSkillId: string
) {
  return getInstalledSkillRecord(workspaceId, installedSkillId)
}

export async function installMarketplaceSkill(input: {
  workspaceId: string
  marketSkillId: string
  accessTarget?: CapabilityAccessTarget
  grants?: Array<{
    target: CapabilityAccessTarget
    permissions: WorkspaceResourceGrantPermission[]
    conversationTypeMaskOverride?: number | null
    reason?: string
  }>
  installedByWorkspaceMemberId?: string
}) {
  const accessTargetConversationIdFromSubject =
    input.accessTarget?.subject.kind === "conversation"
      ? (input.accessTarget.subject as { conversationId: string })
          .conversationId
      : null
  const target = input.accessTarget
    ? normalizeScopeTarget({
        useScope: skillUseScopeFromTarget(input.accessTarget),
        actorId:
          input.accessTarget.subject.kind === "actor"
            ? (input.accessTarget.subject as { actorId: string }).actorId
            : null,
        remoteAgentId:
          input.accessTarget.subject.kind === "remote_agent"
            ? (input.accessTarget.subject as { remoteAgentId: string })
                .remoteAgentId
            : null,
        workspaceMemberId:
          input.accessTarget.subject.kind === "workspace_member"
            ? (input.accessTarget.subject as { workspaceMemberId: string })
                .workspaceMemberId
            : null,
        conversationId:
          input.accessTarget.scope?.kind === "conversation"
            ? (input.accessTarget.scope as { conversationId: string })
                .conversationId
            : accessTargetConversationIdFromSubject,
      })
    : null

  const marketplaceSkill = await getMarketplaceRowById(input.marketSkillId)
  if (
    !marketplaceSkill ||
    !marketplaceSkill.latestVersionId ||
    !marketplaceSkill.snapshotId
  ) {
    throw new SkillError(404, "Marketplace skill not found")
  }

  const result = await withSkillsTransaction(async (client) => {
    const skillId = crypto.randomUUID()
    await insertWorkspaceResourceRoot(client, {
      id: skillId,
      workspaceId: input.workspaceId,
      kind: "installed_skill",
      displayName:
        marketplaceSkill.snapshotDisplayName ||
        marketplaceSkill.itemDisplayName,
      ownerWorkspaceMemberId: input.installedByWorkspaceMemberId || null,
      status: "active",
      conversationTypeMaskOverride:
        marketplaceSkill.specDefaultConversationTypeMask ?? null,
    })

    const insertedSkillId = await insertInstalledSkillRecord(client, {
      id: skillId,
      iconFileId: marketplaceSkill.itemIconFileId,
      tags: marketplaceSkill.itemTags || [],
      currentVersion: 1,
      currentSnapshotId: marketplaceSkill.snapshotId!,
    })

    await insertSkillVersionRecord(client, {
      skillId: insertedSkillId,
      version: 1,
      skillSnapshotId: marketplaceSkill.snapshotId!,
      metadata: {},
      createdByWorkspaceMemberId: input.installedByWorkspaceMemberId || null,
    })

    await insertSkillSourceRefRecord(client, {
      skillId: insertedSkillId,
      sourceCatalogItemId: marketplaceSkill.itemId,
      sourceCatalogVersionId: marketplaceSkill.latestVersionId,
      syncMode: "manual_merge",
      isCustomized: false,
    })

    await incrementSkillCatalogDownloadCount(client, marketplaceSkill.itemId)

    if (input.grants?.length) {
      for (const grant of input.grants) {
        await insertWorkspaceResourceGrant(client as any, {
          workspaceId: input.workspaceId,
          workspaceResourceId: insertedSkillId,
          target: await resolveAccessGrantTarget({
            workspaceId: input.workspaceId,
            target: grant.target,
          }),
          permissions: grant.permissions,
          conversationTypeMaskOverride:
            grant.conversationTypeMaskOverride ?? null,
          createdByWorkspaceMemberId:
            input.installedByWorkspaceMemberId || null,
          reason: grant.reason ?? null,
        })
      }
    } else if (target) {
      await ensureSkillBinding(client, {
        skillId: insertedSkillId,
        workspaceId: input.workspaceId,
        target,
        createdByWorkspaceMemberId: input.installedByWorkspaceMemberId,
      })
    }

    return {
      skillId: insertedSkillId,
    }
  })

  return getInstalledSkillRecord(input.workspaceId, result.skillId)
}

export async function updateInstalledSkill(input: {
  workspaceId: string
  installedSkillId: string
  name?: string
  description?: CanonicalContentBlockInput
  iconFileId?: string | null
  tags?: string[]
  isEnabled?: boolean
  conversationTypeMaskOverride?: number | null
  attachmentFiles?: SkillAttachmentInput[]
}) {
  const existing = await loadInstalledSkillForUpdate(
    input.workspaceId,
    input.installedSkillId
  )
  if (!existing) {
    throw new SkillError(404, "Installed skill not found")
  }
  if (input.conversationTypeMaskOverride !== undefined) {
    const workspaceConversationTypeMask =
      await getWorkspaceCapabilityConversationTypeMask(
        existing.workspaceId,
        "installed_skill"
      )
    const nextInstanceConversationTypeMask =
      assertConversationTypeMaskWithinParent({
        parentConversationTypeMask: workspaceConversationTypeMask,
        conversationTypeMaskOverride: input.conversationTypeMaskOverride,
        buildError: (message) => new SkillError(400, message),
        invalidMaskMessage:
          "Installed skill conversation policy must allow at least one workspace conversation type.",
      })
    const accessRows = await listSkillAccessRows(input.installedSkillId)
    for (const accessRow of accessRows) {
      await validateConversationScopedAccessTargetDefault({
        target: skillBindingToAccessTarget(accessRow, input.workspaceId),
        effectiveConversationTypeMask: nextInstanceConversationTypeMask,
        buildError: (message) => new SkillError(400, message),
      })
    }
  }

  const currentFilesMap = await loadSkillSnapshotFilesMap([
    existing.currentSnapshotId,
  ])
  const currentFiles = currentFilesMap.get(existing.currentSnapshotId) || []
  const touchesContent =
    input.name !== undefined ||
    input.description !== undefined ||
    input.attachmentFiles !== undefined

  await withSkillsTransaction(async (client) => {
    let nextVersion = existing.currentVersion
    let nextDisplayName = existing.displayName

    if (touchesContent) {
      nextVersion = existing.currentVersion + 1
      nextDisplayName = input.name?.trim() || existing.displayName

      const preparedSnapshot = buildPreparedSnapshotFromInput({
        fallbackName: existing.displayName,
        explicitName: nextDisplayName,
        explicitDescription: input.description,
        files: input.attachmentFiles
          ? normalizeSkillAttachments(input.attachmentFiles)
          : undefined,
        existingSnapshot: {
          frontmatter: frontmatterFromSnapshotRow(existing),
          bodyBlocks: bodyBlocksFromSnapshotRow(existing),
          files: currentFiles,
        },
      })
      const snapshotId = await insertSkillSnapshot(client, preparedSnapshot)
      nextDisplayName = preparedSnapshot.frontmatter.name

      await insertSkillVersionRecord(client, {
        skillId: existing.skillId,
        version: nextVersion,
        skillSnapshotId: snapshotId,
        metadata: existing.versionMetadata,
        createdByWorkspaceMemberId: existing.ownerWorkspaceMemberId || null,
      })

      let nextIconFileId: string | null
      if (input.iconFileId === undefined) {
        nextIconFileId = existing.iconFileId
      } else if (input.iconFileId) {
        nextIconFileId = await normalizeWorkspaceSkillIconFileId(
          input.iconFileId,
          input.workspaceId
        )
      } else {
        nextIconFileId = null
      }
      await updateInstalledSkillContentState(client, {
        skillId: existing.skillId,
        iconFileId: nextIconFileId,
        tags: input.tags || existing.tags || [],
        currentVersion: nextVersion,
        currentSnapshotId: snapshotId,
      })
      let nextResourceStatus: "active" | "disabled"
      if (input.isEnabled === undefined) {
        nextResourceStatus =
          existing.skillStatus === "active" ? "active" : "disabled"
      } else {
        nextResourceStatus = input.isEnabled ? "active" : "disabled"
      }
      await updateWorkspaceResourceRoot(client, {
        id: existing.skillId,
        displayName: nextDisplayName,
        status: nextResourceStatus,
      })

      if (existing.sourceCatalogItemId) {
        await markSkillSourceRefCustomized(client, existing.skillId)
      }

      return
    }

    if (
      input.isEnabled !== undefined ||
      input.iconFileId !== undefined ||
      input.tags !== undefined ||
      input.conversationTypeMaskOverride !== undefined
    ) {
      let nextIconFileId: string | null
      if (input.iconFileId === undefined) {
        nextIconFileId = existing.iconFileId
      } else if (input.iconFileId) {
        nextIconFileId = await normalizeWorkspaceSkillIconFileId(
          input.iconFileId,
          input.workspaceId
        )
      } else {
        nextIconFileId = null
      }
      await updateInstalledSkillProfileState(client, {
        skillId: existing.skillId,
        iconFileId: nextIconFileId,
        tags: input.tags === undefined ? existing.tags || [] : input.tags,
      })
      let nextResourceStatus: "active" | "disabled"
      if (input.isEnabled === undefined) {
        nextResourceStatus =
          existing.skillStatus === "active" ? "active" : "disabled"
      } else {
        nextResourceStatus = input.isEnabled ? "active" : "disabled"
      }
      await updateWorkspaceResourceRoot(client, {
        id: existing.skillId,
        status: nextResourceStatus,
        conversationTypeMaskOverride:
          input.conversationTypeMaskOverride === undefined
            ? existing.conversationTypeMaskOverride
            : input.conversationTypeMaskOverride,
      })
    }
  })

  return getInstalledSkillRecord(input.workspaceId, input.installedSkillId)
}

export async function upgradeInstalledSkill(input: {
  workspaceId: string
  installedSkillId: string
}) {
  const existing = await loadInstalledSkillForUpdate(
    input.workspaceId,
    input.installedSkillId
  )
  if (!existing) {
    throw new SkillError(404, "Installed skill not found")
  }
  if (!existing.sourceCatalogItemId) {
    throw new SkillError(400, "Installed skill has no marketplace source")
  }

  const marketplaceSkill = await getMarketplaceRowById(
    existing.sourceCatalogItemId
  )
  if (
    !marketplaceSkill ||
    !marketplaceSkill.latestVersionId ||
    !marketplaceSkill.snapshotId
  ) {
    throw new SkillError(400, "Marketplace source has no latest version")
  }

  if (
    existing.sourceCatalogVersionId &&
    existing.sourceCatalogVersionId === marketplaceSkill.latestVersionId
  ) {
    return getInstalledSkillRecord(input.workspaceId, input.installedSkillId)
  }
  const nextSourceVersionId = marketplaceSkill.latestVersionId
  const nextSnapshotId = marketplaceSkill.snapshotId

  await withSkillsTransaction(async (client) => {
    await insertSkillVersionRecord(client, {
      skillId: existing.skillId,
      version: existing.currentVersion + 1,
      skillSnapshotId: nextSnapshotId,
      metadata: existing.versionMetadata,
      createdByWorkspaceMemberId: existing.ownerWorkspaceMemberId || null,
    })

    await updateInstalledSkillMarketplaceState(client, {
      skillId: existing.skillId,
      iconFileId: marketplaceSkill.itemIconFileId,
      tags: marketplaceSkill.itemTags || [],
      currentVersion: existing.currentVersion + 1,
      currentSnapshotId: nextSnapshotId,
    })
    await updateWorkspaceResourceRoot(client, {
      id: existing.skillId,
      displayName:
        marketplaceSkill.snapshotDisplayName ||
        marketplaceSkill.itemDisplayName,
    })

    await updateSkillSourceRefVersion(client, {
      skillId: existing.skillId,
      sourceCatalogVersionId: nextSourceVersionId,
      isCustomized: false,
    })
  })

  return getInstalledSkillRecord(input.workspaceId, input.installedSkillId)
}

export async function uninstallInstalledSkill(
  workspaceId: string,
  installedSkillId: string
) {
  const result = await withSkillsTransaction(async (client) => {
    const skill = await getInstalledSkillRowForWorkspace(client, {
      workspaceId,
      installedSkillId,
    })
    if (!skill) {
      return {
        deleted: false,
      }
    }

    // Root lifecycle lives on workspace_resources. The detail row stays until purge.
    await updateWorkspaceResourceRoot(client, {
      id: installedSkillId,
      status: "archived",
      deletedAt: new Date(),
    })

    await revokeWorkspaceResourceGrantsForResource(client, installedSkillId)

    return {
      deleted: true,
    }
  })

  return result.deleted
}
