import { betterAuth } from "better-auth"
import { APIError } from "better-call"
import { bearer, genericOAuth, phoneNumber } from "better-auth/plugins"
import { deviceAuthorization } from "better-auth/plugins"
import { randomBytes } from "node:crypto"
import { getOAuth2Tokens } from "better-auth/oauth2"
import { expo } from "@better-auth/expo"
import { config } from "../../config/index.js"
import { createBetterAuthDialect } from "../../infrastructure/database/kysely.js"
import { safeOutboundFetch } from "../../infrastructure/http/safe-outbound-fetch.js"
import { createLogger } from "../../infrastructure/logger/index.js"
import {
  backfillGeneratedUserAvatar,
  selectUserSessionGuardState,
} from "./repo.js"
import {
  buildPasswordResetEmail,
  buildPasswordResetUrl,
  buildVerificationEmail,
  buildWelcomeEmail,
  emailEnvFrom,
  EMAIL_VERIFICATION_TOKEN_TTL_MINUTES,
  PASSWORD_RESET_TOKEN_TTL_MINUTES,
  sendPlatformEmail,
} from "../email/index.js"
import { AUTH_SESSION_MAX_AGE_SECONDS } from "@synapse/shared"
import { disconnectSocketsForSession } from "../../infrastructure/websocket/auth-session-registry.js"
import { deviceSessionCookie } from "./device-session-cookie.js"
import { buildSsoOidcProviders } from "./sso-providers.js"

const log = createLogger("auth.better-auth")

/**
 * Feishu / Lark OAuth endpoints. Feishu is NOT standard OIDC (no
 * .well-known/openid-configuration, token endpoint wants a JSON body, user_info
 * is wrapped in `{ code, data }`), so the provider is wired with explicit URLs
 * and a custom getToken/getUserInfo rather than discovery.
 */
const FEISHU_HOST = config.feishu.intl
  ? "https://open.larksuite.com"
  : "https://open.feishu.cn"
const FEISHU_ACCOUNTS = config.feishu.intl
  ? "https://accounts.larksuite.com"
  : "https://accounts.feishu.cn"

const FEISHU_AUTHORIZE_URL = `${FEISHU_ACCOUNTS}/open-apis/authen/v1/authorize`
const FEISHU_TOKEN_URL = `${FEISHU_HOST}/open-apis/authen/v2/oauth/token`
const FEISHU_USER_INFO_URL = `${FEISHU_HOST}/open-apis/authen/v1/user_info`

type FeishuUserInfo = {
  open_id?: string
  union_id?: string
  name?: string
  en_name?: string
  avatar_url?: string
  email?: string
  enterprise_email?: string
  tenant_key?: string
}

type FeishuProviderJsonObjectParseResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; message: "malformed_response" }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function optionalString(
  record: Record<string, unknown>,
  key: keyof FeishuUserInfo
): string | undefined {
  const value = record[key]
  return typeof value === "string" ? value : undefined
}

function parseFeishuUserInfo(value: unknown): FeishuUserInfo | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  return {
    open_id: optionalString(value, "open_id"),
    union_id: optionalString(value, "union_id"),
    name: optionalString(value, "name"),
    en_name: optionalString(value, "en_name"),
    avatar_url: optionalString(value, "avatar_url"),
    email: optionalString(value, "email"),
    enterprise_email: optionalString(value, "enterprise_email"),
    tenant_key: optionalString(value, "tenant_key"),
  }
}

export function parseFeishuProviderJsonObjectText(
  text: string
): FeishuProviderJsonObjectParseResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, message: "malformed_response" }
  }
  if (!isRecord(parsed)) {
    return { ok: false, message: "malformed_response" }
  }
  return { ok: true, body: parsed }
}

async function readFeishuProviderJsonObjectResponse(
  response: Response
): Promise<FeishuProviderJsonObjectParseResult> {
  return parseFeishuProviderJsonObjectText(await response.text())
}

/**
 * Mask a phone number for logs: fixed bullet run + last two digits only.
 * The fixed width keeps the number's length out of the log stream.
 */
function maskPhoneForLog(dest: string): string {
  return `+•••••••${dest.slice(-2)}`
}

