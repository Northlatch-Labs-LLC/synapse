import crypto from "node:crypto"
import {
  DEFAULT_CONVERSATION_TYPE_MASK,
  resolveEffectiveConversationTypeMask,
  type CanonicalContentBlockInput,
} from "@synapse/shared"
import {
  withSkillsTransaction,
  clientRunner,
  ensureMarketplacePublisher,
  allocateMarketplaceItemSlug,
  upsertSkillMirrorSource,
  insertSkillSnapshot,
  insertSkillVersionRecord,
  updateInstalledSkillContentState,
  updateInstalledSkillProfileState,
  updateInstalledSkillMarketplaceState,
  incrementSkillCatalogDownloadCount,
  updateSkillSourceRefVersion,
  loadSkillSnapshotFilesMap,
  buildMarketplaceInstallationMap,
  getMarketplaceRowById,
  getMarketplaceRowBySlug,
  getMarketplaceRowByMirrorSourceId,
  updateMarketplaceCatalogItemSummary,
  updateMarketplaceCatalogItemRecord,
  insertMarketplaceCatalogItemRecord,
  getCatalogVersionId,
  insertCatalogVersionRecord,
  updateCatalogVersionRecord,
  updateRepublishedCatalogVersionRecord,
  upsertSkillPackageVersionSpecRecord,
  updateCatalogItemLatestVersion,
  listMarketplaceRows,
} from "../repo.js"
import { SKILL_ENTRY_PATH, normalizeSkillCommandName } from "../manifest.js"
import {
  buildPreparedSnapshotFromExistingData,
  importClawhubSeedSkillPackage,
  importClawhubSkillPackage,
  importGitHubSkillPackage,
  type ImportedMirrorSkillPackage,
  type PreparedSkillSnapshot,
} from "../mirror-import.js"
import { mapMarketplaceEntry } from "../presenter.js"
import type { InstallationSummary, SkillPackageRow } from "../repo.types.js"
import {
  type JsonObject,
  type SkillAttachmentInput,
  GITHUB_MARKETPLACE_PUBLISHER_SLUG,
  GITHUB_MARKETPLACE_PUBLISHER_NAME,
  CLAWHUB_MARKETPLACE_PUBLISHER_SLUG,
  CLAWHUB_MARKETPLACE_PUBLISHER_NAME,
  SkillError,
  sanitizeSlug,
  normalizeSkillDescription,
  normalizeSkillAttachments,
  assertRequiredSkillFile,
  descriptionBlockFromStored,
  renderSkillBlocksToText,
  normalizeMarketplaceSkillIconFileId,
  buildPreparedSnapshotFromInput,
} from "./shared.js"
import { loadInstalledSkillForUpdate } from "./bindings.js"

export async function listMarketplaceSkills(filters?: {
  search?: string
  tags?: string[]
  workspaceId?: string
}) {
  const rows = await listMarketplaceRows({
    search: filters?.search,
    tags: filters?.tags,
  })

  const latestSnapshotIds = rows
    .map((row) => row.snapshotId)
    .filter((value): value is string => Boolean(value))
  const [filesMap, installationMap] = await Promise.all([
    loadSkillSnapshotFilesMap(latestSnapshotIds),
    filters?.workspaceId
      ? buildMarketplaceInstallationMap(filters.workspaceId)
      : Promise.resolve(null),
  ])

  return rows.map((row) =>
    mapMarketplaceEntry(
      row,
      installationMap?.get(row.itemId),
      row.snapshotId ? filesMap.get(row.snapshotId) || [] : undefined
    )
  )
}

export async function getMarketplaceSkill(
  skillId: string,
  workspaceId?: string
) {
  const row = await getMarketplaceRowById(skillId)
  if (!row) {
    throw new SkillError(404, "Skill not found")
  }

  const [filesMap, installationMap] = await Promise.all([
    loadSkillSnapshotFilesMap(row.snapshotId ? [row.snapshotId] : []),
    workspaceId
      ? buildMarketplaceInstallationMap(workspaceId)
      : Promise.resolve(null),
  ])

  return mapMarketplaceEntry(
    row,
    installationMap?.get(row.itemId),
    row.snapshotId ? filesMap.get(row.snapshotId) || [] : undefined
  )
}

function publisherOptionsForMirrorSource(
  sourceType: ImportedMirrorSkillPackage["mirrorSource"]["sourceType"]
) {
  if (sourceType === "github") {
    return {
      slug: GITHUB_MARKETPLACE_PUBLISHER_SLUG,
      displayName: GITHUB_MARKETPLACE_PUBLISHER_NAME,
    }
  }

  return {
    slug: CLAWHUB_MARKETPLACE_PUBLISHER_SLUG,
    displayName: CLAWHUB_MARKETPLACE_PUBLISHER_NAME,
  }
}

