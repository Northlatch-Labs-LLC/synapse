"use client"

import { create } from "zustand"
import { nowIsoInstant } from "@synapse/shared/datetime"
import { api } from "@/lib/api"
import {
  createEmptyStoredChatQueueState,
  loadStoredChatQueueState,
} from "@/lib/chat-persistence"
import type { Timestamp } from "@synapse/shared"
import {
  isChatServiceWorkerActive,
  requestChatServiceWorkerSync,
} from "@/lib/chat-service-worker"
import { withClientSpan } from "@/lib/client-trace"
import { createUuid } from "@/lib/uuid"
import type {
  ActorRuntimeState,
  ChatConversationItem,
  ChatSyncEvent,
  RemoteAgentRuntimeState,
  TaskSummary,
} from "@synapse/shared"
import { CONVERSATION_KIND } from "@synapse/shared"
import {
  rebaseQueueFieldsOntoLatest,
  shouldApplyDrainedSyncEvent,
} from "./chat-store-queue"
import {
  applyReadWatermarkAck,
  applySyncEventToSnapshot,
  applyTaskUpdatedToSnapshot,
  chatItemToFeedMessage,
  clearDeliveredOutbox,
  createStateFromSnapshot,
  deriveConversationSummaries,
  mergeRawItems,
  patchTaskInRawItems,
  sumConversationUnread,
  upsertRawConversation,
} from "./chat/selectors"
import {
  OUTBOX_RETRY_DELAYS_MS,
  bootstrapWorkspaceSnapshot,
  createEmptyWorkspaceSnapshot,
  flushOutboxInternal,
  flushPendingReadsInternal,
  getLiveCursor,
  mergeStoredQueueIntoSnapshot,
  queuePersistSnapshot as queuePersistSnapshotRaw,
  setLiveCursor,
} from "./chat/storage"
import type {
  ChatState,
  ChatWorkspaceSnapshot,
  OutboxEntry,
} from "./chat/types"

import { createLogger } from "@/lib/client-logger"

export type {
  ActorAvatarStatus,
  ChatState,
  ChatWorkspaceSnapshot,
  ConversationMember,
  ConversationParticipant,
  ConversationRuntimeMap,
  ConversationSummary,
  FeedMessage,
  OutboxEntry,
  RemoteAgentAvatarStatus,
  ThinkingPhase,
} from "./chat/types"
export {
  remoteAgentRuntimeToAvatarStatus,
  runtimePhaseToBadgePhase,
  runtimeToAvatarStatus,
} from "./chat/selectors"

const clientLog = createLogger("web.stores.chat-store")

let bootstrapPromise: Promise<void> | null = null
let bootstrapWorkspaceId: string | null = null
let syncPromise: Promise<void> | null = null
let outboxFlushPromise: Promise<void> | null = null
let outboxRetryTimer: ReturnType<typeof setTimeout> | null = null
let activeEpoch = 0

// Monotonic floor for optimistic message sort keys. Never decreases, so a
// backward wall-clock jump can never mint a key below an earlier still-pending
// message. See sendMessage for the full rationale.
let optimisticSequenceFloor = 0

// Set when a live frame arrives with a gap (memberSeq > base+1) while a sync is
// already in flight — the in-flight sync resumes from a cursor below the gap, so
// it must run one more time after finishing to backfill. See syncFromServer.
let needsResync = false

function queuePersistSnapshot(
  previousSnapshot: ChatWorkspaceSnapshot | null,
  nextSnapshot: ChatWorkspaceSnapshot | null
) {
  const epoch = activeEpoch
  return queuePersistSnapshotRaw(
    previousSnapshot,
    nextSnapshot,
    () => epoch === activeEpoch
  )
}

function clearOutboxRetryTimer() {
  if (outboxRetryTimer) {
    clearTimeout(outboxRetryTimer)
    outboxRetryTimer = null
  }
}

