// Sandbox teardown: close-gate, stop writer, confirm dead, commit, cleanup.

import { rm } from "node:fs/promises"
import type { Executor } from "../repo.js"
import * as repo from "../repo.js"
import { deleteRuntime } from "../../devices/service.js"
import {
  updateFileMount,
  getActiveMountsForSession,
  sessionHasFailedRecoverableMounts,
  sandboxHasFailedRecoverableMounts,
  closeSessionFailedMounts,
  closeSandboxFailedMounts,
  type FileMountRow,
} from "../space.js"
import { cleanupDirs } from "../materialize.js"
import { type SandboxLiveness, type SandboxRef } from "../sandbox-lifecycle.js"
import type { OffBoxWorkingSetBridge } from "../data-plane.js"
import {
  markBareDataPlaneClosing,
  clearBareDataPlaneClosing,
  unregisterBareDataPlane,
} from "../bare-dispatch.js"
import {
  adapterForRow,
  isOffBoxAdapter,
  type SandboxAdapter,
  type OffBoxBareAdapter,
} from "../adapter-registry.js"
import { revokeSandboxGrants } from "../grants.js"
import {
  MAX_OFFBOX_RECOVERY_ATTEMPTS,
  adapterForKind,
  buildSandboxRefFromSandboxRow,
  liveSandboxHandles,
  loadSessionContext,
  log,
  runtimeIdFromMounts,
  sandboxRootFor,
  type SessionContext,
} from "./shared.js"
import { commitSpaces, type CommitDeps } from "./commit.js"

export interface TeardownSandboxOptions {
  /**
   * Inject the DB executor used for ALL reads AND writes on the teardown/crash-
   * recovery path. Defaults to the top-level db (repo.defaultDbh()) so prod
   * turn-end / provision-recover / reconcile behaviour is unchanged. The
   * reconcile reaper threads its pinned executor through here so the loopback
   * reaper test can drive the REAL commit → kill → close-mounts → revoke-grants →
   * soft-delete spine against a single rolled-back transaction (P1.7). Without
   * this seam teardown re-acquires the global db and the reaper test fake-greens.
   */
  executor?: Executor
  /**
   * (R5 #3) Converge THIS SPECIFIC runtime, not "the newest sandbox for the
   * session." The closing reaper passes the exact 'closing' row's id so teardown
   * never re-resolves (via mounts / createdAt-DESC) to a newer, re-provisioned
   * sandbox and kills IT. When set AND a newer live sandbox already owns the
   * session, teardown runs a DATA-FREE convergence of this stale runtime (kill its
   * OWN provider resource + soft-delete it) — the session's mounts/mirror/CAS
   * belong to the new owner and are never touched.
   */
  runtimeId?: string
}

/**
 * (#6) True iff this teardown still holds the lease captured at its close-gate flip
 * — the sandbox row's teardown_epoch still equals N. A concurrent teardown/reaper
 * that re-flipped the row bumped the epoch past N (→ false), and a fully-removed row
 * reads null (→ false). Called RIGHT BEFORE each irreversible teardown cluster so a
 * superseded teardown aborts instead of double-destroying.
 */
async function stillHoldsTeardownLease(
  runtimeId: string,
  epoch: bigint,
  run: Executor
): Promise<boolean> {
  const current = await repo
    .readSandboxTeardownEpoch(runtimeId, run)
    .catch(() => null)
  return current === epoch
}

/**
 * (R5 #3) DATA-FREE convergence of a stale runtime whose session was already
 * re-provisioned by a newer live sandbox. Kill ONLY this runtime's own provider
 * resource + revoke ITS grants + soft-delete IT. NEVER load session mounts, commit
 * the session mirror, or rm(sandboxRootFor(sessionId)) — those are the NEW owner's.
 */
