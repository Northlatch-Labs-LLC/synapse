import { z } from "zod"
import {
  CONVERSATION_PARTICIPANT_TYPE,
  CONVERSATION_TYPE_MASK_PRESETS,
  describeTransportKind,
  isGroupConversationKind,
  isTransportKind,
  resolveThreadSemantics,
  SEND_TO_INTENTS,
  mentionBlock,
  textBlock,
  textBlocks,
  textResult,
  type ToolDefinition,
} from "@synapse/shared"
import type {
  ConversationEntityRef,
  ConversationParticipantEntry,
} from "@synapse/shared/types"
import { rethrowToolExecutionError, throwToolError } from "../tool-errors.js"
import { registerToolPlugin } from "../tool-plugins.js"
import { buildReplyToRefUsageGuidance } from "../session-tool-guidance.js"
import { parseInviteActorToolInput } from "../session-tools-input-codec.js"
import {
  isActorActiveConversationParticipantDefault,
  listInviteableActorRowsDefault,
  type InviteableActor,
} from "../repo.js"
import { buildDefaultUserMention } from "../inline-ref-resolver.js"
import { getSession } from "../../session/service.js"
import { getTransportConnectorCapability } from "../../im/connectors/index.js"
import { addConversationParticipants } from "../../chat/add-participants.js"
import { resolveConversationReplyRef } from "../../chat/conversation-reply-ref.js"
import { sendConversationMessageFromParticipant } from "../../chat/item-write.js"
import { listConversationParticipantsUseCase as listConversationParticipants } from "../../chat/participant-roster.js"
import { buildNormalizedMessageContent } from "../../chat/message-content.js"
import {
  getThreadConversationId,
  getToolContextConversationId,
  getToolContextConversationKind,
  getToolContextConversationParticipants,
  getToolContextIsImConversation,
  getToolExecutionContext,
} from "./context.js"

type SendToCandidate = {
  participantType: "actor" | "workspace_member" | "external"
  participantId: string
  actorId?: string
  workspaceMemberId?: string
  userId?: string
  externalUserKey?: string
  title?: string
  role?: string
  name: string
  label: string
  aliases: string[]
}

const sendToIntentSchema = z.enum(SEND_TO_INTENTS)
const sendToInputSchema = z.strictObject({
  message: z.string().trim().min(1).max(12000),
  intent: sendToIntentSchema,
  summary: z.string().trim().min(1).max(240),
  replyToRef: z.string().trim().min(1).optional(),
})

function normalizeRawSendToInput(input: Record<string, unknown>) {
  return {
    message: input.message,
    intent: input.intent,
    summary: input.summary ?? input.task,
    replyToRef: input.replyToRef,
  }
}

function buildSendToDefinition(params: {
  conversationKind?: string
  otherParticipants: ConversationParticipantEntry[]
}): ToolDefinition {
  const rosterDesc = params.otherParticipants
    .map((member) => {
      switch (member.participantType) {
        case CONVERSATION_PARTICIPANT_TYPE.WORKSPACE_MEMBER:
          return `"${member.name}" (workspace member)`
        case CONVERSATION_PARTICIPANT_TYPE.EXTERNAL:
          return `"${member.name}" (external${member.linkedWorkspaceMemberName ? `, linked to workspace user ${member.linkedWorkspaceMemberName}` : ""})`
        default:
          return `"${member.name}" (actor${member.title ? `, ${member.title}` : ""})`
      }
    })
    .join(", ")
  const semantics = resolveThreadSemantics({
    kind: params.conversationKind,
    otherParticipantCount: params.otherParticipants.length,
  })

  if (
    semantics.addressingMode === "implicit_peer" &&
    params.otherParticipants.length === 1
  ) {
    const peerName = params.otherParticipants[0]!.name
    return {
      name: "send_to",
      description: `Send a visible message to the other participant in this direct thread. The recipient is implicit. Current peer: ${rosterDesc}.`,
      parameters: {
        type: "object",
        properties: {
          intent: {
            type: "string",
            description: "Why you are sending this message.",
            enum: [...SEND_TO_INTENTS],
          },
          summary: {
            type: "string",
            description:
              "A concise structured summary. For reply, summarize what you are replying with. For request, summarize what you want the other participant to do or answer.",
          },
          replyToRef: {
            type: "string",
            description: buildReplyToRefUsageGuidance("direct"),
          },
          message: {
            type: "string",
            description: `The visible message content sent in this direct thread with ${peerName}. Prefer inline <mention participantId="..."/>. You may also use <mention name="${peerName}"/> when the name is unique in the roster. Mention only when the sentence itself explicitly points to a participant.`,
          },
        },
        required: ["intent", "summary", "message"],
      },
    }
  }

  return {
    name: "send_to",
    description: `Send a visible conversation message in the current conversation. Group messages stay visible to everyone. Use inline mentions inside the message body only when the sentence explicitly refers to a participant. Active roster: ${rosterDesc}.`,
    parameters: {
      type: "object",
      properties: {
        intent: {
          type: "string",
          description:
            'Use "reply" when you are replying back with information or a result. Use "request" when you are delegating, asking, or requesting action.',
          enum: [...SEND_TO_INTENTS],
        },
        summary: {
          type: "string",
          description:
            "A concise structured summary for the UI. For request, state the requested action or question. For reply, state the substantive reply.",
        },
        replyToRef: {
          type: "string",
          description: buildReplyToRefUsageGuidance("group"),
        },
        message: {
          type: "string",
          description:
            'The visible message content. Prefer inline <mention participantId="..."/>. You may also use <mention name="..."/> when the name is unique in the roster. Do not mechanically mention people at the start of every group message.',
        },
      },
      required: ["intent", "summary", "message"],
    },
  }
}

