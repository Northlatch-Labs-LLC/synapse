"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import {
  CheckCircle2,
  ExternalLink,
  GitBranch,
  Inbox,
  Loader2,
  MessageCircleQuestion,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from "lucide-react"
import { toast } from "sonner"

import {
  TASK_REQUEST_KIND,
  type ChatTaskAnswerInput,
  type ChatTaskResolvePayload,
  type RuntimeAuthorizationPreset,
  type TaskSummary,
} from "@synapse/shared"
import { useWorkspace } from "@/app/dashboard/workspace-provider"
import {
  AppCard,
  AppCardContent,
  AppCardDescription,
  AppCardHeader,
  AppCardTitle,
} from "@/components/app-card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { api, ApiError } from "@/lib/api"
import { cn } from "@/lib/utils"
import { createUuid } from "@/lib/uuid"
import { useChatStore } from "@/stores/chat-store"

type StatusFilter = "pending" | "resolved" | "all"
type KindFilter =
  | "all"
  | "plan_approval"
  | "user_input"
  | "runtime_authorization"

interface InboxTaskEntry {
  task: TaskSummary
  itemId: string
  conversationId: string
  conversationTitle: string
  // datetime-ok: ISO instant forwarded from TaskSummary / message DTO
  createdAt: string
}

interface QuestionDraft {
  selectedOptionIds: string[]
  otherText: string
  textValue: string
}

function isTaskOpen(task: TaskSummary) {
  return (
    task.lifecycleStatus === "submitted" ||
    task.lifecycleStatus === "working" ||
    task.lifecycleStatus === "input_required" ||
    task.lifecycleStatus === "auth_required"
  )
}

function formatPresetLabel(preset: RuntimeAuthorizationPreset) {
  switch (preset) {
    case "workspace":
      return "Always Allow"
    case "conversation":
      return "Allow This Conversation"
    case "actor":
      return "Allow This Actor"
    case "once":
    default:
      return "Allow Once"
  }
}

function getKindMeta(kind: TaskSummary["kind"]) {
  switch (kind) {
    case TASK_REQUEST_KIND.PLAN_APPROVAL:
      return {
        label: "Plan Approval",
        icon: GitBranch,
        badgeClass: "border-primary/25 bg-primary/5 text-primary",
      }
    case TASK_REQUEST_KIND.USER_INPUT:
      return {
        label: "User Input",
        icon: MessageCircleQuestion,
        badgeClass: "border-sky-500/25 bg-sky-500/10 text-sky-700",
      }
    case TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION:
    default:
      return {
        label: "Runtime Authorization",
        icon: ShieldAlert,
        badgeClass: "border-amber-500/25 bg-amber-500/10 text-amber-700",
      }
  }
}

function getTaskStatusLabel(task: TaskSummary) {
  if (isTaskOpen(task)) return "Pending"
  if (task.lifecycleStatus === "cancelled") return "Cancelled"
  if (task.lifecycleStatus === "expired") return "Expired"
  if (task.lifecycleStatus === "failed") return "Failed"
  if (task.kind === TASK_REQUEST_KIND.USER_INPUT) return "Answered"
  if (task.kind === TASK_REQUEST_KIND.PLAN_APPROVAL) {
    return task.outcome === "approved" ? "Approved" : "Revisions Requested"
  }
  return task.outcome === "granted" ? "Granted" : "Denied"
}

