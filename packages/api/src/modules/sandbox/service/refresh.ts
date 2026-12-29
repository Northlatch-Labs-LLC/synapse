// Turn-start refresh for multi-writer sandbox spaces.

import type { DirSyncResult } from "@synapse/device-runtime"
import type { Executor } from "../repo.js"
import * as repo from "../repo.js"
import {
  updateFileMount,
  getActiveMountsForSession,
  getFileSpace,
  getSnapshotManifestSha,
} from "../space.js"
import { syncDir, applyHeadForConflicts } from "../materialize.js"
import {
  toConflictSidecarRef,
  type ConflictSidecarRef,
  type PendingRefreshConflicts,
} from "../pending-conflicts.js"
import { log, sessionSandboxIsOffBox } from "./shared.js"

const recordPendingRefreshConflictsOn = repo.recordPendingRefreshConflictsOn

export interface RefreshDeps {
  dbh: Executor
  runInTx: <T>(fn: (tx: Executor) => Promise<T>) => Promise<T>
  sync: (input: {
    dir: string
    baseManifestSha256?: string
    toManifestSha256: string
    deferConflictApply?: boolean
  }) => Promise<DirSyncResult>
  /** Phase 2 of a deferred refresh (R12-1): apply head at the conflict paths
   * after the pending record is durably persisted. */
  applyHead: (input: {
    dir: string
    toManifestSha256: string
    paths: string[]
  }) => Promise<void>
}

function defaultRefreshDeps(): RefreshDeps {
  return {
    dbh: repo.defaultDbh(),
    runInTx: (fn) => repo.runInTx(fn),
    sync: syncDir,
    applyHead: applyHeadForConflicts,
  }
}

/**
 * Turn-start refresh: 3-way merge each multi-writer space's (/conversation,
 * /actor) new head into the live dir without unmounting, then advance the
 * mount's base_snapshot_id to the merged-in head. /actor-conversation is single
 * writer — not refreshed.
 *
 * Returns, per subpath: the deferred conflict paths (head won the live path;
 * the agent must reconcile) and the actual sidecar paths written (agent-visible
 * VFS paths where each conflicting file's pre-conflict local copy was preserved
 * — file/symlink conflicts only). The caller surfaces both to the agent.
 *
 * Per-mount isolation: each mount's refresh is independent. If one mount's
 * syncDir fails — either by returning `incomplete` (the helper stopped mid-way
 * but the partial sidecars are valid, round-9 #2) or by throwing outright — we
 * record it in `syncFailuresBySubpath`, surface any sidecars already written,
 * leave that mount's base UNadvanced (so next turn re-runs the merge and
 * self-heals), and CONTINUE with the other mounts — so a failure in one space
 * never discards the already-computed conflict notices of a space that refreshed
 * cleanly (round-8 follow-up + round-9 #2).
 */