function buildSendToMention(candidate: SendToCandidate): ConversationEntityRef {
  return {
    participantId: candidate.participantId,
    participantType: candidate.participantType,
    actorId: candidate.actorId,
    workspaceMemberId: candidate.workspaceMemberId,
    externalUserKey: candidate.externalUserKey,
    name: candidate.name,
    title: candidate.title,
    role: candidate.role,
  }
}

function formatInviteableActor(actor: InviteableActor): string {
  const title = actor.title || actor.role || "Actor"
  return `${actor.displayName} (${title}) [${actor.id}]${actor.summary ? ` - ${actor.summary}` : ""}`
}

function buildSendToCandidates(
  participants: any[],
  currentActorId?: string
): SendToCandidate[] {
  const candidates: SendToCandidate[] = []

  for (const participant of participants) {
    if (participant.state !== "active") continue

    if (participant.actorId) {
      if (participant.actorId === currentActorId) continue
      const name =
        participant.participantName ||
        participant.displayName ||
        "Unknown actor"
      const title =
        participant.participantTitle || participant.participantRole || "Actor"
      candidates.push({
        participantType: "actor",
        participantId: participant.id,
        actorId: participant.actorId,
        title: participant.participantTitle || undefined,
        role: participant.participantRole || undefined,
        name,
        label: `"${name}" (actor${title ? `, ${title}` : ""})`,
        aliases: [name],
      })
      continue
    }

    if (participant.userId) {
      const name = participant.userName || "User"
      const transportKind = isTransportKind(participant.transportKind)
        ? participant.transportKind
        : undefined
      const transportLabel = transportKind
        ? `, reachable via ${
            getTransportConnectorCapability(transportKind)?.displayName ??
            describeTransportKind(transportKind)
          }`
        : ""
      candidates.push({
        participantType: "workspace_member",
        participantId: participant.id,
        workspaceMemberId: participant.workspaceMemberId,
        name,
        title: "Workspace member",
        label: `"${name}" (workspace member${transportLabel})`,
        aliases: [name],
      })
      continue
    }

    if (
      participant.participantType === CONVERSATION_PARTICIPANT_TYPE.EXTERNAL
    ) {
      const linkedWorkspaceMemberName = participant.linkedUserName || undefined
      const name =
        participant.transportDisplayName ||
        participant.displayName ||
        linkedWorkspaceMemberName ||
        "External participant"
      const aliases = Array.from(
        new Set(
          [name, linkedWorkspaceMemberName].filter(
            (value): value is string =>
              typeof value === "string" && value.trim().length > 0
          )
        )
      )
      candidates.push({
        participantType: "external",
        participantId: participant.id,
        externalUserKey: participant.transportExternalId || undefined,
        name,
        title: linkedWorkspaceMemberName
          ? `Linked workspace user: ${linkedWorkspaceMemberName}`
          : "External participant",
        label:
          linkedWorkspaceMemberName && linkedWorkspaceMemberName !== name
            ? `"${name}" (external, linked to workspace user ${linkedWorkspaceMemberName})`
            : `"${name}" (external)`,
        aliases,
      })
    }
  }

  return candidates
}