async function teardownStaleRuntimeDataFree(
  sessionId: string,
  runtimeId: string,
  run: Executor
): Promise<void> {
  const row = await repo.getSandboxById(runtimeId, run)
  if (!row || row.state === "closed" || row.state === "failed") return
  const { flipped, epoch } = await repo
    .casFlipSandboxClosing(runtimeId, run)
    .catch(() => ({ flipped: false, epoch: null as bigint | null }))
  if (!flipped || epoch === null) return
  markBareDataPlaneClosing(runtimeId)
  try {
    let adapter: SandboxAdapter | null = null
    try {
      adapter = adapterForRow(row.adapter, row.mode)
    } catch {
      adapter = null
    }
    // (#6) Re-check the teardown lease RIGHT BEFORE the irreversible destroy: a
    // concurrent teardown/reaper that re-flipped the row bumped the epoch past N, so
    // we abort (leaving it 'closing' for that owner) rather than redundantly destroy.
    if (!(await stillHoldsTeardownLease(runtimeId, epoch, run))) {
      log.info(
        { sessionId, runtimeId },
        "data-free teardown: superseded (teardown_epoch advanced) — leaving to the current owner"
      )
      return
    }
    // (R6 #4) If THIS straggler still owns un-pulled failed-recoverable bytes, its VM
    // is the SOLE copy — DEFER destruction while recovery attempts remain (the failed-
    // mount recovery sweep re-pulls from its OWN VM, resolved by sandbox_id). Only
    // converge (destroy + accept loss) once the epoch attempt-cap is exhausted. Scoped
    // to sandbox_id=runtimeId, never the session, so a sibling generation's mounts
    // neither block this convergence nor get pulled from the wrong VM.
    if (
      epoch < BigInt(MAX_OFFBOX_RECOVERY_ATTEMPTS) &&
      adapter &&
      isOffBoxAdapter(adapter) &&
      (await sandboxHasFailedRecoverableMounts(run, runtimeId))
    ) {
      log.warn(
        { sessionId, runtimeId, attempt: epoch.toString() },
        "data-free teardown: straggler still owns failed-recoverable mounts — deferring destroy for recovery re-pull"
      )
      return
    }
    // Kill the stale runtime's OWN provider resource by its own resource_id — an
    // off-box VM via destroyResource; a host resource is left to the docker/reconcile
    // orphan reaper (a stray host child/container is cheap + swept). NEVER the session
    // mirror or the newer runtime's mounts.
    if (adapter && isOffBoxAdapter(adapter) && row.resourceId) {
      await adapter
        .destroyResource(row.resourceId)
        .catch((err) =>
          log.error(
            { runtimeId, resourceId: row.resourceId, err },
            "data-free teardown: destroyResource failed (orphan sweep backstops)"
          )
        )
    }
    // (R6 review-fix) The convergence past the attempt cap ACCEPTS THE LOSS + destroys
    // the VM — so it must TERMINATE this straggler's OWN failed/recovering mounts too.
    // SANDBOX-scoped (never closeSessionFailedMounts, which would wipe a live sibling
    // generation's mounts). Without this the mounts stay failed-recoverable and the
    // periodic recovery sweep re-claims them forever, reconnecting to the now-destroyed
    // VM every tick — an unbounded livelock (the sibling teardown convergence closes its
    // mounts at 2790; this data-free path previously omitted the equivalent).
    await closeSandboxFailedMounts(run, runtimeId).catch((err) =>
      log.error(
        { runtimeId, err },
        "data-free teardown: closing straggler mounts failed"
      )
    )
    const ctx = await loadSessionContext(sessionId, run)
    if (ctx) {
      await revokeSandboxGrants({
        workspaceId: ctx.workspaceId,
        runtimeId,
        actorId: ctx.actorId,
        conversationId: ctx.conversationId,
        executor: run,
      }).catch((err) =>
        log.error(
          { runtimeId, err },
          "data-free teardown: revoke grants failed"
        )
      )
    }
    // (R6 #5) Soft-delete the runtime ONLY when the epoch-fenced terminal write WON —
    // i.e. we still hold the lease. If a concurrent teardown took the lease in the
    // window, casClose no-ops and we must NOT soft-delete (the winner owns it), closing
    // the re-check→CAS TOCTOU.
    const closed = await repo
      .casCloseSandboxAtEpoch(runtimeId, epoch, { state: "closed" }, run)
      .catch(() => false)
    if (closed) {
      await deleteRuntime(row.workspaceId, runtimeId, run).catch((err) =>
        log.error({ runtimeId, err }, "data-free teardown: soft-delete failed")
      )
    }
    unregisterBareDataPlane(runtimeId)
    log.info(
      { sessionId, runtimeId },
      "data-free teardown: converged a stale 'closing' runtime whose session was re-provisioned"
    )
  } finally {
    clearBareDataPlaneClosing(runtimeId)
  }
}

/**
 * P1.5: a bare data-plane dispatch reported `resource_gone` (the sandbox
 * container/process vanished out from under us mid-turn). Flip the sandbox to
 * 'closing' — the state that NEEDS teardown convergence — via the SAME CAS the
 * teardown close-gate uses, so the row stops being treated as live yet a subsequent
 * teardown (the pre-provision stale-mount teardown, the closing reaper, or the
 * turn-end putSessionToIdle) COMMITS whatever survived (a host adapter's mirror still
 * holds the turn's bytes even though the container is gone), CLOSES the mounts,
 * revokes grants, and soft-deletes.
 *
 * (R4 review fix) This function does NO cleanup itself, so it MUST NOT leave the row
 * 'failed': the R4 Link A close-gate CAS matches only provisioning/active/closing, so
 * a 'failed' row made every later teardown BAIL — stranding the still-'active' mounts,
 * which then collided on the partial unique index and broke re-provision FOREVER (plus
 * leaked the runtime + its grants). 'closing' keeps mounts convergeable. CAS so a
 * teardown that already drove the row terminal wins (never resurrect a closed row).
 * Best-effort — the dispatch has already failed and returned its error.
 */
