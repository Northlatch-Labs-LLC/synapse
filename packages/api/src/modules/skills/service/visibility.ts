import {
  DEFAULT_CONVERSATION_TYPE_MASK,
  maskAllowsConversationTypeKey,
  normalizeConversationTypeMask,
  resolveConversationTypeKey,
  resolveEffectiveConversationTypeMask,
  resolveNarrowedConversationTypeMask,
  type AvailableSkillSummary,
} from "@synapse/shared"
import {
  loadSkillSnapshotFilesMap,
  loadVisibleSkillRows,
  loadSkillSnapshotFileByPath,
  buildConversationCapabilitySubjectsDefault,
  computeRuntimeScopeSubjectIdsDefault,
  computeRuntimeSubjectIdsForVisibilityDefault,
  lookupSkillResourcesDefault,
} from "../repo.js"
import {
  getWorkspaceCapabilityConversationTypeMask,
  getWorkspaceCapabilityConversationTypePolicyMap,
} from "../../capabilities/conversation-type-policies.js"
import { compareAvailableSkillDiscoveryOrder } from "../discovery-order.js"
import { SKILL_ENTRY_PATH, buildSyntheticEntryFile } from "../manifest.js"
import { normalizeStoredBlocks } from "../content-block-codec.js"
import type { SkillAccessRow, VisibleSkillRow } from "../repo.types.js"
import {
  SkillError,
  listAutoLoadedSkills,
  normalizePath,
  renderSkillBlocksToText,
  frontmatterFromSnapshotRow,
  bodyBlocksFromSnapshotRow,
  descriptionBlockFromSnapshotRow,
} from "./shared.js"
import {
  compareVisibleBindingPriority,
  buildAvailableSkillPayload,
  visibleRowToAccessTarget,
  loadInstalledSkillById,
  loadGrantsBySkillIdsForContext,
  resolveInstalledSkillEffectiveConversationTypeMask,
} from "./bindings.js"

async function buildVisibilitySubjects(input: {
  workspaceId: string
  workspaceMemberId?: string
  actorId?: string
  remoteAgentId?: string
  conversationId?: string
}) {
  return buildConversationCapabilitySubjectsDefault({
    workspaceId: input.workspaceId,
    workspaceMemberId: input.workspaceMemberId,
    actorId: input.actorId,
    remoteAgentId: input.remoteAgentId,
    conversationId: input.conversationId,
  })
}

function visibleRowToAccessRow(
  row: VisibleSkillRow,
  workspaceId: string
): SkillAccessRow {
  return {
    id: row.accessBindingId,
    workspaceId: workspaceId,
    conversationTypeMaskOverride: null,
    status: "active",
    source: "manual",
    createdByWorkspaceMemberId: null,
    reason: null,
    createdAt: row.accessCreatedAt,
    revokedAt: null,
    skillId: row.skillId,
    bindScope: row.accessBindScope,
    actorId: row.actorId,
    conversationId: row.conversationId,
    remoteAgentId: row.remoteAgentId,
    workspaceMemberId: row.workspaceMemberId,
  }
}

