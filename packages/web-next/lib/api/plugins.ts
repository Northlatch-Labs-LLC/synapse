import {
  WORKSPACE_RESOURCE_GRANT_PERMISSION,
  WORKSPACE_RESOURCE_KIND,
  type CanonicalContentBlock,
  type CapabilityAccessTarget,
  type MarketplacePluginView,
  type PluginAuditLogList,
  type StartPluginAuthInput,
  type WorkspaceResourceSuccessViewSchemaType,
} from "@synapse/shared"
import type {
  CreateWorkspaceResourceInput,
  ImportMarketplaceSkillInput,
  InstalledSkillItemView,
  InstalledSkillListQuery,
  InstalledSkillListView,
  MarketplacePluginListView,
  MarketplacePublisherDetailView,
  MarketplacePublisherListView,
  McpMarketplaceListQuery,
  McpPluginEventAuditLogListQuery,
  McpPluginInstallationListQuery,
  McpPluginToolCallAuditLogListQuery,
  PluginCategoryListView,
  PluginInstallationDetailView,
  PluginInstallationListView,
  PublishMarketplaceSkillInput,
  SkillMarketplaceItemQuery,
  SkillMarketplaceItemView,
  SkillMarketplaceListQuery,
  SkillMarketplaceListView,
  UpdateWorkspaceResourceInput,
} from "@synapse/shared/schemas"
import {
  ApiClientBase,
  parseWorkspaceResourceGrantEntries,
  parseWorkspaceResourceGrantEntry,
  withQuery,
  type WorkspaceResourceCreatePluginInstallationInput,
  type WorkspaceResourceUpdatePluginInstallationInput,
} from "./shared"

export class PluginsApiMethods extends ApiClientBase {
  // Skills Marketplace
  getSkillMarketplace(
    options?: SkillMarketplaceListQuery
  ): Promise<SkillMarketplaceListView> {
    const params = new URLSearchParams()
    if (options?.search) params.set("search", options.search)
    if (typeof options?.tags === "string") {
      params.set("tags", options.tags)
    } else if (options?.tags?.length) {
      params.set("tags", options.tags.join(","))
    }
    if (options?.workspaceId) params.set("workspaceId", options.workspaceId)
    const qs = params.toString()
    return this.fetch(`/skills/marketplace${qs ? "?" + qs : ""}`).then(
      (res) => res.data
    )
  }

  getSkillMarketplaceItem(
    skillId: string,
    workspaceId?: SkillMarketplaceItemQuery["workspaceId"]
  ): Promise<SkillMarketplaceItemView> {
    const params = new URLSearchParams()
    if (workspaceId) params.set("workspaceId", workspaceId)
    const qs = params.toString()
    return this.fetch(
      `/skills/marketplace/${skillId}${qs ? "?" + qs : ""}`
    ).then((res) => res.data)
  }

  publishMarketplaceSkill(
    data: PublishMarketplaceSkillInput
  ): Promise<SkillMarketplaceItemView> {
    return this.fetch("/skills/marketplace", {
      method: "POST",
      body: JSON.stringify(data),
    }).then((res) => res.data)
  }

  importMarketplaceSkill(
    data: ImportMarketplaceSkillInput
  ): Promise<SkillMarketplaceItemView> {
    return this.fetch("/skills/marketplace/import", {
      method: "POST",
      body: JSON.stringify(data),
    }).then((res) => res.data)
  }

  refreshMarketplaceSkill(skillId: string): Promise<SkillMarketplaceItemView> {
    return this.fetch(`/skills/marketplace/${skillId}/refresh`, {
      method: "POST",
      body: "{}",
    }).then((res) => res.data)
  }

