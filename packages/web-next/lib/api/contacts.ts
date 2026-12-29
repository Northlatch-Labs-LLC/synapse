import { WORKSPACE_RESOURCE_KIND } from "@synapse/shared"
import type {
  ActorAccessRequestListResponse,
  BindRemoteAgentInput,
  ContactHubDetailResponse,
  ContactHubKind,
  ContactHubResponse,
  CreateRemoteAgentMachineInput,
  DeviceDetailView,
  DeviceListView,
  DirectConversationOpenResponse,
  FriendRequestListResponse,
  IdentitySearchResponse,
  RelationshipProfileView,
  RelationshipScanResponse,
  RemoteAgentAccessRequestListResponse,
  RemoteAgentGroupTaskGrantsResponseSchemaType,
  RemoteAgentListResponseSchemaType,
  RemoteAgentMachineDetailView,
  RemoteAgentMachineListResponseSchemaType,
  RemoteAgentMachinePairingSessionView,
  RemoteAgentResponseSchemaType,
  RemoteAgentRuntimeCatalogStatus,
  RuntimePairingTicketView,
  RuntimeServiceView,
  UpdateActorRelationshipProfileInput,
  UpdateMemberRelationshipProfileInput,
  UpdateRemoteAgentGroupTaskGrantsInput,
  WorkspaceResourceSuccessViewSchemaType,
} from "@synapse/shared"
import type {
  CreateManualRuntimeAuthorizationGrantInput,
  CreateWorkspaceResourceInput,
  RuntimeAuthorizationGrantRecordView,
  StartPairingInput,
  UpdateWorkspaceResourceInput,
} from "@synapse/shared/schemas"
import {
  ApiClientBase,
  parseWorkspaceResourceGrantEntries,
  type WorkspaceResourceCreateRemoteAgentInput,
  type WorkspaceResourceUpdateRemoteAgentInput,
} from "./shared"

export type ContactHubEntryKind = ContactHubKind
export type RemoteAgentRuntimeStatus = RemoteAgentRuntimeCatalogStatus

export class ContactsApiMethods extends ApiClientBase {
  async getMyRelationshipProfile(
    wsId: string
  ): Promise<RelationshipProfileView> {
    const res = await this.fetch(`/workspaces/${wsId}/me/relationship-profile`)
    return res.data
  }