export async function listVisibleSkills(input: {
  workspaceId: string
  workspaceMemberId?: string
  actorId?: string
  remoteAgentId?: string
  sessionId?: string
  conversationId?: string
  conversationKind?: "direct" | "group"
  isImConversation?: boolean
}) {
  const subjects = await buildVisibilitySubjects(input)
  // PR-fix-round-4: compute the scope subject set for this conversation
  // context once and pass it through to every lookupResources call so
  // scoped grants (subject=actor + scope=conversation) show up in the
  // skill list. Without this scoped grants were silently filtered out by
  // listGrantedResourceIds's default "scope IS NULL only" branch.
  const runtimeScopeSubjectIds = await computeRuntimeScopeSubjectIdsDefault({
    workspaceId: input.workspaceId,
    workspaceMemberId: input.workspaceMemberId,
    actorId: input.actorId,
    remoteAgentId: input.remoteAgentId,
    conversationId: input.conversationId,
  })
  // P1 fix (post-D4): subject_ids the principal can claim, including the
  // conversation subject when an active participant. Without this,
  // `subject=conversation C` bindings on skills are written + UI-visible
  // but the evaluator never surfaces them to participants of C.
  const runtimeSubjectIds = await computeRuntimeSubjectIdsForVisibilityDefault({
    workspaceId: input.workspaceId,
    workspaceMemberId: input.workspaceMemberId,
    actorId: input.actorId,
    remoteAgentId: input.remoteAgentId,
    conversationId: input.conversationId,
  })
  const autoLoadedSkills = await listAutoLoadedSkills({
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    conversationId: input.conversationId,
    conversationKind: input.conversationKind,
    isImConversation: input.isImConversation,
  })
  if (subjects.length === 0) {
    return autoLoadedSkills
  }

  const visibleSkillIds = new Set<string>()
  const lookups = await Promise.all(
    subjects.map((subject) =>
      lookupSkillResourcesDefault({
        subject,
        runtimeScopeSubjectIds,
        runtimeSubjectIds,
      })
    )
  )

  for (const ids of lookups) {
    for (const id of ids) {
      visibleSkillIds.add(id)
    }
  }

  const installedSkills =
    visibleSkillIds.size === 0
      ? []
      : await (async () => {
          const [visibleRows, bindingsBySkillId] = await Promise.all([
            loadVisibleSkillRows(Array.from(visibleSkillIds)),
            loadGrantsBySkillIdsForContext(Array.from(visibleSkillIds), {
              contextWorkspaceId: input.workspaceId,
              workspaceMemberId: input.workspaceMemberId,
              actorId: input.actorId,
              remoteAgentId: input.remoteAgentId,
              conversationId: input.conversationId,
            }),
          ])
          const workspacePolicyMap =
            await getWorkspaceCapabilityConversationTypePolicyMap(
              visibleRows.map((row) => row.workspaceId)
            )
          // type-key is loop-invariant (a property of the conversation, not the
          // skill binding), so resolve it once and use the pure key check below.
          const conversationTypeKey = resolveConversationTypeKey(
            input.conversationKind,
            input.isImConversation ?? false
          )

          const deduped = new Map<string, VisibleSkillRow>()
          for (const row of visibleRows) {
            const workspaceConversationTypeMask =
              workspacePolicyMap.get(row.workspaceId)?.installed_skill ||
              DEFAULT_CONVERSATION_TYPE_MASK
            const instanceConversationTypeMask =
              resolveInstalledSkillEffectiveConversationTypeMask({
                workspaceConversationTypeMask,
                conversationTypeMaskOverride: row.conversationTypeMaskOverride,
              })
            const bindings = (bindingsBySkillId.get(row.skillId) || []).filter(
              (binding) =>
                maskAllowsConversationTypeKey(
                  resolveNarrowedConversationTypeMask(
                    instanceConversationTypeMask,
                    binding.conversationTypeMaskOverride
                  ),
                  conversationTypeKey
                )
            )
            if (bindings.length === 0) {
              continue
            }
            const chosenBinding = [...bindings].sort(
              compareVisibleBindingPriority
            )[0]
            const candidate: VisibleSkillRow = {
              ...row,
              accessBindingId: chosenBinding?.id || row.accessBindingId,
              accessBindScope: chosenBinding?.bindScope || "workspace",
              conversationId: chosenBinding?.conversationId || null,
              actorId: chosenBinding?.actorId || null,
              remoteAgentId: chosenBinding?.remoteAgentId || null,
              workspaceMemberId: chosenBinding?.workspaceMemberId || null,
              accessCreatedAt: chosenBinding?.createdAt || row.accessCreatedAt,
            }
            const existing = deduped.get(row.skillId)
            if (!existing) {
              deduped.set(row.skillId, candidate)
              continue
            }
            if (
              compareVisibleBindingPriority(
                visibleRowToAccessRow(candidate, input.workspaceId),
                visibleRowToAccessRow(existing, input.workspaceId)
              ) < 0
            ) {
              deduped.set(row.skillId, candidate)
            }
          }

          return Array.from(deduped.values()).map(buildAvailableSkillPayload)
        })()

  const combined = new Map<string, AvailableSkillSummary>()
  for (const skill of installedSkills) {
    combined.set(skill.instanceId, skill)
  }
  for (const skill of autoLoadedSkills) {
    if (!combined.has(skill.instanceId)) {
      combined.set(skill.instanceId, skill)
    }
  }

  return Array.from(combined.values()).sort(compareAvailableSkillDiscoveryOrder)
}

export async function readVisibleSkill(input: {
  workspaceId: string
  actorId?: string
  remoteAgentId?: string
  sessionId?: string
  conversationId?: string
  conversationKind?: "direct" | "group"
  isImConversation?: boolean
  skillInstanceId: string
  assetPath?: string
}) {
  const visibleSkills = await listVisibleSkills({
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    remoteAgentId: input.remoteAgentId,
    sessionId: input.sessionId,
    conversationId: input.conversationId,
    conversationKind: input.conversationKind,
    isImConversation: input.isImConversation,
  })

  const skillInstanceId = input.skillInstanceId.trim()
  const match = visibleSkills.find(
    (skill) => skill.instanceId === skillInstanceId
  )

  if (!match) {
    throw new SkillError(
      404,
      `Visible skill instance "${input.skillInstanceId}" not found`
    )
  }

  const installedSkill = await loadInstalledSkillById(match.instanceId)
  if (!installedSkill) {
    throw new SkillError(
      404,
      `Visible skill instance "${input.skillInstanceId}" not found`
    )
  }

  if (!input.assetPath) {
    const synthetic = buildSyntheticEntryFile({
      frontmatter: frontmatterFromSnapshotRow(installedSkill),
      bodyBlocks: bodyBlocksFromSnapshotRow(installedSkill),
    })
    return {
      skill: match,
      asset: {
        path: synthetic.path,
        textContent: renderSkillBlocksToText(synthetic.contentBlocks),
        contentBlocks: synthetic.contentBlocks,
      },
    }
  }

  const targetPath = normalizePath(input.assetPath)
  if (targetPath === SKILL_ENTRY_PATH) {
    const synthetic = buildSyntheticEntryFile({
      frontmatter: frontmatterFromSnapshotRow(installedSkill),
      bodyBlocks: bodyBlocksFromSnapshotRow(installedSkill),
    })
    return {
      skill: match,
      asset: {
        path: synthetic.path,
        textContent: renderSkillBlocksToText(synthetic.contentBlocks),
        contentBlocks: synthetic.contentBlocks,
      },
    }
  }

  const asset = await loadSkillSnapshotFileByPath(
    installedSkill.currentSnapshotId,
    targetPath
  )
  if (!asset) {
    throw new SkillError(404, `Skill attachment "${targetPath}" not found`)
  }

  const contentBlocks = normalizeStoredBlocks(asset.contentBlocks)
  return {
    skill: match,
    asset: {
      path: asset.path,
      textContent: renderSkillBlocksToText(contentBlocks),
      contentBlocks,
    },
  }
}
