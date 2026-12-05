export {
  ResendClientError,
  resendSendEmail,
  type ResendEmailPayload,
} from "./resend-client.js"
export {
  DEFAULT_FROM_ADDRESS,
  emailEnvFrom,
  isEmailConfigured,
  sendPlatformEmail,
  type EmailEnv,
  type PlatformEmailInput,
  type SendEmailResult,
} from "./service.js"
export {
  buildPasswordResetEmail,
  buildPasswordResetUrl,
  buildVerificationEmail,
  buildWelcomeEmail,
  EMAIL_VERIFICATION_TOKEN_TTL_MINUTES,
  PASSWORD_RESET_PATH,
  PASSWORD_RESET_TOKEN_TTL_MINUTES,
  type PasswordResetEmailInput,
  type VerificationEmailInput,
  type WelcomeEmailInput,
} from "./content.js"
