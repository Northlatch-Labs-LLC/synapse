import { registerAutomationToolPlugins } from "./session-tools/automation.js"
import { registerCommunicationToolPlugins } from "./session-tools/communication.js"
import { registerPlanModeToolPlugins } from "./session-tools/plan-mode.js"
import { registerTaskToolPlugins } from "./session-tools/tasks.js"
import { registerUserInputToolPlugins } from "./session-tools/user-input.js"
import { registerUtilityToolPlugins } from "./session-tools/utility.js"

export { parseSelfEventSubscriptionMatcherInput } from "./session-tools-input-codec.js"
export {
  getToolExecutionContext,
  runWithToolContext,
} from "./session-tools/context.js"

/**
 * Register callable tool plugins.
 * Callable tools return results to the model for further reasoning.
 * Their `resolve(ctx)` determines availability per-session.
 */
export function registerCallableToolPlugins(): void {
  registerUtilityToolPlugins()
  registerCommunicationToolPlugins()
  registerUserInputToolPlugins()
  registerPlanModeToolPlugins()
  registerTaskToolPlugins()
  registerAutomationToolPlugins()
}
