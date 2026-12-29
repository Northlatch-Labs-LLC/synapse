// Startup reconciliation, periodic reapers, and off-box keepalive.

import type { Executor } from "../repo.js"
import * as repo from "../repo.js"
import { config } from "../../../config/index.js"
import { deleteRuntime } from "../../devices/service.js"
import { updateFileMount, getActiveMountsForSession } from "../space.js"
import { type SandboxLiveness } from "../sandbox-lifecycle.js"
import { reapDockerSandboxOrphans, type SpawnImpl } from "../docker-sandbox.js"
import {
  resolveSandboxAdapter,
  isOffBoxAdapter,
  type SandboxAdapter,
  type OffBoxBareAdapter,
} from "../adapter-registry.js"
import { revokeSandboxGrants } from "../grants.js"
import {
  MAX_OFFBOX_RECOVERY_ATTEMPTS,
  isSandboxRuntimeAlive,
  liveSandboxHandles,
  loadSessionContext,
  log,
} from "./shared.js"
import { teardownSandbox } from "./teardown.js"

/**
 * Startup reconciler: tear down sandboxes left dangling by a crash so the next
 * turn re-provisions cleanly. teardownSandbox() resolves a killable SandboxRef
 * from the owning `sandboxes` row (via the mount's sandbox_id, state-agnostic —
 * {@link buildSandboxRefFromSandboxRow}), reading adapter / resource_id / host_pid
 * off THAT row (P3 — the mount no longer carries them). The recovery matrix:
 *
 *   sandboxes.state   resource_id  →  teardown action
 *   ---------------   -----------     ------------------------
 *   (no row yet)      —               nothing to kill; close mounts
 *   provisioning      set             docker rm by resource id; close mounts
 *   active            set/null        normal teardown (commit→kill runtime)
 *   failed/closing    set/null        state-agnostic resolve still kills it
 *
 * Label-only orphans — a container the API `docker run` started but crashed
 * BEFORE the sandboxes row was minted (docker pre-bootstrap), so no row can build a
 * killable ref — are reaped separately via {@link reapDockerSandboxOrphans}, which
 * scans `docker ps` by the session LABEL and removes any whose session isn't in the
 * live set. Only runs when the docker adapter has history. Bounded; best-effort; logs.
 */
/**
 * Deps for reconcileSandboxes — all default to production. The reaper-survival
 * pin injects `executor` (a testcontainer handle so the REAL
 * listReconcileCandidateSessionIds + buildSandboxRefFromSandboxRow run against
 * fixtures) + `dockerSpawnImpl` (the LOWEST docker seam: `docker inspect`/`ps`).
 * Per CORRECTION 9 we do NOT inject isAlive — it runs for real so a
 * CORRECTION-1/4/5 ref-resolution regression is actually caught.
 */
export interface ReconcileSandboxesDeps {
  executor?: Executor
  dockerSpawnImpl?: SpawnImpl
  /** Override the candidate enumeration (defaults to the REAL repo reader). */
  listCandidates?: (run: Executor) => Promise<string[]>
  /** Override the orphan reap (defaults to the REAL reapDockerSandboxOrphans). */
  reap?: (live: Set<string>) => Promise<{ removed: string[] }>
}

