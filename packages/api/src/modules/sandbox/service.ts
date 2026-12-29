// Barrel re-export for the sandbox manager service.
// Sub-modules live under ./service/ while preserving every public export here.

export {
  isSidecarPathUnroutable,
  mergePendingConflicts,
  mergePendingRefreshConflicts,
  decodePendingConflicts,
  decodePendingRefresh,
  parseSidecarRoute,
  SIDECAR_ROUTE_RE,
  toConflictSidecarRef,
} from "./pending-conflicts.js"
export type {
  ConflictSidecarRef,
  PendingCommitConflict,
  PendingRefreshConflicts,
} from "./pending-conflicts.js"

export {
  SandboxServiceError,
  sandboxLocalServerOrigin,
  sandboxSpecVolumeSubpath,
  isSandboxRuntimeAlive,
  isSandboxRuntime,
  sandboxUnauthorizedDeny,
  toSandboxVolumeSubpath,
} from "./service/shared.js"
export type {
  SandboxRuntimeLookupDeps,
  SandboxUnauthorizedDeny,
} from "./service/shared.js"

export {
  reconcileSandboxes,
  reapStuckProvisioningSandboxes,
  retryStuckClosingSandboxes,
  reapOffBoxSandboxOrphans,
  keepAliveOffBoxSandboxes,
} from "./service/reconcile.js"
export type {
  ReconcileSandboxesDeps,
  ReapStuckProvisioningResult,
  OffBoxOrphanSweepResult,
  OffBoxKeepAliveResult,
} from "./service/reconcile.js"

export {
  provisionSandbox,
  waitForTunnelEndpoint,
  fastPathEndpointReady,
} from "./service/provision.js"
export type {
  ProvisionSandboxOptions,
  FastPathEndpointDeps,
} from "./service/provision.js"

export { refreshSpaces } from "./service/refresh.js"
export type { RefreshDeps } from "./service/refresh.js"

export {
  commitSpaces,
  peekPendingCommitConflicts,
  clearPendingCommitConflicts,
  peekPendingRefreshConflicts,
  clearPendingRefreshConflicts,
  restorePendingSidecarsImpl,
} from "./service/commit.js"
export type { CommitResult, CommitDeps } from "./service/commit.js"

export { markSandboxResourceGone, teardownSandbox } from "./service/teardown.js"
export type { TeardownSandboxOptions } from "./service/teardown.js"

export {
  recoverFailedSandboxMounts,
  teardownBlockedSessionOffBoxSandboxes,
} from "./service/recovery.js"
export type { RecoverFailedMountsResult } from "./service/recovery.js"