async function listInviteableActors(params: {
  workspaceId: string
  conversationId: string
  actorId: string
}): Promise<InviteableActor[]> {
  return listInviteableActorRowsDefault(params)
}

async function canActorUseInviteActorTool(params: {
  actorId: string
  conversationId: string
  conversationKind?: "direct" | "group"
  isImConversation?: boolean
}) {
  // invite_actor is restricted to NATIVE (in-app) group conversations. Actors
  // must not pull additional actors into an IM-bridged group chat (preserves the
  // pre-refactor "internal group only" behavior; the bit-mask equivalent is the
  // native `group` bit, NOT GROUP_ONLY which also includes im_group).
  if (
    !params.conversationId ||
    !isGroupConversationKind(params.conversationKind) ||
    params.isImConversation
  ) {
    return false
  }

  return isActorActiveConversationParticipantDefault(
    params.conversationId,
    params.actorId
  )
}

function buildInviteActorDefinition(candidates: InviteableActor[]) {
  const candidateDirectory = candidates
    .map(
      (candidate) => `\`${candidate.id}\`: ${formatInviteableActor(candidate)}`
    )
    .join("; ")

  return {
    name: "invite_actor",
    description:
      "Invite one or more new actors to join the current conversation. " +
      "Only the listed actors can be invited right now. " +
      `Available invite candidates: ${candidateDirectory}`,
    parameters: {
      type: "object",
      properties: {
        actorIds: {
          type: "array",
          description:
            "One or more actor IDs from the available invite candidate list.",
          items: {
            type: "string",
            enum: candidates.map((candidate) => candidate.id),
          },
          minItems: 1,
          uniqueItems: true,
        },
        reason: {
          type: "string",
          description:
            "Shared reason and initial instruction sent to every invited actor.",
        },
      },
      required: ["actorIds", "reason"],
    },
  }
}

