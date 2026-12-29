import { WORKSPACE_RESOURCE_KIND } from "@synapse/shared"
import type {
  Actor,
  WorkspaceAccessBindingListView,
  WorkspaceAccessBindingView,
  WorkspaceCapabilityConversationTypePoliciesView,
  WorkspaceChiefActorPreference,
  WorkspaceInviteListView,
  WorkspaceInvitePublicView,
  WorkspaceInviteRedeemResult,
  WorkspaceInviteView,
  WorkspaceListView,
  WorkspaceMemberListView,
  WorkspaceNavigationView,
  WorkspaceResourceSuccessViewSchemaType,
} from "@synapse/shared"
import type {
  ActorPackageInstallInput,
  ActorPackageInstallResultView,
  ActorPackageListQuery,
  ActorPackageListView,
  ActorPackageRecordView,
  ActorTreeView,
  ActorVersionListView,
  BillingPlansView,
  BillingSubscriptionView,
  CreateMemoryInputBody,
  CreateWorkspaceInviteInput,
  CreateWorkspaceResourceInput,
  MemoryItemEnvelopeView,
  MemoryListQuery,
  MemoryListView,
  MemoryMoveResultView,
  MoveMemoryInput,
  ReplaceWorkspaceResourceGrantsInput,
  UpdateMemoryInputBody,
  UpdateWorkspaceResourceInput,
  WorkspaceAccessGrantInput,
  WorkspaceCapabilityConversationTypePolicyUpdateInput,
  WorkspaceChiefActorPreferenceInput,
  WorkspaceCreateInput,
  WorkspaceResourceGrantListViewSchemaType,
} from "@synapse/shared/schemas"
import {
  ApiClientBase,
  parseWorkspaceResourceGrantEntries,
  parseWorkspaceResourceGrantEntry,
  withQuery,
  type WorkspaceResourceCreateActorInput,
  type WorkspaceResourceGrantEntryLike,
  type WorkspaceResourceUpdateActorInput,
} from "./shared"

type MemoryListQueryParams = Omit<MemoryListQuery, "owner" | "scope">

export class WorkspaceApiMethods extends ApiClientBase {
  // Workspaces
  async getWorkspaces(): Promise<WorkspaceListView> {
    const res = await this.fetch("/workspaces")
    return res.data
  }

  async createWorkspace(name: string, description?: string) {
    const body: WorkspaceCreateInput =
      description === undefined ? { name } : { name, description }
    const res = await this.fetch("/workspaces", {
      method: "POST",
      body: JSON.stringify(body),
    })
    return res.data
  }

  async getWorkspace(id: string) {
    const res = await this.fetch(`/workspaces/${id}`)
    return res.data
  }

  async getWorkspaceMembers(wsId: string): Promise<WorkspaceMemberListView> {
    const res = await this.fetch(`/workspaces/${wsId}/members`)
    return res.data
  }

  async getWorkspaceNavigation(wsId: string): Promise<WorkspaceNavigationView> {
    const res = await this.fetch(`/workspaces/${wsId}/navigation`)
    return res.data
  }

  async getWorkspaceChiefActorPreference(
    wsId: string
  ): Promise<WorkspaceChiefActorPreference> {
    const res = await this.fetch(`/workspaces/${wsId}/preferences/chief-actor`)
    return res.data
  }

