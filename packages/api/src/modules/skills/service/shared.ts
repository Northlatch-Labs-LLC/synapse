import {
  FILE_ORIGIN_SYSTEMS,
  actorRef,
  conversationRef,
  remoteAgentRef,
  slugify,
  workspaceMemberRef,
  workspaceRef,
  type AvailableSkillSummary,
  type CapabilityAccessTarget,
  type CanonicalContentBlock,
  type CanonicalContentBlockInput,
  normalizeCanonicalContentBlocks,
  subjectScopeLabel,
  type RuntimeBindingScope,
  type ScopedSubjectTarget,
  type SkillFrontmatter,
  textBlock,
} from "@synapse/shared"
import {
  buildSystemGeneratedOrigin,
  canUserAccessFileWorkspace,
  duplicateFileRecord,
  getFileAccessInfo,
} from "../../files/service.js"
import {
  SKILL_ENTRY_PATH,
  buildSyntheticEntryFile,
  buildSkillMarkdown,
  normalizeSkillCommandName,
  normalizeSkillFiles,
  normalizeSkillFilePath,
  renderCanonicalBlocksToText,
  type SkillFileInput,
} from "../manifest.js"
import {
  buildPreparedSnapshotFromExistingData,
  buildSyntheticSkillFilesFromSnapshot,
  prepareSkillSnapshotFromFiles,
  type PreparedSkillSnapshot,
} from "../mirror-import.js"
import { normalizeStoredBlocks } from "../content-block-codec.js"
import type {
  SkillSnapshotFileRow,
  SkillSnapshotJoinRow,
} from "../repo.types.js"

// subject-scope-refactor merge: relay-auto-skills was deleted in
// device-runtime-v3 (PR #20). Replace imports with empty stubs so the existing
// skill aggregation logic compiles; relay_auto_loaded sourceKind is dead.
export async function listAutoLoadedSkills(
  _args: unknown
): Promise<AvailableSkillSummary[]> {
  return []
}

export type SkillUseScope =
  | "workspace"
  | "workspace_member"
  | "conversation"
  | "actor"
  | "remote_agent"
export type SkillAccessSuggestion =
  | SkillUseScope
  | "actor_conversation"
  | "remote_agent_conversation"

/**
 * Build a ScopedSubjectTarget from the public scope label + ids.
 */
export function scopedTargetFromSkillUseScope(input: {
  useScope: SkillUseScope
  workspaceId: string
  workspaceMemberId?: string | null
  actorId?: string | null
  remoteAgentId?: string | null
  conversationId?: string | null
}): ScopedSubjectTarget {
  switch (input.useScope) {
    case "workspace":
      return { subject: workspaceRef(input.workspaceId) }
    case "workspace_member":
      if (!input.workspaceMemberId) {
        throw new SkillError(
          400,
          "workspaceMemberId is required for workspace_member scope"
        )
      }
      return { subject: workspaceMemberRef(input.workspaceMemberId) }
    case "conversation":
      if (!input.conversationId) {
        throw new SkillError(
          400,
          "conversationId is required for conversation scope"
        )
      }
      return { subject: conversationRef(input.conversationId) }
    case "actor":
      if (!input.actorId) {
        throw new SkillError(400, "actorId is required for actor scope")
      }
      return {
        subject: actorRef(input.actorId),
        ...(input.conversationId
          ? { scope: conversationRef(input.conversationId) }
          : {}),
      }
    case "remote_agent":
      if (!input.remoteAgentId) {
        throw new SkillError(
          400,
          "remoteAgentId is required for remote_agent scope"
        )
      }
      return {
        subject: remoteAgentRef(input.remoteAgentId),
        ...(input.conversationId
          ? { scope: conversationRef(input.conversationId) }
          : {}),
      }
  }
}

/**
 * Collapse a ScopedSubjectTarget back to the public subject label.
 */