export function registerCommunicationToolPlugins(): void {
  registerToolPlugin({
    name: "send_to",
    definition: {
      name: "send_to",
      description:
        "Send a visible conversation message in the current thread. Messages remain visible to the whole conversation. Include whether this is a reply or a request, and include a short structured summary for UI rendering.",
      parameters: {
        type: "object",
        properties: {
          intent: {
            type: "string",
            description: "Why you are sending this message.",
            enum: [...SEND_TO_INTENTS],
          },
          summary: {
            type: "string",
            description:
              "A concise structured summary. For reply, summarize what you are replying with. For request, summarize what you want someone to do or answer.",
          },
          replyToRef: {
            type: "string",
            description:
              'Optional short message reference such as "m_1775264233848001" from the XML context when you are replying to a specific message.',
          },
          message: {
            type: "string",
            description:
              'The visible message content. Prefer inline <mention participantId="..."/>. You may also use <mention name="..."/> when the name is unique in the roster. Mention only when the sentence itself explicitly points to a participant.',
          },
        },
        required: ["intent", "summary", "message"],
      },
    },
    resolve: (ctx) => {
      const conversationId = getToolContextConversationId(ctx)
      const conversationParticipants =
        getToolContextConversationParticipants(ctx)
      if (!conversationId || !conversationParticipants?.length) {
        return { active: false, definition: null as any }
      }
      const otherParticipants = conversationParticipants.filter(
        (m) =>
          m.participantType ===
            CONVERSATION_PARTICIPANT_TYPE.WORKSPACE_MEMBER ||
          m.id !== ctx.actorId
      )
      if (otherParticipants.length === 0) {
        return { active: false, definition: null as any }
      }
      return {
        active: true,
        definition: buildSendToDefinition({
          conversationKind: getToolContextConversationKind(ctx),
          otherParticipants,
        }),
      }
    },
    execute: async (input) => {
      const parsed = sendToInputSchema.safeParse(
        normalizeRawSendToInput(input as Record<string, unknown>)
      )
      if (!parsed.success) {
        throwToolError("Invalid input for send_to.", {
          details: parsed.error.issues.map((issue) => issue.message),
        })
      }
      const { intent, summary, message, replyToRef } = parsed.data

      const context = getToolExecutionContext()
      if (!context) {
        throwToolError("No session context available")
      }

      const session = await getSession(context.sessionId)
      const conversationId = getThreadConversationId(session)
      if (!session || !conversationId) {
        throwToolError(
          "Current session is not attached to a thread conversation"
        )
      }

      const allMembers = await listConversationParticipants(conversationId)
      const senderParticipant = allMembers.find(
        (member: any) =>
          member.actorId === context.actorId && member.state === "active"
      )
      if (!senderParticipant?.id) {
        throwToolError(
          "Current actor is not an active participant in this conversation."
        )
      }
      const mentionCandidates = buildSendToCandidates(allMembers)
      const normalizedMessage = await buildNormalizedMessageContent({
        content: message,
        inlineReferences: {
          mentionCandidates: mentionCandidates.map(buildSendToMention),
          defaultUser: buildDefaultUserMention({
            workspaceMemberId: context.workspaceMemberId,
            userName: "User",
          }),
        },
      })
      if (normalizedMessage.referenceWarnings.length > 0) {
        throwToolError("Invalid inline references in message.", {
          details: normalizedMessage.referenceWarnings,
        })
      }
      const replyTarget = await resolveConversationReplyRef({
        conversationId,
        participantId: senderParticipant.id,
        replyRef: replyToRef,
      })

      await sendConversationMessageFromParticipant({
        workspaceId: session.workspaceId,
        conversationId,
        senderParticipantId: senderParticipant.id,
        sessionId: context.sessionId,
        role: "assistant",
        contentBlocks: normalizedMessage.contentBlocks,
        replyToItemId: replyTarget?.itemId,
        metadata: {
          sendToIntent: intent,
          sendToSummary: summary,
        },
      })

      const result: Record<string, unknown> = {
        success: true,
        intent,
        summary,
        replyToRef: replyTarget?.ref,
        message: "Message sent.",
      }
      return textResult(JSON.stringify(result))
    },
  })

  registerToolPlugin({
    name: "invite_actor",
    conversationTypeMask: CONVERSATION_TYPE_MASK_PRESETS.NATIVE_GROUP_ONLY,
    definition: {
      name: "invite_actor",
      description:
        "Invite one or more new actors to join the current conversation.",
      parameters: {
        type: "object",
        properties: {
          actorIds: {
            type: "array",
            description: "Actor IDs to invite.",
            items: { type: "string" },
          },
          reason: {
            type: "string",
            description:
              "Reason for inviting / initial instruction for the actor(s)",
          },
        },
        required: ["actorIds", "reason"],
      },
    },
    resolve: async (ctx): Promise<{ active: boolean; definition: any }> => {
      const conversationId = getToolContextConversationId(ctx)
      const requesterAllowed = conversationId
        ? await canActorUseInviteActorTool({
            actorId: ctx.actorId,
            conversationId,
            conversationKind: getToolContextConversationKind(ctx),
            isImConversation: getToolContextIsImConversation(ctx),
          })
        : false
      if (!requesterAllowed) {
        return { active: false, definition: null as any }
      }

      const candidates = await listInviteableActors({
        workspaceId: ctx.workspaceId,
        conversationId: conversationId!,
        actorId: ctx.actorId,
      })

      if (candidates.length === 0) {
        return { active: false, definition: null as any }
      }

      return {
        active: true,
        definition: buildInviteActorDefinition(candidates),
      }
    },
    execute: async (input) => {
      const context = getToolExecutionContext()
      if (!context) {
        throwToolError("No session context available")
      }

      const session = await getSession(context.sessionId)
      const conversationId = getThreadConversationId(session)
      if (!session || !conversationId) {
        throwToolError(
          "Current session is not attached to a thread conversation"
        )
      }
      if (!isGroupConversationKind(session.conversationKind)) {
        throwToolError("invite_actor is only available in group conversations.")
      }
      if (session.isImConversation) {
        throwToolError(
          "invite_actor is not available in IM group conversations."
        )
      }
      const requesterAllowed = await canActorUseInviteActorTool({
        actorId: context.actorId,
        conversationId,
        conversationKind: session.conversationKind,
        isImConversation: session.isImConversation,
      })
      if (!requesterAllowed) {
        throwToolError(
          "Actor is not allowed to invite participants into this conversation."
        )
      }

      const { reason, requestedActorIds, fallbackNames } =
        parseInviteActorToolInput(input)

      const candidates = await listInviteableActors({
        workspaceId: session.workspaceId,
        conversationId,
        actorId: context.actorId,
      })
      const candidateById = new Map(
        candidates.map((candidate) => [candidate.id, candidate])
      )
      const candidatesByName = new Map<string, InviteableActor[]>()
      for (const candidate of candidates) {
        const key = candidate.displayName.trim().toLowerCase()
        const matches = candidatesByName.get(key) || []
        matches.push(candidate)
        candidatesByName.set(key, matches)
      }

      const resolvedActors: InviteableActor[] = []
      const resolutionErrors: string[] = []

      for (const actorId of requestedActorIds) {
        const candidate = candidateById.get(actorId)
        if (!candidate) {
          resolutionErrors.push(
            `Actor ID "${actorId}" is not currently inviteable.`
          )
          continue
        }
        resolvedActors.push(candidate)
      }

      for (const actorName of fallbackNames) {
        const matches = candidatesByName.get(actorName.toLowerCase()) || []
        if (matches.length === 0) {
          resolutionErrors.push(
            `Actor "${actorName}" is not currently inviteable.`
          )
          continue
        }
        if (matches.length > 1) {
          resolutionErrors.push(
            `Actor name "${actorName}" is ambiguous. Use actorIds instead: ${matches.map((candidate) => candidate.id).join(", ")}`
          )
          continue
        }
        resolvedActors.push(matches[0]!)
      }

      if (resolvedActors.length === 0) {
        throwToolError("No inviteable actors were resolved.", {
          details: resolutionErrors,
          extra: {
            availableCandidates: candidates.map((candidate) => ({
              id: candidate.id,
              displayName: candidate.displayName,
              title: candidate.title || candidate.role || "Actor",
              summary: candidate.summary,
            })),
          },
        })
      }

      if (resolutionErrors.length > 0) {
        throwToolError("Some requested actors are invalid or ambiguous.", {
          details: resolutionErrors,
          extra: {
            availableCandidates: candidates.map((candidate) => ({
              id: candidate.id,
              displayName: candidate.displayName,
              title: candidate.title || candidate.role || "Actor",
              summary: candidate.summary,
            })),
          },
        })
      }

      const uniqueActors = Array.from(
        new Map(
          resolvedActors.map((candidate) => [candidate.id, candidate])
        ).values()
      )

      try {
        const inviterMember = (
          await listConversationParticipants(conversationId)
        ).find(
          (member: any) =>
            member.actorId === context.actorId && member.state === "active"
        )
        if (!inviterMember?.id) {
          throwToolError(
            "Current actor is not an active participant in this conversation."
          )
        }
        const addResult = await addConversationParticipants({
          conversationId,
          workspaceId: session.workspaceId,
          actorIds: uniqueActors.map((candidate) => candidate.id),
        })
        const invitedActorIds = new Set(
          addResult
            .filter((member: any) => member.actorId)
            .map((member: any) => member.actorId as string)
        )
        const invitedActors = uniqueActors.filter((candidate) =>
          invitedActorIds.has(candidate.id)
        )
        const skippedActors = uniqueActors
          .filter((candidate) => !invitedActorIds.has(candidate.id))
          .map((candidate) => ({
            id: candidate.id,
            displayName: candidate.displayName,
            reason: "Actor already in conversation",
          }))

        if (invitedActors.length === 0) {
          throwToolError("No new actors were invited.", {
            extra: { skippedActors },
          })
        }

        await sendConversationMessageFromParticipant({
          workspaceId: session.workspaceId,
          conversationId,
          senderParticipantId: inviterMember?.id,
          sessionId: context.sessionId,
          role: "assistant",
          contentBlocks: [
            ...invitedActors.flatMap((candidate, index) => {
              const participant = addResult.find(
                (member: any) => member.actorId === candidate.id
              )
              if (!participant?.id) {
                return []
              }
              const mention = mentionBlock({
                mention: {
                  participantId: participant.id,
                  participantType: "actor",
                  actorId: candidate.id,
                  name: candidate.displayName,
                  title: candidate.title,
                  role: candidate.role,
                },
              })
              const needsSpacer =
                index < invitedActors.length - 1 || reason.trim().length > 0
              return needsSpacer ? [mention, textBlock(" ")] : [mention]
            }),
            ...textBlocks(reason),
          ],
        })

        return textResult(
          JSON.stringify({
            success: true,
            invitedActors: invitedActors.map((candidate) => ({
              id: candidate.id,
              displayName: candidate.displayName,
              title: candidate.title || candidate.role || "Actor",
              summary: candidate.summary,
            })),
            skippedActors,
            message:
              invitedActors.length === 1
                ? `${invitedActors[0]!.displayName} has been invited to the conversation and notified.`
                : `${invitedActors.map((candidate) => candidate.displayName).join(", ")} have been invited to the conversation and notified.`,
          })
        )
      } catch (err: any) {
        rethrowToolExecutionError(err, "Failed to invite actor(s)")
      }
    },
  })
}