export async function markSandboxResourceGone(
  runtimeId: string,
  run: Executor = repo.defaultDbh()
): Promise<void> {
  const { flipped } = await repo
    .casFlipSandboxClosing(runtimeId, run)
    .catch((err) => {
      log.warn(
        { runtimeId, err },
        "markSandboxResourceGone: CAS flip to 'closing' failed"
      )
      return { flipped: false, epoch: null as bigint | null }
    })
  if (!flipped) {
    log.info(
      { runtimeId },
      "markSandboxResourceGone: row already terminal / owned by a concurrent teardown — no-op"
    )
  }
  // NOTE: this only arms the 'closing' convergence — it destroys nothing itself, so
  // no teardown_epoch lease re-check is needed here (the subsequent teardown holds
  // the lease and fences its own irreversible cluster).
}

interface TeardownOffBoxArgs {
  sessionId: string
  run: Executor
  ctx: SessionContext | null
  mounts: FileMountRow[]
  runtimeId: string
  ref: SandboxRef
  // (#13) narrowed off-box adapter → reconnectDataPlane is called without a `!`.
  adapter: OffBoxBareAdapter
  options: TeardownSandboxOptions
}

/**
 * (R4 §6.3, P0) OFF-BOX teardown — drain → reconnect → PULL → commit → gate-DELETE.
 * The VM is the SOLE store of the turn's work, so it MUST be pulled out BEFORE the
 * DELETE; the DELETE is gated on pull+commit success, and on failure the VM is
 * KEPT (state left 'closing' for the closing reaper's recovery re-pull, §6.5).
 *
 * Ordering rationale (see report): the ORIGINAL live plane is DRAINED (dispose,
 * which awaits our in-flight fs/exec REMOTE CALLS to settle) WITHOUT control.kill.
 * (R6 H-1) The drain is NOT a VM writer-freeze — it bounds only the calls WE issued,
 * not VM-side execution. This deployment's control client exposes no pause/suspend
 * (and pausing a microVM risks suspending envd itself, making the pull unreachable),
 * so a VM process that OUTLIVES its exec call — a detached `nohup &`, or a slow
 * background child — may still write during the PULL. The PULL is therefore a
 * point-in-time snapshot, not a frozen one: a write racing the scan is captured-or-not
 * atomically per file and reconciled by the commit's 3-way merge (never torn), and a
 * write landing after the scan is simply not captured this turn. This residual is
 * bounded by how briefly a teardown runs; there is no cheap active-kill (no
 * selective-signal API — only DELETE, which must follow the pull). The PULL runs on a
 * freshly-RECONNECTED token-bearing transport (never the disposed plane, never a
 * token-less connect).
 */
