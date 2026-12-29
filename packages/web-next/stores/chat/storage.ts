import { nowIsoInstant } from "@synapse/shared/datetime"
import { api } from "@/lib/api"
import {
  createEmptyStoredChatQueueState,
  mergeStoredQueueTransition,
  updateStoredChatQueueState,
  type StoredChatQueueState,
} from "@/lib/chat-persistence"
import { isChatServiceWorkerActive } from "@/lib/chat-service-worker"
import type { ChatConversationItem, Timestamp } from "@synapse/shared"
import { extractText } from "@synapse/shared"
import {
  clearConversationTombstone,
  toStoredChatQueueState,
} from "../chat-store-queue"
import {
  applyReadWatermarkAck,
  mergeRawItems,
  pruneConversationFromSnapshot,
  upsertRawConversation,
} from "./selectors"
import type { ChatWorkspaceSnapshot } from "./types"

export const OUTBOX_RETRY_DELAYS_MS = [
  1500, 3000, 5000, 8000, 12000, 20000, 30000,
]

let persistPromise: Promise<void> = Promise.resolve()

// In-memory (NOT persisted) per-workspace high-water mark of durable sync
// frames applied live. Initialized to the persisted inboxCursor on load and
// refreshed after every sync/bootstrap. Used only for live ordering/gap
// detection; the persisted inboxCursor remains the authoritative resume cursor.
const liveCursorByWorkspace = new Map<string, number>()

export function getLiveCursor(
  workspaceId: string,
  persistedCursor: number
): number {
  return Math.max(liveCursorByWorkspace.get(workspaceId) ?? 0, persistedCursor)
}

export function setLiveCursor(workspaceId: string, value: number): void {
  liveCursorByWorkspace.set(
    workspaceId,
    Math.max(liveCursorByWorkspace.get(workspaceId) ?? 0, value)
  )
}

export function createEmptyWorkspaceSnapshot(
  workspaceId: string
): ChatWorkspaceSnapshot {
  return {
    ...createEmptyStoredChatQueueState(workspaceId),
    conversations: [],
  }
}

export function latestIsoTimestamp(
  currentValue?: Timestamp,
  nextValue?: Timestamp
): Timestamp | undefined {
  if (!currentValue) {
    return nextValue
  }
  if (!nextValue) {
    return currentValue
  }
  return new Date(currentValue).getTime() >= new Date(nextValue).getTime()
    ? currentValue
    : nextValue
}

export function mergeStoredQueueIntoSnapshot(
  snapshot: ChatWorkspaceSnapshot | null,
  queueState: StoredChatQueueState
): ChatWorkspaceSnapshot {
  const baseSnapshot =
    snapshot && snapshot.workspaceId === queueState.workspaceId
      ? snapshot
      : createEmptyWorkspaceSnapshot(queueState.workspaceId)

  return {
    ...baseSnapshot,
    version: queueState.version,
    workspaceId: queueState.workspaceId,
    workspaceMemberId:
      queueState.workspaceMemberId ?? baseSnapshot.workspaceMemberId,
    clientInstanceId:
      queueState.clientInstanceId ?? baseSnapshot.clientInstanceId,
    inboxCursor: Math.max(baseSnapshot.inboxCursor, queueState.inboxCursor),
    lastBootstrappedAt: latestIsoTimestamp(
      baseSnapshot.lastBootstrappedAt,
      queueState.lastBootstrappedAt
    ),
    pendingReads: queueState.pendingReads,
    outbox: queueState.outbox,
    tombstones: queueState.tombstones,
    conversations: baseSnapshot.conversations,
  }
}

export function queuePersistSnapshot(
  previousSnapshot: ChatWorkspaceSnapshot | null,
  nextSnapshot: ChatWorkspaceSnapshot | null,
  isEpochActive?: () => boolean
) {
  if (!nextSnapshot || typeof window === "undefined") {
    return Promise.resolve()
  }

  const previousQueueState = toStoredChatQueueState(previousSnapshot)
  const nextQueueState = toStoredChatQueueState(nextSnapshot)
  if (!nextQueueState) {
    return Promise.resolve()
  }

  persistPromise = persistPromise
    .then(() => {
      if (isEpochActive && !isEpochActive()) {
        return
      }
      return updateStoredChatQueueState(
        nextQueueState.workspaceId,
        (currentState) =>
          mergeStoredQueueTransition(
            currentState,
            previousQueueState,
            nextQueueState
          )
      )
    })
    .catch(() => undefined)

  return persistPromise
}