export function skillUseScopeFromTarget(
  target: ScopedSubjectTarget
): SkillUseScope {
  const label = subjectScopeLabel(target)
  switch (label) {
    case "workspace":
    case "workspace_member":
    case "conversation":
    case "actor":
    case "remote_agent":
      return label
    default:
      return "workspace"
  }
}

export type JsonObject = Record<string, unknown>

export type SkillAttachmentInput = {
  path: string
  contentBlocks: CanonicalContentBlockInput[]
  mediaType?: string
}

export type SkillScopeTarget = {
  bindScope: RuntimeBindingScope
  useScope: SkillUseScope
  actorId: string | null
  remoteAgentId: string | null
  // Round 11 review (P2): same fix for workspace_member — controller
  // accepts workspace_member targets, scopedTargetFromSkillUseScope
  // requires workspaceMemberId, but SkillScopeTarget previously didn't
  // carry it. ensureSkillBinding would then call
  // scopedTargetFromSkillUseScope with workspaceMemberId=undefined and
  // crash on the "workspaceMemberId is required" error — making the
  // public skill-grant flow broken for workspace_member targets.
  workspaceMemberId: string | null
  conversationId: string | null
}

export const GITHUB_MARKETPLACE_PUBLISHER_SLUG = "github-mirror"
export const GITHUB_MARKETPLACE_PUBLISHER_NAME = "GitHub Mirror"
export const CLAWHUB_MARKETPLACE_PUBLISHER_SLUG = "clawhub-official"
export const CLAWHUB_MARKETPLACE_PUBLISHER_NAME = "ClawHub Mirror"

export class SkillError extends Error {
  constructor(
    public statusCode: number,
    message: string
  ) {
    super(message)
  }
}

export function sanitizeSlug(value: string) {
  return slugify(value, { maxLength: 120 })
}

export function normalizePath(assetPath: string) {
  try {
    return normalizeSkillFilePath(assetPath)
  } catch (error) {
    if (error instanceof Error) {
      throw new SkillError(400, error.message)
    }
    throw error
  }
}

export function defaultDescriptionBlock(text = ""): CanonicalContentBlock {
  return textBlock(text)
}

export function normalizeSkillDescription(
  description?: CanonicalContentBlockInput
) {
  const normalized = normalizeCanonicalContentBlocks(
    description ? [description] : [defaultDescriptionBlock()]
  )

  return normalized[0] || defaultDescriptionBlock()
}

export function normalizeSkillAttachments(files?: SkillAttachmentInput[]) {
  try {
    return normalizeSkillFiles(
      (files || []).map((file) => ({
        path: file.path,
        mediaType: file.mediaType,
        contentBlocks: Array.isArray(file.contentBlocks)
          ? file.contentBlocks
          : [],
      }))
    )
  } catch (error) {
    if (error instanceof Error) {
      throw new SkillError(400, error.message)
    }
    throw error
  }
}

export function assertRequiredSkillFile(
  files: Array<{ path: string; contentBlocks: CanonicalContentBlock[] }>
) {
  if (!files.some((file) => file.path === SKILL_ENTRY_PATH)) {
    throw new SkillError(
      400,
      `Skill must include required path: ${SKILL_ENTRY_PATH}`
    )
  }
}

