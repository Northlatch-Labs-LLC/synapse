import {
  WORKSPACE_RESOURCE_KIND,
  type CapabilityAccessTarget,
} from "@synapse/shared"
import {
  StoredFileRecordViewSchema,
  WorkspaceResourceGrantEntrySchema,
  type CreateWorkspaceResourceInput,
  type ReplaceWorkspaceResourceGrantsInput,
  type StoredFileRecordView,
  type UpdateWorkspaceResourceInput,
} from "@synapse/shared/schemas"

export const API_BASE = process.env.NEXT_PUBLIC_API_URL || "/api/v1"

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly details?: unknown
  ) {
    super(message)
    this.name = "ApiError"
  }
}

export interface AuthMutationOptions {
  /**
   * Maps to Better Auth's `rememberMe`. A "temporary" login (rememberMe:false)
   * yields a session-scoped cookie. Defaults to a persistent login.
   */
  temporary?: boolean
}

export type WorkspaceResourceGrantEntryInput =
  ReplaceWorkspaceResourceGrantsInput["grants"][number]

export type WorkspaceResourceGrantEntryLike = Omit<
  WorkspaceResourceGrantEntryInput,
  "target" | "permissions"
> & {
  target: CapabilityAccessTarget
  permissions: string[]
}

export type WorkspaceResourceCreateActorInput = Omit<
  Extract<
    CreateWorkspaceResourceInput,
    { kind: typeof WORKSPACE_RESOURCE_KIND.ACTOR }
  >,
  "kind" | "grants"
> & { grants?: WorkspaceResourceGrantEntryLike[] }

export type WorkspaceResourceUpdateActorInput = Omit<
  Extract<
    UpdateWorkspaceResourceInput,
    { kind: typeof WORKSPACE_RESOURCE_KIND.ACTOR }
  >,
  "kind"
>

export type WorkspaceResourceCreateRemoteAgentInput = Omit<
  Extract<
    CreateWorkspaceResourceInput,
    { kind: typeof WORKSPACE_RESOURCE_KIND.REMOTE_AGENT }
  >,
  "kind" | "grants"
> & { grants?: WorkspaceResourceGrantEntryLike[] }

export type WorkspaceResourceUpdateRemoteAgentInput = Omit<
  Extract<
    UpdateWorkspaceResourceInput,
    { kind: typeof WORKSPACE_RESOURCE_KIND.REMOTE_AGENT }
  >,
  "kind"
>

export type WorkspaceResourceCreatePluginInstallationInput = Omit<
  Extract<
    CreateWorkspaceResourceInput,
    { kind: typeof WORKSPACE_RESOURCE_KIND.PLUGIN_INSTALLATION }
  >,
  "kind" | "grants"
> & { grants?: WorkspaceResourceGrantEntryLike[] }

export type WorkspaceResourceUpdatePluginInstallationInput = Omit<
  Extract<
    UpdateWorkspaceResourceInput,
    { kind: typeof WORKSPACE_RESOURCE_KIND.PLUGIN_INSTALLATION }
  >,
  "kind"
>

export function parseWorkspaceResourceGrantEntry(
  grant: WorkspaceResourceGrantEntryLike
): WorkspaceResourceGrantEntryInput {
  return WorkspaceResourceGrantEntrySchema.parse(grant)
}

export function parseWorkspaceResourceGrantEntries(
  grants: WorkspaceResourceGrantEntryLike[] | undefined
) {
  return grants?.map(parseWorkspaceResourceGrantEntry)
}

export function parseFileUploadResponseData(
  value: unknown
): StoredFileRecordView {
  if (!value || typeof value !== "object" || !("data" in value)) {
    throw new Error("Malformed upload response")
  }
  return StoredFileRecordViewSchema.parse((value as { data: unknown }).data)
}

export type QueryValue = string | number | readonly string[] | undefined | null

export function withQuery<TQuery extends Record<string, QueryValue>>(
  path: string,
  query?: TQuery
) {
  if (!query) return path

  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      const joined = value
        .map((item) => item.trim())
        .filter(Boolean)
        .join(",")
      if (joined) params.set(key, joined)
      continue
    }
    const text = String(value).trim()
    if (text) params.set(key, text)
  }

  const queryString = params.toString()
  return queryString ? `${path}?${queryString}` : path
}

export class ApiClientBase {
  protected async fetch<T = any>(
    path: string,
    options: RequestInit = {}
  ): Promise<T> {
    const body = options.body
    const isFormData =
      typeof FormData !== "undefined" && body instanceof FormData
    const headers = new Headers(options.headers as HeadersInit | undefined)
    if (!isFormData && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json")
    }

    const res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers,
      credentials: "include",
    })

    if (res.status === 204) return null as T

    const data = await res.json().catch(() => null)
    if (!res.ok) {
      // Prefer structured error fields in priority order. Endpoints that
      // return `{message, code, details, allowed, ...}` (e.g. devices /
      // runtime-authorization endpoints) used to be flattened to a
      // generic "API error" because only `data.error` was checked.
      const candidate =
        (data && typeof data.message === "string" && data.message) ||
        (data && typeof data.error === "string" && data.error) ||
        (data &&
          typeof data.error === "object" &&
          data.error &&
          typeof data.error.message === "string" &&
          data.error.message) ||
        `API error (HTTP ${res.status})`
      const code =
        (data && typeof data.code === "string" && data.code) ||
        (data &&
          typeof data.error === "object" &&
          data.error &&
          typeof data.error.code === "string" &&
          data.error.code) ||
        undefined
      throw new ApiError(candidate, res.status, code, data)
    }

    return data as T
  }
}