  async createWorkspaceSkill(
    wsId: string,
    data: {
      name: string
      description?: CanonicalContentBlock
      iconFileId?: string
      tags?: string[]
      attachmentFiles?: Array<{
        path: string
        contentBlocks: CanonicalContentBlock[]
        mediaType?: string
      }>
      accessTarget: CapabilityAccessTarget
    }
  ): Promise<InstalledSkillItemView> {
    const body: CreateWorkspaceResourceInput = {
      kind: WORKSPACE_RESOURCE_KIND.INSTALLED_SKILL,
      sourceType: "custom",
      displayName: data.name,
      description: data.description,
      iconFileId: data.iconFileId,
      tags: data.tags,
      attachmentFiles: data.attachmentFiles,
      grants: [
        parseWorkspaceResourceGrantEntry({
          target: data.accessTarget,
          permissions: [WORKSPACE_RESOURCE_GRANT_PERMISSION.USE],
        }),
      ],
    }
    const created = await this.fetch(
      `/workspaces/${wsId}/workspace-resources`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    )
    return {
      skill: await this.getInstalledSkill(wsId, created.data.resource.id).then(
        (res) => res.skill
      ),
    }
  }

  // Skills
  getInstalledSkills(
    wsId: string,
    query?: InstalledSkillListQuery
  ): Promise<InstalledSkillListView> {
    return this.fetch(withQuery(`/workspaces/${wsId}/skills`, query)).then(
      (res) => res.data
    )
  }

  getInstalledSkill(
    wsId: string,
    installedSkillId: string
  ): Promise<InstalledSkillItemView> {
    return this.fetch(`/workspaces/${wsId}/skills/${installedSkillId}`).then(
      (res) => res.data
    )
  }

  async installSkill(
    wsId: string,
    data: {
      marketSkillId: string
      accessTarget: CapabilityAccessTarget
    }
  ): Promise<InstalledSkillItemView> {
    const body: CreateWorkspaceResourceInput = {
      kind: WORKSPACE_RESOURCE_KIND.INSTALLED_SKILL,
      sourceType: "marketplace",
      marketSkillId: data.marketSkillId,
      grants: [
        parseWorkspaceResourceGrantEntry({
          target: data.accessTarget,
          permissions: [WORKSPACE_RESOURCE_GRANT_PERMISSION.USE],
        }),
      ],
    }
    const created = await this.fetch(
      `/workspaces/${wsId}/workspace-resources`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    )
    return {
      skill: await this.getInstalledSkill(wsId, created.data.resource.id).then(
        (res) => res.skill
      ),
    }
  }

  async updateInstalledSkill(
    wsId: string,
    installedSkillId: string,
    data: {
      name?: string
      description?: CanonicalContentBlock
      iconFileId?: string | null
      tags?: string[]
      isEnabled?: boolean
      conversationTypeMaskOverride?: number | null
      attachmentFiles?: Array<{
        path: string
        contentBlocks: CanonicalContentBlock[]
        mediaType?: string
      }>
    }
  ): Promise<InstalledSkillItemView> {
    const body: UpdateWorkspaceResourceInput = {
      kind: WORKSPACE_RESOURCE_KIND.INSTALLED_SKILL,
      displayName: data.name,
      description: data.description,
      iconFileId: data.iconFileId,
      tags: data.tags,
      isEnabled: data.isEnabled,
      conversationTypeMaskOverride: data.conversationTypeMaskOverride,
      attachmentFiles: data.attachmentFiles,
    }
    await this.fetch(
      `/workspaces/${wsId}/workspace-resources/${installedSkillId}`,
      {
        method: "PUT",
        body: JSON.stringify(body),
      }
    )
    return {
      skill: await this.getInstalledSkill(wsId, installedSkillId).then(
        (res) => res.skill
      ),
    }
  }

  upgradeInstalledSkill(
    wsId: string,
    installedSkillId: string
  ): Promise<InstalledSkillItemView> {
    return this.fetch(
      `/workspaces/${wsId}/skills/${installedSkillId}/upgrade`,
      {
        method: "POST",
        body: "{}",
      }
    ).then((res) => res.data)
  }

