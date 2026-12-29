import type {
  ActorModelGroupAssignmentListView,
  ModelGroupDetailView,
  ModelGroupGrantListView,
  ModelGroupGrantView,
  ModelGroupItemVersionListView,
  ModelGroupItemView,
  ModelGroupListView,
  ModelGroupView,
} from "@synapse/shared"
import type {
  ActorModelGroupSetInput,
  ModelGroupCreateInput,
  ModelGroupGrantIssueInput,
  ModelGroupItemCreateInput,
  ModelGroupItemUpdateInput,
  ModelGroupUpdateInput,
} from "@synapse/shared/schemas"
import { ApiClientBase } from "./shared"

export class ModelsApiMethods extends ApiClientBase {
  // Model Groups - Workspace
  async getModelGroups(wsId: string): Promise<ModelGroupListView> {
    const res = await this.fetch(`/workspaces/${wsId}/model-groups`)
    return res.data
  }

  async createModelGroup(
    wsId: string,
    data: ModelGroupCreateInput
  ): Promise<ModelGroupView> {
    const res = await this.fetch(`/workspaces/${wsId}/model-groups`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async getModelGroup(
    wsId: string,
    groupId: string
  ): Promise<ModelGroupDetailView> {
    const res = await this.fetch(`/workspaces/${wsId}/model-groups/${groupId}`)
    return res.data
  }

  async updateModelGroup(
    wsId: string,
    groupId: string,
    data: ModelGroupUpdateInput
  ): Promise<ModelGroupDetailView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/model-groups/${groupId}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  deleteModelGroup(wsId: string, groupId: string) {
    return this.fetch(`/workspaces/${wsId}/model-groups/${groupId}`, {
      method: "DELETE",
    })
  }

  async getModelGroupGrants(
    wsId: string,
    groupId: string
  ): Promise<ModelGroupGrantListView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/model-groups/${groupId}/grants`
    )
    return res.data
  }

  async issueModelGroupGrant(
    wsId: string,
    groupId: string,
    data: ModelGroupGrantIssueInput
  ): Promise<ModelGroupGrantView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/model-groups/${groupId}/grants`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  revokeModelGroupGrant(wsId: string, groupId: string, grantId: string) {
    return this.fetch(
      `/workspaces/${wsId}/model-groups/${groupId}/grants/${grantId}/revoke`,
      { method: "POST", body: "{}" }
    )
  }

  async addModelItem(
    wsId: string,
    groupId: string,
    data: ModelGroupItemCreateInput
  ): Promise<ModelGroupItemView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/model-groups/${groupId}/items`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async updateModelItem(
    wsId: string,
    groupId: string,
    itemId: string,
    data: ModelGroupItemUpdateInput
  ): Promise<ModelGroupItemView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/model-groups/${groupId}/items/${itemId}`,
      { method: "PUT", body: JSON.stringify(data) }
    )
    return res.data
  }

  deleteModelItem(wsId: string, groupId: string, itemId: string) {
    return this.fetch(
      `/workspaces/${wsId}/model-groups/${groupId}/items/${itemId}`,
      { method: "DELETE" }
    )
  }

  async getItemVersions(
    wsId: string,
    groupId: string,
    itemId: string
  ): Promise<ModelGroupItemVersionListView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/model-groups/${groupId}/items/${itemId}/versions`
    )
    return res.data
  }

  // Model Groups - Workspace Member
  async getWorkspaceMemberModelGroups(
    wsId: string
  ): Promise<ModelGroupListView> {
    const res = await this.fetch(`/workspaces/${wsId}/me/model-groups`)
    return res.data
  }

  async createWorkspaceMemberModelGroup(
    wsId: string,
    data: ModelGroupCreateInput
  ): Promise<ModelGroupView> {
    const res = await this.fetch(`/workspaces/${wsId}/me/model-groups`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async getWorkspaceMemberModelGroup(
    wsId: string,
    groupId: string
  ): Promise<ModelGroupDetailView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/me/model-groups/${groupId}`
    )
    return res.data
  }

  async updateWorkspaceMemberModelGroup(
    wsId: string,
    groupId: string,
    data: ModelGroupUpdateInput
  ): Promise<ModelGroupDetailView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/me/model-groups/${groupId}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  deleteWorkspaceMemberModelGroup(wsId: string, groupId: string) {
    return this.fetch(`/workspaces/${wsId}/me/model-groups/${groupId}`, {
      method: "DELETE",
    })
  }

  async getWorkspaceMemberModelGroupGrants(
    wsId: string,
    groupId: string
  ): Promise<ModelGroupGrantListView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/me/model-groups/${groupId}/grants`
    )
    return res.data
  }

  async issueWorkspaceMemberModelGroupGrant(
    wsId: string,
    groupId: string,
    data: ModelGroupGrantIssueInput
  ): Promise<ModelGroupGrantView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/me/model-groups/${groupId}/grants`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  revokeWorkspaceMemberModelGroupGrant(
    wsId: string,
    groupId: string,
    grantId: string
  ) {
    return this.fetch(
      `/workspaces/${wsId}/me/model-groups/${groupId}/grants/${grantId}/revoke`,
      {
        method: "POST",
        body: "{}",
      }
    )
  }

  async addWorkspaceMemberModelItem(
    wsId: string,
    groupId: string,
    data: ModelGroupItemCreateInput
  ): Promise<ModelGroupItemView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/me/model-groups/${groupId}/items`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async updateWorkspaceMemberModelItem(
    wsId: string,
    groupId: string,
    itemId: string,
    data: ModelGroupItemUpdateInput
  ): Promise<ModelGroupItemView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/me/model-groups/${groupId}/items/${itemId}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  deleteWorkspaceMemberModelItem(
    wsId: string,
    groupId: string,
    itemId: string
  ) {
    return this.fetch(
      `/workspaces/${wsId}/me/model-groups/${groupId}/items/${itemId}`,
      {
        method: "DELETE",
      }
    )
  }

  async getWorkspaceMemberItemVersions(
    wsId: string,
    groupId: string,
    itemId: string
  ): Promise<ModelGroupItemVersionListView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/me/model-groups/${groupId}/items/${itemId}/versions`
    )
    return res.data
  }

  // Actor Model Group Assignment
  async getActorModelGroups(
    wsId: string,
    actorId: string
  ): Promise<ActorModelGroupAssignmentListView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/actors/${actorId}/model-groups`
    )
    return res.data
  }

  async getVisibleActorModelGroups(
    wsId: string,
    actorId: string
  ): Promise<ModelGroupListView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/actors/${actorId}/model-groups/visible`
    )
    return res.data
  }

  async setActorModelGroups(
    wsId: string,
    actorId: string,
    groups: ActorModelGroupSetInput["groups"]
  ): Promise<ActorModelGroupAssignmentListView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/actors/${actorId}/model-groups`,
      {
        method: "PUT",
        body: JSON.stringify({ groups }),
      }
    )
    return res.data
  }
}