async function upsertImportedMarketplaceSkill(
  imported: ImportedMirrorSkillPackage,
  authorUserId?: string
) {
  const result = await withSkillsTransaction(async (client) => {
    const publisherId = await ensureMarketplacePublisher(client, {
      ownerUserId: authorUserId,
      ...publisherOptionsForMirrorSource(imported.mirrorSource.sourceType),
    })
    const mirrorSourceId = await upsertSkillMirrorSource(
      client,
      imported.mirrorSource
    )
    const existing = await getMarketplaceRowByMirrorSourceId(
      mirrorSourceId,
      clientRunner(client)
    )

    if (
      existing &&
      existing.latestVersionValue === imported.version &&
      existing.snapshotContentHash === imported.contentHash
    ) {
      await updateMarketplaceCatalogItemSummary(client, {
        itemId: existing.itemId,
        displayName: imported.frontmatter.name,
        summary: imported.frontmatter.description,
        longDescription: imported.frontmatter.description,
        tags: imported.tags,
        metadata: imported.itemMetadata,
      })
      return existing.itemId
    }

    const itemSlug = existing
      ? existing.itemSlug
      : await allocateMarketplaceItemSlug(
          client,
          publisherId,
          sanitizeSlug(imported.catalogSlug) || "skill"
        )

    let itemId = existing?.itemId || null
    if (existing) {
      await updateMarketplaceCatalogItemRecord(client, {
        itemId: existing.itemId,
        slug: itemSlug,
        displayName: imported.frontmatter.name,
        summary: imported.frontmatter.description,
        longDescription: imported.frontmatter.description,
        mirrorSourceId: mirrorSourceId,
        sourceKind: "official",
        visibility: "public",
        tags: imported.tags,
        isActive: true,
        metadata: imported.itemMetadata,
      })
      itemId = existing.itemId
    } else {
      itemId = await insertMarketplaceCatalogItemRecord(client, {
        publisherId: publisherId,
        slug: itemSlug,
        displayName: imported.frontmatter.name,
        summary: imported.frontmatter.description,
        longDescription: imported.frontmatter.description,
        mirrorSourceId: mirrorSourceId,
        sourceKind: "official",
        visibility: "public",
        tags: imported.tags,
        isActive: true,
        metadata: imported.itemMetadata,
      })
    }

    const snapshotId = await insertSkillSnapshot(client, imported, {
      mirrorSourceId,
      resolvedRevision: imported.mirrorSource.resolvedRevision || null,
    })

    const existingVersionId = await getCatalogVersionId(client, {
      catalogItemId: itemId!,
      version: imported.version,
    })

    const versionId =
      existingVersionId ||
      (await insertCatalogVersionRecord(client, {
        catalogItemId: itemId!,
        version: imported.version,
        changelog: imported.changelog,
        metadata: imported.itemMetadata,
        createdByUserId: authorUserId || null,
      }))

    if (existingVersionId) {
      await updateCatalogVersionRecord(client, {
        versionId,
        changelog: imported.changelog,
        metadata: imported.itemMetadata,
      })
    }

    await upsertSkillPackageVersionSpecRecord(client, {
      catalogVersionId: versionId,
      skillSnapshotId: snapshotId,
      defaultConversationTypeMask: DEFAULT_CONVERSATION_TYPE_MASK,
    })

    await updateCatalogItemLatestVersion(client, {
      itemId: itemId!,
      versionId,
    })

    return itemId
  })

  return getMarketplaceSkill(result)
}

export async function importMarketplaceMirrorSkill(
  input:
    | {
        sourceType: "github"
        repoUrl: string
        path: string
        ref?: string
        authorUserId?: string
      }
    | {
        sourceType: "clawhub"
        ownerId?: string
        slug: string
        version?: string
        authorUserId?: string
      }
) {
  const imported =
    input.sourceType === "github"
      ? await importGitHubSkillPackage({
          repoUrl: input.repoUrl,
          path: input.path,
          ref: input.ref,
        })
      : await importClawhubSkillPackage({
          ownerId: input.ownerId,
          slug: input.slug,
          version: input.version,
        })

  return upsertImportedMarketplaceSkill(imported, input.authorUserId)
}

export async function importSeededClawhubMarketplaceSkill(input: {
  skillDir: string
  authorUserId?: string
}) {
  const imported = await importClawhubSeedSkillPackage({
    skillDir: input.skillDir,
  })
  return upsertImportedMarketplaceSkill(imported, input.authorUserId)
}

export async function refreshMarketplaceSkill(input: {
  skillId: string
  authorUserId?: string
}) {
  const existing = await getMarketplaceRowById(input.skillId)
  if (!existing || !existing.mirrorSourceId || !existing.mirrorSourceType) {
    throw new SkillError(400, "Marketplace skill has no mirror source")
  }

  if (existing.mirrorSourceType === "github") {
    const locator = existing.mirrorLocator
    return importMarketplaceMirrorSkill({
      sourceType: "github",
      repoUrl: String(locator.repoUrl || ""),
      path: String(locator.path || "."),
      ref: existing.mirrorRequestedRef || undefined,
      authorUserId: input.authorUserId,
    })
  }

  const locator = existing.mirrorLocator
  return importMarketplaceMirrorSkill({
    sourceType: "clawhub",
    ownerId:
      typeof locator.ownerId === "string" && locator.ownerId.trim().length > 0
        ? locator.ownerId
        : undefined,
    slug: String(locator.slug || ""),
    version: existing.mirrorRequestedRef || undefined,
    authorUserId: input.authorUserId,
  })
}