export function buildDesktopDeviceLabel() {
  if (typeof navigator === "undefined") {
    return "Web Desktop"
  }

  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } })
      .userAgentData?.platform ||
    navigator.platform ||
    "Desktop"

  return `Web Desktop (${platform})`
}

export async function bootstrapWorkspaceSnapshot(
  workspaceId: string,
  snapshot: ChatWorkspaceSnapshot | null
) {
  const bootstrap = await api.getChatBootstrap(workspaceId)

  let baseSnapshot = snapshot ?? createEmptyWorkspaceSnapshot(workspaceId)
  if (
    baseSnapshot.workspaceMemberId &&
    baseSnapshot.workspaceMemberId !== bootstrap.workspaceMemberId
  ) {
    baseSnapshot = createEmptyWorkspaceSnapshot(workspaceId)
  }

  const clientInstanceInput = {
    platform: "web-desktop",
    deviceLabel: buildDesktopDeviceLabel(),
    metadata: {
      workspaceMemberId: bootstrap.workspaceMemberId,
    },
  }

  let clientInstanceId = baseSnapshot.clientInstanceId || null
  if (clientInstanceId) {
    const response = await api.touchChatClientInstance(
      workspaceId,
      clientInstanceId,
      clientInstanceInput
    )
    clientInstanceId = response.clientInstanceId
  }

  if (!clientInstanceId) {
    const response = await api.createChatClientInstance(
      workspaceId,
      clientInstanceInput
    )
    clientInstanceId = response.clientInstanceId
  }

  // Authoritative prune: the bootstrap conversation set is the member's current
  // live set. Any locally-known conversation NOT in it (e.g. removed while this
  // device was offline, so it never saw membership.updated) is pruned and
  // tombstoned at the bootstrap cursor — guarding against a stale lower-seq
  // upsert resurrecting it. Conversely, conversations the server returns as live
  // get their tombstone cleared (legitimate re-add).
  const liveIds = new Set(
    bootstrap.conversations.map((conversation) => conversation.conversationId)
  )
  let prunedBase: ChatWorkspaceSnapshot = baseSnapshot
  for (const conversation of baseSnapshot.conversations) {
    if (!liveIds.has(conversation.conversationId)) {
      prunedBase = pruneConversationFromSnapshot(
        prunedBase,
        conversation.conversationId,
        bootstrap.nextInboxCursor
      )
    }
  }
  for (const conversationId of liveIds) {
    prunedBase = clearConversationTombstone(prunedBase, conversationId)
  }

  // Bootstrap advances the authoritative resume cursor; refresh the live cursor
  // to match so the next live frame isn't misjudged as a gap.
  const nextInboxCursor = Math.max(
    prunedBase.inboxCursor,
    bootstrap.nextInboxCursor
  )
  setLiveCursor(workspaceId, nextInboxCursor)

  return {
    ...prunedBase,
    workspaceId,
    workspaceMemberId: bootstrap.workspaceMemberId,
    clientInstanceId,
    inboxCursor: nextInboxCursor,
    lastBootstrappedAt: nowIsoInstant(),
    conversations: bootstrap.conversations.reduce(
      upsertRawConversation,
      prunedBase.conversations
    ),
  }
}

export async function flushPendingReadsInternal(
  snapshot: ChatWorkspaceSnapshot
) {
  if (!snapshot.clientInstanceId) {
    return snapshot
  }

  // S10: when the service worker is actively controlling the page, it owns
  // read-watermark flushing exclusively. The main-thread store still tracks
  // pendingReads optimistically (so the unread badge clears immediately) but
  // skips the POST — the SW will pick the entries up via the shared IDB
  // queue and broadcast `chat:queue-updated` when done.
  if (isChatServiceWorkerActive()) {
    return snapshot
  }

  let nextSnapshot = snapshot
  const pendingReads = Object.values(snapshot.pendingReads).sort(
    (left, right) => left.readUpToSequence - right.readUpToSequence
  )

  for (const entry of pendingReads) {
    try {
      const response = await api.updateChatConversationReadWatermark(
        snapshot.workspaceId,
        entry.conversationId,
        {
          clientInstanceId: snapshot.clientInstanceId,
          readUpToSequence: entry.readUpToSequence,
          lastVisibleSequence: entry.lastVisibleSequence,
        }
      )
      nextSnapshot = applyReadWatermarkAck(nextSnapshot, response)
    } catch {
      break
    }
  }

  return nextSnapshot
}