/**
 * Resolve the email to hand Better Auth for a Feishu profile.
 *
 * Feishu commonly returns email as an EMPTY STRING (not null/absent) when the
 * user has no email or the `contact:user.email:readonly` scope wasn't granted.
 * `??` only falls through on null/undefined, so a naive `profile.email ??
 * synthetic` keeps the empty string — and BA's generic-oauth callback then sees
 * a falsy email and aborts the whole login with `email_is_missing`
 * (routes.mjs: `email = mapUser.email ? … : userInfo.email`).
 *
 * So treat empty/whitespace as absent and synthesize a stable, unverified
 * placeholder (`<open_id|union_id>@feishu.local`) as the last resort. The
 * synthetic address is marked emailVerified:false by the caller so it can never
 * auto-link to (or auto-grant admin via) a real account.
 */
export function resolveFeishuEmail(profile: {
  email?: string
  enterprise_email?: string
  open_id?: string
  union_id?: string
}): string {
  const firstNonBlank = (...values: Array<string | undefined>) =>
    values.find((v) => typeof v === "string" && v.trim() !== "")?.trim()
  return (
    firstNonBlank(profile.email, profile.enterprise_email) ??
    `${profile.open_id ?? profile.union_id}@feishu.local`
  )
}

/**
 * Build the genericOAuth Feishu provider. Returns `null` when Feishu is not
 * configured so we don't register a half-wired provider that 400s on use.
 */
