// Barrel re-export for the automation service.
// Sub-modules live under ./service/ while preserving every public export here.

export type {
  AutomationDeliveryRow,
  AutomationEventSourceRow,
  AutomationExecutionRow,
  AutomationOccurrenceRow,
  AutomationPolicyRow,
  AutomationRuleRow,
  AutomationTriggerRow,
  AutomationWebhookEndpointRow,
} from "./repo.types.js"

export {
  AutomationDomainError,
  ensureEventSourceIsSubscribable,
  getAutomationEventSource,
  getAutomationSchedulerIntervalMs,
} from "./service/shared.js"
export type {
  AutomationCreatorInput,
  AutomationDeliveryInput,
  AutomationEventEnvelope,
  AutomationEventSourceAccessContext,
  AutomationEventSourceAccessRow,
  AutomationEventSourceIntegrationInput,
  AutomationPolicyInput,
  AutomationTriggerInput,
  CreateAutomationEventSourceInput,
  CreateAutomationRuleInput,
  ProcessAutomationExecutionResult,
  ScheduleDueRulesResult,
  UpdateAutomationEventSourceInput,
  UpdateAutomationRuleInput,
} from "./service/shared.js"

export {
  automationEventSourceGrantApplies,
  listAutomationEventSourceAccessState,
  revokeAutomationEventSourceAccess,
} from "./service/event-source-access.js"

export {
  archiveAutomationEventSource,
  createAutomationEventSource,
  createAutomationWebhookEndpoint,
  listAutomationEventSources,
  listAutomationWebhookEndpoints,
  updateAutomationEventSource,
} from "./service/event-sources.js"

export {
  createAutomationRule,
  deleteAutomationRule,
  getAutomationRule,
  listAutomationRules,
  updateAutomationRule,
} from "./service/rules.js"

export {
  ingestAutomationEvent,
  ingestAutomationProviderEvent,
  ingestAutomationWebhookEvent,
  ingestIntegrationAutomationWebhookEvent,
  listAutomationOccurrences,
} from "./service/ingestion.js"

export {
  listAutomationExecutions,
  processAutomationExecution,
  scheduleDueAutomationExecutions,
} from "./service/execution.js"