export async function flushOutboxInternal(
  snapshot: ChatWorkspaceSnapshot,
  selectedConversationId: string | null,
  loadedMessageItems: ChatConversationItem[]
) {
  if (!snapshot.clientInstanceId) {
    return {
      snapshot,
      loadedMessageItems,
      retryAttemptCount: null as number | null,
    }
  }

  // S10: when the service worker is the active flush owner, the main thread
  // skips POSTing outbox entries. The SW reads the same IDB queue and
  // POSTs once per clientMessageId, then broadcasts `chat:queue-updated`.
  if (isChatServiceWorkerActive()) {
    return {
      snapshot,
      loadedMessageItems,
      retryAttemptCount: null as number | null,
    }
  }

  let nextSnapshot = snapshot
  let nextLoadedMessageItems = loadedMessageItems
  let retryAttemptCount: number | null = null

  const entries = Object.values(snapshot.outbox).sort(
    (left, right) => left.optimisticSequence - right.optimisticSequence
  )

  for (const entry of entries) {
    nextSnapshot = {
      ...nextSnapshot,
      outbox: {
        ...nextSnapshot.outbox,
        [entry.clientMessageId]: {
          ...nextSnapshot.outbox[entry.clientMessageId]!,
          attemptCount:
            nextSnapshot.outbox[entry.clientMessageId]!.attemptCount + 1,
          lastAttemptAt: nowIsoInstant(),
        },
      },
    }

    try {
      const response = await api.sendChatConversationMessage(
        snapshot.workspaceId,
        entry.conversationId,
        {
          clientInstanceId: snapshot.clientInstanceId,
          clientMessageId: entry.clientMessageId,
          contentBlocks: entry.contentBlocks,
          replyToItemId: entry.replyToItemId,
        }
      )

      const nextOutbox = { ...nextSnapshot.outbox }
      delete nextOutbox[entry.clientMessageId]

      const currentConversation = nextSnapshot.conversations.find(
        (conversation) => conversation.conversationId === entry.conversationId
      )

      nextSnapshot = {
        ...nextSnapshot,
        outbox: nextOutbox,
        conversations: currentConversation
          ? upsertRawConversation(nextSnapshot.conversations, {
              ...currentConversation,
              updatedAt: response.item.createdAt,
              lastItem: {
                itemId: response.item.id,
                sequence: response.item.sequence,
                itemType: response.item.itemType,
                subtype: response.item.subtype,
                previewText:
                  extractText(response.item.contentBlocks).trim() ||
                  response.item.content ||
                  (response.item.itemType === "event"
                    ? response.item.subtype
                    : "Attachment"),
                authorParticipantId: response.item.authorParticipantId,
                author: response.item.author,
                createdAt: response.item.createdAt,
              },
            })
          : nextSnapshot.conversations,
      }

      if (selectedConversationId === entry.conversationId) {
        nextLoadedMessageItems = mergeRawItems(nextLoadedMessageItems, [
          response.item,
        ])
      }
    } catch (error) {
      const currentEntry = nextSnapshot.outbox[entry.clientMessageId]
      if (!currentEntry) {
        break
      }

      retryAttemptCount = currentEntry.attemptCount
      nextSnapshot = {
        ...nextSnapshot,
        outbox: {
          ...nextSnapshot.outbox,
          [entry.clientMessageId]: {
            ...currentEntry,
            status: "retrying",
            // datetime-ok: records the FIRST failure instant; the || only
            // preserves the original failure time across retries (catch path).
            firstFailedAt: currentEntry.firstFailedAt || nowIsoInstant(),
            lastErrorMessage:
              error instanceof Error ? error.message : "Failed to send message",
          },
        },
      }
      break
    }
  }

  return {
    snapshot: nextSnapshot,
    loadedMessageItems: nextLoadedMessageItems,
    retryAttemptCount,
  }
}