  async uninstallInstalledSkill(
    wsId: string,
    installedSkillId: string
  ): Promise<WorkspaceResourceSuccessViewSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/workspace-resources/${installedSkillId}`,
      {
        method: "DELETE",
      }
    )
    return res.data
  }

  // MCP Marketplace
  async getMarketplace(
    query?: McpMarketplaceListQuery
  ): Promise<MarketplacePluginListView> {
    const res = await this.fetch(withQuery("/mcp/marketplace", query))
    return res.data
  }

  async getMarketplacePlugin(pluginId: string): Promise<MarketplacePluginView> {
    const res = await this.fetch(`/mcp/marketplace/${pluginId}`)
    return res.data
  }

  async getPluginCategories(): Promise<PluginCategoryListView> {
    const res = await this.fetch("/mcp/categories")
    return res.data
  }

  async getMcpOrganizations(): Promise<MarketplacePublisherListView> {
    const res = await this.fetch("/mcp/organizations")
    return res.data
  }

  async getMcpOrganization(
    orgId: string
  ): Promise<MarketplacePublisherDetailView> {
    const res = await this.fetch(`/mcp/organizations/${orgId}`)
    return res.data
  }

  // MCP Unified Installations
  async getInstallations(
    wsId: string,
    query?: McpPluginInstallationListQuery
  ): Promise<PluginInstallationListView> {
    const res = await this.fetch(
      withQuery(`/workspaces/${wsId}/mcp/installations`, query)
    )
    return res.data
  }

  async getInstallation(
    wsId: string,
    installId: string
  ): Promise<PluginInstallationDetailView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/mcp/installations/${installId}`
    )
    return res.data
  }

  async installPlugin(
    wsId: string,
    data: WorkspaceResourceCreatePluginInstallationInput
  ): Promise<PluginInstallationDetailView> {
    const { grants, ...rest } = data
    const body: CreateWorkspaceResourceInput = {
      kind: WORKSPACE_RESOURCE_KIND.PLUGIN_INSTALLATION,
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
    return this.getInstallation(wsId, created.data.resource.id)
  }

  async updateInstallation(
    wsId: string,
    installId: string,
    data: WorkspaceResourceUpdatePluginInstallationInput
  ): Promise<PluginInstallationDetailView> {
    const body: UpdateWorkspaceResourceInput = {
      kind: WORKSPACE_RESOURCE_KIND.PLUGIN_INSTALLATION,
      ...data,
    }
    await this.fetch(`/workspaces/${wsId}/workspace-resources/${installId}`, {
      method: "PUT",
      body: JSON.stringify(body),
    })
    return this.getInstallation(wsId, installId)
  }

  async uninstallPlugin(
    wsId: string,
    installId: string
  ): Promise<WorkspaceResourceSuccessViewSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/workspace-resources/${installId}`,
      {
        method: "DELETE",
      }
    )
    return res.data
  }

  async startPluginAuth(
    wsId: string,
    pluginId: string,
    bindingKey: string,
    data?: StartPluginAuthInput
  ) {
    const res = await this.fetch(
      `/workspaces/${wsId}/mcp/plugins/${pluginId}/auth/${bindingKey}/start`,
      { method: "POST", body: JSON.stringify(data || {}) }
    )
    return res.data
  }

  async getPluginAuthSession(wsId: string, sessionId: string) {
    const res = await this.fetch(
      `/workspaces/${wsId}/mcp/auth/sessions/${sessionId}`
    )
    return res.data
  }

  async inspectPluginAuthSession(wsId: string, sessionId: string) {
    const res = await this.fetch(
      `/workspaces/${wsId}/mcp/auth/sessions/${sessionId}/inspect`,
      {
        method: "POST",
        body: "{}",
      }
    )
    return res.data
  }

  // MCP Audit
  async getMcpToolCallLogs(
    wsId: string,
    query?: McpPluginToolCallAuditLogListQuery
  ): Promise<PluginAuditLogList> {
    const res = await this.fetch(
      withQuery(`/workspaces/${wsId}/mcp/audit/tool-calls`, query)
    )
    return res.data
  }

  async getMcpEventLogs(
    wsId: string,
    query?: McpPluginEventAuditLogListQuery
  ): Promise<PluginAuditLogList> {
    const res = await this.fetch(
      withQuery(`/workspaces/${wsId}/mcp/audit/events`, query)
    )
    return res.data
  }
}