  async updateMyRelationshipProfile(
    wsId: string,
    input: UpdateMemberRelationshipProfileInput
  ): Promise<RelationshipProfileView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/me/relationship-profile`,
      {
        method: "PUT",
        body: JSON.stringify(input),
      }
    )
    return res.data
  }

  async getActorRelationshipProfile(
    wsId: string,
    actorId: string
  ): Promise<RelationshipProfileView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/actors/${actorId}/relationship-profile`
    )
    return res.data
  }

  async updateActorRelationshipProfile(
    wsId: string,
    actorId: string,
    input: UpdateActorRelationshipProfileInput
  ): Promise<RelationshipProfileView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/actors/${actorId}/relationship-profile`,
      {
        method: "PUT",
        body: JSON.stringify(input),
      }
    )
    return res.data
  }

  async getRemoteAgentRelationshipProfile(
    wsId: string,
    remoteAgentId: string
  ): Promise<RelationshipProfileView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/remote-agents/${remoteAgentId}/relationship-profile`
    )
    return res.data
  }

  async updateRemoteAgentRelationshipProfile(
    wsId: string,
    remoteAgentId: string,
    input: UpdateActorRelationshipProfileInput
  ): Promise<RelationshipProfileView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/remote-agents/${remoteAgentId}/relationship-profile`,
      {
        method: "PUT",
        body: JSON.stringify(input),
      }
    )
    return res.data
  }

  async scanRelationshipQr(
    wsId: string,
    token: string
  ): Promise<RelationshipScanResponse> {
    const res = await this.fetch(`/workspaces/${wsId}/relationship-qr/scan`, {
      method: "POST",
      body: JSON.stringify({ token }),
    })
    return res.data
  }

  async searchIdentity(
    wsId: string,
    query: string
  ): Promise<IdentitySearchResponse> {
    const params = new URLSearchParams()
    if (query.trim()) {
      params.set("q", query.trim())
    }
    const res = await this.fetch(
      `/workspaces/${wsId}/identity-search${
        params.size > 0 ? `?${params.toString()}` : ""
      }`
    )
    return res.data
  }

  async requestRelationshipByIdentityProfile(
    wsId: string,
    profileId: string
  ): Promise<RelationshipScanResponse> {
    const res = await this.fetch(
      `/workspaces/${wsId}/identity-search/request`,
      {
        method: "POST",
        body: JSON.stringify({ profileId }),
      }
    )
    return res.data
  }

  async getContactHub(wsId: string): Promise<ContactHubResponse> {
    const res = await this.fetch(`/workspaces/${wsId}/contact-hub`)
    return res.data
  }

  async getContactHubDetail(
    wsId: string,
    contactKind: ContactHubEntryKind,
    contactId: string
  ): Promise<ContactHubDetailResponse> {
    const res = await this.fetch(
      `/workspaces/${wsId}/contact-hub/${contactKind}/${contactId}`
    )
    return res.data
  }

  async getFriendRequests(wsId: string): Promise<FriendRequestListResponse> {
    const res = await this.fetch(`/workspaces/${wsId}/friend-requests`)
    return res.data
  }

  async approveFriendRequest(wsId: string, requestId: string) {
    const res = await this.fetch(
      `/workspaces/${wsId}/friend-requests/${requestId}/approve`,
      {
        method: "POST",
        body: "{}",
      }
    )
    return res.data
  }

  async rejectFriendRequest(wsId: string, requestId: string) {
    const res = await this.fetch(
      `/workspaces/${wsId}/friend-requests/${requestId}/reject`,
      {
        method: "POST",
        body: "{}",
      }
    )
    return res.data
  }

  async getActorAccessRequests(
    wsId: string
  ): Promise<ActorAccessRequestListResponse> {
    const res = await this.fetch(`/workspaces/${wsId}/actor-access-requests`)
    return res.data
  }

  async getRemoteAgentAccessRequests(
    wsId: string
  ): Promise<RemoteAgentAccessRequestListResponse> {
    const res = await this.fetch(
      `/workspaces/${wsId}/remote-agent-access-requests`
    )
    return res.data
  }

  async approveActorAccessRequest(wsId: string, requestId: string) {
    const res = await this.fetch(
      `/workspaces/${wsId}/actor-access-requests/${requestId}/approve`,
      {
        method: "POST",
        body: "{}",
      }
    )
    return res.data
  }

  async rejectActorAccessRequest(wsId: string, requestId: string) {
    const res = await this.fetch(
      `/workspaces/${wsId}/actor-access-requests/${requestId}/reject`,
      {
        method: "POST",
        body: "{}",
      }
    )
    return res.data
  }

  async approveRemoteAgentAccessRequest(wsId: string, requestId: string) {
    const res = await this.fetch(
      `/workspaces/${wsId}/remote-agent-access-requests/${requestId}/approve`,
      {
        method: "POST",
        body: "{}",
      }
    )
    return res.data
  }

  async rejectRemoteAgentAccessRequest(wsId: string, requestId: string) {
    const res = await this.fetch(
      `/workspaces/${wsId}/remote-agent-access-requests/${requestId}/reject`,
      {
        method: "POST",
        body: "{}",
      }
    )
    return res.data
  }

  async openDirectConversation(
    wsId: string,
    input: {
      contactKind: ContactHubEntryKind
      contactId: string
    }
  ): Promise<DirectConversationOpenResponse> {
    const res = await this.fetch(
      `/workspaces/${wsId}/chat/direct-conversations/open`,
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    )
    return res.data
  }

  async getRemoteAgents(
    wsId: string
  ): Promise<RemoteAgentListResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/remote-agents`)
    return res.data
  }

  async getRemoteAgent(
    wsId: string,
    remoteAgentId: string
  ): Promise<RemoteAgentResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/remote-agents/${remoteAgentId}`
    )
    return res.data
  }

  async createRemoteAgent(
    wsId: string,
    input: WorkspaceResourceCreateRemoteAgentInput
  ): Promise<RemoteAgentResponseSchemaType> {
    const { grants, ...rest } = input
    const body: CreateWorkspaceResourceInput = {
      kind: WORKSPACE_RESOURCE_KIND.REMOTE_AGENT,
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
    return {
      remoteAgent: await this.getRemoteAgent(
        wsId,
        created.data.resource.id
      ).then((res) => res.remoteAgent),
    }
  }

  async updateRemoteAgent(
    wsId: string,
    remoteAgentId: string,
    input: WorkspaceResourceUpdateRemoteAgentInput
  ): Promise<RemoteAgentResponseSchemaType> {
    const body: UpdateWorkspaceResourceInput = {
      kind: WORKSPACE_RESOURCE_KIND.REMOTE_AGENT,
      ...input,
    }
    await this.fetch(
      `/workspaces/${wsId}/workspace-resources/${remoteAgentId}`,
      {
        method: "PUT",
        body: JSON.stringify(body),
      }
    )
    return {
      remoteAgent: await this.getRemoteAgent(wsId, remoteAgentId).then(
        (res) => res.remoteAgent
      ),
    }
  }

  async deleteRemoteAgent(
    wsId: string,
    remoteAgentId: string
  ): Promise<WorkspaceResourceSuccessViewSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/workspace-resources/${remoteAgentId}`,
      {
        method: "DELETE",
      }
    )
    return res.data
  }

  async bindRemoteAgent(
    wsId: string,
    remoteAgentId: string,
    input: BindRemoteAgentInput
  ): Promise<RemoteAgentResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/remote-agents/${remoteAgentId}/bind`,
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    )
    return res.data
  }

  async createRemoteAgentMachinePairingSession(
    wsId: string,
    input: CreateRemoteAgentMachineInput
  ): Promise<RemoteAgentMachinePairingSessionView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/remote-agent-machines/pairing-sessions`,
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    )
    return res.data
  }

  async getRemoteAgentMachines(
    wsId: string
  ): Promise<RemoteAgentMachineListResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/remote-agent-machines`)
    return res.data
  }

  async getRemoteAgentMachine(
    wsId: string,
    machineId: string
  ): Promise<RemoteAgentMachineDetailView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/remote-agent-machines/${machineId}`
    )
    return res.data
  }

  async getRemoteAgentGroupTaskGrants(
    wsId: string,
    remoteAgentId: string
  ): Promise<RemoteAgentGroupTaskGrantsResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/remote-agents/${remoteAgentId}/group-task-grants`
    )
    return res.data
  }

  async updateRemoteAgentGroupTaskGrants(
    wsId: string,
    remoteAgentId: string,
    input: UpdateRemoteAgentGroupTaskGrantsInput
  ): Promise<RemoteAgentGroupTaskGrantsResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/remote-agents/${remoteAgentId}/group-task-grants`,
      {
        method: "PUT",
        body: JSON.stringify(input),
      }
    )
    return res.data
  }

  // Devices (v3)
  async listDevices(wsId: string): Promise<DeviceListView> {
    const res = await this.fetch(`/workspaces/${wsId}/devices`)
    return res.data
  }

  async getDevice(wsId: string, deviceId: string): Promise<DeviceDetailView> {
    const res = await this.fetch(`/workspaces/${wsId}/devices/${deviceId}`)
    return res.data
  }

  deleteDevice(wsId: string, deviceId: string): Promise<void> {
    return this.fetch(`/workspaces/${wsId}/devices/${deviceId}`, {
      method: "DELETE",
    })
  }

  async startDevicePairingSession(
    wsId: string,
    body: Omit<StartPairingInput, "workspaceId">
  ): Promise<RuntimePairingTicketView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/devices/pairing-sessions`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    )
    return res.data
  }

  async claimRemoteAgentDaemon(
    wsId: string,
    deviceId: string,
    remoteAgentMachineId: string
  ): Promise<RuntimeServiceView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/devices/${deviceId}/services`,
      {
        method: "POST",
        body: JSON.stringify({
          serviceKind: "remote_agent_daemon",
          remoteAgentMachineId,
        }),
      }
    )
    return res.data
  }

  detachRuntimeService(
    wsId: string,
    deviceId: string,
    serviceId: string
  ): Promise<void> {
    return this.fetch(
      `/workspaces/${wsId}/devices/${deviceId}/services/${serviceId}`,
      { method: "DELETE" }
    )
  }

  // v3.1: manual runtime-authorization grant endpoint. The chat card for
  // active-page / page_id / all_pages browser tools renders "Manual grant
  // required" — this is the endpoint that backs the Settings page.
  async createManualRuntimeAuthorizationGrant(
    wsId: string,
    body: CreateManualRuntimeAuthorizationGrantInput
  ): Promise<RuntimeAuthorizationGrantRecordView> {
    const res = await this.fetch(
      `/workspaces/${wsId}/runtime-authorization-grants`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    )
    return res.data
  }
}