  async updateWorkspaceChiefActorPreference(
    wsId: string,
    data: WorkspaceChiefActorPreferenceInput
  ): Promise<WorkspaceChiefActorPreference> {
    const res = await this.fetch(
      `/workspaces/${wsId}/preferences/chief-actor`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async getWorkspaceAccess(
    wsId: string
  ): Promise<WorkspaceAccessBindingListView> {
    const res = await this.fetch(`/workspaces/${wsId}/access`)
    return res.data
  }

  async getWorkspaceCapabilityConversationTypePolicies(
    wsId: string
  ): Promise<WorkspaceCapabilityConversationTypePoliciesView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/capability-conversation-type-policies`
    )
    return res.data
  }

  async updateWorkspaceCapabilityConversationTypePolicies(
    wsId: string,
    data: WorkspaceCapabilityConversationTypePolicyUpdateInput
  ): Promise<WorkspaceCapabilityConversationTypePoliciesView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/capability-conversation-type-policies`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async grantWorkspaceAccess(
    wsId: string,
    data: WorkspaceAccessGrantInput
  ): Promise<WorkspaceAccessBindingView> {
    const res = await this.fetch(`/workspaces/${wsId}/access`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async revokeWorkspaceAccess(
    wsId: string,
    workspaceMemberId: string,
    accessKey: WorkspaceAccessGrantInput["accessKey"]
  ): Promise<WorkspaceAccessBindingView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/access/${accessKey}/members/${workspaceMemberId}/revoke`,
      { method: "POST", body: "{}" }
    )
    return res.data
  }

  async getWorkspaceResourceGrants(
    wsId: string,
    resourceId: string
  ): Promise<WorkspaceResourceGrantListViewSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/workspace-resources/${resourceId}/grants`
    )
    return res.data
  }

  async replaceWorkspaceResourceGrants(
    wsId: string,
    resourceId: string,
    data: { grants: WorkspaceResourceGrantEntryLike[] }
  ): Promise<WorkspaceResourceGrantListViewSchemaType> {
    const body: ReplaceWorkspaceResourceGrantsInput = {
      grants: data.grants.map(parseWorkspaceResourceGrantEntry),
    }
    const res = await this.fetch(
      `/workspaces/${wsId}/workspace-resources/${resourceId}/grants`,
      {
        method: "PUT",
        body: JSON.stringify(body),
      }
    )
    return res.data
  }

  // Workspace Invites
  async getInviteInfo(token: string): Promise<WorkspaceInvitePublicView> {
    const res = await this.fetch(`/invites/${token}`)
    return res.data
  }

  async redeemInvite(token: string): Promise<WorkspaceInviteRedeemResult> {
    const res = await this.fetch(`/invites/${token}/redeem`, {
      method: "POST",
      body: "{}",
    })
    return res.data
  }

  async createInvite(
    wsId: string,
    data: CreateWorkspaceInviteInput
  ): Promise<WorkspaceInviteView> {
    const res = await this.fetch(`/workspaces/${wsId}/invites`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async listInvites(wsId: string): Promise<WorkspaceInviteListView> {
    const res = await this.fetch(`/workspaces/${wsId}/invites`)
    return res.data
  }

  async revokeInvite(
    wsId: string,
    inviteId: string
  ): Promise<WorkspaceInviteView> {
    const res = await this.fetch(`/workspaces/${wsId}/invites/${inviteId}`, {
      method: "DELETE",
    })
    return res.data
  }

  // Billing
  async getBillingPlans(wsId: string): Promise<BillingPlansView> {
    const res = await this.fetch(`/workspaces/${wsId}/billing/plans`)
    return res.data
  }

  async getBillingSubscription(wsId: string): Promise<BillingSubscriptionView> {
    const res = await this.fetch(`/workspaces/${wsId}/billing/subscription`)
    return res.data
  }

  async createBillingCheckout(
    wsId: string,
    body: { plan: "pro" | "team"; seats?: number }
  ): Promise<{ url: string }> {
    const res = await this.fetch(`/workspaces/${wsId}/billing/checkout`, {
      method: "POST",
      body: JSON.stringify(body),
    })
    return res.data
  }

  async createBillingPortal(wsId: string): Promise<{ url: string }> {
    const res = await this.fetch(`/workspaces/${wsId}/billing/portal`, {
      method: "POST",
    })
    return res.data
  }

  // Actors
  async getActors(wsId: string): Promise<Actor[]> {
    const res = (await this.fetch(`/workspaces/${wsId}/actors`)) as {
      data: Actor[]
    }
    return res.data
  }

  async getActor(wsId: string, actorId: string) {
    const res = await this.fetch(`/workspaces/${wsId}/actors/${actorId}`)
    return res.data
  }

  async getActorVersions(
    wsId: string,
    actorId: string
  ): Promise<ActorVersionListView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/actors/${actorId}/versions`
    )
    return res.data
  }

  async getActorPackages(
    wsId: string,
    search?: ActorPackageListQuery["search"]
  ): Promise<ActorPackageListView> {
    const params = search ? `?search=${encodeURIComponent(search)}` : ""
    const res = await this.fetch(`/workspaces/${wsId}/actors/packages${params}`)
    return res.data
  }

  async getActorPackage(
    wsId: string,
    packageId: string
  ): Promise<ActorPackageRecordView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/actors/packages/${packageId}`
    )
    return res.data
  }

  async installActorPackage(
    wsId: string,
    packageId: string,
    data?: ActorPackageInstallInput
  ): Promise<ActorPackageInstallResultView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/actors/packages/${packageId}/install`,
      {
        method: "POST",
        body: JSON.stringify(data || {}),
      }
    )
    return res.data
  }

  async getOrgTree(wsId: string): Promise<ActorTreeView> {
    const res = await this.fetch(`/workspaces/${wsId}/actors/tree`)
    return res.data
  }

  async createActor(
    wsId: string,
    data: WorkspaceResourceCreateActorInput
  ): Promise<Actor> {
    const { grants, ...rest } = data
    const body: CreateWorkspaceResourceInput = {
      kind: WORKSPACE_RESOURCE_KIND.ACTOR,
      ...rest,
      grants: parseWorkspaceResourceGrantEntries(grants),
    }
    const created = await this.fetch(
      `/workspaces/${wsId}/workspace-resources`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    )
    return this.getActor(wsId, created.data.resource.id)
  }

  async updateActor(
    wsId: string,
    actorId: string,
    data: WorkspaceResourceUpdateActorInput
  ): Promise<Actor> {
    const body: UpdateWorkspaceResourceInput = {
      kind: WORKSPACE_RESOURCE_KIND.ACTOR,
      ...data,
    }
    await this.fetch(`/workspaces/${wsId}/workspace-resources/${actorId}`, {
      method: "PUT",
      body: JSON.stringify(body),
    })
    return this.getActor(wsId, actorId)
  }

  async deleteActor(
    wsId: string,
    actorId: string
  ): Promise<WorkspaceResourceSuccessViewSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/workspace-resources/${actorId}`,
      {
        method: "DELETE",
      }
    )
    return res.data
  }