function buildFeishuProvider() {
  if (!config.feishu.appId || !config.feishu.appSecret) {
    log.info(
      "Feishu OAuth disabled (FEISHU_APP_ID / FEISHU_APP_SECRET not set)"
    )
    return null
  }

  return {
    providerId: "feishu",
    clientId: config.feishu.appId,
    clientSecret: config.feishu.appSecret,
    authorizationUrl: FEISHU_AUTHORIZE_URL,
    // tokenUrl is still REQUIRED by genericOAuth even with a custom getToken
    // (the plugin reads it before deciding whether getToken overrides it).
    tokenUrl: FEISHU_TOKEN_URL,
    userInfoUrl: FEISHU_USER_INFO_URL,
    scopes: [
      "contact:user.base:readonly",
      "contact:user.email:readonly",
      "offline_access",
    ],
    // Feishu's v2 token endpoint wants a JSON body; Better Auth's built-in
    // exchange posts x-www-form-urlencoded, so we hand-roll the request and
    // normalize the response via getOAuth2Tokens.
    getToken: async (data: {
      code: string
      redirectURI: string
      codeVerifier?: string
    }) => {
      // Log the exact redirect_uri Better Auth emits so it can be registered
      // verbatim in the Feishu console (BA may strip the basePath).
      log.info(
        { redirectURI: data.redirectURI },
        "Feishu token exchange (register this exact redirect_uri in the Feishu console)"
      )
      const response = await safeOutboundFetch(FEISHU_TOKEN_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Accept: "application/json",
        },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: config.feishu.appId,
          client_secret: config.feishu.appSecret,
          code: data.code,
          redirect_uri: data.redirectURI,
          ...(data.codeVerifier ? { code_verifier: data.codeVerifier } : {}),
        }),
      })
      const parsed = await readFeishuProviderJsonObjectResponse(response)
      const json = parsed.ok
        ? (parsed.body as Record<string, unknown> & {
            code?: number
            msg?: string
          })
        : { code: undefined, msg: parsed.message }
      if (
        !parsed.ok ||
        !response.ok ||
        (typeof json.code === "number" && json.code !== 0)
      ) {
        log.error(
          { status: response.status, code: json.code, msg: json.msg },
          "Feishu token exchange failed"
        )
        throw new Error(
          `Feishu token exchange failed: ${json.msg ?? response.statusText}`
        )
      }
      // getOAuth2Tokens maps access_token/refresh_token/expires_in/scope/id_token
      // from the raw provider JSON into Better Auth's OAuth2Tokens shape.
      return getOAuth2Tokens(json)
    },
    // Feishu user_info wraps the profile in `{ code, msg, data }`; the account
    // row is keyed on the returned `id`, so we set id = union_id (stable across
    // apps). Email is frequently absent → synthesize one and mark it unverified
    // so it can never auto-link to (or auto-grant admin via) a real account.
    getUserInfo: async (tokens: { accessToken?: string }) => {
      const response = await safeOutboundFetch(FEISHU_USER_INFO_URL, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${tokens.accessToken ?? ""}`,
          Accept: "application/json",
        },
      })
      const parsed = await readFeishuProviderJsonObjectResponse(response)
      const body = parsed.ok
        ? (parsed.body as {
            code?: number
            msg?: string
            data?: unknown
          })
        : { code: undefined, msg: parsed.message, data: undefined }
      const profile = parseFeishuUserInfo(body.data)
      if (!response.ok || body.code !== 0 || !profile?.union_id) {
        log.error(
          { status: response.status, code: body.code, msg: body.msg },
          "Feishu user_info failed"
        )
        return null
      }
      // Feishu often returns an EMPTY-STRING email; resolveFeishuEmail treats
      // blank as absent and synthesizes a stable unverified placeholder so BA
      // never aborts the callback with `email_is_missing`.
      const email = resolveFeishuEmail(profile)
      return {
        id: profile.union_id,
        name: profile.name ?? profile.en_name ?? "Feishu user",
        email,
        // Never trust the (possibly synthetic) email as verified.
        emailVerified: false,
        image: profile.avatar_url,
        // Carried through to mapProfileToUser via the merged userInfo object.
        feishuOpenId: profile.open_id,
        feishuUnionId: profile.union_id,
        feishuTenantKey: profile.tenant_key,
      }
    },
    // Persist the Feishu ids onto the user row. account.accountId always comes
    // from getUserInfo's `id` (= union_id), so we deliberately do NOT return an
    // `id`/`email` here (only the extra user columns). Cast: these are
    // additionalFields, not part of Better Auth's base User type.
    mapProfileToUser: (profile: Record<string, unknown>) =>
      ({
        feishuOpenId: profile.feishuOpenId as string | undefined,
        feishuUnionId: profile.feishuUnionId as string | undefined,
        feishuTenantKey: profile.feishuTenantKey as string | undefined,
      }) as Record<string, unknown>,
  }
}

const feishuProvider = buildFeishuProvider()
// G-S1: enterprise OIDC providers from SSO_OIDC_PROVIDERS (empty by default).
const ssoOidcProviders = buildSsoOidcProviders()

/**
 * The single Better Auth instance. Owns the user/account/session/verification +
 * device_code tables (hand-written in schema.sql, snake_case, mapped here via
 * modelName + per-field `fields`). Mounted under /api/v1/auth (see auth module).
 */
export const auth = betterAuth({
  appName: "Synapse",
  // baseURL MUST be the public browser origin (drives OAuth redirect_uri + the
  // origin where session/state cookies land), NOT the internal API origin.
  baseURL: config.auth.baseUrl,
  basePath: "/api/v1/auth",
  secret: config.auth.secret,
  trustedOrigins: [config.auth.baseUrl, ...config.auth.trustedOrigins].filter(
    Boolean
  ),

  // OAuth-error fallback (WEB), and the residual safety net. Most OAuth early
  // errors (user cancelled / missing code / state-parse failure) are intercepted
  // BEFORE this handler by the callback interceptor in ./index.ts
  // (tryHandleOAuthCallbackError), which reads the stored state and routes the
  // error to the right platform — a native deep link (synapse://) for an Expo
  // sign-in, or this web page for a browser one. This errorURL still backs the
  // cases the interceptor deliberately doesn't claim (no/forged/expired state):
  // a web page is the safe default. Without it those would hit Better Auth's
  // default `${baseURL}/error` (404 here). Relative to baseURL (the public web
  // origin) → <web-origin>/auth/callback, which the web client reads (`?error=`).
  onAPIError: {
    errorURL: "/auth/callback",
  },

  database: {
    // Reuse the app's existing pg pool via a Kysely PostgresDialect (exposed by
    // the database layer so the bare pool stays sealed there). type:"postgres"
    // is required for the adapter to enable UUID/JSON support and let the DB
    // generate ids; transaction:true makes the credential/OAuth multi-write atomic.
    dialect: createBetterAuthDialect(),
    type: "postgres",
    transaction: true,
  },

  advanced: {
    database: {
      // The DB generates every id (DEFAULT uuid_generate_v4()); BA must not.
      generateId: false,
    },
    // Behind nginx the socket peer is the proxy, not the user. Trust the
    // X-Forwarded-For nginx already sets (infrastructure/nginx/*.conf.template)
    // so rate-limit buckets key off the real client IP — otherwise every user
    // shares one bucket and the sign-in limiter becomes a global fuse.
    ipAddress: {
      ipAddressHeaders: ["x-forwarded-for"],
    },
    // Keep Better Auth's DEFAULT cookie name (better-auth.session_token, with an
    // automatic __Secure- prefix in production). We do NOT rename it: business
    // code never reads the cookie by name (it calls auth.api.getSession /
    // forwards headers), and @better-auth/expo's cookie-jar only persists
    // cookies whose name matches its prefix or ends in `session_token` — a
    // custom name would silently break native session capture.
  },

  // Throttle credential endpoints. Better Auth's built-in limiter only
  // auto-enables in production; turn it on explicitly so dev/staging behave the
  // same and the 429 path is testable. The default per-path rules already cap
  // /sign-in & /sign-up at 3 requests / 10s. Storage defaults to in-memory,
  // which is correct for the single api container; a multi-replica deploy would
  // point this at Redis (infrastructure/redis) via secondaryStorage.
  rateLimit: {
    enabled: true,
  },

  session: {
    modelName: "session",
    expiresIn: AUTH_SESSION_MAX_AGE_SECONDS,
    updateAge: 60 * 60 * 24, // slide expiry at most once per day
    fields: {
      userId: "user_id",
      expiresAt: "expires_at",
      ipAddress: "ip_address",
      userAgent: "user_agent",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
  },

  emailAndPassword: {
    enabled: true,
    autoSignIn: true,
    // Email verification is REQUIRED before a credential sign-in mints a
    // session (Finding #46: previously every fresh sign-up got a live session
    // and duplicate-email sign-up answered with the USER_ALREADY_EXISTS
    // enumeration oracle). Effects:
    //   - sign-up NEVER mints a session — BA answers { token: null, user } and
    //     sends the verification email (see emailVerification below); the user
    //     signs in after clicking through.
    //   - unverified credential sign-in gets BA's 403 EMAIL_NOT_VERIFIED.
    //   - duplicate-email sign-up returns the SAME generic 200 { token: null,
    //     user:<synthetic> } shape as a fresh sign-up (BA hashes the submitted
    //     password for timing parity), removing the enumeration oracle.
    // Only the credential path is gated — WhatsApp-OTP and Feishu OAuth
    // sessions don't run through sign-in/email and are unaffected.
    // ROLLOUT NOTE: credential users who signed up before this change with an
    // unverified email must re-verify (the send-verification-email endpoint
    // below covers that) — they cannot sign in until they do.
    requireEmailVerification: true,
    // Keep the token TTL in sync with the expiry copy in the reset email
    // (PASSWORD_RESET_TOKEN_TTL_MINUTES is Better Auth's 3600s default).
    resetPasswordTokenExpiresIn: PASSWORD_RESET_TOKEN_TTL_MINUTES * 60,
    // Delivers the reset email through the platform email module (Resend).
    // The contract hands us a ready-made `url` (destructured out on purpose:
    // it points at ${baseURL}/reset-password/<token>, an API route no web page
    // serves) plus the raw token, which explicitly exists so the sender can
    // build a URL for a custom route — here the web reset-password page.
    // Email must NEVER break the auth flow: sendPlatformEmail already maps
    // provider failures to results, and anything else is caught and logged.
    sendResetPassword: async ({ user, token }) => {
      try {
        const url = buildPasswordResetUrl(config.auth.baseUrl, token)
        const result = await sendPlatformEmail(emailEnvFrom(process.env), {
          to: user.email,
          ...buildPasswordResetEmail({
            url,
            name: user.name,
            expiresInMinutes: PASSWORD_RESET_TOKEN_TTL_MINUTES,
          }),
        })
        if (result.sent) {
          log.info({ userId: user.id }, "Password reset email sent")
        } else {
          log.warn(
            { userId: user.id, reason: result.reason },
            "Password reset email not sent (non-fatal)"
          )
        }
      } catch (error) {
        log.error(
          { err: error, userId: user.id },
          "Failed to send password reset email (non-fatal)"
        )
      }
    },
  },

  // Email verification delivery (requireEmailVerification above). Same
  // non-fatal send contract as sendResetPassword: sendPlatformEmail maps
  // provider failures to results and anything else is caught and logged — a
  // broken mailer must never turn a sign-up into a 500. The `url` BA hands us
  // is its OWN served route (${baseURL}/verify-email?token=...), so unlike the
  // reset link it is sent as-is; it lands on /api/v1/auth/verify-email, which
  // consumes the token and redirects to callbackURL. Origin comes from
  // config.auth.baseUrl (APP_BASE_URL) via BA's baseURL. No synthetic-address
  // guard needed here: phone/Feishu users never run the credential sign-up
  // path, so this hook only ever sees real inboxes.
  emailVerification: {
    expiresIn: EMAIL_VERIFICATION_TOKEN_TTL_MINUTES * 60,
    sendVerificationEmail: async ({ user, url }) => {
      try {
        const result = await sendPlatformEmail(emailEnvFrom(process.env), {
          to: user.email,
          ...buildVerificationEmail({
            url,
            name: user.name,
            expiresInMinutes: EMAIL_VERIFICATION_TOKEN_TTL_MINUTES,
          }),
        })
        if (result.sent) {
          log.info({ userId: user.id }, "Verification email sent")
        } else {
          log.warn(
            { userId: user.id, reason: result.reason },
            "Verification email not sent (non-fatal)"
          )
        }
      } catch (error) {
        log.error(
          { err: error, userId: user.id },
          "Failed to send verification email (non-fatal)"
        )
      }
    },
  },

  account: {
    modelName: "account",
    // Encrypt provider access/refresh tokens at rest with the BA secret.
    encryptOAuthTokens: true,
    accountLinking: {
      enabled: true,
      // No trusted providers and implicit linking OFF (kept even now that email
      // verification exists): email verification proves inbox ownership, not
      // that an OAuth identity with the same address IS the existing (possibly
      // admin) account. Auto-linking by email match stays off; linking happens
      // only through explicit user action.
      trustedProviders: [],
      disableImplicitLinking: true,
    },
    fields: {
      accountId: "account_id",
      providerId: "provider_id",
      userId: "user_id",
      accessToken: "access_token",
      refreshToken: "refresh_token",
      idToken: "id_token",
      accessTokenExpiresAt: "access_token_expires_at",
      refreshTokenExpiresAt: "refresh_token_expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
  },

  user: {
    modelName: "users",
    fields: {
      emailVerified: "email_verified",
      // phoneNumber plugin fields (west-first WhatsApp OTP sign-in)
      phoneNumber: "phone_number",
      phoneNumberVerified: "phone_number_verified",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
    additionalFields: {
      avatarFileId: {
        type: "string",
        required: false,
        input: false,
        fieldName: "avatar_file_id",
      },
      feishuOpenId: {
        type: "string",
        required: false,
        input: false,
        fieldName: "feishu_open_id",
      },
      feishuUnionId: {
        type: "string",
        required: false,
        input: false,
        fieldName: "feishu_union_id",
      },
      feishuTenantKey: {
        type: "string",
        required: false,
        input: false,
        fieldName: "feishu_tenant_key",
      },
    },
  },

  verification: {
    modelName: "verification",
    fields: {
      expiresAt: "expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
  },

  databaseHooks: {
    user: {
      create: {
        before: async (user: Record<string, unknown>) => {
          // Defensive: never let any creation path mark a Feishu-synthetic
          // email as verified.
          const email = String(user.email ?? "").toLowerCase()
          if (email.endsWith("@feishu.local")) {
            return { data: { ...user, emailVerified: false } }
          }
          return undefined
        },
        after: async (user: { id: string; email: string; name: string }) => {
          // Generate a pixel-art avatar and backfill avatar_file_id. Best-effort:
          // this hook is awaited, so a throw would fail the (already-committed)
          // sign-up/OAuth — log and move on instead.
          try {
            await backfillGeneratedUserAvatar(user)
          } catch (error) {
            log.error(
              { err: error, userId: user.id },
              "Failed to generate user avatar on create (non-fatal)"
            )
          }
          // Welcome email. Same best-effort contract, and strictly weaker:
          // signup must NEVER fail because of email. Skipped for the synthetic
          // addresses some creation paths mint (@whatsapp.local from phone-OTP
          // sign-up, @feishu.local from the Feishu email fallback) — those have
          // no inbox and would only bounce.
          //
          // Deliberately NOT awaited: Better Auth 1.7.6 awaits after-commit
          // hooks before responding, so an inline send would put Resend's
          // latency (capped at RESEND_SEND_TIMEOUT_MS by the client, but still
          // up to that) directly on every new sign-up. Detached fire-and-forget
          // with the same internal catch keeps the non-fatal contract while the
          // request returns immediately; the process is a long-running
          // container, so a detached send still completes.
          const welcomeEmail = String(user.email ?? "")
          if (
            !welcomeEmail.endsWith("@whatsapp.local") &&
            !welcomeEmail.endsWith("@feishu.local")
          ) {
            void (async () => {
              try {
                const result = await sendPlatformEmail(
                  emailEnvFrom(process.env),
                  {
                    to: welcomeEmail,
                    ...buildWelcomeEmail({
                      email: welcomeEmail,
                      name: user.name,
                    }),
                  }
                )
                if (!result.sent) {
                  log.warn(
                    { userId: user.id, reason: result.reason },
                    "Welcome email not sent (non-fatal)"
                  )
                }
              } catch (error) {
                log.error(
                  { err: error, userId: user.id },
                  "Failed to send welcome email (non-fatal)"
                )
              }
            })()
          }
        },
      },
    },
    session: {
      create: {
        before: async (session: Record<string, unknown>) => {
          // Soft delete (design §8.4): block minting a session for a soft-deleted
          // user. Covers ALL session-creation paths (sign-in, OAuth callback, and
          // crucially the device-authorization flow, which resolves the user via
          // findUserById — which does NOT filter deleted_at — then createSession).
          //
          // Important: Better Auth runs this hook inside its own transaction. On a
          // fresh sign-up, the just-inserted user row may not yet be visible on an
          // unrelated pool connection, so "row missing" must NOT be treated the
          // same as "row exists but is soft-deleted". If the user truly does not
          // exist, the downstream FK / adapter write will fail anyway.
          const userId = session.userId as string | undefined
          if (!userId) return undefined
          const userRow = await selectUserSessionGuardState(userId)
          if (userRow) {
            if (userRow.deletedAt !== null) {
              throw new Error("Cannot create a session for a deleted user")
            }
            // Platform-admin suspension (modules/platform-users): block minting
            // NEW sessions on any sign-in path, so a suspended account cannot
            // re-enter between the session revocation and the next request.
            // Thrown as a better-call APIError (the device-session-cookie hook
            // precedent) so the sign-in response is 403 with the SAME code the
            // session middleware uses for already-sessioned requests
            // (infrastructure/middleware/auth.ts) — a plain Error here maps to
            // a 500, which the login forms would show as a generic retry.
            if (userRow.suspendedAt !== null) {
              throw new APIError("FORBIDDEN", {
                message:
                  "This account has been suspended by a platform administrator. Contact support if you believe this is a mistake.",
                code: "account_suspended",
              })
            }
          }
          return undefined
        },
      },
      delete: {
        after: async (session: { id: string }) => {
          // Disconnect any live WebSockets bound to a revoked session. Fires for
          // sign-out / revoke-session / revoke-sessions / revoke-other-sessions
          // / password-reset (BA's bulk delete wrapper runs this per row).
          // Best-effort: a redis publish failure must not fail the revoke.
          try {
            await disconnectSocketsForSession(session.id, "Session revoked")
          } catch (error) {
            log.error(
              { err: error, sessionId: session.id },
              "Failed to disconnect sockets after session delete (non-fatal)"
            )
          }
        },
      },
    },
    // Soft delete (design §8.2): `account` is a soft-delete root, NOT a BA
    // direct-delete table. Better Auth's internal deleteAccount/deleteAccounts
    // (unlinkAccount, deleteUser) physically remove account rows. Block them at
    // the hook: account removal must go through the app's orchestration —
    // markUserDeleted (full closure) or markAccountUnlinked (single account, with
    // a last-login-method lockout guard), both anonymize + soft-delete in one
    // transaction. The functional unlink path is DELETE /api/v1/auth/me/accounts;
    // this hook is the fail-closed backstop for BA's own unlink-account/deleteUser
    // endpoints. The DB reject-delete trigger on `account` is the final backstop.
    account: {
      delete: {
        before: async () => {
          // Always refuse BA-driven account deletion. This is fail-closed only —
          // it does NOT perform the soft-delete (deleteManyWithHooks short-
          // circuits on the first false); markUserDeleted / markAccountUnlinked
          // handle the real soft-delete.
          return false
        },
      },
    },
  },

  plugins: [
    bearer(),
    expo(),
    deviceSessionCookie(),
    deviceAuthorization({
      expiresIn: "10m",
      interval: "5s",
      // First release: QR is scanned inside the app, which reads the user_code
      // directly; no standalone /device landing page is required yet.
      verificationUri: "/m/device",
      // Only our own first-party surfaces may drive the device flow.
      validateClient: async (clientId: string) =>
        clientId === "synapse-web" || clientId === "synapse-mobile",
      schema: {
        deviceCode: {
          modelName: "device_code",
          fields: {
            deviceCode: "device_code",
            userCode: "user_code",
            userId: "user_id",
            expiresAt: "expires_at",
            status: "status",
            lastPolledAt: "last_polled_at",
            pollingInterval: "polling_interval",
            clientId: "client_id",
            scope: "scope",
          },
        },
      },
    }),
    ...(feishuProvider || ssoOidcProviders.length > 0
      ? [
          genericOAuth({
            config: [
              ...(feishuProvider ? [feishuProvider] : []),
              // G-S1 enterprise SSO: env-driven OIDC providers (empty ⇒
              // login surface unchanged). See modules/auth/sso-providers.ts.
              ...ssoOidcProviders,
            ],
          }),
        ]
      : []),

    // West-first default sign-in (founder order 2026-09-29): WhatsApp OTP.
    // Delivery via the WhatsApp Cloud API; the Meta business token + phone
    // number id arrive as env. Fail loud when unconfigured — never fall back
    // to a silent channel.
    phoneNumber({
      otpLength: 6,
      sendOTP: async ({ phoneNumber: dest, code }) => {
        const token = config.whatsapp.cloudToken
        const phoneId = config.whatsapp.cloudPhoneNumberId
        if (!token || !phoneId) {
          throw new Error(
            "WhatsApp sign-in is not configured on this deployment (WHATSAPP_CLOUD_TOKEN / WHATSAPP_CLOUD_PHONE_NUMBER_ID missing)"
          )
        }
        const to = dest.replace(/[^0-9]/g, "")
        const template = config.whatsapp.otpTemplate
        const message = template
          ? {
              messaging_product: "whatsapp",
              to,
              type: "template",
              template: {
                name: template,
                language: { code: "en" },
                components: [
                  { type: "body", parameters: [{ type: "text", text: code }] },
                ],
              },
            }
          : {
              messaging_product: "whatsapp",
              to,
              type: "text",
              text: { body: `Your Synapse verification code is ${code}` },
            }
        const res = await safeOutboundFetch(
          `https://graph.facebook.com/v21.0/${phoneId}/messages`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(message),
          }
        )
        if (!res.ok) {
          log.error({ status: res.status }, "whatsapp otp delivery failed")
          throw new Error("WhatsApp OTP delivery failed")
        }
        log.info({ to: maskPhoneForLog(dest) }, "whatsapp otp sent")
      },
      signUpOnVerification: {
        getTempEmail: (dest: string) =>
          `${dest.replace(/[^0-9]/g, "")}@whatsapp.local`,
        getTempName: (dest: string) => `WhatsApp user ${dest.slice(-4)}`,
      },
    }),
  ],
})

export type Auth = typeof auth
