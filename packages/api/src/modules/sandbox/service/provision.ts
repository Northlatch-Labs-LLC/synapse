// Sandbox provisioning and readiness / fast-path endpoint probing.

import { mkdir, rm } from "node:fs/promises"
import * as repo from "../repo.js"
import { STORAGE_DIR } from "../../../infrastructure/storage/index.js"
import { config } from "../../../config/index.js"
import { deleteRuntime } from "../../devices/service.js"
import { getRuntimeEndpointRegistry } from "../../devices/tunnel-registry.js"
import {
  insertFileMount,
  updateFileMount,
  getActiveMountsForSession,
  type FileMountRow,
} from "../space.js"
import { materializeSnapshot, resolveFsHelperPath } from "../materialize.js"
import type { HostProvider } from "../host-provider.js"
import {
  readHostPidIdentity,
  type SandboxHandle,
  type SandboxLiveness,
  type SandboxSpec,
} from "../sandbox-lifecycle.js"
import {
  resolveSandboxAdapter,
  adapterForRow,
  isOffBoxAdapter,
  type SandboxAdapter,
} from "../adapter-registry.js"
import {
  resolveRuntimeBuiltinIds,
  createSandboxGrants,
  revokeSandboxGrants,
} from "../grants.js"
import {
  type SandboxProvisionResult,
  type SidecarRestoreFailure,
} from "../model.js"
import {
  PROVISION_DEADLINE_MS,
  log,
  SandboxServiceError,
  brokerDirFor,
  ensureSessionSpaces,
  isSandboxRuntimeAlive,
  liveSandboxHandles,
  loadSessionContext,
  mountDir,
  runtimeIdFromMounts,
  sandboxLocalServerOrigin,
  sandboxRootFor,
  sandboxSpecVolumeSubpath,
  storageVolumeMountPoint,
} from "./shared.js"
import {
  collectAllPendingSidecarPaths,
  restorePendingSidecars,
} from "./commit.js"
import { teardownSandbox } from "./teardown.js"

/**
 * Resolve the sandbox ADAPTER for the provision path (§4.1). Forks on BOTH
 * provider AND mode via the registry. The catalogSource on the returned adapter
 * is what the provision spine forks on (waitForCatalog/waitForTunnelEndpoint vs
 * the api-authored skip).
 */
function resolveAdapterForProvision(
  options: ProvisionSandboxOptions
): SandboxAdapter {
  const adapter = resolveSandboxAdapter(
    config.sandbox.provider,
    config.sandbox.mode,
    {
      hostProvider: options.hostProvider,
      // (§1.5) inject the spine's catalog + tunnel waiters so the RESIDENT
      // adapter's ready() can perform the Mode-A control-plane wait WITHOUT
      // adapter-registry importing this module (which would form a cycle).
      readiness: { waitForCatalog, waitForTunnelEndpoint },
    }
  )
  if (!adapter) {
    throw new SandboxServiceError(
      `no sandbox adapter registered for provider='${config.sandbox.provider}' mode='${config.sandbox.mode}'`,
      500
    )
  }
  return adapter
}

export interface ProvisionSandboxOptions {
  /** Inject a HostProvider (local adapter wraps it). Test seam. */
  hostProvider?: HostProvider
  /** Max ms to wait for the runtime catalog to sync. */
  catalogTimeoutMs?: number
  /**
   * Max ms to wait for the runtime's tunnel endpoint to register in the
   * RuntimeEndpointRegistry (after catalog). A sandbox whose endpoint never
   * registers can't dispatch ANY tool, so provision fails+cleans rather than
   * marking such mounts active. Default 30s; set 0 to skip the wait (only for
   * tests that don't dispatch).
   */
  tunnelTimeoutMs?: number
  createdByWorkspaceMemberId?: string | null
}

/**
 * Provision a sandbox for a session's first turn (idempotent: a no-op if the
 * session already has active mounts). Ordered to satisfy the two-layer auth
 * dependency: materialize → pair+run → wait for catalog → build both grant
 * layers → mark mounts active.
 */