function InboxTaskCard({
  entry,
  workspaceId,
  onResolved,
  onOpenChat,
}: {
  entry: InboxTaskEntry
  workspaceId: string
  onResolved: (updatedTask: TaskSummary) => void
  onOpenChat: (conversationId: string) => void
}) {
  const { task } = entry
  const open = isTaskOpen(task)
  const canResolve = open && task.viewerCanResolve
  const kindMeta = getKindMeta(task.kind)
  const KindIcon = kindMeta.icon

  const [submittingAction, setSubmittingAction] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [noteDraft, setNoteDraft] = useState("")
  const [selectedGrantOptionId, setSelectedGrantOptionId] = useState<string>(
    () =>
      task.kind === TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION
        ? (task.runtimeAuthorization.grantOptions[0]?.id ?? "")
        : ""
  )
  const [questionDrafts, setQuestionDrafts] = useState<
    Record<string, QuestionDraft>
  >({})

  const updateQuestionDraft = (
    questionId: string,
    updater: (current: QuestionDraft) => QuestionDraft
  ) => {
    setQuestionDrafts((prev) => {
      const current = prev[questionId] ?? {
        selectedOptionIds: [],
        otherText: "",
        textValue: "",
      }
      return {
        ...prev,
        [questionId]: updater(current),
      }
    })
  }

  const buildUserInputAnswers = (): ChatTaskAnswerInput[] => {
    if (task.kind !== TASK_REQUEST_KIND.USER_INPUT) return []
    return task.userInput.questions.map((question) => {
      const draft = questionDrafts[question.id] ?? {
        selectedOptionIds: [],
        otherText: "",
        textValue: "",
      }
      if (question.type === "text") {
        return {
          questionId: question.id,
          text: draft.textValue.trim() || undefined,
        }
      }
      return {
        questionId: question.id,
        selectedOptionIds:
          draft.selectedOptionIds.length > 0
            ? draft.selectedOptionIds
            : undefined,
        otherText: draft.otherText.trim() || undefined,
      }
    })
  }

  const submitResolution = async (
    actionKey: string,
    payload: ChatTaskResolvePayload
  ) => {
    if (submittingAction) return
    setSubmittingAction(actionKey)
    setSubmitError(null)
    try {
      const response = await api.resolveChatTask(
        workspaceId,
        entry.conversationId,
        task.id,
        {
          baseRevision: task.revision,
          commandId: createUuid(),
          ...payload,
        }
      )

      if ("task" in response && response.task) {
        onResolved(response.task)
        useChatStore.getState().handleTaskUpdated({
          conversationId: entry.conversationId,
          taskId: task.id,
          itemId: entry.itemId,
          task: response.task,
        })
      }

      if (response.outcome === "conflict") {
        const msg =
          response.error || "Task was already updated by someone else."
        setSubmitError(msg)
        toast.error(msg)
      } else {
        toast.success("Request updated.")
      }
    } catch (error) {
      const message =
        error instanceof ApiError
          ? error.message
          : error instanceof Error
            ? error.message
            : "Failed to resolve request."
      setSubmitError(message)
      toast.error(message)
    } finally {
      setSubmittingAction(null)
    }
  }

  return (
    <AppCard>
      <AppCardHeader className="gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant="outline"
                className={cn("rounded-full", kindMeta.badgeClass)}
              >
                <KindIcon className="mr-1 h-3 w-3" />
                {kindMeta.label}
              </Badge>
              <Badge
                variant="outline"
                className={cn(
                  "rounded-full",
                  open
                    ? "border-amber-500/25 bg-amber-500/10 text-amber-700"
                    : "border-border bg-muted/40 text-muted-foreground"
                )}
              >
                {getTaskStatusLabel(task)}
              </Badge>
              <span className="text-xs text-muted-foreground">
                in {entry.conversationTitle}
              </span>
            </div>
            <AppCardTitle className="text-base">
              {task.kind === TASK_REQUEST_KIND.PLAN_APPROVAL
                ? task.planApproval.title
                : task.kind === TASK_REQUEST_KIND.USER_INPUT
                  ? task.userInput.title
                  : task.runtimeAuthorization.requestedAction.summary ||
                    task.runtimeAuthorization.requestedToolName}
            </AppCardTitle>
            <AppCardDescription className="text-xs">
              {task.requester?.name
                ? `Requested by ${task.requester.name} · `
                : ""}
              {new Date(task.createdAt).toLocaleString()}
            </AppCardDescription>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onOpenChat(entry.conversationId)}
            className="shrink-0"
          >
            Open in Chat
            <ExternalLink className="ml-1.5 h-3.5 w-3.5" />
          </Button>
        </div>
      </AppCardHeader>

      <AppCardContent className="space-y-4">
        {task.kind === TASK_REQUEST_KIND.PLAN_APPROVAL ? (
          <div className="space-y-3">
            {task.planApproval.summary ? (
              <p className="text-sm text-muted-foreground">
                {task.planApproval.summary}
              </p>
            ) : null}
            <div className="max-h-72 overflow-y-auto rounded-xl border border-border/70 bg-background px-4 py-3">
              <div className="prose prose-sm max-w-none text-foreground">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>
                  {task.planApproval.planMarkdown}
                </ReactMarkdown>
              </div>
            </div>
            {canResolve ? (
              <div className="space-y-2.5">
                <Textarea
                  value={noteDraft}
                  onChange={(event) => setNoteDraft(event.target.value)}
                  placeholder="Optional approval note or revision feedback"
                  disabled={Boolean(submittingAction)}
                  className="min-h-20 resize-y"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    disabled={Boolean(submittingAction)}
                    onClick={() =>
                      void submitResolution("approve_plan", {
                        decision: "approve",
                        note: noteDraft.trim() || undefined,
                      })
                    }
                  >
                    {submittingAction === "approve_plan" ? (
                      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="mr-1.5 h-4 w-4" />
                    )}
                    Approve Plan
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={Boolean(submittingAction)}
                    onClick={() =>
                      void submitResolution("revise_plan", {
                        decision: "revise",
                        note: noteDraft.trim() || undefined,
                      })
                    }
                  >
                    {submittingAction === "revise_plan" ? (
                      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                    ) : (
                      <XCircle className="mr-1.5 h-4 w-4" />
                    )}
                    Request Revisions
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {task.kind === TASK_REQUEST_KIND.USER_INPUT ? (
          <div className="space-y-3">
            {task.userInput.questions.map((question) => {
              const draft = questionDrafts[question.id] ?? {
                selectedOptionIds: [],
                otherText: "",
                textValue: "",
              }

              return (
                <div
                  key={question.id}
                  className="space-y-2 rounded-xl border border-border/70 bg-muted/20 p-3.5"
                >
                  <div className="text-sm font-medium text-foreground">
                    {question.prompt}
                  </div>
                  {question.type === "text" ? (
                    canResolve ? (
                      <Input
                        value={draft.textValue}
                        onChange={(event) =>
                          updateQuestionDraft(question.id, (cur) => ({
                            ...cur,
                            textValue: event.target.value,
                          }))
                        }
                        placeholder="Type your response..."
                        disabled={Boolean(submittingAction)}
                      />
                    ) : (
                      <div className="text-sm text-muted-foreground">
                        {question.answer?.text || "No response provided."}
                      </div>
                    )
                  ) : (
                    <div className="space-y-2">
                      <div className="flex flex-wrap gap-2">
                        {question.options?.map((option) => {
                          const selected = canResolve
                            ? draft.selectedOptionIds.includes(option.id)
                            : question.answer?.selectedOptionIds?.includes(
                                option.id
                              )
                          return (
                            <Button
                              key={option.id}
                              type="button"
                              size="sm"
                              variant={selected ? "default" : "outline"}
                              disabled={
                                !canResolve || Boolean(submittingAction)
                              }
                              onClick={() =>
                                updateQuestionDraft(question.id, (cur) => {
                                  const has = cur.selectedOptionIds.includes(
                                    option.id
                                  )
                                  if (question.type === "single_select") {
                                    return {
                                      ...cur,
                                      selectedOptionIds: has ? [] : [option.id],
                                      otherText: has ? cur.otherText : "",
                                    }
                                  }
                                  return {
                                    ...cur,
                                    selectedOptionIds: has
                                      ? cur.selectedOptionIds.filter(
                                          (id) => id !== option.id
                                        )
                                      : [...cur.selectedOptionIds, option.id],
                                  }
                                })
                              }
                            >
                              {option.label}
                            </Button>
                          )
                        })}
                      </div>
                      {question.allowOther && canResolve ? (
                        <Input
                          value={draft.otherText}
                          onChange={(event) =>
                            updateQuestionDraft(question.id, (cur) => ({
                              ...cur,
                              otherText: event.target.value,
                              selectedOptionIds:
                                question.type === "single_select" &&
                                event.target.value.trim()
                                  ? []
                                  : cur.selectedOptionIds,
                            }))
                          }
                          placeholder="Other..."
                          disabled={Boolean(submittingAction)}
                        />
                      ) : null}
                    </div>
                  )}
                </div>
              )
            })}
            {canResolve ? (
              <Button
                type="button"
                disabled={Boolean(submittingAction)}
                onClick={() =>
                  void submitResolution("submit_answers", {
                    answers: buildUserInputAnswers(),
                  })
                }
              >
                {submittingAction === "submit_answers" ? (
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                ) : (
                  <CheckCircle2 className="mr-1.5 h-4 w-4" />
                )}
                Submit Response
              </Button>
            ) : null}
          </div>
        ) : null}

        {task.kind === TASK_REQUEST_KIND.RUNTIME_AUTHORIZATION ? (
          <div className="space-y-3">
            <div className="rounded-xl border border-border/70 bg-muted/20 p-3.5 text-sm">
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>
                  Runtime:{" "}
                  <strong className="text-foreground">
                    {task.runtimeAuthorization.runtimeDisplayName}
                  </strong>
                </span>
                <span>·</span>
                <span>
                  Capability:{" "}
                  <strong className="text-foreground">
                    {task.runtimeAuthorization.exposureDisplayName}
                  </strong>
                </span>
                <span>·</span>
                <span>
                  Tool:{" "}
                  <code>{task.runtimeAuthorization.requestedToolName}</code>
                </span>
              </div>
              {task.runtimeAuthorization.requestedAction.detail ? (
                <p className="mt-2 text-xs break-all whitespace-pre-wrap text-muted-foreground">
                  {task.runtimeAuthorization.requestedAction.detail}
                </p>
              ) : null}
              {task.runtimeAuthorization.reason ? (
                <p className="mt-2 text-xs text-foreground">
                  Reason: {task.runtimeAuthorization.reason}
                </p>
              ) : null}
            </div>

            {canResolve ? (
              <div className="space-y-3">
                {task.runtimeAuthorization.grantOptions.length === 0 ? (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-foreground">
                    Manual grant required.{" "}
                    <Link
                      href="/dashboard/settings/runtime-authorizations"
                      className="font-medium underline underline-offset-2"
                    >
                      Open Runtime Authorizations Settings
                    </Link>
                    .
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="text-xs font-medium text-muted-foreground">
                      Authorization Scope
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {task.runtimeAuthorization.grantOptions.map((option) => {
                        const selected = selectedGrantOptionId === option.id
                        return (
                          <Button
                            key={option.id}
                            type="button"
                            size="sm"
                            variant={selected ? "default" : "outline"}
                            disabled={Boolean(submittingAction)}
                            onClick={() => setSelectedGrantOptionId(option.id)}
                            title={option.detail}
                          >
                            {option.summary}
                          </Button>
                        )
                      })}
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  {task.runtimeAuthorization.grantOptions.length > 0
                    ? task.runtimeAuthorization.availablePresets.map(
                        (preset) => (
                          <Button
                            key={preset}
                            type="button"
                            size="sm"
                            variant={preset === "once" ? "default" : "outline"}
                            disabled={
                              Boolean(submittingAction) ||
                              !selectedGrantOptionId
                            }
                            onClick={() =>
                              selectedGrantOptionId
                                ? void submitResolution(`approve_${preset}`, {
                                    decision: "approve",
                                    preset,
                                    selectedGrantOptionId,
                                  })
                                : undefined
                            }
                          >
                            {submittingAction === `approve_${preset}` ? (
                              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
                            )}
                            {formatPresetLabel(preset)}
                          </Button>
                        )
                      )
                    : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={Boolean(submittingAction)}
                    onClick={() =>
                      void submitResolution("reject", {
                        decision: "reject",
                      })
                    }
                  >
                    {submittingAction === "reject" ? (
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <XCircle className="mr-1.5 h-3.5 w-3.5" />
                    )}
                    Deny
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {open && !task.viewerCanResolve ? (
          <p className="text-xs text-muted-foreground">
            You do not have permission to resolve this request.
          </p>
        ) : null}

        {submitError ? (
          <div className="rounded-xl border border-destructive/20 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {submitError}
          </div>
        ) : null}
      </AppCardContent>
    </AppCard>
  )
}

export default function ApprovalInboxPage() {
  const router = useRouter()
  const { workspaceId } = useWorkspace()
  const {
    conversations,
    clientInstanceId,
    loadConversations,
    selectConversation,
  } = useChatStore()

  const [entries, setEntries] = useState<InboxTaskEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("pending")
  const [kindFilter, setKindFilter] = useState<KindFilter>("all")

  const refreshInbox = useCallback(async () => {
    if (!workspaceId) return
    setLoading(true)
    setError(null)
    try {
      await loadConversations(workspaceId, { silent: true })
      const storeState = useChatStore.getState()
      const activeClientId = storeState.clientInstanceId
      const activeConversations = storeState.conversations.filter(
        (conv) => !conv.archived
      )

      if (!activeClientId || activeConversations.length === 0) {
        setEntries([])
        return
      }

      const taskMap = new Map<string, InboxTaskEntry>()
      const batchSize = 5
      for (let i = 0; i < activeConversations.length; i += batchSize) {
        const batch = activeConversations.slice(i, i + batchSize)
        const results = await Promise.allSettled(
          batch.map((conv) =>
            api.getChatConversationMessages(workspaceId, conv.id, {
              clientInstanceId: activeClientId,
              limit: 100,
            })
          )
        )

        results.forEach((result, idx) => {
          if (result.status !== "fulfilled") return
          const conv = batch[idx]!
          const convTitle = conv.title || conv.name || "Conversation"
          for (const item of result.value.items) {
            if (
              item.itemType === "event" &&
              item.subtype === "task_requested" &&
              item.eventPayload &&
              typeof item.eventPayload === "object" &&
              "task" in item.eventPayload
            ) {
              const task = item.eventPayload.task as TaskSummary | undefined
              if (!task?.id) continue
              const existing = taskMap.get(task.id)
              if (!existing || task.revision >= existing.task.revision) {
                taskMap.set(task.id, {
                  task,
                  itemId: item.id,
                  conversationId: conv.id,
                  conversationTitle: convTitle,
                  createdAt: task.createdAt,
                })
              }
            }
          }
        })
      }

      const sorted = Array.from(taskMap.values()).sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      )
      setEntries(sorted)
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load approval inbox."
      )
    } finally {
      setLoading(false)
    }
  }, [loadConversations, workspaceId])

  useEffect(() => {
    void refreshInbox()
  }, [refreshInbox])

  const counts = useMemo(() => {
    const pending = entries.filter((e) => isTaskOpen(e.task)).length
    const resolved = entries.length - pending
    return { pending, resolved, all: entries.length }
  }, [entries])

  const filteredEntries = useMemo(() => {
    return entries.filter((entry) => {
      const open = isTaskOpen(entry.task)
      if (statusFilter === "pending" && !open) return false
      if (statusFilter === "resolved" && open) return false
      if (kindFilter !== "all" && entry.task.kind !== kindFilter) return false
      return true
    })
  }, [entries, kindFilter, statusFilter])

  const handleResolved = (updatedTask: TaskSummary) => {
    setEntries((prev) =>
      prev.map((entry) =>
        entry.task.id === updatedTask.id
          ? { ...entry, task: updatedTask }
          : entry
      )
    )
  }

  const handleOpenChat = (conversationId: string) => {
    selectConversation(conversationId)
    router.push("/dashboard/chat")
  }

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Inbox className="h-5 w-5 text-primary" />
            <h1 className="text-xl font-semibold tracking-tight">
              Approval Inbox
            </h1>
            {counts.pending > 0 ? (
              <Badge className="rounded-full">{counts.pending} pending</Badge>
            ) : null}
          </div>
          <p className="text-sm text-muted-foreground">
            Review and resolve pending plan approvals, user input requests, and
            runtime authorizations across conversations.
          </p>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void refreshInbox()}
          disabled={loading || !workspaceId}
        >
          <RefreshCw
            className={cn("mr-1.5 h-3.5 w-3.5", loading && "animate-spin")}
          />
          Refresh
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          {(
            [
              { id: "pending", label: `Pending (${counts.pending})` },
              { id: "resolved", label: `Resolved (${counts.resolved})` },
              { id: "all", label: `All (${counts.all})` },
            ] as const
          ).map((tab) => (
            <Button
              key={tab.id}
              type="button"
              size="sm"
              variant={statusFilter === tab.id ? "default" : "outline"}
              onClick={() => setStatusFilter(tab.id)}
              className="rounded-full"
            >
              {tab.label}
            </Button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: "all", label: "All Types" },
              { id: "plan_approval", label: "Plans" },
              { id: "user_input", label: "Inputs" },
              { id: "runtime_authorization", label: "Authorizations" },
            ] as const
          ).map((tab) => (
            <Button
              key={tab.id}
              type="button"
              size="sm"
              variant={kindFilter === tab.id ? "secondary" : "ghost"}
              onClick={() => setKindFilter(tab.id)}
              className="rounded-full"
            >
              {tab.label}
            </Button>
          ))}
        </div>
      </div>

      {error ? (
        <div className="rounded-xl border border-destructive/20 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      ) : null}

      {loading && entries.length === 0 ? (
        <div className="flex items-center justify-center py-16 text-sm text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          Scanning conversations for pending requests...
        </div>
      ) : filteredEntries.length === 0 ? (
        <AppCard>
          <AppCardContent className="flex flex-col items-center justify-center gap-2 py-12 text-center">
            <Inbox className="h-8 w-8 text-muted-foreground/50" />
            <div className="text-sm font-medium text-foreground">
              {statusFilter === "pending"
                ? "No pending approvals"
                : "No matching requests"}
            </div>
            <p className="max-w-sm text-xs text-muted-foreground">
              {conversations.length === 0 && !clientInstanceId
                ? "Select or start a conversation to see approval requests here."
                : "All caught up. New plan approvals, user input prompts, and runtime authorization requests will appear here."}
            </p>
          </AppCardContent>
        </AppCard>
      ) : (
        <div className="space-y-4">
          {filteredEntries.map((entry) => (
            <InboxTaskCard
              key={entry.task.id}
              entry={entry}
              workspaceId={workspaceId!}
              onResolved={handleResolved}
              onOpenChat={handleOpenChat}
            />
          ))}
        </div>
      )}
    </div>
  )
}