export async function reconcileSandboxes(
  deps: ReconcileSandboxesDeps = {}
): Promise<void> {
  const run = deps.executor ?? repo.defaultDbh()
  const listCandidates =
    deps.listCandidates ?? repo.listReconcileCandidateSessionIds
  const reap =
    deps.reap ??
    ((live: Set<string>) =>
      reapDockerSandboxOrphans(live, { spawnImpl: deps.dockerSpawnImpl }))
  const sessionIds = await listCandidates(run)
  // Compute the docker-orphan reap gate BEFORE the teardown loop below closes any
  // pre-bootstrap orphan's mounts. hasDockerMountHistory's live-mount arm (its ONLY
  // signal for a container whose sandboxes row was never minted — the pre-bootstrap
  // crash window) reads live file_mounts; teardownSandbox() closes those mounts, so
  // deferring this read until after the loop would erase the signal and leak the
  // labeled orphan (adversarial-review finding, P3d regression).
  const shouldReapDockerOrphans =
    config.sandbox.provider === "docker" ||
    (await repo.hasDockerMountHistory(run))
  const liveSessionIds = new Set<string>()
  for (const sessionId of sessionIds) {
    try {
      const mounts = await getActiveMountsForSession(run, sessionId)
      // The authoritative sandbox row (STATE-AGNOSTIC control resolver). Its state
      // — not merely mount presence — decides shield vs reap (R3.5).
      const sandboxRow = await repo.getSandboxBySessionForControl(
        sessionId,
        run
      )
      const nonTerminal =
        !!sandboxRow &&
        sandboxRow.state !== "closed" &&
        sandboxRow.state !== "failed"
      if (mounts.length === 0) {
        // R3.5: a mount-less candidate came from the sandbox-arm of the union — a
        // sandbox row with no live mounts. At startup (the only reconcile caller)
        // that is a crash orphan; if its row is non-terminal, tear it down so a
        // leaked runtime/container doesn't linger. A session with NO row (and no
        // mounts) is a true no-op.
        if (nonTerminal) {
          log.warn(
            { sessionId, state: sandboxRow!.state },
            "reconcile: tearing down mount-less non-terminal sandbox"
          )
          await teardownSandbox(sessionId, { executor: deps.executor })
        }
        continue
      }
      const allActive = mounts.every((m) => m.status === "active")
      // R3.5: shield ONLY a genuinely-'active' sandbox. A provisioning/closing/
      // failed sandbox (even with live mounts) is NOT reusable — route it to
      // teardown so it converges instead of being reused/shielded forever.
      const stateActive = sandboxRow?.state === "active"
      const liveness: SandboxLiveness =
        allActive && stateActive
          ? await isSandboxRuntimeAlive(mounts, {
              run,
              dockerSpawnImpl: deps.dockerSpawnImpl,
            })
          : "dead"
      if (allActive && stateActive && liveness !== "dead") {
        // Healthy + (alive OR unknown) — keep it and shield its container from the
        // orphan reaper below. R3.4: a transient probe error ('unknown') must NOT
        // reap a possibly-live sandbox, so it shields exactly like 'alive'.
        liveSessionIds.add(sessionId)
        continue
      }
      log.warn(
        { sessionId, allActive, state: sandboxRow?.state, liveness },
        "reconcile: tearing down stale session"
      )
      // Thread the RAW injected executor: in prod deps.executor is undefined so
      // teardown falls through to its own defaults (behaviour-preserving); in the
      // reaper test it is the pinned trx so teardown's WRITE path runs on the same
      // connection the fixtures + assertions use.
      await teardownSandbox(sessionId, { executor: deps.executor })
    } catch (err) {
      log.error({ sessionId, err }, "reconcile failed")
    }
  }

  // Reap label-only Docker orphans (the crash window the DB sweep above can't see),
  // using the gate captured BEFORE the teardown loop. We must NOT gate solely on the
  // CURRENT config being docker: a host that ran docker sandboxes and then fell back
  // to local (or crashed pre-bootstrap and restarted local) would otherwise leak
  // every container. Pure-local deployments with no docker evidence skip the docker
  // call entirely.
  if (shouldReapDockerOrphans) {
    try {
      const { removed } = await reap(liveSessionIds)
      if (removed.length > 0) {
        log.warn({ removed }, "reconcile: reaped label-only docker orphan(s)")
      }
    } catch (err) {
      log.error({ err }, "reconcile: docker orphan reap failed")
    }
  }

  // (R4 §1.7 / #3) Off-box provider orphan sweep — DELETE cube VMs tagged as ours
  // but no longer tracked by a live DB row (crash-between-create-and-mint leaks +
  // post-teardown stragglers the docker/DB sweeps can't see). No-op unless the
  // configured provider is off-box. Self-contained fault handling; wrapped anyway.
  try {
    const { reaped } = await reapOffBoxSandboxOrphans({
      executor: deps.executor,
    })
    if (reaped > 0) {
      log.warn({ reaped }, "reconcile: reaped off-box provider orphan(s)")
    }
  } catch (err) {
    log.error({ err }, "reconcile: off-box orphan sweep failed")
  }
}

