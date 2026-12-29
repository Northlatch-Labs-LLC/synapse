"use client"

import { Suspense, useEffect, useRef, useState } from "react"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useWorkspace } from "../workspace-provider"
import { useChatStore } from "@/stores/chat-store"
import ConversationList from "./conversation-list"
import ConversationChat, { ConversationChatSkeleton } from "./conversation-chat"
import NewConversationDialog from "./new-conversation-dialog"
import type { ChatComposerSubmitPayload } from "@/components/chat-composer"
import { MessageSquare } from "lucide-react"

import { api } from "@/lib/api"
import { createLogger } from "@/lib/client-logger"
import { toast } from "sonner"

const clientLog = createLogger("web.dashboard.chat")

function ChatPageContent() {
  const { workspaceId } = useWorkspace()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const actorParam = searchParams.get("actor")
  const conversationParam = searchParams.get("conversation")

  const {
    conversations,
    selectedConversationId,
    clientInstanceId,
    messages,
    loadingConversations,
    loadingMessages,
    runtimeMap,
    remoteAgentRuntimeMap,
    loadConversations,
    selectConversation,
    loadMessages,
    sendMessage,
    createWorkspaceThread,
    markConversationRead,
    setVisibleConversation,
  } = useChatStore()

  const [dialogOpen, setDialogOpen] = useState(false)
  const lastReportedReadRef = useRef<string>("")

  useEffect(() => {
    if (!conversationParam) return
    const currentSelection = useChatStore.getState().selectedConversationId
    if (currentSelection === conversationParam) return
    if (
      !conversations.some(
        (conversation) => conversation.id === conversationParam
      )
    )
      return
    selectConversation(conversationParam)
  }, [conversationParam, conversations, selectConversation])

  // First-message handoff from the dashboard home composer: the home page
  // stashes the composed message here before navigating (it cannot send it
  // itself — the chat store is not bootstrapped there). Send once the
  // conversation is selected and realtime has a client instance.
  useEffect(() => {
    if (!workspaceId || !conversationParam || !clientInstanceId) return
    const raw = window.sessionStorage.getItem("synappse:pending-first-message")
    if (!raw) return
    let pending: { conversationId: string; contentBlocks: unknown[] } | null =
      null
    try {
      pending = JSON.parse(raw)
    } catch {
      window.sessionStorage.removeItem("synappse:pending-first-message")
      return
    }
    if (!pending || pending.conversationId !== conversationParam) return
    window.sessionStorage.removeItem("synappse:pending-first-message")
    const store = useChatStore.getState()
    void store
      .sendMessage(workspaceId, conversationParam, {
        contentBlocks:
          pending.contentBlocks as ChatComposerSubmitPayload["contentBlocks"],
      })
      .catch((err) =>
        clientLog.error("Failed to send handed-off message:", err)
      )
  }, [workspaceId, conversationParam, clientInstanceId])

  useEffect(() => {
    setVisibleConversation(selectedConversationId)
    return () => {
      setVisibleConversation(null)
    }
  }, [selectedConversationId, setVisibleConversation])

  useEffect(() => {
    if (workspaceId && selectedConversationId && clientInstanceId) {
      loadMessages(workspaceId, selectedConversationId)
    }
  }, [clientInstanceId, workspaceId, selectedConversationId, loadMessages])

  useEffect(() => {
    if (!selectedConversationId || loadingMessages || messages.length === 0) {
      return
    }

    const maxSequence = messages.reduce(
      (max, message) =>
        message.id.startsWith("local:") ? max : Math.max(max, message.sequence),
      0
    )
    if (maxSequence <= 0) {
      return
    }

    const nextKey = `${selectedConversationId}:${maxSequence}`
    if (lastReportedReadRef.current === nextKey) {
      return
    }
    lastReportedReadRef.current = nextKey
    void markConversationRead(selectedConversationId, maxSequence)
  }, [loadingMessages, markConversationRead, messages, selectedConversationId])

  const selectedConversation = conversations.find(
    (conversation) => conversation.id === selectedConversationId
  )
  const showMobileConversationPane = Boolean(
    selectedConversation ||
    (loadingConversations && (conversationParam || selectedConversationId))
  )
  const composerDisabled = loadingConversations || !clientInstanceId
  const conversationLoading =
    loadingConversations || loadingMessages || !clientInstanceId

  function updateConversationRoute(conversationId: string) {
    const nextParams = new URLSearchParams(searchParams.toString())
    nextParams.set("conversation", conversationId)
    nextParams.delete("actor")
    router.replace(`${pathname}?${nextParams.toString()}`, { scroll: false })
  }

  function handleBackToList() {
    selectConversation(null)
    const nextParams = new URLSearchParams(searchParams.toString())
    nextParams.delete("conversation")
    nextParams.delete("actor")
    const nextQuery = nextParams.toString()
    router.replace(nextQuery ? `${pathname}?${nextQuery}` : pathname, {
      scroll: false,
    })
  }

  function handleSelectConversation(id: string) {
    selectConversation(id)
    updateConversationRoute(id)
  }

  async function handleSend({
    contentBlocks,
    replyToItemId,
    replyTo,
  }: ChatComposerSubmitPayload) {
    if (!workspaceId || !selectedConversationId) return
    await sendMessage(workspaceId, selectedConversationId, {
      contentBlocks,
      replyToItemId,
      replyTo,
    })
  }

  async function handleCreateConversation(actorIds: string[]) {
    if (!workspaceId) return
    try {
      const conversationId = await createWorkspaceThread(
        workspaceId,
        "group",
        actorIds
      )
      updateConversationRoute(conversationId)
    } catch (err) {
      clientLog.error("Failed to create conversation:", err)
      toast.error(
        err instanceof Error && err.message
          ? err.message
          : "Failed to create conversation"
      )
    }
  }

  function handleNewConversation() {
    setDialogOpen(true)
  }

  function handleDialogOpenChange(open: boolean) {
    setDialogOpen(open)
    if (open || !actorParam) return

    const nextParams = new URLSearchParams(searchParams.toString())
    nextParams.delete("actor")
    const nextQuery = nextParams.toString()
    router.replace(nextQuery ? `${pathname}?${nextQuery}` : pathname, {
      scroll: false,
    })
  }

  if (!workspaceId) {
    return (
      <div className="flex h-[60vh] items-center justify-center">
        <p className="text-muted-foreground">No workspace selected.</p>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 w-full max-w-full min-w-0 overflow-hidden">
      <div
        className={
          showMobileConversationPane
            ? "hidden min-h-0 w-full min-w-0 shrink-0 flex-col md:flex md:w-[22rem]"
            : "flex min-h-0 w-full min-w-0 shrink-0 flex-col md:w-[22rem]"
        }
      >
        <ConversationList
          conversations={conversations}
          loading={loadingConversations}
          selectedId={selectedConversationId}
          runtimeMap={runtimeMap}
          onSelect={handleSelectConversation}
          onNewConversation={handleNewConversation}
          onToggleArchive={(conversationId, archived) => {
            if (!workspaceId) return
            void api
              .setConversationArchived(workspaceId, conversationId, archived)
              .then(() => loadConversations(workspaceId))
              .catch((err) => {
                clientLog.error("Failed to archive conversation:", err)
                toast.error(
                  err instanceof Error && err.message
                    ? err.message
                    : archived
                      ? "Failed to archive conversation"
                      : "Failed to unarchive conversation"
                )
              })
          }}
        />
      </div>

      <div
        className={
          showMobileConversationPane
            ? "flex min-h-0 min-w-0 flex-1 flex-col"
            : "hidden min-h-0 min-w-0 flex-1 flex-col md:flex"
        }
      >
        {selectedConversation ? (
          <ConversationChat
            conversation={selectedConversation}
            messages={messages}
            loading={conversationLoading}
            composerDisabled={composerDisabled}
            actorRuntimes={
              selectedConversationId
                ? runtimeMap[selectedConversationId]
                : undefined
            }
            remoteAgentRuntimes={remoteAgentRuntimeMap}
            onSend={handleSend}
            onBack={handleBackToList}
            workspaceId={workspaceId}
            onRefreshConversation={() => loadConversations(workspaceId)}
            contactBasePath="/dashboard/contacts"
          />
        ) : loadingConversations &&
          (conversationParam || selectedConversationId) ? (
          <ConversationChatSkeleton />
        ) : (
          <div className="flex h-full flex-col items-center justify-center space-y-4 p-8 text-center">
            <div className="flex h-24 w-24 items-center justify-center rounded-3xl bg-gray-100 dark:bg-white/5">
              <MessageSquare className="h-12 w-12 text-muted-foreground/30" />
            </div>
            <div>
              <h3 className="mb-2 text-lg font-semibold text-foreground">
                Select a Conversation
              </h3>
              <p className="max-w-sm text-sm text-muted-foreground">
                Choose an existing conversation or start a new one to begin
                chatting with your digital employees.
              </p>
            </div>
          </div>
        )}
      </div>

      {/* New Conversation Dialog */}
      <NewConversationDialog
        open={dialogOpen || Boolean(actorParam && workspaceId)}
        onOpenChange={handleDialogOpenChange}
        workspaceId={workspaceId}
        onCreateConversation={handleCreateConversation}
        preselectedActorId={actorParam || undefined}
      />
    </div>
  )
}

export default function ChatPage() {
  return (
    <Suspense fallback={<ConversationChatSkeleton />}>
      <ChatPageContent />
    </Suspense>
  )
}