export function normalizeScopeTarget(input: {
  useScope: SkillUseScope
  actorId?: string | null
  remoteAgentId?: string | null
  workspaceMemberId?: string | null
  conversationId?: string | null
}): SkillScopeTarget {
  switch (input.useScope) {
    case "workspace":
      return {
        bindScope: "workspace",
        useScope: "workspace",
        actorId: null,
        remoteAgentId: null,
        workspaceMemberId: null,
        conversationId: null,
      }
    case "workspace_member":
      // workspace_member-scoped skill bindings are individual approvals.
      // Round 11 review (P2): the intermediate SkillScopeTarget now
      // carries `workspaceMemberId` so the write path (ensureSkillBinding
      // → scopedTargetFromSkillUseScope) doesn't crash on a legitimate
      // workspace_member grant. We tolerate `input.workspaceMemberId
      // == null` here (filter-mode callers may not have it) — the
      // write-side `scopedTargetFromSkillUseScope` is still strict and
      // throws when actually building the SubjectRef.
      return {
        bindScope: "workspace_member",
        useScope: "workspace_member",
        actorId: null,
        remoteAgentId: null,
        workspaceMemberId: input.workspaceMemberId ?? null,
        conversationId: null,
      }
    case "conversation":
      if (!input.conversationId) {
        throw new SkillError(
          400,
          "conversationId is required for conversation scope"
        )
      }
      return {
        bindScope: "conversation",
        useScope: "conversation",
        actorId: null,
        remoteAgentId: null,
        workspaceMemberId: null,
        conversationId: input.conversationId,
      }
    case "actor":
      if (!input.actorId) {
        throw new SkillError(400, "actorId is required for actor scope")
      }
      return {
        bindScope: "actor",
        useScope: "actor",
        actorId: input.actorId,
        remoteAgentId: null,
        workspaceMemberId: null,
        conversationId: input.conversationId ?? null,
      }
    case "remote_agent":
      if (!input.remoteAgentId) {
        throw new SkillError(
          400,
          "remoteAgentId is required for remote_agent scope"
        )
      }
      return {
        bindScope: "remote_agent",
        useScope: "remote_agent",
        actorId: null,
        remoteAgentId: input.remoteAgentId,
        workspaceMemberId: null,
        conversationId: input.conversationId ?? null,
      }
    default:
      throw new SkillError(
        400,
        `Unsupported skill scope: ${String(input.useScope)}`
      )
  }
}

export function descriptionBlockFromStored(value: unknown) {
  return normalizeStoredBlocks(value)[0] || defaultDescriptionBlock()
}

export function renderSkillBlocksToText(blocks: CanonicalContentBlock[]) {
  return renderCanonicalBlocksToText(blocks)
    .split("\n")
    .filter((chunk) => chunk.trim().length > 0)
    .join("\n")
}

export async function normalizeWorkspaceSkillIconFileId(
  iconFileId: string,
  workspaceId: string
) {
  const fileInfo = await getFileAccessInfo(iconFileId)
  if (!fileInfo) {
    throw new SkillError(400, "Skill icon file not found")
  }

  if (fileInfo.workspaceId && fileInfo.workspaceId !== workspaceId) {
    throw new SkillError(
      400,
      "Skill icon file must belong to the current workspace"
    )
  }

  return iconFileId
}

export async function normalizeMarketplaceSkillIconFileId(
  iconFileId: string,
  authorUserId?: string
) {
  const fileInfo = await getFileAccessInfo(iconFileId)
  if (!fileInfo) {
    throw new SkillError(400, "Skill icon file not found")
  }

  if (authorUserId) {
    const canAccess = await canUserAccessFileWorkspace(
      fileInfo.workspaceId ?? null,
      authorUserId
    )
    if (!canAccess) {
      throw new SkillError(403, "Skill icon file is not accessible")
    }
  } else if (fileInfo.workspaceId) {
    throw new SkillError(
      400,
      "Marketplace skill icon file must be platform-accessible"
    )
  }

  if (!fileInfo.workspaceId) {
    return iconFileId
  }

  const duplicated = await duplicateFileRecord(iconFileId, {
    workspaceId: null,
    uploaderUserId: authorUserId || null,
    origin: buildSystemGeneratedOrigin({
      system: FILE_ORIGIN_SYSTEMS.MARKETPLACE_SKILL_ICON_COPY,
      initiatorUserId: authorUserId || null,
      details: {
        parentFileId: iconFileId,
      },
    }),
  })
  if (!duplicated) {
    throw new SkillError(400, "Skill icon file not found")
  }

  return duplicated.id
}