export interface ReapStuckProvisioningResult {
  scanned: number
  reaped: number
}

/**
 * R3.P2b — periodic TTL reaper for sandboxes STUCK in 'provisioning' past their
 * deadline_at (a provisionSandbox that crashed/hung before its CAS active flip).
 * RESTRICTED to state='provisioning' ONLY (the idx_sandboxes_reap partial index) —
 * active/closing are boot-reconcile's job, NEVER this periodic sweep.
 *
 * For each stuck row it does a CAS 'provisioning'→'failed' (so a provision that
 * flips to 'active' at the same instant WINS and the reaper no-ops on it — the
 * race-closer paired with {@link provisionSandbox}'s casFlipSandboxActive), then
 * revokes its grants + marks its mounts 'failed' + best-effort kills the
 * in-process handle if THIS process happens to hold one. It NEVER calls the
 * liveness-based teardown (host-scoped, boot-only) and never touches an
 * active/closing row. Best-effort + idempotent.
 */
export async function reapStuckProvisioningSandboxes(
  deps: {
    executor?: Executor
  } = {}
): Promise<ReapStuckProvisioningResult> {
  const run = deps.executor ?? repo.defaultDbh()
  const stuck = await repo.listStuckProvisioningSandboxes(run)
  let reaped = 0
  for (const row of stuck) {
    try {
      const flipped = await repo.casFailStuckProvisioningSandbox(
        row.id,
        "provisioning exceeded deadline_at (TTL reaped)",
        run
      )
      if (!flipped) continue // a concurrent active-flip won; leave it.
      reaped += 1
      // Best-effort kill the in-process handle if this process holds one.
      if (row.sessionId) {
        const handle = liveSandboxHandles.get(row.sessionId)
        if (handle) {
          await handle.kill().catch(() => {})
          liveSandboxHandles.delete(row.sessionId)
        }
        // Revoke grants (need the session's actor/conversation context).
        const ctx = await loadSessionContext(row.sessionId, run)
        if (ctx) {
          await revokeSandboxGrants({
            workspaceId: ctx.workspaceId,
            runtimeId: row.id,
            actorId: ctx.actorId,
            conversationId: ctx.conversationId,
            executor: run,
          }).catch(() => {})
        }
        // Mark its live mounts 'failed' (preserve dirs — nothing to commit yet, but
        // don't leave them 'provisioning' forever).
        const mounts = await getActiveMountsForSession(run, row.sessionId)
        for (const mount of mounts) {
          await updateFileMount(run, mount.id, {
            status: "failed",
            errorMessage: "sandbox provisioning TTL-reaped",
          }).catch(() => {})
        }
      }
      // E-1: converge the runtime — soft-delete it (CASCADEs any remaining grants),
      // matching teardownSandbox. Without this the CAS-'failed' runtimes row lingers
      // with deleted_at IS NULL forever (reconcile excludes 'failed', reuse requires
      // 'active') — an unbounded accumulation. Runs regardless of sessionId.
      await deleteRuntime(row.workspaceId, row.id, run).catch((err) =>
        log.error(
          { sandboxId: row.id, err },
          "reaper soft-delete runtime failed"
        )
      )
    } catch (err) {
      log.error(
        { sandboxId: row.id, err },
        "reapStuckProvisioningSandboxes failed for a row"
      )
    }
  }
  return { scanned: stuck.length, reaped }
}

/** Grace before a 'closing' sandbox is retried — long enough that a normal
 *  in-flight teardown (seconds) is never disturbed, short enough to converge a
 *  genuinely-stuck row without waiting for the next process restart. */
const CLOSING_RETRY_GRACE_SECONDS = 180

