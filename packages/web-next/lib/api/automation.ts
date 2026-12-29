import type {
  AutomationEventSource,
  AutomationEventSourceListSchemaType,
  AutomationExecutionListSchemaType,
  AutomationOccurrenceListSchemaType,
  AutomationRule,
  AutomationRuleListSchemaType,
} from "@synapse/shared"
import type {
  AutomationEventSourceCreateInput,
  AutomationEventSourceListQuery,
  AutomationEventSourceUpdateInput,
  AutomationRuleCreateInput,
  AutomationRuleListQuery,
  AutomationRuleUpdateInput,
  AutomationSuccessSchemaType,
} from "@synapse/shared/schemas"
import { ApiClientBase } from "./shared"

export class AutomationApiMethods extends ApiClientBase {
  // Automation Event Sources
  async getAutomationEventSources(
    wsId: string,
    filters?: AutomationEventSourceListQuery
  ): Promise<AutomationEventSourceListSchemaType> {
    const params = new URLSearchParams()
    if (filters?.status) params.set("status", filters.status)
    if (filters?.providerKind) params.set("providerKind", filters.providerKind)
    if (filters?.providerRef) params.set("providerRef", filters.providerRef)
    if (filters?.sourceKey) params.set("sourceKey", filters.sourceKey)
    const qs = params.toString()
    // §5.3 APP route: unwrap the { data } envelope.
    const res = await this.fetch(
      `/workspaces/${wsId}/automation-event-sources${qs ? `?${qs}` : ""}`
    )
    return res.data
  }

  async createAutomationEventSource(
    wsId: string,
    data: AutomationEventSourceCreateInput
  ): Promise<AutomationEventSource> {
    // §5.3 APP route: unwrap the { data } envelope.
    const res = await this.fetch(
      `/workspaces/${wsId}/automation-event-sources`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async updateAutomationEventSource(
    wsId: string,
    eventSourceId: string,
    data: AutomationEventSourceUpdateInput
  ): Promise<AutomationEventSource> {
    // §5.3 APP route: unwrap the { data } envelope.
    const res = await this.fetch(
      `/workspaces/${wsId}/automation-event-sources/${eventSourceId}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async archiveAutomationEventSource(
    wsId: string,
    eventSourceId: string
  ): Promise<AutomationSuccessSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/automation-event-sources/${eventSourceId}`,
      {
        method: "DELETE",
      }
    )
    return res.data
  }

  async getAutomationEventSourceOccurrences(
    wsId: string,
    eventSourceId: string
  ): Promise<AutomationOccurrenceListSchemaType> {
    // §5.3 APP route: unwrap the { data } envelope.
    const res = await this.fetch(
      `/workspaces/${wsId}/automation-event-sources/${eventSourceId}/occurrences`
    )
    return res.data
  }

  // Automation Rules / Triggers
  async getAutomations(
    wsId: string,
    filters?: AutomationRuleListQuery
  ): Promise<AutomationRuleListSchemaType> {
    const params = new URLSearchParams()
    if (filters?.status) params.set("status", filters.status)
    if (filters?.category) params.set("category", filters.category)
    if (filters?.conversationId)
      params.set("conversationId", filters.conversationId)
    const qs = params.toString()
    // §5.3 APP route: unwrap the { data } envelope.
    const res = await this.fetch(
      `/workspaces/${wsId}/automations${qs ? `?${qs}` : ""}`
    )
    return res.data
  }

  async getAutomation(
    wsId: string,
    automationId: string
  ): Promise<AutomationRule> {
    // §5.3 APP route: unwrap the { data } envelope.
    const res = await this.fetch(
      `/workspaces/${wsId}/automations/${automationId}`
    )
    return res.data
  }

  async createAutomation(
    wsId: string,
    data: AutomationRuleCreateInput
  ): Promise<AutomationRule> {
    // §5.3 APP route: unwrap the { data } envelope.
    const res = await this.fetch(`/workspaces/${wsId}/automations`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async updateAutomation(
    wsId: string,
    automationId: string,
    data: AutomationRuleUpdateInput
  ): Promise<AutomationRule> {
    // §5.3 APP route: unwrap the { data } envelope.
    const res = await this.fetch(
      `/workspaces/${wsId}/automations/${automationId}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async deleteAutomation(
    wsId: string,
    automationId: string
  ): Promise<AutomationSuccessSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/automations/${automationId}`,
      {
        method: "DELETE",
      }
    )
    return res.data
  }

  async getAutomationExecutions(
    wsId: string,
    automationId: string
  ): Promise<AutomationExecutionListSchemaType> {
    // §5.3 APP route: unwrap the { data } envelope.
    const res = await this.fetch(
      `/workspaces/${wsId}/automations/${automationId}/executions`
    )
    return res.data
  }
}
