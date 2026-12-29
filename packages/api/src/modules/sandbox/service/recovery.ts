// Recovery of failed sandbox mounts and blocked-session off-box sandboxes.

import { rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import * as repo from "../repo.js"
import { deleteRuntime } from "../../devices/service.js"
import {
  updateFileMount,
  claimFailedRecoverableMounts,
  releaseRecoveryClaims,
  type FileMountRow,
} from "../space.js"
import { verifyPidIdentity, type SandboxRef } from "../sandbox-lifecycle.js"
import type { OffBoxWorkingSetBridge } from "../data-plane.js"
import {
  adapterForRow,
  isOffBoxAdapter,
  type SandboxAdapter,
  type OffBoxBareAdapter,
} from "../adapter-registry.js"
import {
  RECOVERY_LEASE_TTL_SECONDS,
  SandboxServiceError,
  adapterForKind,
  buildSandboxRefFromSandboxRow,
  isSandboxRuntimeAlive,
  killPid,
  liveSandboxHandles,
  loadSessionContext,
  log,
} from "./shared.js"
import { commitOneMount, defaultCommitDeps } from "./commit.js"
import { teardownSandbox } from "./teardown.js"

export interface RecoverFailedMountsResult {
  attempted: number
  recovered: number
  stillFailed: number
}

/**
 * Startup reconciler: retry the commit for mounts left in 'failed' state with a
 * preserved live dir (a teardown commit that failed earlier). On success the
 * mount's snapshot is appended and the mount is closed + its live dir removed;
 * on repeated failure it's left 'failed' for the next sweep / manual triage.
 *
 * SAFETY (round-3 #2): teardown swallows a failed kill, so a 'failed' mount may
 * still have a LIVE runtime/command writing into its live dir. Committing then
 * would snapshot a moving target. Before committing a session's mounts we
 * confirm the runtime is gone — and if it isn't, we try once more to kill it via
 * the persisted ref; if it's STILL alive we skip that session this round (leaving
 * it 'failed' for the next sweep) rather than snapshot a dir under active write.
 *
 * This is the code-level recovery entry for the "preserve on commit failure"
 * teardown path — without it a failed mount's data would only be recoverable by
 * hand. Best-effort and idempotent: safe to call on every API startup.
 */
export async function recoverFailedSandboxMounts(): Promise<RecoverFailedMountsResult> {
  const run = repo.defaultDbh()
  // (R6 H-2) CLAIM a durable lease on each failed-recoverable mount BEFORE touching its
  // VM: CAS 'failed'→'recovering' under FOR UPDATE SKIP LOCKED so a second replica / the
  // racing periodic sweep can't double-recover the same VM+dir. Claimed rows stay
  // failed-recoverable (keepalive + #4 defer keep the VM) but are not live mounts. Any
  // claim that does NOT reach 'closed' this sweep is released back to 'failed' in the
  // finally; a crash skips the release and the TTL reclaims the stale lease.
  const claimed = await claimFailedRecoverableMounts(
    run,
    RECOVERY_LEASE_TTL_SECONDS
  )
  const claimedIds = claimed.map((m) => m.id as string)

  let recovered = 0
  let stillFailed = 0
  try {
    // (R6 #4/#5) Group by SANDBOX_ID — each sandbox is an INDEPENDENT VM. #4 keeps a
    // superseded straggler + its VM alive while it owns failed-recoverable mounts, so
    // two generations' failed mounts can coexist for ONE session; a single session-
    // resolved ref would pull the WRONG VM into another generation's mirror. Grouping by
    // sandbox_id + pinning the ref to that runtime pulls each mount from its OWN VM. A
    // mount with no sandbox_id (should not occur for a failed recoverable mount) falls
    // back to a session-keyed group resolved by-session (host path).
    const bySandbox = new Map<string, FileMountRow[]>()
    for (const mount of claimed) {
      const key =
        (mount.sandboxId as string | null) ?? `session:${mount.sessionId}`
      const list = bySandbox.get(key)
      if (list) list.push(mount)
      else bySandbox.set(key, [mount])
    }

    for (const [groupKey, sessionMounts] of bySandbox) {
      const sessionId = sessionMounts[0]!.sessionId as string
      const pinnedRuntimeId = groupKey.startsWith("session:")
        ? undefined
        : groupKey
      // (R4 §6.5, F2) OFF-BOX recovery fork. An off-box VM whose bytes are UNPULLED
      // must be RECONNECTED + PULLED + committed BEFORE it is killed — never the
      // host "confirm-dead then commit the host dir" path (which would commit a
      // never-pulled empty mirror and lose all VM work). Resolve the owning adapter
      // row-driven (pinned to THIS sandbox); when off-box, hand off to recoverOffBoxSession.
      const recoveryRef = await buildSandboxRefFromSandboxRow(
        sessionMounts,
        repo.defaultDbh(),
        sessionId,
        pinnedRuntimeId
      )
      if (recoveryRef) {
        let recoveryAdapter: SandboxAdapter | null = null
        try {
          recoveryAdapter = adapterForRow(recoveryRef.adapter, recoveryRef.mode)
        } catch {
          recoveryAdapter = null
        }
        if (recoveryAdapter && isOffBoxAdapter(recoveryAdapter)) {
          const res = await recoverOffBoxSession(
            sessionId,
            sessionMounts,
            recoveryRef,
            recoveryAdapter
          )
          recovered += res.recovered
          stillFailed += res.stillFailed
          continue
        }
      }

      // Confirm the runtime is stopped before snapshotting. If it's still alive
      // (teardown's kill was swallowed), make ONE more attempt to stop it via the
      // persisted ref, then re-check. A runtime that survives both is left for the
      // next sweep — never committed under it.
      const stopped = await ensureRuntimeStoppedForRecovery(
        sessionId,
        sessionMounts
      )
      if (!stopped) {
        stillFailed += sessionMounts.length
        log.error(
          `[sandbox] recovery: runtime for session ${sessionId} is still alive after a kill attempt; ` +
            `leaving ${sessionMounts.length} mount(s) 'failed' rather than snapshot a live dir`
        )
        continue
      }
      for (const mount of sessionMounts) {
        const outcome = await recoverOneFailedMount(mount)
        if (outcome === "recovered") recovered++
        else if (outcome === "stillFailed") stillFailed++
        // "skipped" (live dir already gone) counts as neither — it's a clean close.
      }
    }
  } finally {
    // (R6 H-2) release every lease that did NOT reach 'closed' this sweep back to
    // 'failed', so the next sweep re-claims it immediately (a clean, non-crash failure).
    // A worker that CRASHED skips this — its 'recovering' rows are reclaimed via the TTL.
    await releaseRecoveryClaims(run, claimedIds).catch(() => {})
  }
  return { attempted: claimed.length, recovered, stillFailed }
}

/**
 * (R6 H-5) Tear down the off-box sandbox of every crash-'blocked' session. On restart
 * recoverInterruptedExecutions marks each interrupted session 'blocked' but does NOT
 * tear down its sandbox; reconcile then SHIELDS a healthy off-box VM, so the provider
 * keepalive renews its TTL forever (the infinite-renew leak). Tear each down
 * best-effort (a pinned-runtime teardown → pull the VM into the mirror, commit, delete)
 * so the work commits and the VM is released. Off-box ONLY: host/resident sandboxes
 * have no provider TTL (resource_id='') and their dead process is reaped by reconcile;
 * docker is provider-backed but not off-box, so the adapter check skips it. Runs BEFORE
 * recoverFailedSandboxMounts so a teardown that leaves a mount 'failed' is re-pulled by
 * the same startup sweep.
 */
export async function teardownBlockedSessionOffBoxSandboxes(): Promise<{
  tornDown: number
}> {
  const run = repo.defaultDbh()
  const candidates = await repo.listBlockedSessionLiveSandboxes(run)
  let tornDown = 0
  for (const c of candidates) {
    let offBox = false
    try {
      const adapter = adapterForRow(c.adapter, c.mode)
      offBox = isOffBoxAdapter(adapter)
    } catch {
      offBox = false // unknown/legacy tag → not off-box, leave to reconcile
    }
    if (!offBox) continue
    try {
      // Pin the runtime so the teardown targets exactly this blocked sandbox (never a
      // resolver-picked sibling), and pull-before-delete preserves its unpulled work.
      await teardownSandbox(c.sessionId, { runtimeId: c.runtimeId })
      tornDown++
    } catch (err) {
      log.error(
        { sessionId: c.sessionId, runtimeId: c.runtimeId, err },
        "H-5: blocked-session off-box teardown failed (keepalive TTL + reaper backstop)"
      )
    }
  }
  return { tornDown }
}

/**
 * (R4 §6.5, F2) OFF-BOX recovery — reconnect → PULL → commit → THEN kill. A
 * 'failed'-mount off-box sandbox reached recovery because a prior teardown pull/
 * commit failed and LEFT the VM alive with unpulled work; re-pull it (over a
 * token-bearing reconnect transport) into each mount's mirror, commit the mirror,
 * and only after ALL mounts commit DELETE the VM + soft-delete the runtime. On a
 * pull failure the mounts stay 'failed' and the VM stays alive for the next sweep
 * (never a kill-before-pull that would lose the bytes).
 */
async function recoverOffBoxSession(
  sessionId: string,
  sessionMounts: FileMountRow[],
  ref: SandboxRef,
  // (#13) narrowed off-box adapter → reconnectDataPlane is called without a `!`.
  adapter: OffBoxBareAdapter
): Promise<{ recovered: number; stillFailed: number }> {
  const run = repo.defaultDbh()
  const runtimeId = ref.runtimeId
  // ① reconnect a token-bearing transport + PULL each mount VM→mirror (VM alive).
  let wsBridge: OffBoxWorkingSetBridge | null = null
  try {
    const persisted =
      (await repo.getBareSandboxForDispatch(runtimeId, run))?.credentials ??
      null
    const rc = await adapter.reconnectDataPlane(ref, {
      persistedCredentials: persisted,
      executor: run,
      workspaceId: sessionMounts[0]?.workspaceId,
    })
    await rc.plane.dispose().catch(() => {})
    wsBridge = adapter.workingSet({
      resourceId: ref.resourceId,
      credentials: rc.credentials,
    })
    for (const mount of sessionMounts) {
      // (#6) off-box `pull` is type-REQUIRED — no optional guard.
      if (mount.materializedDir) {
        const outcome = await wsBridge.pull({ dir: mount.materializedDir })
        // (R6 #3) an unreadable file means the recovery pull is NOT durable — throw so
        // the catch leaves the mounts 'failed' + the VM preserved for a later re-pull,
        // rather than committing a partial mirror.
        if (outcome.unreadable.length > 0) {
          throw new SandboxServiceError(
            `off-box recovery pull left unreadable file(s): ${outcome.unreadable.join(", ")}`,
            503
          )
        }
      }
    }
  } catch (err) {
    log.error(
      { err },
      `[sandbox] off-box recovery: reconnect/pull failed for session ${sessionId}; ` +
        `leaving ${sessionMounts.length} mount(s) 'failed', VM preserved`
    )
    return { recovered: 0, stillFailed: sessionMounts.length }
  } finally {
    // (R4 review fix) release the recovery pull bridge's undici Agent.
    await wsBridge?.dispose?.()
  }

  // ② commit each mount (scans the mirror the pull populated) — same engine as host.
  let recovered = 0
  let stillFailed = 0
  let allCommitted = true
  for (const mount of sessionMounts) {
    const outcome = await recoverOneFailedMount(mount)
    if (outcome === "recovered") recovered++
    else if (outcome === "stillFailed") {
      stillFailed++
      allCommitted = false
    }
    // "skipped" (dir already gone) counts as neither.
  }

  // ③ only after EVERY mount committed → DELETE the VM + terminal + soft-delete.
  if (allCommitted) {
    try {
      const handle = await adapter.connect(ref)
      await handle.kill().catch(() => {})
    } catch (err) {
      log.error(
        { err },
        `[sandbox] off-box recovery: VM DELETE failed for ${sessionId} (TTL/orphan-sweep backstops)`
      )
    }
    const ctx = await loadSessionContext(sessionId, run)
    if (ctx) {
      await repo
        .updateSandboxRow(runtimeId, { state: "closed" }, run)
        .catch(() => {})
      await deleteRuntime(ctx.workspaceId, runtimeId, run).catch(() => {})
    }
  }
  return { recovered, stillFailed }
}

/**
 * Confirm the per-session sandbox runtime is NOT alive before recovery commits
 * snapshot its live dirs. Returns true when it's already gone or we successfully
 * killed it; false when it's still alive after a kill attempt (caller must skip).
 *
 * (R4 §6.5, F2) An OFF-BOX runtime must NEVER reach here — its bytes live in the
 * VM and are pulled by recoverOffBoxSession, not confirmed-dead-then-host-committed.
 * As defense-in-depth, if an off-box ref is somehow routed here, return FALSE (skip
 * the generic host commit) so a never-pulled empty mirror is never snapshotted.
 */
async function ensureRuntimeStoppedForRecovery(
  sessionId: string,
  mounts: FileMountRow[]
): Promise<boolean> {
  // (R4 §6.5, F2) Defense-in-depth: an off-box runtime's mirror is populated by a
  // PULL, not by confirming the VM dead. If one is routed here, refuse the generic
  // host commit (return false) so an unpulled empty mirror is never snapshotted.
  const ref = await buildSandboxRefFromSandboxRow(mounts, repo.defaultDbh())
  if (ref) {
    try {
      if (isOffBoxAdapter(adapterForRow(ref.adapter, ref.mode))) {
        log.warn(
          `[sandbox] recovery: off-box runtime for session ${sessionId} reached the ` +
            `host-commit gate; skipping (off-box recovery pulls first)`
        )
        return false
      }
    } catch {
      // unknown/legacy tag → fall through to the host liveness path.
    }
  }
  const live0 = await isSandboxRuntimeAlive(mounts)
  if (live0 === "dead") return true // confirmed gone → safe to commit
  if (live0 === "unknown") {
    // R3.4: we could NOT confirm the runtime is dead (transport error / non-Linux
    // unverifiable pid). Fail-closed against a torn snapshot: skip the commit this
    // round rather than snapshot a dir that may still be under active write.
    log.warn(
      `[sandbox] recovery: runtime for session ${sessionId} liveness is UNKNOWN; ` +
        `skipping commit this round (fail-closed against a torn snapshot)`
    )
    return false
  }
  // 'alive' — try to stop it. Prefer the in-process handle; else rebuild a ref and
  // kill via the owning adapter (docker rm / identity-gated pid signal).
  log.warn(
    `[sandbox] recovery: runtime for session ${sessionId} is still alive; attempting to stop before commit`
  )
  const liveHandle = liveSandboxHandles.get(sessionId)
  if (liveHandle) {
    await liveHandle.kill().catch(() => {})
    liveSandboxHandles.delete(sessionId)
  } else {
    const ref = await buildSandboxRefFromSandboxRow(mounts)
    if (ref) {
      try {
        const handle = await adapterForKind(ref).connect(ref)
        await handle.kill()
      } catch (err) {
        log.error(
          { err },
          `[sandbox] recovery: could not kill runtime for ${sessionId}`
        )
        // R3.6: a raw persisted-pid signal is a PID-reuse hazard — signal ONLY on a
        // positive durable-identity match (never on 'mismatch'/'unknown').
        if (
          ref.hostPid !== undefined &&
          verifyPidIdentity(ref.hostPid, ref.hostPidIdentity ?? null) ===
            "match"
        ) {
          killPid(ref.hostPid)
        }
      }
    }
  }
  // Re-check: only a CONFIRMED 'dead' allows the commit; 'alive'/'unknown' skip.
  return (await isSandboxRuntimeAlive(mounts)) === "dead"
}

/** Recover a single failed mount (caller has already confirmed the runtime is
 *  stopped). Returns the outcome for the recovered/stillFailed tally. */
async function recoverOneFailedMount(
  mount: FileMountRow
): Promise<"recovered" | "stillFailed" | "skipped"> {
  if (!mount.materializedDir) return "skipped"
  // The dir may have been cleaned already (e.g. by a later successful run);
  // skip if it's gone — there's nothing to recover.
  if (!existsSync(mount.materializedDir)) {
    await updateFileMount(repo.defaultDbh(), mount.id, {
      status: "closed",
      closedAt: true,
      errorMessage: "recovered: live dir already gone, nothing to commit",
    }).catch(() => {})
    return "skipped"
  }
  try {
    const result = await commitOneMount(
      mount.workspaceId,
      mount.sessionId,
      mount,
      defaultCommitDeps()
    )
    // Commit succeeded (or there was nothing new) → close + remove the dir.
    await updateFileMount(repo.defaultDbh(), mount.id, {
      status: "closed",
      closedAt: true,
      resultSnapshotId: result.snapshotId ?? mount.resultSnapshotId,
      errorMessage: result.conflicts.length
        ? `recovered with conflicts: ${result.conflicts.join(", ")}`
        : null,
    })
    await rm(mount.materializedDir, { recursive: true, force: true }).catch(
      () => {}
    )
    return "recovered"
  } catch (err) {
    log.error(
      { err },
      `[sandbox] recovery commit still failing for mount ${mount.id}`
    )
    return "stillFailed"
  }
}
