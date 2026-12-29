import type {
  ModelGroupDetailView,
  ModelGroupGrantListView,
  ModelGroupGrantView,
  ModelGroupItemVersionListView,
  ModelGroupItemView,
  ModelGroupListView,
  ModelGroupView,
} from "@synapse/shared"
import type {
  ModelGroupCreateInput,
  ModelGroupGrantIssueInput,
  ModelGroupItemCreateInput,
  ModelGroupItemUpdateInput,
  ModelGroupUpdateInput,
  PlatformAccessBindingListView,
  PlatformAccessBindingView,
  PlatformAccessGrantInput,
  PlatformNavigationView,
  PlatformUserListQuery,
  PlatformUserListView,
} from "@synapse/shared/schemas"
import { ApiClientBase, withQuery, type QueryValue } from "./shared"

export class AdminApiMethods extends ApiClientBase {
  // Platform Access
  async getPlatformNavigation(): Promise<PlatformNavigationView> {
    const res = await this.fetch("/platform/navigation")
    return res.data
  }

  async getPlatformAccess(): Promise<PlatformAccessBindingListView> {
    const res = await this.fetch("/platform/access")
    return res.data
  }

  async grantPlatformAccess(
    data: PlatformAccessGrantInput
  ): Promise<PlatformAccessBindingView> {
    const res = await this.fetch("/platform/access", {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  revokePlatformAccess(
    userId: string,
    accessKey: PlatformAccessGrantInput["accessKey"]
  ) {
    return this.fetch(`/platform/access/${accessKey}/users/${userId}/revoke`, {
      method: "POST",
      body: "{}",
    })
  }

  // Platform Users (registered-users admin layer)
  async getPlatformUsers(
    query?: PlatformUserListQuery
  ): Promise<PlatformUserListView> {
    const path = withQuery(
      "/platform/users",
      query as Record<string, QueryValue>
    )
    const res = await this.fetch(path)
    return res.data
  }

  suspendPlatformUser(userId: string) {
    return this.fetch(`/platform/users/${userId}/suspend`, {
      method: "POST",
      body: "{}",
    })
  }

  unsuspendPlatformUser(userId: string) {
    return this.fetch(`/platform/users/${userId}/unsuspend`, {
      method: "POST",
      body: "{}",
    })
  }

  signOutPlatformUserEverywhere(userId: string) {
    return this.fetch(`/platform/users/${userId}/sign-out-everywhere`, {
      method: "POST",
      body: "{}",
    })
  }

  // Model Groups - Platform
  async getPlatformModelGroups(): Promise<ModelGroupListView> {
    const res = await this.fetch("/platform/model-groups")
    return res.data
  }

  async createPlatformModelGroup(
    data: ModelGroupCreateInput
  ): Promise<ModelGroupView> {
    const res = await this.fetch("/platform/model-groups", {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async getPlatformModelGroup(groupId: string): Promise<ModelGroupDetailView> {
    const res = await this.fetch(`/platform/model-groups/${groupId}`)
    return res.data
  }

  async updatePlatformModelGroup(
    groupId: string,
    data: ModelGroupUpdateInput
  ): Promise<ModelGroupDetailView> {
    const res = await this.fetch(`/platform/model-groups/${groupId}`, {
      method: "PUT",
      body: JSON.stringify(data),
    })
    return res.data
  }

  deletePlatformModelGroup(groupId: string) {
    return this.fetch(`/platform/model-groups/${groupId}`, { method: "DELETE" })
  }

  async getPlatformModelGroupGrants(
    groupId: string
  ): Promise<ModelGroupGrantListView> {
    const res = await this.fetch(`/platform/model-groups/${groupId}/grants`)
    return res.data
  }

  async issuePlatformModelGroupGrant(
    groupId: string,
    data: ModelGroupGrantIssueInput
  ): Promise<ModelGroupGrantView> {
    const res = await this.fetch(`/platform/model-groups/${groupId}/grants`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  revokePlatformModelGroupGrant(groupId: string, grantId: string) {
    return this.fetch(
      `/platform/model-groups/${groupId}/grants/${grantId}/revoke`,
      { method: "POST", body: "{}" }
    )
  }

  async addPlatformModelItem(
    groupId: string,
    data: ModelGroupItemCreateInput
  ): Promise<ModelGroupItemView> {
    const res = await this.fetch(`/platform/model-groups/${groupId}/items`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async updatePlatformModelItem(
    groupId: string,
    itemId: string,
    data: ModelGroupItemUpdateInput
  ): Promise<ModelGroupItemView> {
    const res = await this.fetch(
      `/platform/model-groups/${groupId}/items/${itemId}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  deletePlatformModelItem(groupId: string, itemId: string) {
    return this.fetch(`/platform/model-groups/${groupId}/items/${itemId}`, {
      method: "DELETE",
    })
  }

  async getPlatformItemVersions(
    groupId: string,
    itemId: string
  ): Promise<ModelGroupItemVersionListView> {
    const res = await this.fetch(
      `/platform/model-groups/${groupId}/items/${itemId}/versions`
    )
    return res.data
  }
}