/**
 * F3 — periodic fail-closed retry for sandboxes STUCK in 'closing'. teardownSandbox
 * preserves a sandbox in 'closing' (rather than committing + soft-deleting) whenever
 * its post-kill liveness probe is 'alive' or 'unknown' — the deliberate PID-reuse-
 * safe / no-orphan choice. Without a periodic nudge such a row only reconverges at
 * the next process restart (reconcileSandboxes is boot-only). This re-drives the
 * FULL teardown for each stuck row: it re-probes and converges the instant the
 * runtime is CONFIRMED dead (a restarted API loses the in-process plane, so a
 * local:bare row converges immediately), and otherwise re-preserves + re-alerts —
 * never force-orphaning a possibly-live runtime. The close-gate bumps updated_at on
 * each pass, so this also paces the retry cadence.
 */
export async function retryStuckClosingSandboxes(
  deps: {
    executor?: Executor
  } = {}
): Promise<{ scanned: number; retried: number }> {
  const run = deps.executor ?? repo.defaultDbh()
  const stuck = await repo.listReapableClosingSandboxSessions(
    CLOSING_RETRY_GRACE_SECONDS,
    run
  )
  let retried = 0
  for (const row of stuck) {
    try {
      // (R5 #3) Pin the SPECIFIC 'closing' runtime so teardown converges IT, never
      // the newest (possibly re-provisioned) sandbox for the session.
      await teardownSandbox(row.sessionId, {
        executor: deps.executor,
        runtimeId: row.runtimeId,
      })
      retried += 1
    } catch (err) {
      log.error(
        { sessionId: row.sessionId, runtimeId: row.runtimeId, err },
        "retryStuckClosingSandboxes teardown re-drive failed"
      )
    }
  }
  return { scanned: stuck.length, retried }
}

/**
 * (R4 §1.7) Age grace for the off-box orphan sweep: a provider VM younger than
 * this is NEVER reaped — its mint may simply not have committed yet (the
 * create→mint race), and a genuinely-leaked young VM is caught by the create TTL.
 * Sized comfortably above a full provision cycle (create + working-set push +
 * active flip). The keepalive keeps in-use VMs out of the candidate set entirely.
 */
const OFFBOX_ORPHAN_MIN_AGE_MS = 600_000

/** (R5 #4) How long a 'closing' off-box VM with failed-recoverable mounts is kept
 *  alive (TTL refreshed) while recovery retries. Past this window the keepalive
 *  stops and the provider TTL reclaims a genuinely un-recoverable VM — bounded
 *  provider spend, no infinite renew. ~one TTL window. */
const RECOVERY_KEEPALIVE_WINDOW_SECONDS = 1800

/** Resolve the CURRENTLY-configured adapter when it is off-box, else null. Shared
 *  by the off-box sweep + keepalive so both target the same provider. Injectable.
 *  (#13) Returns the NARROWED OffBoxBareAdapter so the sweep/keepalive call the
 *  off-box lifecycle methods without a truthiness guard. */
function configuredOffBoxAdapter(
  injected?: SandboxAdapter | null
): OffBoxBareAdapter | null {
  const adapter =
    injected !== undefined
      ? injected
      : resolveSandboxAdapter(config.sandbox.provider, config.sandbox.mode)
  return adapter && isOffBoxAdapter(adapter) ? adapter : null
}

export interface OffBoxOrphanSweepResult {
  scanned: number
  reaped: number
}

/**
 * (R4 §1.7 / #3) Off-box provider orphan sweep — the provider analogue of the
 * docker label reaper. For the configured off-box adapter, DELETE provider VMs
 * tagged as ours (provenance) whose resource id is NOT in the live/non-terminal
 * DB set and older than the grace: crash-between-create-and-mint leaks, plus any
 * post-teardown straggler whose row already went terminal. Best-effort and
 * per-orphan fault-tolerant; a listing failure reaps NOTHING (fail-safe, never
 * fail-destructive). No-op for host/resident/none providers (no self-managed
 * provider resources) and when the adapter lacks the orphan seams.
 */
