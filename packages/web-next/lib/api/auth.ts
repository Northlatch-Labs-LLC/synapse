import type { AuthResponse, UpdateMeInput } from "@synapse/shared"
import { ApiClientBase, ApiError, type AuthMutationOptions } from "./shared"

export class AuthApiMethods extends ApiClientBase {
  // Auth — Better Auth native endpoints (mounted under /api/v1/auth).
  // On the web the session is delivered as an httpOnly cookie; the response
  // body carries the user. We normalize to { user } so the auth store keeps a
  // stable shape.
  async register(
    email: string,
    password: string,
    name: string,
    _options: AuthMutationOptions = {}
  ): Promise<AuthResponse> {
    const res = await this.fetch("/auth/sign-up/email", {
      method: "POST",
      body: JSON.stringify({ email, password, name }),
    })
    return { user: res.user, session: res.session ?? { id: "" } }
  }

  async login(
    email: string,
    password: string,
    options: AuthMutationOptions = {}
  ): Promise<AuthResponse> {
    const res = await this.fetch("/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify({
        email,
        password,
        rememberMe: options.temporary ? false : true,
      }),
    })
    return { user: res.user, session: res.session ?? { id: "" } }
  }

  logout() {
    return this.fetch("/auth/sign-out", { method: "POST" })
  }

  // Password reset (Better Auth emailAndPassword). requestPasswordReset makes
  // the API send the reset email (the address is echoed in a neutral success
  // response either way, so this cannot be used to enumerate accounts);
  // resetPassword consumes the token the email links to (/auth/reset-password).
  // NOTE: better-auth 1.7.6's endpoint is /request-password-reset (the older
  // /forget-password name does not exist in this version).
  requestPasswordReset(email: string) {
    return this.fetch("/auth/request-password-reset", {
      method: "POST",
      body: JSON.stringify({ email }),
    })
  }

  resetPassword(token: string, newPassword: string) {
    return this.fetch("/auth/reset-password", {
      method: "POST",
      body: JSON.stringify({ token, newPassword }),
    })
  }

  logoutAll() {
    return this.fetch("/auth/revoke-sessions", { method: "POST" })
  }

  listSessions() {
    return this.fetch("/auth/list-sessions")
  }

  revokeSession(token: string) {
    return this.fetch("/auth/revoke-session", {
      method: "POST",
      body: JSON.stringify({ token }),
    })
  }

  // Cross-device QR login (Better Auth deviceAuthorization plugin). The desktop
  // requests a device code, renders verification_uri_complete as a QR, polls
  // for the token, then exchanges it for the session cookie via the bridge.
  requestDeviceCode(): Promise<{
    device_code: string
    user_code: string
    verification_uri: string
    verification_uri_complete: string
    expires_in: number
    interval: number
  }> {
    return this.fetch("/auth/device/code", {
      method: "POST",
      body: JSON.stringify({ client_id: "synapse-web" }),
    })
  }

  async pollDeviceToken(
    deviceCode: string
  ): Promise<{ access_token?: string; error?: string }> {
    // RFC 8628: the device token endpoint returns HTTP 400 with an OAuth error
    // body for the normal-flow states (authorization_pending / slow_down) as
    // well as terminal ones (access_denied / expired_token / invalid_grant).
    // Our fetch wrapper throws on any non-2xx, so unwrap ONLY those known
    // 400-status device errors and surface them as a value. Anything else
    // (500/502, proxy failure, a non-device error) re-throws so the poller
    // shows a real failure instead of masking it as "expired".
    try {
      return await this.fetch("/auth/device/token", {
        method: "POST",
        body: JSON.stringify({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: deviceCode,
          client_id: "synapse-web",
        }),
      })
    } catch (err) {
      if (err instanceof ApiError && err.status === 400) {
        const details = err.details as { error?: string } | undefined
        const oauthError = details?.error
        const KNOWN_DEVICE_ERRORS = new Set([
          "authorization_pending",
          "slow_down",
          "expired_token",
          "access_denied",
          "invalid_grant",
        ])
        if (oauthError && KNOWN_DEVICE_ERRORS.has(oauthError)) {
          return { error: oauthError }
        }
      }
      throw err
    }
  }

  exchangeDeviceSession(accessToken: string) {
    return this.fetch("/auth/device/session-cookie", {
      method: "POST",
      body: JSON.stringify({ access_token: accessToken }),
    })
  }

  // Start a generic-OAuth (e.g. Feishu) sign-in. Better Auth returns a
  // redirect URL the browser should navigate to (disableRedirect lets us drive
  // the navigation ourselves rather than relying on the client redirect plugin).
  // errorCallbackURL is where Better Auth redirects on failure (?error=...);
  // pass it so popup/redirect flows land on a page we control instead of
  // Better Auth's default ${baseURL}/error (which 404s here).
  async startOAuth(
    providerId: string,
    callbackURL: string,
    opts: { errorCallbackURL?: string } = {}
  ): Promise<{ url: string }> {
    const res = await this.fetch("/auth/sign-in/oauth2", {
      method: "POST",
      body: JSON.stringify({
        providerId,
        callbackURL,
        ...(opts.errorCallbackURL
          ? { errorCallbackURL: opts.errorCallbackURL }
          : {}),
        disableRedirect: true,
      }),
    })
    return { url: res.url }
  }

  async getMe() {
    const res = await this.fetch("/auth/me")
    return res.data
  }

  async updateMe(data: UpdateMeInput) {
    const res = await this.fetch("/auth/me", {
      method: "PUT",
      body: JSON.stringify(data),
    })
    return res.data
  }
}
