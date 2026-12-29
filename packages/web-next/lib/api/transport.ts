import type {
  DingtalkDeviceFlowPollResponseSchemaType,
  DingtalkDeviceFlowStartInput,
  DingtalkDeviceFlowStartResponseSchemaType,
  DingtalkManualAccountCreateInput,
  TransportAccountCreateInput,
  TransportAccountResponseSchemaType,
  TransportAccountUpdateInput,
  TransportAccountsResponseSchemaType,
  TransportConnectorsResponseSchemaType,
  TransportExternalUserLinkedMemberInput,
  TransportExternalUserResponseSchemaType,
  TransportExternalUsersListQuery,
  TransportExternalUsersResponseSchemaType,
  TransportFeishuAccountCreateInput,
  TransportFeishuAccountUpdateInput,
  TransportQqAccountCreateInput,
  TransportQqAccountUpdateInput,
  TransportSessionResponseSchemaType,
  TransportSessionSettingsInput,
  TransportSessionsResponseSchemaType,
  TransportTelegramAccountCreateInput,
  TransportTelegramAccountUpdateInput,
  TransportWecomAccountCreateInput,
  TransportWecomAccountUpdateInput,
  TransportWhatsappAccountCreateInput,
  TransportWhatsappAccountUpdateInput,
  WeixinBindingAutoLinkInput,
  WeixinBindingCandidatesResponseSchemaType,
  WeixinBindingResponseSchemaType,
  WeixinQrSessionCreateInput,
  WeixinQrSessionResponseSchemaType,
  WhatsappUnofficialLoginStartInput,
} from "@synapse/shared/schemas"
import { ApiClientBase } from "./shared"

// Request input types for the telegram / whatsapp / whatsapp_unofficial
// connectors are single-sourced from @synapse/shared (imported above), like
// the other connectors. Only the whatsapp_unofficial login-session + session-
// guard RESPONSE shapes stay declared here — the backend keeps those schemas
// controller-local (epoch-ms expiresAt / runtime kill-switch state).
export type WhatsappUnofficialLoginSession = {
  sessionId: string
  status: string
  qrDataUrl?: string
  pairingCode?: string
  transportAccountId?: string
  errorMessage?: string
  /** epoch milliseconds */
  expiresAt: number
}

export type WhatsappUnofficialLoginSessionResponse = {
  session: WhatsappUnofficialLoginSession
}

export type WhatsappUnofficialSessionGuardInput = {
  accountId: string
  paused: boolean
  ttlSeconds?: number
}

export type WhatsappUnofficialSessionGuardResponse = {
  accountId: string
  paused: boolean
  reason: string | null
  remainingMs: number
}