export async function refreshSpaces(
  sessionId: string,
  depsOverride?: Partial<RefreshDeps>
): Promise<PendingRefreshConflicts> {
  const deps: RefreshDeps = { ...defaultRefreshDeps(), ...depsOverride }
  const mounts = await getActiveMountsForSession(deps.dbh, sessionId)
  // (R6 #2) For an OFF-BOX mount the mirror is a STAGING area — the actor works in the
  // remote VM, not the mirror, and the VM is pulled ONLY at teardown. Advancing the
  // mount base to a concurrently-committed head H2 here (without re-pushing the VM)
  // makes the teardown pull's stale VM bytes look like a LOCAL edit vs H2 and SILENTLY
  // OVERWRITE the other actor's commit, no conflict. So refresh is a NO-OP for off-box:
  // leave base = the pushed snapshot; the teardown pull→commit then does a correct
  // 3-way merge (base=H, latest=Hn, working=VM) that surfaces the concurrent change as
  // a real conflict + sidecar. (Do NOT re-push the refreshed head into the VM — that
  // would clobber the actor's uncommitted VM work, the reason Option B avoids it.)
  if (await sessionSandboxIsOffBox(sessionId, deps.dbh)) {
    return {
      deferredConflictsBySubpath: {},
      sidecarsBySubpath: {},
      syncFailuresBySubpath: {},
    }
  }
  const deferredConflictsBySubpath: Record<string, string[]> = {}
  const sidecarsBySubpath: Record<string, ConflictSidecarRef[]> = {}
  const syncFailuresBySubpath: Record<string, string> = {}
  for (const mount of mounts) {
    if (mount.mountSubpath === "actor-conversation") continue
    if (!mount.materializedDir) continue

    try {
      const space = await getFileSpace(deps.dbh, mount.fileSpaceId)
      const head = space?.currentSnapshotId ?? null
      if (!head || head === mount.baseSnapshotId) continue // nothing new

      const headManifest = await getSnapshotManifestSha(deps.dbh, head)
      if (!headManifest) continue
      const baseManifest = mount.baseSnapshotId
        ? await getSnapshotManifestSha(deps.dbh, mount.baseSnapshotId)
        : null

      // R12-1: DEFER the head-overwrite of conflicting live paths. The sync
      // writes the recoverable sidecars + applies non-conflicting incoming
      // changes, but leaves each conflicting live path holding the agent's copy.
      // We then durably persist the pending record, apply head, and only then
      // advance base — so a failure before the live path is overwritten leaves
      // working != head and the next turn re-derives the conflict (no silent
      // loss of the notice).
      const sync = await deps.sync({
        dir: mount.materializedDir,
        baseManifestSha256: baseManifest ?? undefined,
        toManifestSha256: headManifest,
        deferConflictApply: true,
      })
      if (sync.deferred_conflicts.length > 0) {
        deferredConflictsBySubpath[mount.mountSubpath] = sync.deferred_conflicts
      }
      // Surface every sidecar the helper actually wrote — INCLUDING when the
      // sync stopped early (round-9 #2). The Rust paths are mount-relative
      // (original = the real tree path, sidecar = a flat hashed leaf under
      // .synapse-conflicts); prefix both with the mount subpath to make them
      // agent-visible. `kind` distinguishes a readable-bytes file sidecar from a
      // readable-JSON symlink sidecar (round-10 #3). `contentSha`/`target` carry
      // the CAS-durable recovery payload (round-11 #1) so the sidecar can be
      // re-materialized after teardown.
      const mountSidecars: ConflictSidecarRef[] = sync.conflict_sidecars.map(
        (c) => toConflictSidecarRef(c, mount.mountSubpath)
      )
      if (mountSidecars.length > 0) {
        sidecarsBySubpath[mount.mountSubpath] = mountSidecars
      }
      if (sync.incomplete) {
        // The helper STOPPED EARLY on a per-path failure: the live dir is only
        // partially synced (no valid new base), so do NOT advance base — leaving
        // head!=base re-runs the sync next turn and self-heals (round-8
        // fail-closed). But the sidecars written before the stop ARE surfaced
        // above, so the agent still learns where its preserved copies are
        // (round-9 #2: don't orphan an already-written sidecar).
        syncFailuresBySubpath[mount.mountSubpath] = sync.incomplete
        log.error(
          `[sandbox] refresh sync incomplete for mount ${mount.id} (${mount.mountSubpath}); base left unadvanced for next-turn retry: ${sync.incomplete}`
        )
        continue
      }
      // R12-1 ordering (durable BEFORE destructive): for a conflicted mount,
      //   (1) persist the pending record durably (the notice + sidecar pointers),
      //   (2) apply head to the conflict live paths (now safe — record is durable),
      //   (3) advance base.
      // A failure at (1) leaves base unadvanced AND the live conflict path still
      // the agent's copy → next turn re-derives the conflict. A failure at (2)
      // leaves base unadvanced + record durable → next turn re-derives and
      // re-applies. A failure at (3) leaves live==head but base==old → next turn
      // re-syncs (working==head, no new conflict) and advances base; idempotent.
      // Non-conflicting incoming changes were already applied by the sync above.
      if (sync.deferred_conflicts.length > 0 || mountSidecars.length > 0) {
        // (1) durable record FIRST.
        await deps.runInTx((txq) =>
          recordPendingRefreshConflictsOn(txq, sessionId, {
            deferredConflictsBySubpath:
              sync.deferred_conflicts.length > 0
                ? { [mount.mountSubpath]: sync.deferred_conflicts }
                : {},
            sidecarsBySubpath:
              mountSidecars.length > 0
                ? { [mount.mountSubpath]: mountSidecars }
                : {},
          })
        )
        // (2) NOW overwrite the conflicting live paths with head.
        if (sync.deferred_conflicts.length > 0) {
          await deps.applyHead({
            dir: mount.materializedDir,
            toManifestSha256: headManifest,
            paths: sync.deferred_conflicts,
          })
        }
        // (3) advance base last.
        await updateFileMount(deps.dbh, mount.id, { baseSnapshotId: head })
      } else {
        // No conflict on this mount → the sync already applied everything; just
        // advance base.
        await updateFileMount(deps.dbh, mount.id, { baseSnapshotId: head })
      }
    } catch (err) {
      // The helper threw outright (e.g. an RPC/spawn error before any partial
      // result) — the live dir may be partially synced and base is NOT advanced.
      // Record the failure so the caller can tell the agent this space's view is
      // stale, and so commit skips it this turn; next turn re-runs the merge from
      // the same base and self-heals. CONTINUE so other mounts still refresh +
      // surface notices.
      const msg = err instanceof Error ? err.message : String(err)
      syncFailuresBySubpath[mount.mountSubpath] = msg
      log.error(
        { err },
        `[sandbox] refresh sync failed for mount ${mount.id} (${mount.mountSubpath}); base left unadvanced for next-turn retry`
      )
    }
  }
  const result: PendingRefreshConflicts = {
    deferredConflictsBySubpath,
    sidecarsBySubpath,
    syncFailuresBySubpath,
  }
  return result
}
