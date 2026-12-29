import type {
  ActorAccessRequestListResponse,
  ChatTaskResolveInput,
  ChatTaskResolveResponse,
  ContactHubDetailResponse,
  ContactHubEntryView,
  ContactHubResponse,
  ContactTargetType,
  DirectConversationOpenResponse,
  FriendRequestListResponse,
  IdentitySearchMatchView,
  IdentitySearchResponse,
  RelationshipProfileView,
  RelationshipScanResponse,
  RemoteAgentAccessRequestListResponse,
  RemoteAgentBindingView,
  RemoteAgentGroupTaskGrantView,
  RemoteAgentGroupTaskGrantsResponseSchemaType,
  RemoteAgentLifecycleState,
  RemoteAgentMachineDetailView,
  RemoteAgentMachineListResponseSchemaType,
  RemoteAgentMachinePairingSessionView,
  RemoteAgentMachineTrustStatus,
  RemoteAgentMachineView,
  RemoteAgentResponseSchemaType,
  RemoteAgentRuntimeCapabilityView,
  RemoteAgentRuntimeCatalogEntryView,
  RemoteAgentRuntimeKind,
  RemoteAgentRuntimeSummaryView,
  RemoteAgentView,
  TrustLevel,
} from "@synapse/shared"
import type { ChatTaskResolvePayload } from "@synapse/shared/types"

import { AdminApiMethods } from "./api/admin"
import { AuthApiMethods } from "./api/auth"
import { AutomationApiMethods } from "./api/automation"
import { ChatApiMethods } from "./api/chat"
import { ContactsApiMethods } from "./api/contacts"
import { FilesApiMethods } from "./api/files"
import { ModelsApiMethods } from "./api/models"
import { PluginsApiMethods } from "./api/plugins"
import { API_BASE, ApiClientBase, ApiError } from "./api/shared"
import type { AuthMutationOptions } from "./api/shared"
import { TransportApiMethods } from "./api/transport"
import type {
  WhatsappUnofficialLoginSession,
  WhatsappUnofficialLoginSessionResponse,
  WhatsappUnofficialSessionGuardInput,
  WhatsappUnofficialSessionGuardResponse,
} from "./api/transport"
import { WorkspaceApiMethods } from "./api/workspace"
import type {
  ContactHubEntryKind,
  RemoteAgentRuntimeStatus,
} from "./api/contacts"

export { API_BASE, ApiError }
export type {
  AuthMutationOptions,
  ContactHubEntryKind,
  RemoteAgentRuntimeStatus,
  WhatsappUnofficialLoginSession,
  WhatsappUnofficialLoginSessionResponse,
  WhatsappUnofficialSessionGuardInput,
  WhatsappUnofficialSessionGuardResponse,
}

export type {
  ActorAccessRequestListResponse,
  ChatTaskResolveInput,
  ChatTaskResolvePayload,
  ChatTaskResolveResponse,
  ContactHubDetailResponse,
  ContactHubEntryView,
  ContactHubResponse,
  ContactTargetType,
  DirectConversationOpenResponse,
  FriendRequestListResponse,
  IdentitySearchMatchView,
  IdentitySearchResponse,
  RelationshipProfileView,
  RelationshipScanResponse,
  RemoteAgentAccessRequestListResponse,
  RemoteAgentBindingView,
  RemoteAgentGroupTaskGrantView,
  RemoteAgentGroupTaskGrantsResponseSchemaType,
  RemoteAgentLifecycleState,
  RemoteAgentMachineDetailView,
  RemoteAgentMachineListResponseSchemaType,
  RemoteAgentMachinePairingSessionView,
  RemoteAgentMachineTrustStatus,
  RemoteAgentMachineView,
  RemoteAgentResponseSchemaType,
  RemoteAgentRuntimeCapabilityView,
  RemoteAgentRuntimeCatalogEntryView,
  RemoteAgentRuntimeKind,
  RemoteAgentRuntimeSummaryView,
  RemoteAgentView,
  TrustLevel,
}

export interface ApiClient
  extends
    AuthApiMethods,
    WorkspaceApiMethods,
    AdminApiMethods,
    ModelsApiMethods,
    ContactsApiMethods,
    ChatApiMethods,
    TransportApiMethods,
    PluginsApiMethods,
    AutomationApiMethods,
    FilesApiMethods {}

export class ApiClient extends ApiClientBase {}

const domainPrototypes = [
  AuthApiMethods.prototype,
  WorkspaceApiMethods.prototype,
  AdminApiMethods.prototype,
  ModelsApiMethods.prototype,
  ContactsApiMethods.prototype,
  ChatApiMethods.prototype,
  TransportApiMethods.prototype,
  PluginsApiMethods.prototype,
  AutomationApiMethods.prototype,
  FilesApiMethods.prototype,
]

for (const proto of domainPrototypes) {
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === "constructor") continue
    const descriptor = Object.getOwnPropertyDescriptor(proto, key)
    if (descriptor) {
      Object.defineProperty(ApiClient.prototype, key, descriptor)
    }
  }
}

export const api = new ApiClient()