async function teardownOffBoxSandbox(args: TeardownOffBoxArgs): Promise<void> {
  const { sessionId, run, ctx, mounts, runtimeId, ref, adapter, options } = args

  // ① CLOSE-GATE (non-swallowing, §6.6 #5-A): CAS the row to 'closing' ONLY when it
  // is still non-terminal. A false means the row is already terminal or another
  // teardown owns the lifecycle → ABORT rather than kill+commit under an unset
  // fence (which would violate the R3.8 exactly-one-when-active invariant).
  const { flipped, epoch } = await repo.casFlipSandboxClosing(runtimeId, run)
  if (!flipped || epoch === null) {
    log.warn(
      { sessionId, runtimeId },
      "off-box teardown: close-gate CAS lost (row terminal or a concurrent teardown owns it) — aborting"
    )
    return
  }
  markBareDataPlaneClosing(runtimeId)

  try {
    // ② DRAIN the ORIGINAL live plane (awaitFsIdle/awaitExecIdle live inside
    // dispose) WITHOUT control.kill — settle writers that already passed the gate.
    const livePlane = unregisterBareDataPlane(runtimeId)
    if (livePlane) await livePlane.dispose().catch(() => {})
    const liveHandle = liveSandboxHandles.get(sessionId)
    if (liveHandle) liveSandboxHandles.delete(sessionId)

    // ③ PAUSE — SKIPPED (see doc-comment). ④ RECONNECT + ⑤ PULL + ⑥ COMMIT.
    let pullOk = true
    let commitOk = true
    if (mounts.length > 0) {
      let wsBridge: OffBoxWorkingSetBridge | null = null
      try {
        // Decrypt the persisted creds so reconnect can FALL BACK to them when the
        // deployment's connect does not re-mint (§6.2).
        const persisted =
          (await repo.getBareSandboxForDispatch(runtimeId, run))?.credentials ??
          null
        const rc = await adapter.reconnectDataPlane(ref, {
          persistedCredentials: persisted,
          executor: run,
          workspaceId: ctx?.workspaceId,
        })
        // The reconnect's confined plane is unused here — we drive the raw
        // working-set transport (built from the same token-bearing creds).
        await rc.plane.dispose().catch(() => {})
        wsBridge = adapter.workingSet({
          resourceId: ref.resourceId,
          credentials: rc.credentials,
        })
        // ⑤ PULL each mount VM→mirror(materializedDir) with delete-prune (F1). The
        // off-box bridge's `pull` is type-REQUIRED (#6) — no optional guard.
        for (const mount of mounts) {
          if (mount.materializedDir) {
            const outcome = await wsBridge.pull({ dir: mount.materializedDir })
            // (R6 #3) DURABILITY: if any file could not be read/streamed, the pull did
            // NOT capture the VM's bytes — treat it as a FAILED pull so the ⑦ gate
            // preserves the VM (never delete the sole copy) instead of the R5 behavior
            // that silently lost >10 MiB files.
            if (outcome.unreadable.length > 0) {
              pullOk = false
              log.error(
                {
                  sessionId,
                  runtimeId,
                  mount: mount.id,
                  unreadable: outcome.unreadable,
                },
                "off-box teardown PULL left unreadable file(s) — VM preserved (not durable)"
              )
            }
          }
        }
      } catch (err) {
        pullOk = false
        log.error(
          { sessionId, runtimeId, err },
          "off-box teardown reconnect/pull failed — preserving VM for recovery re-pull"
        )
      } finally {
        // (R4 review fix) release the pull bridge's undici Agent.
        await wsBridge?.dispose?.()
      }

      // ⑥ COMMIT (scan the PULLED mirror = materializedDir) only if the pull
      // succeeded. Same fail-closed commit semantics as the host path.
      if (pullOk) {
        try {
          const commitOverride: Partial<CommitDeps> | undefined =
            options.executor
              ? {
                  dbh: run,
                  loadCtx: (sid) => loadSessionContext(sid, run),
                  runInTx: (fn) => fn(run),
                }
              : undefined
          await commitSpaces(
            sessionId,
            ["conversation", "actor", "actor-conversation"],
            commitOverride
          )
        } catch (err) {
          commitOk = false
          log.error({ sessionId, err }, "off-box teardown commit failed")
        }
      } else {
        commitOk = false
      }
    }

    // ⑦-guard: a 'closing' off-box row RE-DRIVEN by the closing reaper with NO
    // active mounts may still have FAILED mounts pending a recovery re-pull (their
    // materializedDir under sandboxRootFor is the preserved, not-yet-committed
    // work). DELETEing the VM + rm(sandboxRoot) now would destroy it — defer to
    // recoverFailedSandboxMounts (which reconnect→pull→commits, THEN kills).
    if (
      mounts.length === 0 &&
      (await sessionHasFailedRecoverableMounts(run, sessionId))
    ) {
      // (R5 #4 review-fix) Defer for recovery re-pull ONLY while attempts remain.
      // teardown_epoch (== the lease captured at THIS flip) counts close-gate re-
      // drives; once it hits the cap, the keepalive has already stopped and the
      // provider TTL has reclaimed the VM, so the preserved-but-un-pulled work is
      // unrecoverable — converge terminal + ACCEPT THE LOSS loudly instead of
      // re-driving (and renewing) forever.
      if (epoch < BigInt(MAX_OFFBOX_RECOVERY_ATTEMPTS)) {
        log.warn(
          { sessionId, runtimeId, attempt: epoch.toString() },
          "off-box teardown: no active mounts but FAILED recoverable mounts pending — leaving VM + state='closing' for recovery re-pull"
        )
        return
      }
      log.error(
        { sessionId, runtimeId, attempts: epoch.toString() },
        "off-box teardown: recovery attempts EXHAUSTED — converging terminal + ACCEPTING DATA LOSS (VM presumed reclaimed by its provider TTL)"
      )
      await closeSessionFailedMounts(run, sessionId).catch(() => {})
      await rm(sandboxRootFor(sessionId), {
        recursive: true,
        force: true,
      }).catch(() => {})
      await cleanupDirs([sandboxRootFor(sessionId)]).catch(() => {})
      if (ctx) {
        await revokeSandboxGrants({
          workspaceId: ctx.workspaceId,
          runtimeId,
          actorId: ctx.actorId,
          conversationId: ctx.conversationId,
          executor: run,
        }).catch((err) => log.error({ sessionId, err }, "revoke grants failed"))
        const closed = await repo
          .casCloseSandboxAtEpoch(runtimeId, epoch, { state: "failed" }, run)
          .catch(() => false)
        // (R6 #5) soft-delete only when the terminal CAS won (still hold the lease).
        if (closed) {
          await deleteRuntime(ctx.workspaceId, runtimeId, run).catch((err) =>
            log.error({ sessionId, err }, "soft-delete runtime failed")
          )
        }
      }
      return
    }

    // (#6) Re-check the teardown lease BEFORE EITHER terminal branch — the DELETE
    // cluster AND the ⑦-fail mark-mounts-'failed' branch. A concurrent teardown
    // (another replica) that re-flipped this row bumped the epoch past N, so a
    // SUPERSEDED teardown must touch NOTHING and abort (leaving state='closing' for
    // the current owner to converge). CRITICAL that this is NOT gated on
    // pull+commit success: a superseded loser whose pull FAILED *because the winner
    // already DELETEd the shared VM* (pullOk=false) would otherwise fall through to
    // the ⑦-fail branch and clobber the winner's just-'closed' mounts back to
    // 'failed'. The pull+commit above are non-destructive/idempotent, so a loser
    // having run them is harmless. (This must run AFTER the ⑦-guard so a legit
    // failed-recoverable defer still wins.)
    if (!(await stillHoldsTeardownLease(runtimeId, epoch, run))) {
      log.info(
        { sessionId, runtimeId },
        "off-box teardown: superseded (teardown_epoch advanced) — leaving to the current owner (no DELETE, no mount-state change)"
      )
      return
    }

    // ⑦ GATE the DELETE on pull+commit success.
    if (pullOk && commitOk) {
      // Pull+commit durable → NOW DELETE the VM (best-effort; the row goes terminal
      // regardless — a stranded VM is swept by its create() TTL / the orphan sweep).
      try {
        const killHandle = liveHandle ?? (await adapter.connect(ref))
        await killHandle.kill().catch(() => {})
      } catch (err) {
        log.error(
          { sessionId, runtimeId, err },
          "off-box teardown: VM DELETE failed after successful pull+commit (TTL/orphan-sweep backstops)"
        )
      }
      // delete the live mirror dirs (CAS is the source of truth) + close mounts.
      await rm(sandboxRootFor(sessionId), {
        recursive: true,
        force: true,
      }).catch(() => {})
      await cleanupDirs([sandboxRootFor(sessionId)]).catch(() => {})
      for (const mount of mounts) {
        await updateFileMount(run, mount.id, {
          status: "closed",
          closedAt: true,
        }).catch(() => {})
      }
      // revoke grants + terminal state + soft-delete (state already 'closing' from
      // the close-gate, so this satisfies the R3.8 exactly-one-when-active trigger).
      if (ctx) {
        await revokeSandboxGrants({
          workspaceId: ctx.workspaceId,
          runtimeId,
          actorId: ctx.actorId,
          conversationId: ctx.conversationId,
          executor: run,
        }).catch((err) => log.error({ sessionId, err }, "revoke grants failed"))
        // (#6) epoch-fenced terminal write — no-ops if a concurrent teardown took the
        // lease in the window since the re-check (row then stays 'closing' for the
        // reaper to converge; the VM is already gone, so kill is idempotent).
        const closed = await repo
          .casCloseSandboxAtEpoch(runtimeId, epoch, { state: "closed" }, run)
          .catch(() => false)
        // (R6 #5) soft-delete ONLY when the terminal CAS WON (we still hold the lease)
        // — closes the re-check→CAS TOCTOU so a superseded teardown can't soft-delete
        // a runtime the current owner is mid-teardown on.
        if (closed) {
          await deleteRuntime(ctx.workspaceId, runtimeId, run).catch((err) =>
            log.error({ sessionId, err }, "soft-delete runtime failed")
          )
        }
      }
    } else {
      // ⑦-fail: PULL/COMMIT FAILED → KEEP the VM alive (its unpulled bytes are the
      // sole source of truth), mark mounts 'failed' (preserving materializedDir),
      // and LEAVE state='closing' so the closing reaper re-drives recovery (§6.5).
      // NEVER kill / soft-delete here — that would DELETE unpulled agent work.
      const stage = pullOk ? "commit" : "pull"
      for (const mount of mounts) {
        await updateFileMount(run, mount.id, {
          status: "failed",
          errorMessage: `off-box teardown ${stage} failed (VM preserved for recovery re-pull)`,
        }).catch(() => {})
      }
      log.error(
        { sessionId, runtimeId, pullOk, commitOk },
        `off-box teardown ${stage} failed — VM preserved, left state='closing' for the closing reaper`
      )
    }
  } finally {
    // Always clear the in-process close-gate tombstone. The DB state
    // ('closing'/'closed') keeps denying rebuilds thereafter.
    clearBareDataPlaneClosing(runtimeId)
  }
}