  // Memories
  getMemories(
    wsId: string,
    query?: MemoryListQueryParams
  ): Promise<MemoryListView> {
    return this.fetch(withQuery(`/workspaces/${wsId}/memories`, query)).then(
      (res) => res.data
    )
  }

  getMemory(wsId: string, id: string): Promise<MemoryItemEnvelopeView> {
    return this.fetch(`/workspaces/${wsId}/memories/${id}`).then(
      (res) => res.data
    )
  }

  createMemory(
    wsId: string,
    data: CreateMemoryInputBody
  ): Promise<MemoryItemEnvelopeView> {
    return this.fetch(`/workspaces/${wsId}/memories`, {
      method: "POST",
      body: JSON.stringify(data),
    }).then((res) => res.data)
  }

  updateMemory(
    wsId: string,
    id: string,
    data: UpdateMemoryInputBody
  ): Promise<MemoryItemEnvelopeView> {
    return this.fetch(`/workspaces/${wsId}/memories/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }).then((res) => res.data)
  }

  deleteMemory(wsId: string, id: string) {
    return this.fetch(`/workspaces/${wsId}/memories/${id}`, {
      method: "DELETE",
    })
  }

  moveMemory(
    wsId: string,
    id: string,
    data: MoveMemoryInput
  ): Promise<MemoryMoveResultView> {
    return this.fetch(`/workspaces/${wsId}/memories/${id}/move`, {
      method: "POST",
      body: JSON.stringify(data),
    }).then((res) => res.data)
  }
}