export async function reapOffBoxSandboxOrphans(
  deps: {
    executor?: Executor
    adapter?: SandboxAdapter | null
    minAgeMs?: number
    /** Override the live/non-terminal resource-id reader (defaults to the repo). */
    listActiveResourceIds?: (
      adapter: string,
      run: Executor
    ) => Promise<string[]>
  } = {}
): Promise<OffBoxOrphanSweepResult> {
  const adapter = configuredOffBoxAdapter(deps.adapter)
  // (#13) off-box narrowed by configuredOffBoxAdapter → listOrphans/destroyResource
  // are type-guaranteed; only the "no off-box provider configured" null remains.
  if (!adapter) {
    return { scanned: 0, reaped: 0 }
  }
  const run = deps.executor ?? repo.defaultDbh()
  const minAgeMs = deps.minAgeMs ?? OFFBOX_ORPHAN_MIN_AGE_MS
  const listActive =
    deps.listActiveResourceIds ?? repo.listNonTerminalSandboxResourceIds
  let scanned = 0
  let reaped = 0
  try {
    const activeResourceIds = new Set(await listActive(adapter.meta.tag, run))
    const orphans = await adapter.listOrphans({ activeResourceIds, minAgeMs })
    scanned = orphans.length
    for (const orphan of orphans) {
      try {
        await adapter.destroyResource(orphan.resourceId)
        reaped += 1
        log.warn(
          { adapter: adapter.key, resourceId: orphan.resourceId },
          "off-box orphan sweep: destroyed untracked provider VM"
        )
      } catch (err) {
        log.error(
          { adapter: adapter.key, resourceId: orphan.resourceId, err },
          "off-box orphan destroy failed (will retry next sweep)"
        )
      }
    }
  } catch (err) {
    log.error({ adapter: adapter.key, err }, "off-box orphan sweep failed")
  }
  return { scanned, reaped }
}

export interface OffBoxKeepAliveResult {
  refreshed: number
  failed: number
}

/**
 * (R4 §1.7 keepalive) Push the hard provider auto-destroy deadline forward for
 * every IN-USE (provisioning/active) off-box VM, so a live session's VM never
 * self-destructs mid-session between maintenance ticks. This is what makes a
 * finite create TTL safe: an active session is continuously refreshed while an
 * ABANDONED VM (no keepalive owner — crashed API, orphaned create) expires within
 * one TTL as the paid-resource backstop. Best-effort per VM.
 */
export async function keepAliveOffBoxSandboxes(
  deps: {
    executor?: Executor
    adapter?: SandboxAdapter | null
    /** Override the in-use resource-id reader (defaults to the repo). */
    listInUseResourceIds?: (adapter: string, run: Executor) => Promise<string[]>
  } = {}
): Promise<OffBoxKeepAliveResult> {
  const adapter = configuredOffBoxAdapter(deps.adapter)
  // (#13) refreshResourceDeadline is type-guaranteed on the narrowed off-box adapter.
  if (!adapter) {
    return { refreshed: 0, failed: 0 }
  }
  const run = deps.executor ?? repo.defaultDbh()
  const listInUse =
    deps.listInUseResourceIds ??
    ((tag: string, r: Executor) =>
      repo.listKeepAliveSandboxResourceIds(
        tag,
        RECOVERY_KEEPALIVE_WINDOW_SECONDS,
        MAX_OFFBOX_RECOVERY_ATTEMPTS,
        r
      ))
  let resourceIds: string[]
  try {
    resourceIds = await listInUse(adapter.meta.tag, run)
  } catch (err) {
    log.error(
      { adapter: adapter.key, err },
      "off-box keepalive: candidate query failed"
    )
    return { refreshed: 0, failed: 0 }
  }
  let refreshed = 0
  let failed = 0
  for (const resourceId of resourceIds) {
    try {
      await adapter.refreshResourceDeadline(resourceId)
      refreshed += 1
    } catch (err) {
      failed += 1
      log.warn(
        { adapter: adapter.key, resourceId, err },
        "off-box keepalive: deadline refresh failed"
      )
    }
  }
  return { refreshed, failed }
}