export function frontmatterFromSnapshotRow(
  row: SkillSnapshotJoinRow
): SkillFrontmatter {
  if (
    !row.snapshotId ||
    !row.snapshotDisplayName ||
    row.snapshotDescription === null
  ) {
    throw new SkillError(500, "Skill snapshot metadata is missing")
  }

  return {
    name: row.snapshotDisplayName,
    description: row.snapshotDescription,
    argumentHint: row.snapshotArgumentHint || undefined,
    disableModelInvocation: Boolean(row.snapshotDisableModelInvocation),
    userInvocable:
      row.snapshotUserInvocable === null
        ? true
        : Boolean(row.snapshotUserInvocable),
    allowedTools: row.snapshotAllowedTools || [],
    model: row.snapshotModel || undefined,
    effort: row.snapshotEffort || undefined,
    context: row.snapshotContext || undefined,
    agent: row.snapshotAgent || undefined,
    hooks: row.snapshotHooks,
  }
}

export function bodyBlocksFromSnapshotRow(row: SkillSnapshotJoinRow) {
  return normalizeStoredBlocks(row.snapshotBodyBlocks)
}

export function descriptionBlockFromSnapshotRow(row: SkillSnapshotJoinRow) {
  return defaultDescriptionBlock(row.snapshotDescription || "")
}

export function descriptionTextFromInput(
  description?: CanonicalContentBlockInput
) {
  return renderSkillBlocksToText(
    normalizeCanonicalContentBlocks(
      description ? [description] : [defaultDescriptionBlock()]
    )
  ).trim()
}

export function buildPreparedSnapshotFromInput(params: {
  fallbackName: string
  explicitName?: string
  explicitDescription?: CanonicalContentBlockInput
  files?: SkillAttachmentInput[]
  existingSnapshot?: {
    frontmatter: SkillFrontmatter
    bodyBlocks: CanonicalContentBlock[]
    files: SkillSnapshotFileRow[]
  }
}) {
  const descriptionText = descriptionTextFromInput(params.explicitDescription)

  if (params.files && params.files.length > 0) {
    return prepareSkillSnapshotFromFiles({
      files: params.files.map((file) => ({
        path: file.path,
        mediaType: file.mediaType,
        contentBlocks: file.contentBlocks,
      })),
      fallbackName: params.fallbackName,
      frontmatterOverrides: {
        name: params.explicitName?.trim() || undefined,
        description: descriptionText || undefined,
      },
    })
  }

  if (params.existingSnapshot) {
    return buildPreparedSnapshotFromExistingData({
      fallbackName: params.fallbackName,
      existingFiles: buildSyntheticSkillFilesFromSnapshot({
        frontmatter: params.existingSnapshot.frontmatter,
        bodyBlocks: params.existingSnapshot.bodyBlocks,
        files: params.existingSnapshot.files.map((file) => ({
          path: file.path,
          mediaType: file.mediaType || undefined,
          contentBlocks: normalizeStoredBlocks(file.contentBlocks),
        })),
      }),
      frontmatterOverrides: {
        name: params.explicitName?.trim() || undefined,
        description: descriptionText || undefined,
      },
    })
  }

  const frontmatterName = normalizeSkillCommandName(
    params.explicitName?.trim() || params.fallbackName
  )
  if (!frontmatterName) {
    throw new SkillError(400, "Skill name is required")
  }

  return prepareSkillSnapshotFromFiles({
    files: [
      {
        path: SKILL_ENTRY_PATH,
        mediaType: "text/markdown",
        contentBlocks: [
          {
            type: "text",
            text: buildSkillMarkdown(
              {
                name: frontmatterName,
                description:
                  descriptionText || `Skill package for ${frontmatterName}.`,
                disableModelInvocation: false,
                userInvocable: true,
                allowedTools: [],
              },
              []
            ),
          },
        ],
      },
    ],
    fallbackName: frontmatterName,
  })
}