export class TransportApiMethods extends ApiClientBase {
  async getTransportConnectors(
    wsId: string
  ): Promise<TransportConnectorsResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/im/connectors`)
    return res.data
  }

  async getTransportAccounts(
    wsId: string
  ): Promise<TransportAccountsResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/im/accounts`)
    return res.data
  }

  async getTransportSessions(
    wsId: string
  ): Promise<TransportSessionsResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/im/sessions`)
    return res.data
  }

  async getTransportExternalUsers(
    wsId: string,
    transportAccountId?: TransportExternalUsersListQuery["transportAccountId"]
  ): Promise<TransportExternalUsersResponseSchemaType> {
    const params = new URLSearchParams()
    if (transportAccountId) params.set("transportAccountId", transportAccountId)
    const res = await this.fetch(
      `/workspaces/${wsId}/im/external-users${params.size ? `?${params.toString()}` : ""}`
    )
    return res.data
  }

  async createFeishuTransportAccount(
    wsId: string,
    data: TransportFeishuAccountCreateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/im/accounts/feishu`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async updateFeishuTransportAccount(
    wsId: string,
    accountId: string,
    data: TransportFeishuAccountUpdateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/feishu/${accountId}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async createWecomTransportAccount(
    wsId: string,
    data: TransportWecomAccountCreateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/im/accounts/wecom`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async updateWecomTransportAccount(
    wsId: string,
    accountId: string,
    data: TransportWecomAccountUpdateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/wecom/${accountId}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async createQqTransportAccount(
    wsId: string,
    data: TransportQqAccountCreateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/im/accounts/qq`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async updateQqTransportAccount(
    wsId: string,
    accountId: string,
    data: TransportQqAccountUpdateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/qq/${accountId}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  // ── Telegram (token-style create, mirrors QQ) ──
  // The telegram/whatsapp/whatsapp_unofficial connectors use LOCAL zod
  // schemas on the backend (NOT exported from @synapse/shared), so the
  // request body shapes are declared inline here.
  async createTelegramTransportAccount(
    wsId: string,
    data: TransportTelegramAccountCreateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/im/accounts/telegram`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async updateTelegramTransportAccount(
    wsId: string,
    accountId: string,
    data: TransportTelegramAccountUpdateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/telegram/${accountId}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  // ── WhatsApp Cloud API (token-style create, webhook only) ──
  async createWhatsappTransportAccount(
    wsId: string,
    data: TransportWhatsappAccountCreateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/im/accounts/whatsapp`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async updateWhatsappTransportAccount(
    wsId: string,
    accountId: string,
    data: TransportWhatsappAccountUpdateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/whatsapp/${accountId}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  // ── WhatsApp unofficial (Baileys) QR / pairing login + kill-switch ──
  async startWhatsappUnofficialLogin(
    wsId: string,
    data: WhatsappUnofficialLoginStartInput
  ): Promise<WhatsappUnofficialLoginSessionResponse> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/whatsapp_unofficial/login`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async pollWhatsappUnofficialLogin(
    wsId: string,
    sessionId: string
  ): Promise<WhatsappUnofficialLoginSessionResponse> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/whatsapp_unofficial/login/${sessionId}`
    )
    return res.data
  }

  cancelWhatsappUnofficialLogin(
    wsId: string,
    sessionId: string
  ): Promise<{ ok: boolean }> {
    return this.fetch(
      `/workspaces/${wsId}/im/accounts/whatsapp_unofficial/login/${sessionId}`,
      { method: "DELETE" }
    ).then((res) => res.data)
  }

  async toggleWhatsappUnofficialSessionGuard(
    wsId: string,
    data: WhatsappUnofficialSessionGuardInput
  ): Promise<WhatsappUnofficialSessionGuardResponse> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/whatsapp_unofficial/session-guard`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async startWeixinQrTransportSession(
    wsId: string,
    data: WeixinQrSessionCreateInput
  ): Promise<WeixinQrSessionResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/im/accounts/weixin/qr`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async getWeixinQrTransportSession(
    wsId: string,
    sessionId: string
  ): Promise<WeixinQrSessionResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/weixin/qr/${sessionId}`
    )
    return res.data
  }

  async submitWeixinQrTransportVerifyCode(
    wsId: string,
    sessionId: string,
    code: string
  ): Promise<WeixinQrSessionResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/weixin/qr/${sessionId}/verify-code`,
      { method: "POST", body: JSON.stringify({ code }) }
    )
    return res.data
  }

  async startDingtalkDeviceFlow(
    wsId: string,
    data: DingtalkDeviceFlowStartInput
  ): Promise<DingtalkDeviceFlowStartResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/dingtalk/device-registration/start`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async pollDingtalkDeviceFlow(
    wsId: string,
    sessionId: string
  ): Promise<DingtalkDeviceFlowPollResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/dingtalk/device-registration/${sessionId}`
    )
    return res.data
  }

  cancelDingtalkDeviceFlow(wsId: string, sessionId: string): Promise<void> {
    return this.fetch(
      `/workspaces/${wsId}/im/accounts/dingtalk/device-registration/${sessionId}`,
      { method: "DELETE" }
    )
  }

  async createDingtalkAccountManual(
    wsId: string,
    data: DingtalkManualAccountCreateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/dingtalk/manual`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async getCurrentUserWeixinBinding(
    wsId: string
  ): Promise<WeixinBindingResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/im/me/weixin-binding`)
    return res.data
  }

  async getCurrentUserWeixinBindingCandidates(
    wsId: string
  ): Promise<WeixinBindingCandidatesResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/me/weixin-binding/candidates`
    )
    return res.data
  }

  async startCurrentUserWeixinBindingQr(
    wsId: string
  ): Promise<WeixinQrSessionResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/me/weixin-binding/qr`,
      {
        method: "POST",
        body: "{}",
      }
    )
    return res.data
  }

  async getCurrentUserWeixinBindingQr(
    wsId: string,
    sessionId: string
  ): Promise<WeixinQrSessionResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/me/weixin-binding/qr/${sessionId}`
    )
    return res.data
  }

  async submitCurrentUserWeixinBindingVerifyCode(
    wsId: string,
    sessionId: string,
    code: string
  ): Promise<WeixinQrSessionResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/me/weixin-binding/qr/${sessionId}/verify-code`,
      { method: "POST", body: JSON.stringify({ code }) }
    )
    return res.data
  }

  async linkCurrentUserWeixinBinding(
    wsId: string
  ): Promise<WeixinBindingResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/me/weixin-binding/link`,
      {
        method: "POST",
        body: "{}",
      }
    )
    return res.data
  }

  async setCurrentUserWeixinBindingAutoLink(
    wsId: string,
    workspaceMemberId: WeixinBindingAutoLinkInput["workspaceMemberId"]
  ): Promise<WeixinBindingResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/me/weixin-binding/auto-link`,
      {
        method: "PUT",
        body: JSON.stringify({ workspaceMemberId }),
      }
    )
    return res.data
  }

  async createTransportAccount(
    wsId: string,
    data: TransportAccountCreateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(`/workspaces/${wsId}/im/accounts`, {
      method: "POST",
      body: JSON.stringify(data),
    })
    return res.data
  }

  async updateTransportAccount(
    wsId: string,
    accountId: string,
    data: TransportAccountUpdateInput
  ): Promise<TransportAccountResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/accounts/${accountId}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async updateTransportSessionSettings(
    wsId: string,
    sessionId: string,
    data: TransportSessionSettingsInput
  ): Promise<TransportSessionResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/sessions/${sessionId}/settings`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      }
    )
    return res.data
  }

  async setTransportExternalUserWorkspaceMember(
    wsId: string,
    addressId: string,
    workspaceMemberId: TransportExternalUserLinkedMemberInput["workspaceMemberId"]
  ): Promise<TransportExternalUserResponseSchemaType> {
    const res = await this.fetch(
      `/workspaces/${wsId}/im/external-users/${addressId}/workspace-member`,
      {
        method: "PUT",
        body: JSON.stringify({ workspaceMemberId }),
      }
    )
    return res.data
  }
}