/**
 * Teardown (R3.7 REORDERED — no lost write, trigger-safe). The order is now
 * CLOSE-GATE → STOP writer → CONFIRM-DEAD → FINAL commit → cleanup, so:
 *   1. CLOSE-GATE: flip the sandbox OUT of state='active' (→ 'closing') AND set an
 *      in-process bare tombstone BEFORE anything else. This (a) closes the
 *      dispatch window — no new/reused bare plane can start in this process while
 *      we tear down (the DB 'closing' closes the cross-process window), and (b)
 *      satisfies the R3.8 trigger: every subsequent service detach / soft-delete
 *      happens while state is non-'active', so the exactly-one-when-active
 *      invariant is never violated at commit.
 *   2. STOP the writer (kill: bare-plane dispose / local SIGTERM+KILL on identity
 *      match / docker stop+rm) — the plane's own dispose is the in-boundary drain.
 *   3. CONFIRM-DEAD via the R3.4 tristate probe. 'alive' OR 'unknown' ⇒ do NOT
 *      commit-then-delete (that could lose a write to a live process or snapshot a
 *      dir under active write, and would strand a live container). Leave state=
 *      'closing' + preserve dirs/mounts/grants for the reaper, and RETURN.
 *   4. FINAL commit runs ONLY on confirmed 'dead' — so no writer can mutate the dir
 *      after the commit scan (the lost-write the old commit-before-stop order had).
 *   5. cleanup: on commit success delete dirs + close mounts; on failure PRESERVE
 *      dirs + mark mounts 'failed' (uncommitted data is never thrown away). Then
 *      revoke grants + flip state closed/failed + soft-delete the runtime.
 * The in-process tombstone is always cleared in the finally (both branches).
 */