export async function publishMarketplaceSkill(input: {
  skillId?: string
  slug: string
  name: string
  description?: CanonicalContentBlockInput
  iconFileId?: string | null
  tags?: string[]
  version: string
  changelog?: string
  attachmentFiles?: SkillAttachmentInput[]
  defaultConversationTypeMask?: number
  authorUserId?: string
  isActive?: boolean
  metadata?: JsonObject
}) {
  const canonicalSlug = sanitizeSlug(input.slug || input.name)
  if (!canonicalSlug) {
    throw new SkillError(400, "Skill slug is required")
  }

  const name = input.name.trim()
  if (!name) {
    throw new SkillError(400, "Skill name is required")
  }

  const version = input.version.trim()
  if (!version) {
    throw new SkillError(400, "Skill version is required")
  }

  const attachmentFiles = normalizeSkillAttachments(input.attachmentFiles)
  const preparedSnapshot = buildPreparedSnapshotFromInput({
    fallbackName: canonicalSlug || name,
    explicitName: name,
    explicitDescription: input.description,
    files: attachmentFiles,
  })
  const defaultConversationTypeMask = resolveEffectiveConversationTypeMask({
    defaultMask: input.defaultConversationTypeMask,
    overrideMask: null,
  })

  const result = await withSkillsTransaction(async (client) => {
    const publisherId = await ensureMarketplacePublisher(client, {
      ownerUserId: input.authorUserId,
    })
    const existing = input.skillId
      ? await getMarketplaceRowById(input.skillId, clientRunner(client))
      : await getMarketplaceRowBySlug(
          publisherId,
          canonicalSlug,
          clientRunner(client)
        )

    let itemId = existing?.itemId || null
    if (existing && existing.itemId !== input.skillId && input.skillId) {
      throw new SkillError(404, "Skill not found")
    }

    const itemMetadata: JsonObject = {
      ...(existing?.itemMetadata || {}),
      canonicalSlug,
      frontmatterName: preparedSnapshot.frontmatter.name,
      ...(input.metadata || {}),
    }
    let nextIconFileId: string | null
    if (input.iconFileId === undefined) {
      nextIconFileId = existing?.itemIconFileId ?? null
    } else if (input.iconFileId) {
      nextIconFileId = await normalizeMarketplaceSkillIconFileId(
        input.iconFileId,
        input.authorUserId
      )
    } else {
      nextIconFileId = null
    }

    if (existing) {
      await updateMarketplaceCatalogItemRecord(client, {
        itemId: existing.itemId,
        slug: canonicalSlug,
        displayName: preparedSnapshot.frontmatter.name,
        summary: preparedSnapshot.frontmatter.description,
        longDescription: preparedSnapshot.frontmatter.description,
        mirrorSourceId: null,
        sourceKind: "official",
        visibility: "public",
        tags: input.tags || [],
        isActive: input.isActive ?? true,
        iconFileId: nextIconFileId,
        metadata: itemMetadata,
      })
      itemId = existing.itemId
    } else {
      itemId = await insertMarketplaceCatalogItemRecord(client, {
        publisherId: publisherId,
        slug: canonicalSlug,
        displayName: preparedSnapshot.frontmatter.name,
        summary: preparedSnapshot.frontmatter.description,
        longDescription: preparedSnapshot.frontmatter.description,
        mirrorSourceId: null,
        sourceKind: "official",
        visibility: "public",
        tags: input.tags || [],
        isActive: input.isActive ?? true,
        iconFileId: nextIconFileId,
        metadata: itemMetadata,
      })
    }

    const snapshotId = await insertSkillSnapshot(client, preparedSnapshot)

    const existingVersionId = await getCatalogVersionId(client, {
      catalogItemId: itemId!,
      version,
    })

    const versionMetadata = input.metadata || {}
    const versionId =
      existingVersionId ||
      (await insertCatalogVersionRecord(client, {
        catalogItemId: itemId!,
        version,
        changelog: input.changelog || "",
        metadata: versionMetadata,
        createdByUserId: input.authorUserId || null,
      }))

    if (existingVersionId) {
      await updateRepublishedCatalogVersionRecord(client, {
        versionId,
        changelog: input.changelog || "",
        metadata: versionMetadata,
        createdByUserId: input.authorUserId || null,
      })
    }

    await upsertSkillPackageVersionSpecRecord(client, {
      catalogVersionId: versionId,
      skillSnapshotId: snapshotId,
      defaultConversationTypeMask: defaultConversationTypeMask,
    })

    await updateCatalogItemLatestVersion(client, {
      itemId: itemId!,
      versionId,
    })

    return itemId
  })

  return getMarketplaceSkill(result)
}