export async function provisionSandbox(
  sessionId: string,
  options: ProvisionSandboxOptions = {}
): Promise<SandboxProvisionResult> {
  const existing = await getActiveMountsForSession(repo.defaultDbh(), sessionId)
  // Fast path only when ALL mounts are 'active' (not mid-provision/commit) AND
  // the runtime is actually alive. getActiveMountsForSession returns the LIVE
  // set (status NOT IN closed/failed/recovering) which also includes 'provisioning';
  // short-circuiting on a non-'active' mount would hand back a half-built or
  // tearing-down sandbox. A dead runtime behind active mounts means the daemon
  // crashed — we recover by tearing the stale device down and re-provisioning
  // (the materialized live dirs are preserved across teardown's commit path).
  const allActive =
    existing.length > 0 && existing.every((m) => m.status === "active")
  // Fast path also requires a DISPATCHABLE tunnel endpoint, not just a live
  // runtime. After an API restart the in-memory RuntimeEndpointRegistry is empty
  // even though the runtime/container is still alive and reconnecting over the
  // control-plane; returning here would hand back a sandbox whose every
  // dispatchSyncTool call fails with no_tunnel_endpoint. So when the runtime is
  // alive we additionally wait (briefly) for the device_runtime service to
  // re-register its endpoint. If it never does, we DON'T fast-path — we fall
  // through to the stale-mount teardown + re-provision below.
  let fastPathOk = false
  // R3.4: reuse on 'alive' OR 'unknown' (a transient probe error must NOT force a
  // destructive teardown + reprovision of a possibly-live sandbox — the endpoint
  // wait below is the real reuse gate). Only a confirmed 'dead' runtime declines.
  const liveness: SandboxLiveness =
    existing.length > 0 && allActive
      ? await isSandboxRuntimeAlive(existing)
      : "dead"
  if (existing.length > 0 && allActive && liveness !== "dead") {
    const runtimeIdForEndpoint = runtimeIdFromMounts(existing)
    // R3.5 reuse-gate (the load-bearing convergence fix): only fast-path a
    // genuinely 'active' sandbox. A row still 'provisioning' or already 'closing'/
    // 'failed' must NOT be reused — fall through to the stale-mount teardown +
    // re-provision below. A null row (shouldn't happen for a live all-active
    // sandbox) is fail-safe → declines the fast path.
    const sandboxRow = runtimeIdForEndpoint
      ? await repo.getSandboxById(runtimeIdForEndpoint)
      : null
    if (sandboxRow?.state === "active") {
      // (R5 #2 = Option B) OFF-BOX sandboxes are NOT reused across turns. A reused
      // cube VM diverges from the host mirror between turns (background writers +
      // no host-side conflict detection), and the per-turn refresh/commit only touch
      // the host mirror — so a naive per-turn PUSH/PULL would clobber uncommitted VM
      // work. Instead each off-box turn does a clean teardown (PULL VM→mirror +
      // commit) + cold reprovision (re-materialize head + replicate-only PUSH), which
      // round-trips through CAS with the existing primitives. So DECLINE the fast path
      // for off-box → fall through to the stale-mount teardown + cold provision below.
      // Host bare/resident keep VM/process reuse (their plane IS the host mirror).
      let offBox = false
      try {
        offBox = isOffBoxAdapter(
          adapterForRow(sandboxRow.adapter, sandboxRow.mode)
        )
      } catch {
        offBox = false
      }
      if (!offBox) {
        // Mode gates the endpoint probe: 'bare' has no device_runtime service to
        // resolve (P4), 'resident' must wait for its tunnel endpoint.
        fastPathOk = await fastPathEndpointReady({
          sessionId,
          runtimeId: runtimeIdForEndpoint,
          mode: sandboxRow.mode,
          tunnelTimeoutMs: options.tunnelTimeoutMs ?? 30_000,
        })
      }
    }
  }
  if (fastPathOk) {
    // Already provisioned this session — report the ACTUAL state, not a
    // hardcoded false. Use the SAME source of truth as the cold provision path
    // (resolveRuntimeBuiltinIds → commandlineCapabilityId != null): an ACTIVE
    // commandline capability joined to its exposure, not merely a row in
    // runtime_exposures. A bare exposure check is looser — it would report
    // commandline "enabled" for a device whose capability was revoked or whose
    // exposure never went healthy, misleading the UI/caller.
    const runtimeId = runtimeIdFromMounts(existing)
    let commandlineEnabled = false
    if (runtimeId) {
      try {
        const builtins = await resolveRuntimeBuiltinIds(runtimeId)
        commandlineEnabled = builtins.commandlineCapabilityId != null
      } catch {
        // resolveRuntimeBuiltinIds throws only when the filesystem capability is
        // absent (catalog not synced) — for a live, all-active sandbox that
        // shouldn't happen, but treat it as "no commandline" rather than fail
        // the fast path.
        commandlineEnabled = false
      }
    }
    // P1/P2: do NOT hardcode sidecarRestoreOk=true on the fast path. A prior
    // provision this session may have failed to restore some sidecars (e.g. the
    // mount for a sidecar's subpath wasn't active yet, or a transient fs error)
    // while still marking the OTHER mounts active — so this fast path would
    // otherwise report "all restored" and let the worker clear a pending notice
    // whose on-disk copy never came back. Re-attempt the restore every provision:
    // it's idempotent and a cheap no-op when the pending stores are empty (a
    // single peek of collaboration_state), and self-heals once the needed mount
    // is active. Surface the real ok + failed leaves.
    let sidecarRestoreOk = true
    let failedSidecars: SidecarRestoreFailure[] = []
    try {
      const restore = await restorePendingSidecars(sessionId, existing)
      sidecarRestoreOk = restore.ok
      failedSidecars = restore.failedSidecars
    } catch (err) {
      // P2: a WHOLE-restore exception (e.g. a DB read in the peek path threw)
      // never populated the per-sidecar list. If we returned an empty
      // failedSidecars with ok=false, the worker — which partitions purely by the
      // failed set — would treat every pending sidecar as restored and tell the
      // agent to "read it" against a path that may not exist. Pessimistically
      // mark ALL pending sidecars as (transiently) unrestored so none is
      // presented as readable. Best-effort: if even this collection throws, fall
      // back to an empty list but keep ok=false.
      sidecarRestoreOk = false
      log.error(
        { err },
        `[sandbox] failed to restore pending sidecars (fast path) for ${sessionId}`
      )
      failedSidecars = await collectAllPendingSidecarPaths(sessionId)
        .then((paths) =>
          paths.map((sidecar) => ({
            sidecar,
            reason: "transient" as const,
          }))
        )
        .catch(() => [])
    }
    return {
      sessionId,
      sandboxRoot: sandboxRootFor(sessionId),
      runtimeId: runtimeId,
      commandlineEnabled,
      mountIds: existing.map((m) => m.id),
      sidecarRestoreOk,
      failedSidecars,
    }
  }

  // There are live mounts but the fast path declined them: a prior provision
  // crashed mid-flight, the runtime died behind active mounts, OR the runtime is
  // alive but never re-registered a dispatchable tunnel endpoint (post-restart).
  // Recover by tearing the stale sandbox down first — teardown commits any dirty
  // state, kills the (possibly dead) runtime via the persisted adapter, and
  // closes the mounts — so the fresh provision below starts from a clean slate.
  // Live dirs are preserved by teardown's commit path; their content is
  // re-materialized from CAS on re-provision.
  if (existing.length > 0) {
    // (R5 #7) BACK-OFF guard against the double-create race. provisionSandbox is
    // called inside the Redis session lock; the only same-session overlap is a
    // lock-expiry window where a SECOND worker enters while the first's provision is
    // still in flight. The first leaves fresh 'provisioning' mounts + a young sandbox
    // row within its deadline. Tearing those down here would KILL the first's fresh
    // VM (orphan) and fail it. So when the existing mounts belong to a genuinely
    // in-flight provision (a 'provisioning' row still within its deadline), do NOT
    // tear it down — fail retryable and let it complete. A crashed/stale provision
    // (past deadline) or an 'active' prior turn falls through to the teardown below.
    if (existing.some((m) => m.status === "provisioning")) {
      // (R6 H-3) Resolve the in-flight row by SESSION_ID, NOT via runtimeIdFromMounts
      // (mount.sandbox_id). sandbox_id is back-filled onto the mount only AFTER the
      // sandboxes row is minted inside the adapter's create(); during that window
      // runtimeIdFromMounts(existing) is null, so the old guard saw no in-flight row and
      // fell through to teardownSandbox — killing the first worker's fresh VM (the
      // double-create → unsandboxed turn). A session-scoped lookup sees the
      // 'provisioning' row the instant it exists.
      const inflight = await repo.getSandboxBySessionForControl(sessionId)
      if (
        inflight?.state === "provisioning" &&
        inflight.deadlineAt &&
        inflight.deadlineAt.getTime() > Date.now()
      ) {
        throw new SandboxServiceError(
          `session ${sessionId}: a provision is already in progress (retry)`,
          409
        )
      }
    }
    log.warn(
      `[sandbox] session ${sessionId} has ${existing.length} stale/dead mount(s); tearing down before re-provision`
    )
    await teardownSandbox(sessionId).catch((err) =>
      log.error(
        { err },
        `[sandbox] stale-mount teardown failed for ${sessionId} (continuing to re-provision)`
      )
    )
  }

  const ctx = await loadSessionContext(sessionId)
  if (!ctx) throw new SandboxServiceError(`session ${sessionId} not found`, 404)

  const adapter = resolveAdapterForProvision(options)
  const fsHelperPath = resolveFsHelperPath()
  const sandboxRoot = sandboxRootFor(sessionId)

  // ② ensure spaces + ③ resolve base snapshots.
  const specs = await ensureSessionSpaces(ctx)

  // ④ insert mounts ('provisioning') + ⑤ materialize each base into a plain dir.
  await mkdir(brokerDirFor(sessionId), { recursive: true })
  const mounts: FileMountRow[] = []
  for (const spec of specs) {
    const dir = mountDir(sessionId, spec.subpath)
    await mkdir(dir, { recursive: true })
    const mount = await insertFileMount(repo.defaultDbh(), {
      workspaceId: ctx.workspaceId,
      sessionId,
      fileSpaceId: spec.spaceId,
      mountSubpath: spec.subpath,
      baseSnapshotId: spec.baseSnapshotId,
      materializedDir: dir,
    })
    mounts.push(mount)
    await materializeSnapshot({
      manifestSha256: spec.baseManifestSha ?? undefined,
      targetDir: dir,
    })
  }

  // Re-materialize any DURABLE pending conflict sidecars into the fresh live
  // dirs (round-11 #1). A prior turn's teardown deleted the old live dir, but
  // the pending commit/refresh notices on the session still point at
  // /<subpath>/.synapse-conflicts/<hash>. Rebuild each from its CAS payload
  // (file bytes by content_sha; symlink target as JSON) so the agent-visible
  // sidecar path resolves again and the preserved copy isn't orphaned.
  //
  // R12-3: if ANY sidecar failed to restore, surface it (sidecarRestoreOk=false)
  // so the worker does NOT clear the pending store after actorThink — the
  // unrestored copy stays retryable on the next provision rather than being
  // consumed against a path that doesn't exist.
  let sidecarRestoreOk = true
  let failedSidecars: SidecarRestoreFailure[] = []
  try {
    const restore = await restorePendingSidecars(sessionId, mounts)
    sidecarRestoreOk = restore.ok
    failedSidecars = restore.failedSidecars
  } catch (err) {
    // P2: same fail-closed reasoning as the fast path — a whole-restore
    // exception leaves the per-sidecar list empty, so pessimistically mark every
    // pending sidecar unrestored so the worker never tells the agent to read one.
    sidecarRestoreOk = false
    log.error(
      { err },
      `[sandbox] failed to restore pending sidecars for ${sessionId}`
    )
    failedSidecars = await collectAllPendingSidecarPaths(sessionId)
      .then((paths) =>
        paths.map((sidecar) => ({ sidecar, reason: "transient" as const }))
      )
      .catch(() => [])
  }

  // Hoisted so the catch can tear down whatever was created.
  let handle: SandboxHandle | null = null
  try {
    // ⑥ stand up the runtime via the selected adapter. Staged-persistence
    // callbacks write each fact onto ALL mounts the instant it exists so a
    // mid-provision crash leaves the startup reconciler enough to reattach or
    // safely clean up. Each callback is idempotent across the session's mounts.
    const persistAll = async (
      patch: Parameters<typeof updateFileMount>[2]
    ): Promise<void> => {
      await Promise.all(
        mounts.map((mount) =>
          updateFileMount(repo.defaultDbh(), mount.id, patch)
        )
      )
    }
    // Pairing + resource id live on the sandboxes row (docker consume sets
    // pairing_session_id; resource_id is written post-create via updateSandboxRow
    // below), and a pre-bootstrap docker container is reaped by its session LABEL
    // (reapDockerSandboxOrphans), so the mint callback only has to back-fill
    // file_mounts.sandbox_id.
    // onRuntimeReady still back-fills the mount's sole identity column, sandbox_id.
    const onRuntimeReady = (runtimeId: string): Promise<void> =>
      persistAll({ sandboxId: runtimeId })
    // (R4 §1.10) Build the DISCRIMINATED spec. The spine builds the HOST variant
    // only for a host-backed adapter (`!isOffBoxAdapter`); an OFF-BOX adapter
    // (cubesandbox) gets the core ONLY — no host path can reach it (the host-RCE
    // trap of mounting a session root into an off-box adapter is unrepresentable).
    const spec: SandboxSpec = isOffBoxAdapter(adapter)
      ? {
          offBox: true,
          sessionId,
          workspaceId: ctx.workspaceId,
          title: `Sandbox ${sessionId.slice(0, 8)}`,
          onRuntimeReady,
        }
      : {
          sessionId,
          workspaceId: ctx.workspaceId,
          sandboxRoot,
          // Docker-ONLY: where this session's root lives RELATIVE to the storage
          // volume mount (computed from STORAGE_DIR, never hardcoded). Undefined
          // for local — computing it there throws when STORAGE_DIR isn't under the
          // volume mount point (bare-metal default /tmp/synapse-storage).
          storageVolumeSubpath: sandboxSpecVolumeSubpath(adapter.provider, {
            storageDir: STORAGE_DIR,
            mountPoint: storageVolumeMountPoint(),
            sessionId,
          }),
          fsHelperPath,
          // The device dials back to the API. LOCAL adapter: SANDBOX_SERVER_ORIGIN
          // (loopback for a containerized local deploy) or config.app.baseUrl. The
          // docker adapter ignores this and builds its own origin from env.
          serverOrigin: sandboxLocalServerOrigin(),
          // ALWAYS run this per-session device in sandbox mode (--cmd-sandbox),
          // even when bwrap is unavailable. The device-runtime's --cmd-sandbox
          // branch fail-closes: bwrap present → confined commandline; bwrap absent
          // → NO commandline tool at all. `commandlineEnabled` only decides whether
          // WE pre-authorize the commandline grant, not whether the device runs
          // unconfined.
          confineCommands: true,
          title: `Sandbox ${sessionId.slice(0, 8)}`,
          onRuntimeReady,
        }
    handle = await adapter.create(spec)
    liveSandboxHandles.set(handle.sandboxId, handle)

    const runtimeId = handle.runtimeLink.runtimeId
    // CORRECTION 4 — POST-create back-fill ONLY. The sandboxes row is now
    // committed (docker: bootstrap-consumed; local: minted at create() start), so
    // this is the FIRST safe point to write file_mounts.sandbox_id (the mount's sole
    // identity) and the sandbox row's resource_id/host_pid. resource_id/host_pid live
    // ONLY on the sandboxes row now (P3) — the container id arrives before the docker
    // consume mints the row, so it is written HERE (post-create); a create-time
    // callback couldn't carry it (it would 0-row-UPDATE a not-yet-existent row).
    await persistAll({ sandboxId: runtimeId })
    // R3.6: for a LOCAL sandbox capture the child pid's durable identity token
    // ('<boot_id>:<starttime>') the instant we know the pid, so recovery/teardown
    // can signal it PID-reuse-safely. NULL for docker/off-box (no host pid) and
    // non-Linux hosts (readHostPidIdentity returns null there).
    const hostPidIdentity =
      adapter.provider === "local" && handle.hostPid !== undefined
        ? readHostPidIdentity(handle.hostPid)
        : null
    await repo.updateSandboxRow(runtimeId, {
      // R4 §1.7: an OFF-BOX adapter already wrote the AUTHORITATIVE resource_id in
      // its mint INSERT (the VM id is known before mint), closing the crash-window
      // where a '' -then-backfill would leave kill() DELETEing an empty id. Only
      // the host/resident path back-fills here (docker:resident's container id
      // genuinely arrives after the bootstrap-consume mints the row).
      resourceId: isOffBoxAdapter(adapter)
        ? undefined
        : handle.resourceId || null,
      hostPid: handle.hostPid ?? null,
      hostPidIdentity,
      // R3.P2b: stamp the provision budget so a stuck 'provisioning' row is
      // TTL-reapable, while a healthy in-flight provision (well under the budget)
      // is never touched.
      deadlineAt: new Date(Date.now() + PROVISION_DEADLINE_MS),
    })

    // ⑦/⑦b — readiness (R4 §1.5/§6.9). The catalog fork lives in the adapter's
    // ready(): resident → wait for device.catalog.sync + the tunnel endpoint to
    // register (Mode-A path, injected waiters); bare HOST (local/docker) → the API
    // already authored + persisted the catalog in create() and there is no tunnel to
    // register, so ready() is immediate; OFF-BOX (cube) → ready() negotiates control
    // reachability + an envd-version gate + a domain-suffix (SSRF-inversion) guard +
    // envd data-plane reachability before the active-flip. A `{ ok:false }` fails
    // provision (the catch tears the half-built sandbox down) rather than flipping a
    // broken sandbox active.
    const readiness = await adapter.ready(handle, {
      primaryTimeoutMs: options.catalogTimeoutMs ?? 30_000,
      reachabilityProbeTimeoutMs: options.tunnelTimeoutMs ?? 30_000,
    })
    if (!readiness.ok) {
      throw new SandboxServiceError(
        `provision for ${sessionId} failed readiness: ${readiness.reason ?? "not ready"}`,
        503
      )
    }

    // ⑦c (R4 §1.4 / §6.3, P0) — OFF-BOX PROVISION PUSH. Each mount's base was
    // materialized into its host MIRROR (materializedDir) above, but an off-box VM
    // does NOT share that dir — so replicate each mount's base INTO the VM over the
    // TOKEN-BEARING envd working-set bridge (delete-aware; a fresh VM starts empty,
    // so this is all writes). Without this the VM starts with an EMPTY working set
    // and the turn's edits are computed against nothing. Host adapters need no push
    // (their plane reads/writes the SAME <sandboxRoot>/<subpath> the fs-helper
    // materialized), so the redundant second host materialize is gated off here.
    if (isOffBoxAdapter(adapter)) {
      const pushBridge = adapter.workingSet(handle)
      try {
        for (let i = 0; i < mounts.length; i++) {
          const dir = mounts[i].materializedDir
          if (!dir) continue
          await pushBridge.applyManifest({
            manifestSha256: specs[i]?.baseManifestSha ?? undefined,
            targetDir: dir,
          })
        }
      } finally {
        // (R4 review fix) release the bridge's undici Agent (no per-push leak).
        await pushBridge.dispose?.()
      }
    }

    // ⑧ build both authorization layers (once, full capability list).
    // The device fail-closes at boot: it advertises a commandline builtin in its
    // catalog ONLY when ITS OWN host can confine commands (bwrap+userns). So the
    // resolved catalog — not a probe of the API process's PATH — is the single
    // source of truth for whether to pre-authorize the commandline grant. This
    // is correct for BOTH adapters: the local device runs on the API host, while
    // the docker device runs in the cloud-sandbox image (which has bubblewrap)
    // even though the API image ships only the docker CLI.
    const builtins = await resolveRuntimeBuiltinIds(runtimeId)
    const commandlineEnabled = builtins.commandlineCapabilityId != null
    await createSandboxGrants({
      workspaceId: ctx.workspaceId,
      runtimeId,
      actorId: ctx.actorId,
      conversationId: ctx.conversationId,
      builtins,
      includeCommandline: commandlineEnabled,
      // P4a S13: a bare adapter whose descriptor declares confinedFs:'unsupported'
      // (degraded) mints a whole-sandbox-scope fs grant instead of the sub-prefix
      // one. A resident adapter has no descriptor (null) → 'native' default.
      confinedFs: adapter.capabilities?.confinedFs ?? "native",
      createdByWorkspaceMemberId: options.createdByWorkspaceMemberId ?? null,
    })

    // ⑨ mark mounts active + flip the sandbox row provisioning→active (fully
    // provisioned: catalog synced, tunnel up, grants built).
    await persistAll({ status: "active" })
    // R3.P2b: CAS the active flip — only flip a row that is STILL 'provisioning'.
    // If a periodic TTL reaper already moved it to 'failed' (deadline exceeded),
    // the flip finds 0 rows and we run the provision-failure cleanup below instead
    // of resurrecting a reaped row (the actual provision↔reaper race-closer).
    const flippedActive = await repo.casFlipSandboxActive(runtimeId)
    if (!flippedActive) {
      throw new SandboxServiceError(
        `provision for ${sessionId} lost the active-flip race — the sandbox row is ` +
          `no longer 'provisioning' (a TTL reaper won); re-provision next turn`,
        409
      )
    }

    return {
      sessionId,
      sandboxRoot,
      runtimeId: runtimeId,
      commandlineEnabled,
      mountIds: mounts.map((m) => m.id),
      sidecarRestoreOk,
      failedSidecars,
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // Best-effort cleanup of everything provisioned before the failure — the
    // mounts get marked 'failed' (so getActiveMountsForSession excludes them
    // and teardown can't recover), which means cleanup MUST happen here:
    //  - kill the runtime the adapter started + drop its in-process handle,
    //  - revoke any partial grants + soft-delete the sandbox runtime,
    //  - mark the sandboxes row 'failed',
    //  - remove the on-disk scratch dirs (CAS untouched).
    const pairedRuntimeId = handle?.runtimeLink.runtimeId ?? null
    // R4 §1.7/§6.9 — off-box provision-fail fork. A ready()/provision failure
    // must NOT `handle.kill()` (DELETE) a possibly-STILL-LIVE off-box VM without a
    // re-probe. For an off-box adapter, re-probe liveness: on 'alive'/'unknown'
    // LEAVE the row 'closing' (the closing reaper + the Phase-1d orphan sweep
    // converge it on a confirmed-dead re-probe / TTL) and keep the VM + its
    // soft-delete UNwritten; only a confirmed-'dead' VM falls through to the
    // terminal DELETE+soft-delete cleanup. Host adapters keep kill-then-fail
    // (compute-only; a stray host child is cheap to SIGTERM).
    let offBoxPreserve = false
    if (handle && isOffBoxAdapter(adapter)) {
      const liveness = await handle.probeLiveness().catch(() => "unknown")
      offBoxPreserve = liveness !== "dead"
    }
    if (handle && !offBoxPreserve) {
      await handle.kill().catch(() => {})
      liveSandboxHandles.delete(handle.sandboxId)
    } else if (handle) {
      // Preserve the live off-box VM: drop only the in-process handle registration
      // (a fresh reconnect re-attaches it) — do NOT kill.
      liveSandboxHandles.delete(handle.sandboxId)
    }
    if (pairedRuntimeId) {
      await revokeSandboxGrants({
        workspaceId: ctx.workspaceId,
        runtimeId: pairedRuntimeId,
        actorId: ctx.actorId,
        conversationId: ctx.conversationId,
      }).catch(() => {})
      await repo
        .updateSandboxRow(pairedRuntimeId, {
          // Leave a possibly-live off-box VM in 'closing' (reaper/orphan-sweep
          // converges it); a host or confirmed-dead off-box row goes 'failed'.
          state: offBoxPreserve ? "closing" : "failed",
          errorMessage: message,
        })
        .catch(() => {})
      // Only soft-delete the runtime when we are NOT preserving a live off-box VM
      // (a soft-delete would strand the VM: teardown resolves via the sandboxes
      // row + runtime, and the closing reaper needs a non-deleted runtime).
      if (!offBoxPreserve) {
        await deleteRuntime(ctx.workspaceId, pairedRuntimeId).catch(() => {})
      }
    }
    await rm(sandboxRoot, { recursive: true, force: true }).catch(() => {})
    for (const mount of mounts) {
      await updateFileMount(repo.defaultDbh(), mount.id, {
        status: "failed",
        errorMessage: message,
      }).catch(() => {})
    }
    throw err instanceof SandboxServiceError
      ? err
      : new SandboxServiceError(`provisionSandbox failed: ${message}`, 500)
  }
}

/** Poll runtime_exposures until the filesystem builtin is healthy, or time out. */
async function waitForCatalog(
  runtimeId: string,
  opts: { timeoutMs: number; pollMs?: number }
): Promise<void> {
  const pollMs = opts.pollMs ?? 250
  const deadline = Date.now() + opts.timeoutMs

  while (true) {
    const ready = await repo.isFilesystemExposureHealthy(runtimeId)
    if (ready) return
    if (Date.now() >= deadline) {
      throw new SandboxServiceError(
        `runtime ${runtimeId} catalog did not sync within ${opts.timeoutMs}ms`,
        504
      )
    }
    await new Promise((r) => setTimeout(r, pollMs))
  }
}

/**
 * Poll the in-process RuntimeEndpointRegistry until this service's tunnel endpoint
 * is registered (the device-runtime sent device.tunnel.up and it passed the
 * SSRF/token gate), or time out. A sandbox whose endpoint never appears can't
 * dispatch any tool, so a timeout aborts provision (the caller's catch tears
 * the half-built sandbox down). An empty runtimeServiceId (shouldn't happen for a
 * freshly created handle) is treated as "never registers" → times out.
 * Exported for the fast-path endpoint integration test.
 */
export async function waitForTunnelEndpoint(
  runtimeServiceId: string,
  opts: { timeoutMs: number; pollMs?: number }
): Promise<void> {
  const pollMs = opts.pollMs ?? 250
  const deadline = Date.now() + opts.timeoutMs
  const registry = getRuntimeEndpointRegistry()

  while (true) {
    if (runtimeServiceId && registry.resolve(runtimeServiceId)) return
    if (Date.now() >= deadline) {
      throw new SandboxServiceError(
        `device_service ${runtimeServiceId || "(none)"} did not register a tunnel ` +
          `endpoint within ${opts.timeoutMs}ms — the sandbox would be unreachable ` +
          `for tool dispatch`,
        504
      )
    }
    await new Promise((r) => setTimeout(r, pollMs))
  }
}

/**
 * Resolve the device_runtime service id for a device (the id dispatchSyncTool
 * keys the tunnel registry on). Returns null if the device has no device_runtime
 * service yet. Mirrors the lookup the docker bootstrap poller + dispatch use.
 */
async function resolveDeviceRuntimeServiceId(
  runtimeId: string
): Promise<string | null> {
  return repo.resolveDeviceRuntimeServiceId(runtimeId)
}

/** Injectable seams for {@link fastPathEndpointReady} (tests stub these so the
 *  empty-registry → timeout → reprovision branch is exercised without a DB). */
export interface FastPathEndpointDeps {
  resolveServiceId: (runtimeId: string) => Promise<string | null>
  waitForEndpoint: (serviceId: string, timeoutMs: number) => Promise<void>
}

function defaultFastPathEndpointDeps(): FastPathEndpointDeps {
  return {
    resolveServiceId: resolveDeviceRuntimeServiceId,
    waitForEndpoint: (serviceId, timeoutMs) =>
      waitForTunnelEndpoint(serviceId, { timeoutMs }),
  }
}

/**
 * Decide whether the fast path may reuse an existing live sandbox: it can ONLY
 * when the device's runtime service has a dispatchable tunnel endpoint. After an
 * API restart the in-memory RuntimeEndpointRegistry is empty even though the
 * runtime/container is still alive, so we wait (briefly) for re-registration.
 * Returns false (→ caller tears down + re-provisions) when there is no
 * device_runtime service or the endpoint never (re)registers within the timeout.
 * tunnelTimeoutMs<=0 skips the wait entirely (tests that don't dispatch).
 *
 * Exported with injectable deps so the empty-registry timeout path is unit
 * testable without standing up a full sandbox.
 */
export async function fastPathEndpointReady(
  args: {
    sessionId: string
    runtimeId: string
    mode: "resident" | "bare"
    tunnelTimeoutMs: number
  },
  deps: FastPathEndpointDeps = defaultFastPathEndpointDeps()
): Promise<boolean> {
  // P4 (bare fast-path): a bare (Mode-B) runtime has NO device_runtime service
  // — its dispatch rides the in-process/remote data plane, so resolveServiceId
  // would return null and force a teardown + reprovision EVERY turn. The runtime
  // was already proven alive to reach here (isSandboxRuntimeAlive), and bare
  // dispatch self-heals via lazy plane rebuild (a missing bare_dataplane row
  // already hard-denies at dispatch). So reuse it directly rather than probing a
  // device_runtime endpoint it will never have. No bare_dataplane liveness ping.
  if (args.mode === "bare") return true
  const serviceId = args.runtimeId
    ? await deps.resolveServiceId(args.runtimeId)
    : null
  if (!serviceId) return false
  if (args.tunnelTimeoutMs <= 0) return true
  try {
    await deps.waitForEndpoint(serviceId, args.tunnelTimeoutMs)
    return true
  } catch {
    // Endpoint never re-registered → the live runtime is unreachable for
    // dispatch. The caller falls through to teardown + re-provision (a fresh
    // sandbox that DOES register an endpoint before going active).
    log.warn(
      `[sandbox] fast path: session ${args.sessionId} runtime is alive but no tunnel ` +
        `endpoint re-registered within ${args.tunnelTimeoutMs}ms; tearing down + re-provisioning`
    )
    return false
  }
}