export async function teardownSandbox(
  sessionId: string,
  options: TeardownSandboxOptions = {}
): Promise<void> {
  // ALL reads AND writes on the teardown path run on `run`: the injected
  // executor (crash-recovery WRITE path / reaper test) or the top-level db in
  // prod. Threading it through the reads too (loadSessionContext,
  // getActiveMountsForSession, the commit's loadCtx) is load-bearing — a test on
  // a single rolled-back connection can only see its own uncommitted session +
  // mounts, and without it the grant/runtime terminal block below is skipped.
  const run = options.executor ?? repo.defaultDbh()

  // (R5 #3) When the caller (the closing reaper) targets a SPECIFIC runtime, and a
  // NEWER live sandbox already owns the session (re-provisioned while this 'closing'
  // straggler lingered), converge the straggler DATA-FREE — never fall through to the
  // session-scoped resolution below, which would grab the NEW runtime's mounts/handle/
  // mirror and kill/wipe/commit IT (the design-review wrong-VM hazard).
  if (options.runtimeId) {
    if (
      await repo.sessionHasNewerLiveSandbox(sessionId, options.runtimeId, run)
    ) {
      await teardownStaleRuntimeDataFree(sessionId, options.runtimeId, run)
      return
    }
  }

  const ctx = await loadSessionContext(sessionId, run)
  const mounts = await getActiveMountsForSession(run, sessionId)

  // Resolve the owning runtime id. When the caller pinned a runtimeId (#3), that is
  // authoritative (bypasses the mounts / createdAt-DESC resolver — the wrong-VM
  // source). Otherwise: from mounts OR (R3.5(D) mount-less sandbox) the by-session
  // control resolver, so a mount-less non-terminal sandbox is still reapable. A
  // session with NO mounts AND no owning row is a true no-op.
  let runtimeId = options.runtimeId || runtimeIdFromMounts(mounts) || null
  if (!runtimeId) {
    runtimeId =
      (await repo.getSandboxBySessionForControl(sessionId, run))?.id ?? null
  }
  if (mounts.length === 0 && !runtimeId) return

  // (R4 §6.3, P0) OFF-BOX teardown fork. An off-box VM is the SOLE store of the
  // turn's work — it must be PULLED before the VM is DELETEd. Resolve the owning
  // adapter (row-driven) and, when it is off-box, hand off to the
  // drain→reconnect→PULL→commit→gate-DELETE ordering. Host adapters (compute-only,
  // bytes in the host dir throughout) keep the kill-then-commit order below.
  // adapterForRow is wrapped so an unknown/legacy tag can't throw — it falls
  // through to the host path (which resolves its own connect-only adapter).
  if (runtimeId) {
    // (R6 #5) resolve the ref from the PINNED runtime so the reconnect/PULL/DELETE
    // targets exactly the runtime we flipped, never a newer session sandbox.
    const offBoxRef = await buildSandboxRefFromSandboxRow(
      mounts,
      run,
      sessionId,
      runtimeId
    )
    if (offBoxRef) {
      let offBoxAdapter: SandboxAdapter | null = null
      try {
        offBoxAdapter = adapterForRow(offBoxRef.adapter, offBoxRef.mode)
      } catch {
        offBoxAdapter = null
      }
      if (offBoxAdapter && isOffBoxAdapter(offBoxAdapter)) {
        await teardownOffBoxSandbox({
          sessionId,
          run,
          ctx,
          mounts,
          runtimeId,
          ref: offBoxRef,
          adapter: offBoxAdapter,
          options,
        })
        return
      }
    }
  }

  // ① CLOSE-GATE (R3.7 step 1): state OUT of 'active' + in-process tombstone,
  // BEFORE stopping the writer. Deny same-process bare dispatch (tombstone) +
  // cross-process rebuild (DB 'closing'); satisfy the R3.8 exactly-one-when-active
  // invariant for every write below.
  // (R4 §3.4 #5 Link A) The fence-lay write is a CAS that must NOT be swallowed: if
  // it flips 0 rows the row already went terminal (closed/failed) — another teardown
  // / reaper owns the lifecycle and ALREADY closed this row's mounts (every terminal
  // transition does) — so BAIL rather than kill+commit under an unset fence. (A
  // 'closing'→'closing' self-flip returns true, so the closing-retry reaper still
  // re-drives an in-progress teardown.)
  // (#6) The teardown LEASE captured at the close-gate flip. Non-null whenever
  // runtimeId is truthy and we pass the gate below; re-checked before the
  // irreversible tail so a concurrent teardown that took the lease aborts this one.
  let teardownEpoch: bigint | null = null
  if (runtimeId) {
    let flip: { flipped: boolean; epoch: bigint | null }
    try {
      flip = await repo.casFlipSandboxClosing(runtimeId, run)
    } catch (err) {
      // A transient DB error leaves the fence state UNKNOWN — do NOT proceed to
      // kill+commit under an unset fence; bail so the closing reaper / reconcile
      // re-drives on a later pass.
      log.error(
        { sessionId, runtimeId, err },
        "teardown: close-gate CAS threw — bailing (retry next reaper pass)"
      )
      return
    }
    if (!flip.flipped || flip.epoch === null) {
      log.info(
        { sessionId, runtimeId },
        "teardown: close-gate CAS flipped 0 rows (already terminal / owned elsewhere) — bailing without kill/commit"
      )
      return
    }
    teardownEpoch = flip.epoch
    markBareDataPlaneClosing(runtimeId)
  }

  try {
    // ② STOP the writer + ③ CONFIRM-DEAD (R3.7 steps 2-4). Prefer the in-process
    // handle (keyed by sessionId); else rebuild a SandboxRef via the STATE-AGNOSTIC
    // control resolver (by explicit sessionId, so a mount-less sandbox resolves)
    // and reconnect via the SAME adapter that created it. kill() disposes the bare
    // plane (aborting its exec children — the in-boundary drain) / SIGTERM+KILLs a
    // local child on identity match / docker stop+rm. The R3.4 tristate probe then
    // decides: only a CONFIRMED 'dead' runtime proceeds to commit+delete.
    const liveHandle = liveSandboxHandles.get(sessionId)
    let stillAlive = false
    if (liveHandle) {
      await liveHandle.kill().catch(() => {})
      // R3.4: shield on 'alive' OR 'unknown' (a torn/failed probe must NOT lead to
      // deleting the sole tracking record of a possibly-live runtime).
      const live = await liveHandle
        .probeLiveness()
        .catch((): SandboxLiveness => "unknown")
      stillAlive = live !== "dead"
      if (!stillAlive) liveSandboxHandles.delete(sessionId)
    } else {
      // (R6 #5) target the PINNED runtime (runtimeId is authoritative here).
      const ref = await buildSandboxRefFromSandboxRow(
        mounts,
        run,
        sessionId,
        runtimeId ?? undefined
      )
      if (ref) {
        try {
          const adapter = adapterForKind(ref)
          const handle = await adapter.connect(ref)
          await handle.kill()
          const live = await handle
            .probeLiveness()
            .catch((): SandboxLiveness => "unknown")
          stillAlive = live !== "dead"
        } catch (err) {
          log.error(
            { sessionId, adapter: ref.adapter, err },
            "teardown could not kill runtime via adapter"
          )
          // Could not even connect/kill → possibly-alive → leave for the reaper.
          stillAlive = true
        }
      }
    }

    // ③ (R3.4/R3.7): survived the kill OR liveness UNKNOWN → do NOT commit-then-
    // delete. State is already 'closing' (still reconcile-visible); PRESERVE
    // dirs/mounts/grants so reconcileSandboxes retries the whole teardown next
    // startup. (For docker the label reaper backstops a genuinely-wedged
    // container; for local on a non-Linux host an unverifiable pid stays 'closing'
    // — the accepted PID-reuse-safe trade-off.)
    if (stillAlive) {
      log.warn(
        { sessionId, runtimeId },
        "teardown: runtime still alive/unknown after kill — left state='closing' for the reaper (tracking + live dirs preserved)"
      )
      return
    }

    // ④ FINAL commit (R3.7 step 5) — now that the writer is CONFIRMED dead, commit
    // all dirty spaces. No writer can mutate the dir past this point, so no write
    // is lost (the bug the old commit-before-stop order carried). Skipped when
    // there are no mounts (a mount-less orphan sandbox).
    let commitOk = true
    let commitError: unknown = null
    if (mounts.length > 0) {
      try {
        const commitOverride: Partial<CommitDeps> | undefined = options.executor
          ? {
              dbh: run,
              loadCtx: (sid) => loadSessionContext(sid, run),
              runInTx: (fn) => fn(run),
            }
          : undefined
        await commitSpaces(
          sessionId,
          ["conversation", "actor", "actor-conversation"],
          commitOverride
        )
      } catch (err) {
        commitOk = false
        commitError = err
        log.error({ sessionId, err }, "teardown commit failed")
      }

      if (!commitOk) {
        // Commit failed → PRESERVE the live dirs. Mark mounts 'failed' (keeping
        // materialized_dir) so the data can be recovered/retried later.
        const message =
          commitError instanceof Error
            ? commitError.message
            : String(commitError)
        for (const mount of mounts) {
          await updateFileMount(run, mount.id, {
            status: "failed",
            errorMessage: `teardown commit failed (live dir preserved at ${mount.materializedDir}): ${message}`,
          }).catch(() => {})
        }
        log.error(
          { sessionId, sandboxRoot: sandboxRootFor(sessionId) },
          "teardown commit failed — preserved live dirs for recovery"
        )
      }
    }

    // (#6) Re-check the teardown lease RIGHT BEFORE the irreversible tail (rm the
    // live dirs + close mounts + terminal state + soft-delete). commitSpaces above is
    // non-destructive (re-scanning the same mirror is idempotent), so a superseded
    // teardown having committed is harmless; but the rm + terminal writes must be
    // single-owner. If a concurrent teardown/reaper took the lease (epoch != N) we
    // ABORT here, leaving state='closing' + the live dirs for that owner — critically
    // preventing a stale loser from rm'ing the dir out from under the winner's commit,
    // then stamping 'failed' over the winner's 'closed'. (No fence was laid for a
    // runtime-less orphan, so it keeps its unfenced tail.)
    if (
      runtimeId &&
      teardownEpoch !== null &&
      !(await stillHoldsTeardownLease(runtimeId, teardownEpoch, run))
    ) {
      log.info(
        { sessionId, runtimeId },
        "teardown: superseded (teardown_epoch advanced) before the destructive tail — leaving to the current owner"
      )
      return
    }

    if (mounts.length > 0 && commitOk) {
      // delete the live dirs (CAS is the source of truth; dirs are scratch).
      await rm(sandboxRootFor(sessionId), {
        recursive: true,
        force: true,
      }).catch(() => {})
      await cleanupDirs([sandboxRootFor(sessionId)]).catch(() => {})
      for (const mount of mounts) {
        await updateFileMount(run, mount.id, {
          status: "closed",
          closedAt: true,
        }).catch(() => {})
      }
    }

    // ⑤ revoke grants + flip the sandbox row terminal + ⑥ soft-delete the runtime
    // (keeps children for audit). CRITICAL (R3.8): state is already 'closing'
    // (non-'active') from the CLOSE-GATE, so this terminal flip + soft-delete
    // satisfies the exactly-one-when-active trigger. The runtime is per-session and
    // can't be reused, so it's removed even on a failed commit.
    //
    // ctx is GUARANTEED non-null whenever runtimeId resolved: both resolvers above
    // are session-keyed (runtimeIdFromMounts / getSandboxBySessionForControl match on
    // sandboxes.session_id = sessionId), and sandboxes.session_id is ON DELETE SET
    // NULL — so a purged session NULLs session_id, which makes the sandbox
    // unresolvable here at all (and drops it from reconcile's session_id candidate
    // list) rather than reaching this block with a null ctx. loadSessionContext
    // therefore always finds the row. (Verified against the schema FKs — do not add a
    // no-ctx branch; it would be unreachable.)
    if (ctx && runtimeId) {
      await revokeSandboxGrants({
        workspaceId: ctx.workspaceId,
        runtimeId,
        actorId: ctx.actorId,
        conversationId: ctx.conversationId,
        executor: run,
      }).catch((err) => log.error({ sessionId, err }, "revoke grants failed"))
      // (#6) epoch-fenced terminal write when a lease was laid (runtimeId path always
      // lays one). No-ops if a concurrent teardown took the lease in the window since
      // the re-check above → the row stays 'closing' for that owner to converge,
      // instead of this teardown stamping a stale terminal state.
      const terminalState = commitOk ? "closed" : "failed"
      // (R6 #5) soft-delete only when the terminal write LANDED under our lease. With a
      // lease, that is the epoch CAS winning; without one (a runtime-less orphan lays no
      // lease), the plain write always lands.
      let terminalWon = true
      if (teardownEpoch !== null) {
        terminalWon = await repo
          .casCloseSandboxAtEpoch(
            runtimeId,
            teardownEpoch,
            { state: terminalState },
            run
          )
          .catch(() => false)
      } else {
        await repo
          .updateSandboxRow(runtimeId, { state: terminalState }, run)
          .catch(() => {})
      }
      if (terminalWon) {
        await deleteRuntime(ctx.workspaceId, runtimeId, run).catch((err) =>
          log.error({ sessionId, err }, "soft-delete runtime failed")
        )
      }
    }
  } finally {
    // R3.7: always clear the in-process close-gate tombstone (both the preserve
    // and terminal branches). The DB state='closing'/'closed' keeps denying
    // rebuilds thereafter, so clearing the in-memory set is safe.
    if (runtimeId) clearBareDataPlaneClosing(runtimeId)
  }
}