function scheduleOutboxRetry(attemptCount: number) {
  clearOutboxRetryTimer()

  const index = Math.max(
    0,
    Math.min(attemptCount, OUTBOX_RETRY_DELAYS_MS.length - 1)
  )
  const baseDelay = OUTBOX_RETRY_DELAYS_MS[index] || 30000
  const delay = baseDelay + Math.round(Math.random() * 600)

  outboxRetryTimer = setTimeout(() => {
    outboxRetryTimer = null
    void useChatStore.getState().flushOutbox()
  }, delay)
}

export const useChatStore = create<ChatState>((set, get) => ({
  activeWorkspaceId: null,
  workspaceMemberId: null,
  clientInstanceId: null,
  selectedConversationId: null,
  visibleConversationId: null,
  conversations: [],
  messages: [],
  outbox: {},
  pendingReads: {},
  loadingConversations: false,
  loadingMessages: false,
  syncing: false,
  runtimeMap: {},
  remoteAgentRuntimeMap: {},
  runtimeSeqMap: {},
  totalUnread: 0,
  typingByConversation: {},
  snapshot: null,
  loadedMessageItems: [],

  deactivate: () => {
    activeEpoch += 1
    clearOutboxRetryTimer()
    bootstrapPromise = null
    bootstrapWorkspaceId = null
    syncPromise = null
    outboxFlushPromise = null
    needsResync = false

    set({
      activeWorkspaceId: null,
      workspaceMemberId: null,
      clientInstanceId: null,
      selectedConversationId: null,
      visibleConversationId: null,
      conversations: [],
      messages: [],
      outbox: {},
      pendingReads: {},
      loadingConversations: false,
      loadingMessages: false,
      syncing: false,
      runtimeMap: {},
      remoteAgentRuntimeMap: {},
      runtimeSeqMap: {},
      totalUnread: 0,
      typingByConversation: {},
      snapshot: null,
      loadedMessageItems: [],
    })
  },

  loadConversations: async (workspaceId, options) => {
    const currentState = get()
    const shouldShowLoading =
      !options?.silent || currentState.conversations.length === 0

    if (bootstrapPromise && bootstrapWorkspaceId === workspaceId) {
      return bootstrapPromise
    }

    const epoch = activeEpoch
    bootstrapWorkspaceId = workspaceId
    bootstrapPromise = (async () => {
      if (shouldShowLoading) {
        set({
          activeWorkspaceId: workspaceId,
          loadingConversations: true,
        })
      } else if (get().activeWorkspaceId !== workspaceId) {
        set({
          activeWorkspaceId: workspaceId,
        })
      }

      const persistedQueueState =
        (await loadStoredChatQueueState(workspaceId).catch(() => null)) ||
        createEmptyStoredChatQueueState(workspaceId)

      if (
        epoch !== activeEpoch ||
        (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId)
      ) {
        return
      }

      const currentSnapshot = get().snapshot
      const baseSnapshot =
        currentSnapshot?.workspaceId === workspaceId
          ? mergeStoredQueueIntoSnapshot(currentSnapshot, persistedQueueState)
          : mergeStoredQueueIntoSnapshot(null, persistedQueueState)

      const nextSnapshot = await bootstrapWorkspaceSnapshot(
        workspaceId,
        baseSnapshot
      )

      if (
        epoch !== activeEpoch ||
        (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId)
      ) {
        return
      }

      set((state) => ({
        ...createStateFromSnapshot(state, nextSnapshot),
        loadingConversations: false,
      }))
      void queuePersistSnapshot(baseSnapshot, nextSnapshot)
      await get().syncFromServer(workspaceId)
    })()
      .catch((error) => {
        if (epoch !== activeEpoch) {
          return
        }
        clientLog.error("Failed to load conversations:", error)
        set({
          loadingConversations: false,
        })
      })
      .finally(() => {
        if (epoch === activeEpoch && bootstrapWorkspaceId === workspaceId) {
          bootstrapWorkspaceId = null
          bootstrapPromise = null
        }
      })

    return bootstrapPromise
  },

  reloadPersistedSnapshot: async (workspaceId) => {
    const persistedQueueState = await loadStoredChatQueueState(
      workspaceId
    ).catch(() => null)
    if (!persistedQueueState) {
      return
    }

    if (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId) {
      return
    }

    set((state) => {
      if (!state.snapshot || state.snapshot.workspaceId !== workspaceId) {
        return state
      }

      const mergedSnapshot = mergeStoredQueueIntoSnapshot(
        state.snapshot,
        persistedQueueState
      )
      return {
        ...createStateFromSnapshot(state, mergedSnapshot),
      }
    })
  },

  hydrateOutbox: async (workspaceId) => {
    await get().reloadPersistedSnapshot(workspaceId)
  },

  selectConversation: (conversationId) => {
    const currentSelection = get().selectedConversationId
    if (currentSelection === conversationId) {
      return
    }

    set({
      selectedConversationId: conversationId,
      loadedMessageItems: [],
      messages: [],
      loadingMessages: true,
    })
  },

  setVisibleConversation: (conversationId) => {
    set((state) => ({
      visibleConversationId: conversationId,
      ...(state.snapshot
        ? createStateFromSnapshot(state, state.snapshot, {
            visibleConversationId: conversationId,
          })
        : {}),
    }))
  },

  loadMessages: async (workspaceId, conversationId) => {
    const epoch = activeEpoch
    const currentSnapshot = get().snapshot
    if (!currentSnapshot?.clientInstanceId) {
      set({ loadingMessages: false })
      return
    }
    set({ loadingMessages: true })

    try {
      const response = await api.getChatConversationMessages(
        workspaceId,
        conversationId,
        {
          clientInstanceId: currentSnapshot.clientInstanceId,
          limit: 100,
        }
      )

      if (
        epoch !== activeEpoch ||
        get().snapshot?.workspaceId !== workspaceId
      ) {
        return
      }

      set((state) => {
        if (
          epoch !== activeEpoch ||
          state.snapshot?.workspaceId !== workspaceId
        ) {
          return state
        }

        const baseSnapshot =
          state.snapshot ?? createEmptyWorkspaceSnapshot(workspaceId)
        const nextRuntimeMap = {
          ...state.runtimeMap,
          [conversationId]: response.runtimeByActor || {},
        }
        const nextRemoteAgentRuntimeMap = {
          ...state.remoteAgentRuntimeMap,
          ...(response.runtimeByRemoteAgent || {}),
        }

        if (state.selectedConversationId !== conversationId) {
          return {
            runtimeMap: nextRuntimeMap,
            remoteAgentRuntimeMap: nextRemoteAgentRuntimeMap,
          }
        }

        const nextSnapshot = {
          ...baseSnapshot,
          conversations: upsertRawConversation(
            baseSnapshot.conversations,
            response.conversation
          ),
          outbox: clearDeliveredOutbox(baseSnapshot.outbox, response.items),
        }

        void queuePersistSnapshot(baseSnapshot, nextSnapshot)

        return {
          ...createStateFromSnapshot(
            {
              ...state,
              runtimeMap: nextRuntimeMap,
              remoteAgentRuntimeMap: nextRemoteAgentRuntimeMap,
            } as ChatState,
            nextSnapshot,
            {
              loadedMessageItems: mergeRawItems([], response.items),
            }
          ),
          runtimeMap: nextRuntimeMap,
          remoteAgentRuntimeMap: nextRemoteAgentRuntimeMap,
          loadingMessages: false,
        }
      })
    } catch (error) {
      if (
        epoch !== activeEpoch ||
        get().snapshot?.workspaceId !== workspaceId
      ) {
        return
      }
      clientLog.error("Failed to load messages:", error)
      set((state) =>
        epoch === activeEpoch &&
        state.snapshot?.workspaceId === workspaceId &&
        state.selectedConversationId === conversationId
          ? { loadingMessages: false }
          : state
      )
    }
  },

  loadOlderMessages: async (
    workspaceId,
    conversationId,
    beforeSequence,
    limit = 100
  ) => {
    const epoch = activeEpoch
    const currentSnapshot = get().snapshot
    if (!currentSnapshot?.clientInstanceId) {
      return null
    }
    try {
      const response = await api.getChatConversationMessages(
        workspaceId,
        conversationId,
        {
          clientInstanceId: currentSnapshot.clientInstanceId,
          beforeSequence,
          limit,
        }
      )
      if (
        epoch !== activeEpoch ||
        get().snapshot?.workspaceId !== workspaceId
      ) {
        return null
      }
      let applied = false
      set((state) => {
        if (
          epoch !== activeEpoch ||
          state.snapshot?.workspaceId !== workspaceId ||
          state.selectedConversationId !== conversationId
        ) {
          return state
        }
        applied = true
        return {
          loadedMessageItems: mergeRawItems(
            response.items,
            state.loadedMessageItems
          ),
        }
      })
      if (!applied) {
        return null
      }
      return {
        items: response.items as never,
        hasMoreBefore: response.hasMoreBefore,
      }
    } catch (error) {
      if (epoch !== activeEpoch) {
        return null
      }
      clientLog.error("Failed to load older messages:", error)
      return null
    }
  },

  sendMessage: async (workspaceId, conversationId, input) => {
    const snapshot = get().snapshot
    if (!snapshot || snapshot.workspaceId !== workspaceId) {
      throw new Error("No active workspace")
    }
    if (!snapshot.clientInstanceId) {
      throw new Error("Chat is still connecting")
    }

    const existingSequences = [
      ...get()
        .loadedMessageItems.filter(
          (item) => item.conversationId === conversationId
        )
        .map((item) => item.sequence),
      ...Object.values(snapshot.outbox)
        .filter((entry) => entry.conversationId === conversationId)
        .map((entry) => entry.optimisticSequence),
      0,
    ]

    // Monotonic, clock-jump-safe: never decreases even if the wall clock moves
    // backward. Date.now()*1000 only seeds the high range so optimistic entries
    // still sort after real server sequences; the floor preserves order among
    // pending entries regardless of clock skew. (datetime-ok: createdAt below is
    // a provisional optimistic time, reconciled to the server value by id.)
    optimisticSequenceFloor =
      Math.max(
        optimisticSequenceFloor,
        Date.now() * 1000,
        ...existingSequences
      ) + 1
    const optimisticSequence = optimisticSequenceFloor

    // Capture the creation-context carrier inside a short real span so the
    // service worker (the actual sender) can replay it as a `traceparent` header
    // hours later. No Sentry client ⇒ carrier is undefined and no field is
    // persisted. The span ends before flushOutbox runs, so it never wraps the
    // batch flush (which would mis-parent older messages).
    const entry: OutboxEntry = withClientSpan(
      "chat.outbox.enqueue",
      "app.chat.enqueue",
      (carrier) => ({
        clientMessageId: createUuid(),
        conversationId,
        contentBlocks: input.contentBlocks,
        replyToItemId: input.replyToItemId,
        replyTo: input.replyTo,
        createdAt: nowIsoInstant(),
        optimisticSequence,
        status: "sending",
        attemptCount: 0,
        ...(carrier ? { traceparent: carrier } : {}),
      })
    )

    set((state) => {
      const currentSnapshot = state.snapshot
      if (!currentSnapshot) {
        return state
      }

      const nextSnapshot = {
        ...currentSnapshot,
        outbox: {
          ...currentSnapshot.outbox,
          [entry.clientMessageId]: entry,
        },
      }

      void queuePersistSnapshot(currentSnapshot, nextSnapshot)
      return createStateFromSnapshot(state, nextSnapshot)
    })

    await get().flushOutbox(workspaceId)
  },

  flushOutbox: async (workspaceId) => {
    if (outboxFlushPromise) {
      return outboxFlushPromise
    }

    const snapshot = get().snapshot
    if (!snapshot) {
      return
    }
    if (workspaceId && snapshot.workspaceId !== workspaceId) {
      return
    }

    clearOutboxRetryTimer()

    const epoch = activeEpoch
    const run = (async () => {
      const base = get().snapshot
      if (!base || (workspaceId && base.workspaceId !== workspaceId)) {
        return
      }
      const targetConversationId = get().selectedConversationId
      const result = await flushOutboxInternal(
        base,
        targetConversationId,
        get().loadedMessageItems
      )

      if (epoch !== activeEpoch) {
        return
      }

      // Rebase onto the LATEST snapshot via a base-aware 3-way merge: a kick
      // (membership.updated) may have pruned/tombstoned a conversation, or the
      // user may have queued a NEW outbox message, while the POST was in flight.
      // Writing result.snapshot directly would reinsert removed state or drop the
      // new message.
      set((state) => {
        if (!state.snapshot) {
          return state
        }
        const merged = rebaseQueueFieldsOntoLatest(
          base,
          state.snapshot,
          result.snapshot
        )
        void queuePersistSnapshot(state.snapshot, merged)
        return createStateFromSnapshot(state, merged, {
          loadedMessageItems:
            targetConversationId === state.selectedConversationId
              ? result.loadedMessageItems
              : state.loadedMessageItems,
        })
      })

      if (result.retryAttemptCount !== null) {
        scheduleOutboxRetry(result.retryAttemptCount)
      }
    })().finally(() => {
      if (outboxFlushPromise === run) {
        outboxFlushPromise = null
      }
    })

    outboxFlushPromise = run
    return run
  },

  syncFromServer: async (workspaceId) => {
    const currentSnapshot = get().snapshot
    const effectiveWorkspaceId =
      workspaceId || currentSnapshot?.workspaceId || get().activeWorkspaceId

    if (!effectiveWorkspaceId) {
      return
    }

    if (syncPromise) {
      return syncPromise
    }

    const epoch = activeEpoch
    needsResync = false
    set({ syncing: true })
    syncPromise = (async () => {
      const startSnapshot = get().snapshot
      if (
        epoch !== activeEpoch ||
        !startSnapshot ||
        startSnapshot.workspaceId !== effectiveWorkspaceId
      ) {
        return
      }

      // Apply drained events DIRECTLY onto the live store, page by page (mobile
      // pattern). We never build an isolated working snapshot and overwrite at
      // the end — that would clobber any live frame applied during the drain.
      // Each page's set() reads the LATEST state.snapshot, so live messages /
      // reads / kicks that landed concurrently are preserved. The reducer is
      // idempotent (item dedupe by id, read watermark Math.max, upsert
      // tombstone-guarded, unread sequence-guarded), so re-applying a frame the
      // live path already applied is a no-op.
      const runtimeUpdates: Record<string, RemoteAgentRuntimeState> = {}
      let cursor = startSnapshot.inboxCursor
      let hasMore = true

      while (hasMore) {
        if (get().snapshot?.workspaceId !== effectiveWorkspaceId) {
          return
        }

        const response = await api.getChatSync(effectiveWorkspaceId, {
          cursor,
          limit: 200,
        })

        if (epoch !== activeEpoch) {
          return
        }

        const pageCursor = response.nextCursor
        set((state) => {
          const live = state.snapshot
          if (!live || live.workspaceId !== effectiveWorkspaceId) {
            return state
          }
          let nextSnapshot = live
          let nextLoadedItems = state.loadedMessageItems
          // Frames the live path already applied (memberSeq <= live cursor) are
          // skipped: re-applying is mostly idempotent but a stale
          // membership.updated{active} or upsert could clear/resurrect a newer
          // kick. The live cursor is the high-water mark of in-order live frames.
          const liveBase = getLiveCursor(effectiveWorkspaceId, live.inboxCursor)
          for (const event of response.events) {
            if (!shouldApplyDrainedSyncEvent(event.memberSeq, liveBase)) {
              continue
            }
            nextSnapshot = applySyncEventToSnapshot(
              nextSnapshot,
              event,
              state.visibleConversationId
            )
            if (
              event.eventType === "conversation.item.created" &&
              (
                event.payload as ChatSyncEvent<"conversation.item.created">["payload"]
              ).conversationId === state.selectedConversationId
            ) {
              nextLoadedItems = mergeRawItems(nextLoadedItems, [
                (
                  event.payload as ChatSyncEvent<"conversation.item.created">["payload"]
                ).item,
              ])
            } else if (
              event.eventType === "task.updated" &&
              (event.payload as ChatSyncEvent<"task.updated">["payload"])
                .conversationId === state.selectedConversationId
            ) {
              nextLoadedItems = patchTaskInRawItems(
                nextLoadedItems,
                event.payload as ChatSyncEvent<"task.updated">["payload"]
              )
            } else if (event.eventType === "remote_agent.runtime_updated") {
              const payload =
                event.payload as ChatSyncEvent<"remote_agent.runtime_updated">["payload"]
              runtimeUpdates[payload.remoteAgentId] = payload.snapshot
            }
          }
          // Advance the authoritative resume cursor to the drained position
          // (monotonic — never moves backward vs a concurrent live/bootstrap
          // advance).
          nextSnapshot = {
            ...nextSnapshot,
            inboxCursor: Math.max(nextSnapshot.inboxCursor, pageCursor),
          }
          void queuePersistSnapshot(live, nextSnapshot)
          return {
            ...createStateFromSnapshot(state, nextSnapshot, {
              loadedMessageItems: nextLoadedItems,
            }),
            remoteAgentRuntimeMap: {
              ...state.remoteAgentRuntimeMap,
              ...runtimeUpdates,
            },
          }
        })

        cursor = pageCursor
        hasMore = response.hasMore
      }

      if (epoch !== activeEpoch) {
        return
      }

      // Refresh the in-memory live cursor so the next live frame isn't
      // misjudged as a gap (persisted cursor moved; liveCursor must follow).
      setLiveCursor(effectiveWorkspaceId, cursor)

      // Flush reads + outbox against the LATEST snapshot, and write each result
      // back with a base-aware 3-way rebase (drop a result if the conversation
      // was pruned/tombstoned by a live kick during the network round-trip;
      // preserve a read/message queued concurrently).
      const readBase = get().snapshot ?? startSnapshot
      const afterReads = await flushPendingReadsInternal(readBase)
      if (epoch !== activeEpoch) {
        return
      }
      set((state) => {
        if (!state.snapshot) {
          return state
        }
        const previous = state.snapshot
        const merged = rebaseQueueFieldsOntoLatest(
          readBase,
          previous,
          afterReads
        )
        // Persist with previous→merged diff so ACK'd pendingReads are actually
        // removed from IndexedDB (a same-snapshot diff would be a no-op and the
        // entry could be restored + re-flushed on reload).
        void queuePersistSnapshot(previous, merged)
        return createStateFromSnapshot(state, merged)
      })

      await get().flushOutbox(effectiveWorkspaceId)
    })()
      .catch((error) => {
        if (epoch !== activeEpoch) {
          return
        }
        clientLog.error("Failed to sync chat inbox:", error)
      })
      .finally(() => {
        if (epoch !== activeEpoch) {
          return
        }
        syncPromise = null
        set({ syncing: false })
        // A live gap arrived mid-sync; the drain resumed below it, so run once
        // more to backfill the gap + the frame that triggered it.
        if (needsResync) {
          needsResync = false
          void get().syncFromServer(effectiveWorkspaceId)
        }
      })

    return syncPromise
  },

  createWorkspaceThread: async (workspaceId, kind, actorIds, options) => {
    const response = await api.createChatConversation(workspaceId, {
      clientRequestId: createUuid(),
      kind,
      title: options?.title,
      actorIds,
      workspaceMemberIds: options?.workspaceMemberIds ?? [],
      remoteAgentIds: options?.remoteAgentIds ?? [],
      metadata: options?.metadata,
    })

    if (get().activeWorkspaceId === workspaceId && get().snapshot) {
      set((state) => {
        if (!state.snapshot || state.snapshot.workspaceId !== workspaceId) {
          return state
        }

        const nextSnapshot = {
          ...state.snapshot,
          conversations: upsertRawConversation(
            state.snapshot.conversations,
            response.conversation
          ),
        }

        return createStateFromSnapshot(state, nextSnapshot)
      })
    }

    return response.conversation.conversationId
  },

  markConversationRead: async (
    conversationId,
    readUpToSequence,
    lastVisibleSequence
  ) => {
    const snapshot = get().snapshot
    if (!snapshot) {
      return
    }

    const normalizedReadUpToSequence = Math.max(0, Math.floor(readUpToSequence))
    const normalizedLastVisibleSequence = Math.max(
      normalizedReadUpToSequence,
      Math.floor(lastVisibleSequence ?? normalizedReadUpToSequence)
    )

    // Capture the creation-context carrier for the read-watermark POST the SW
    // owns; undefined (no field persisted) when no Sentry client. `updatedAt`
    // below is the capture time the SW checks against the 24h carrier cap.
    const readCarrier = withClientSpan(
      "chat.read.enqueue",
      "app.chat.enqueue",
      (carrier) => carrier
    )

    const nextSnapshot: ChatWorkspaceSnapshot = {
      ...snapshot,
      pendingReads: {
        ...snapshot.pendingReads,
        [conversationId]: {
          conversationId,
          readUpToSequence: Math.max(
            normalizedReadUpToSequence,
            snapshot.pendingReads[conversationId]?.readUpToSequence || 0
          ),
          lastVisibleSequence: Math.max(
            normalizedLastVisibleSequence,
            snapshot.pendingReads[conversationId]?.lastVisibleSequence || 0
          ),
          updatedAt: nowIsoInstant(),
          ...(readCarrier ? { traceparent: readCarrier } : {}),
        },
      },
      conversations: snapshot.conversations.map((conversation) =>
        conversation.conversationId === conversationId
          ? { ...conversation, unreadCount: 0 }
          : conversation
      ),
    }

    set((state) => createStateFromSnapshot(state, nextSnapshot))
    void queuePersistSnapshot(snapshot, nextSnapshot)

    if (!nextSnapshot.clientInstanceId) {
      return
    }

    // S10: when SW is active, it owns the POST. We've already optimistically
    // updated local state + persisted; the SW will pick the pendingRead up
    // from the shared IDB queue.
    if (isChatServiceWorkerActive()) {
      void requestChatServiceWorkerSync("mark-conversation-read")
      return
    }

    try {
      const response = await api.updateChatConversationReadWatermark(
        nextSnapshot.workspaceId,
        conversationId,
        {
          clientInstanceId: nextSnapshot.clientInstanceId,
          readUpToSequence: normalizedReadUpToSequence,
          lastVisibleSequence: normalizedLastVisibleSequence,
        }
      )

      set((state) => {
        if (!state.snapshot) {
          return state
        }
        const confirmedSnapshot = applyReadWatermarkAck(
          state.snapshot,
          response
        )
        void queuePersistSnapshot(state.snapshot, confirmedSnapshot)
        return createStateFromSnapshot(state, confirmedSnapshot)
      })
    } catch (error) {
      clientLog.error("Failed to mark conversation read:", error)
    }
  },

  handleSyncEvent: (event) => {
    const stateBefore = get()
    const snapshotBefore = stateBefore.snapshot
    if (!snapshotBefore || snapshotBefore.workspaceId !== event.workspaceId) {
      return
    }

    // Live ordering discipline (durable chat.sync.event frames only). base is
    // the unified high-water mark across the persisted resume cursor and the
    // in-memory live cursor.
    const workspaceId = event.workspaceId
    const base = getLiveCursor(workspaceId, snapshotBefore.inboxCursor)

    if (event.memberSeq <= base) {
      // Stale: already applied (or superseded by a sync/bootstrap). Drop it —
      // applying would risk resurrecting a tombstoned conversation or
      // double-effecting a non-idempotent reducer.
      return
    }

    if (event.memberSeq > base + 1) {
      // Gap: a lower-seq frame was never applied (best-effort delivery /
      // out-of-order). Do NOT apply this frame (blind apply could clobber/
      // resurrect). Trigger a contiguous resync from the persisted cursor,
      // which will backfill the gap AND this frame in order. If a sync is
      // already running, mark needsResync so it runs once more after.
      if (syncPromise) {
        needsResync = true
      } else {
        void get().syncFromServer(workspaceId)
      }
      return
    }

    // In order (memberSeq === base + 1): apply and advance the live cursor.
    setLiveCursor(workspaceId, event.memberSeq)

    set((state) => {
      if (!state.snapshot || state.snapshot.workspaceId !== event.workspaceId) {
        return state
      }

      let nextLoadedItems = state.loadedMessageItems
      const nextSnapshot = applySyncEventToSnapshot(
        state.snapshot,
        event,
        state.visibleConversationId
      )

      if (event.eventType === "conversation.item.created") {
        const payload =
          event.payload as ChatSyncEvent<"conversation.item.created">["payload"]
        if (payload.conversationId !== state.selectedConversationId) {
          void queuePersistSnapshot(state.snapshot, nextSnapshot)
          return createStateFromSnapshot(state, nextSnapshot, {
            loadedMessageItems: nextLoadedItems,
          })
        }
        nextLoadedItems = mergeRawItems(state.loadedMessageItems, [
          payload.item,
        ])
      } else if (event.eventType === "task.updated") {
        const payload =
          event.payload as ChatSyncEvent<"task.updated">["payload"]
        if (payload.conversationId === state.selectedConversationId) {
          nextLoadedItems = patchTaskInRawItems(
            state.loadedMessageItems,
            payload
          )
        }
      } else if (event.eventType === "remote_agent.runtime_updated") {
        const payload =
          event.payload as ChatSyncEvent<"remote_agent.runtime_updated">["payload"]
        void queuePersistSnapshot(state.snapshot, nextSnapshot)
        return {
          ...createStateFromSnapshot(state, nextSnapshot, {
            loadedMessageItems: nextLoadedItems,
          }),
          remoteAgentRuntimeMap: {
            ...state.remoteAgentRuntimeMap,
            [payload.remoteAgentId]: payload.snapshot,
          },
        }
      }

      void queuePersistSnapshot(state.snapshot, nextSnapshot)
      return createStateFromSnapshot(state, nextSnapshot, {
        loadedMessageItems: nextLoadedItems,
      })
    })
  },

  handleRuntimeUpdated: (payload) => {
    set((state) => {
      const currentSeq = state.runtimeSeqMap[payload.conversationId] || 0
      if (payload.runtimeSeq <= currentSeq) {
        return state
      }

      const nextRuntimeForConversation = {
        ...(state.runtimeMap[payload.conversationId] || {}),
        [payload.snapshot.actorId]: payload.snapshot,
      }

      const runtimeMap = {
        ...state.runtimeMap,
        [payload.conversationId]: nextRuntimeForConversation,
      }

      const conversations = state.snapshot
        ? deriveConversationSummaries(state.snapshot, runtimeMap)
        : state.conversations

      return {
        runtimeMap,
        runtimeSeqMap: {
          ...state.runtimeSeqMap,
          [payload.conversationId]: payload.runtimeSeq,
        },
        conversations,
        totalUnread: sumConversationUnread(conversations),
      }
    })
  },

  handleTypingEvent: (payload) => {
    const ownMember = get().snapshot?.workspaceMemberId
    if (payload.fromWorkspaceMemberId === ownMember) {
      // Don't show our own typing back to ourselves.
      return
    }
    set((state) => {
      const current = state.typingByConversation[payload.conversationId] || {}
      const next = { ...current }
      if (payload.state === "stopped") {
        delete next[payload.fromWorkspaceMemberId]
      } else {
        // expire 5 seconds after the started event
        next[payload.fromWorkspaceMemberId] = Date.now() + 5_000
      }
      return {
        typingByConversation: {
          ...state.typingByConversation,
          [payload.conversationId]:
            Object.keys(next).length > 0 ? next : (undefined as never),
        },
      }
    })
  },

  sendTypingState: async (conversationId, state) => {
    const snapshot = get().snapshot
    if (!snapshot) return
    try {
      await api.sendChatTypingState(snapshot.workspaceId, conversationId, state)
    } catch (error) {
      // Typing is best-effort, never throw.
      clientLog.debug("Failed to send typing state:", error)
    }
  },

  handleTaskUpdated: (payload) => {
    set((state) => {
      if (!state.snapshot) {
        return state
      }

      const nextSnapshot = applyTaskUpdatedToSnapshot(state.snapshot, payload)
      const nextLoadedItems =
        payload.conversationId === state.selectedConversationId
          ? patchTaskInRawItems(state.loadedMessageItems, payload)
          : state.loadedMessageItems

      return createStateFromSnapshot(state, nextSnapshot, {
        loadedMessageItems: nextLoadedItems,
      })
    })
  },
}))
