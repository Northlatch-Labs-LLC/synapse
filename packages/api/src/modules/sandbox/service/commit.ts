// Sandbox space commits, pending-conflict re-exports, and sidecar restoration.

import type { Executor } from "../repo.js"
import * as repo from "../repo.js"
import {
  updateFileMount,
  getActiveMountsForSession,
  getFileSpace,
  ensureContentBlob,
  appendSnapshot,
  getSnapshotManifestSha,
  type MountSubpath,
  type FileMountRow,
} from "../space.js"
import {
  scanCommitDir,
  syncDir,
  applyHeadForConflicts,
  restoreSidecar,
} from "../materialize.js"
import {
  type SidecarRestoreFailure,
  type SidecarRestoreFailureReason,
} from "../model.js"
import {
  isSidecarPathUnroutable,
  parseSidecarRoute,
  toConflictSidecarRef,
  type ConflictSidecarRef,
  type PendingCommitConflict,
  type PendingRefreshConflicts,
} from "../pending-conflicts.js"
import {
  SandboxServiceError,
  loadSessionContext,
  log,
  type SessionContext,
} from "./shared.js"

export interface CommitResult {
  /** subpath → new snapshot id (only spaces that produced a new snapshot). */
  snapshotIdBySubpath: Record<string, string>
  /** subpath → conflict paths surfaced (per-file isolation). */
  conflictsBySubpath: Record<string, string[]>
  /**
   * subpath → sidecars the post-commit reconcile preserved (original VFS path →
   * sidecar path + kind). The agent's pre-conflict copy of each lost file lives
   * here, so the next-turn notice can point at it instead of claiming the work
   * was simply lost (round-7 #C).
   */
  sidecarsBySubpath: Record<string, ConflictSidecarRef[]>
}

/**
 * Test seam for the commit path (round-8 follow-up: lets the loss-safety-
 * critical reconcile-failure / head-race branches be driven at the function
 * level). Defaults bind to production globals. A test injects a real test-DB
 * executor + a matching `runInTx` (so the inner FOR UPDATE/appendSnapshot runs
 * on the SAME pinned connection, no nested BEGIN), and can stub `reconcile` to
 * deterministically force a reconcile failure.
 */
export interface CommitDeps {
  /** Executor for non-transactional reads/updates (default: top-level db). */
  dbh: Executor
  /** Run `fn` in a DB transaction (default: the global `transaction` helper). */
  runInTx: <T>(fn: (tx: Executor) => Promise<T>) => Promise<T>
  /**
   * Resolve the session's workspace/conversation/actor (default: global kysely
   * db). Injected so a test on a single pinned/rolled-back connection can see
   * its own uncommitted session row.
   */
  loadCtx: (sessionId: string) => Promise<SessionContext | null>
  /**
   * Reconcile the live dir to a committed manifest (head-wins + sidecar losers),
   * DEFERRING the destructive head-overwrite of the conflicting live paths so the
   * caller can durably persist the pending record FIRST (P1 durable-before-
   * destructive, mirroring refresh's R12-1).
   *
   * Returns `{ ok, sidecars, deferredConflicts }`: `ok` = the reconcile applied
   * cleanly up to (but not including) the deferred conflict overwrites — i.e. the
   * non-conflicting incoming bytes landed and every loser was sidecar'd, so once
   * the record is durable the caller may safely apply head + advance base.
   * `sidecars` = every preserved copy written, surfaced to the agent EVEN WHEN
   * ok=false (round-9 #2: a sidecar written before a mid-way failure must not be
   * orphaned). `deferredConflicts` = the live paths still holding the agent's
   * pre-conflict copy (NOT yet overwritten with head) — the caller passes these
   * to `applyHead` AFTER persisting. When ok=false the caller MUST NOT apply head
   * or advance base (round-7 #A self-heal). Default drives the real fs-helper via
   * syncDir with deferConflictApply.
   */
  reconcile: (
    mount: FileMountRow,
    baseManifestSha: string | null,
    committedManifestSha: string,
    hadConflicts: boolean
  ) => Promise<{
    ok: boolean
    sidecars: ConflictSidecarRef[]
    deferredConflicts: string[]
  }>
  /**
   * Phase 2 of a deferred commit reconcile (P1): overwrite the live conflict
   * `paths` with the committed manifest's version AFTER the pending record is
   * durably persisted. Until this runs the conflict paths hold the agent's copy,
   * so a persist failure self-heals (next turn re-derives the conflict). Default
   * drives the real fs-helper via applyHeadForConflicts.
   */
  applyHead: (
    mount: FileMountRow,
    committedManifestSha: string,
    paths: string[]
  ) => Promise<void>
}

export function defaultCommitDeps(): CommitDeps {
  return {
    dbh: repo.defaultDbh(),
    runInTx: (fn) => repo.runInTx(fn),
    loadCtx: loadSessionContext,
    reconcile: async (
      mount,
      baseManifestSha,
      committedManifestSha,
      hadConflicts
    ) => {
      if (!hadConflicts)
        return { ok: true, sidecars: [], deferredConflicts: [] }
      try {
        // P1: DEFER the head-overwrite of the conflict live paths. The sync
        // writes the recoverable sidecars + applies non-conflicting incoming
        // bytes, but leaves each conflicting live path holding the agent's copy.
        // The caller persists the pending record, THEN calls applyHead, THEN
        // advances base — so a persist failure leaves working != committed and
        // the next turn re-derives the conflict (no silent loss).
        const res = await syncDir({
          dir: mount.materializedDir!,
          baseManifestSha256: baseManifestSha ?? undefined,
          toManifestSha256: committedManifestSha,
          deferConflictApply: true,
        })
        const sidecars = res.conflict_sidecars.map((c) =>
          toConflictSidecarRef(c, mount.mountSubpath)
        )
        if (res.incomplete) {
          // Partial reconcile: surface the sidecars written so far, but signal
          // NOT-ok so the caller leaves base unadvanced (round-9 #2 + round-7 #A)
          // and never applies head.
          log.error(
            `[sandbox] post-commit reconcile incomplete for mount ${mount.id}: ${res.incomplete}`
          )
          return { ok: false, sidecars, deferredConflicts: [] }
        }
        return { ok: true, sidecars, deferredConflicts: res.deferred_conflicts }
      } catch (err) {
        log.error(
          { err },
          `[sandbox] post-commit reconcile failed for mount ${mount.id}`
        )
        return { ok: false, sidecars: [], deferredConflicts: [] }
      }
    },
    applyHead: async (mount, committedManifestSha, paths) => {
      await applyHeadForConflicts({
        dir: mount.materializedDir!,
        toManifestSha256: committedManifestSha,
        paths,
      })
    },
  }
}

/**
 * Commit dirty spaces. `which` selects subpaths (default: the multi-writer
 * spaces /conversation + /actor; teardown also commits /actor-conversation).
 * scan+ingest runs OUTSIDE the DB row lock (slow); the short locked txn just
 * re-checks head + appends the snapshot, re-scanning if head moved.
 */
export async function commitSpaces(
  sessionId: string,
  which?: MountSubpath[],
  depsOverride?: Partial<CommitDeps>
): Promise<CommitResult> {
  const deps: CommitDeps = { ...defaultCommitDeps(), ...depsOverride }
  const ctx = await deps.loadCtx(sessionId)
  if (!ctx) throw new SandboxServiceError(`session ${sessionId} not found`, 404)
  const mounts = await getActiveMountsForSession(deps.dbh, sessionId)
  const subpaths = which ?? ["conversation", "actor"]
  const out: CommitResult = {
    snapshotIdBySubpath: {},
    conflictsBySubpath: {},
    sidecarsBySubpath: {},
  }

  for (const mount of mounts) {
    if (!subpaths.includes(mount.mountSubpath)) continue
    if (!mount.materializedDir) continue

    const result = await commitOneMount(ctx.workspaceId, sessionId, mount, deps)
    if (result.snapshotId) {
      out.snapshotIdBySubpath[mount.mountSubpath] = result.snapshotId
    }
    if (result.conflicts.length > 0) {
      out.conflictsBySubpath[mount.mountSubpath] = result.conflicts
    }
    if (result.sidecars.length > 0) {
      out.sidecarsBySubpath[mount.mountSubpath] = result.sidecars
    }
  }
  // P1: the pending commit conflict is now persisted PER-MOUNT inside
  // commitOneMount — BEFORE the destructive head-overwrite of the deferred
  // conflict live paths and the base-advance (durable-before-destructive,
  // mirroring refresh's R12-1). So there is no longer an end-of-commitSpaces
  // persist here: doing it after reconcile already overwrote the live loser +
  // advanced base would re-open the very gap this fix closes (a persist failure
  // after base advanced silently loses the notice, since next turn head==base).
  // A persist failure inside commitOneMount propagates out of this function, so
  // teardown's commit still fail-closes and preserves the live dir (R12-2).
  return out
}

/**
 * Stash turn-end commit conflicts on the session for the next turn to surface.
 * MERGES with any already-pending conflicts (union by subpath: deduped paths +
 * deduped sidecars) rather than replacing — otherwise a still-undelivered notice
 * from a turn whose actorThink threw (so it wasn't cleared) would be clobbered by
 * a new conflict. Each subpath carries both the lost paths and the sidecars where
 * the agent's pre-conflict copy was preserved (round-7 #C). The read-merge-write
 * core (FOR UPDATE on the injected runInTx) lives in repo.ts.
 */
const recordPendingCommitConflicts = repo.recordPendingCommitConflicts

/**
 * Read (WITHOUT clearing) any commit conflicts stashed by a previous turn's
 * teardown/commit. At-least-once delivery: the caller surfaces these to the
 * agent, then calls clearPendingCommitConflicts ONLY after the model has
 * actually consumed them (post-actorThink), so a crash in between re-delivers
 * rather than drops the notice. (DB read lives in repo.ts; re-exported here so
 * index.ts / the session-thinking worker keep importing it from this module.)
 */
export const peekPendingCommitConflicts = repo.peekPendingCommitConflicts

/** Clear the stashed commit conflicts (after the agent has consumed them). */
export const clearPendingCommitConflicts = repo.clearPendingCommitConflicts

/**
 * Read (WITHOUT clearing) refresh conflicts stashed by a previous turn whose
 * notice the actor may not have consumed (at-least-once delivery, round-10 #1).
 * Returns the persisted deferred paths + sidecars (NOT syncFailures — those are
 * recomputed fresh each turn). The caller clears only after actorThink returns.
 * (DB read lives in repo.ts; re-exported here for index.ts / the worker.)
 */
export const peekPendingRefreshConflicts = repo.peekPendingRefreshConflicts

/** Clear the stashed refresh conflicts (after the agent has consumed them). */
export const clearPendingRefreshConflicts = repo.clearPendingRefreshConflicts

/**
 * Re-materialize every durable pending conflict sidecar (commit + refresh) into
 * the freshly-provisioned live dirs (round-11 #1). The pending notices reference
 * `/<subpath>/.synapse-conflicts/<hash>` paths that a prior teardown deleted;
 * rebuild each from its CAS-durable payload so the agent-visible path resolves
 * again. Best-effort per sidecar — an unroutable sidecar path is skipped with a
 * warning (marked permanent) rather than failing provision.
 */
export async function restorePendingSidecars(
  sessionId: string,
  mounts: FileMountRow[]
): Promise<{ ok: boolean; failedSidecars: SidecarRestoreFailure[] }> {
  return restorePendingSidecarsImpl(sessionId, mounts, {
    peekCommit: peekPendingCommitConflicts,
    peekRefresh: peekPendingRefreshConflicts,
  })
}

/**
 * Testable core of restorePendingSidecars: peek functions injected so a test can
 * drive it on a pinned/rolled-back connection without the heavyweight
 * provisionSandbox pairing/spawn path. Exported for unit coverage (round-11 #1).
 */
export async function restorePendingSidecarsImpl(
  sessionId: string,
  mounts: Pick<FileMountRow, "mountSubpath" | "materializedDir">[],
  deps: {
    peekCommit: (s: string) => Promise<Record<string, PendingCommitConflict>>
    peekRefresh: (
      s: string
    ) => Promise<
      Pick<
        PendingRefreshConflicts,
        "deferredConflictsBySubpath" | "sidecarsBySubpath"
      >
    >
  }
): Promise<{ ok: boolean; failedSidecars: SidecarRestoreFailure[] }> {
  const dirBySubpath = new Map<string, string>()
  for (const m of mounts) {
    if (m.materializedDir) dirBySubpath.set(m.mountSubpath, m.materializedDir)
  }

  // Collect EVERY pending sidecar ref up front (deduped by leaf). Even if there
  // are no live mount dirs this provision we must know the full set so a
  // whole-restore failure can mark them all unrestored (P2) rather than silently
  // treating them as delivered.
  const commit = await deps.peekCommit(sessionId)
  const refresh = await deps.peekRefresh(sessionId)
  const allRefs: ConflictSidecarRef[] = [
    ...Object.values(commit).flatMap((c) => c.sidecars),
    ...Object.values(refresh.sidecarsBySubpath).flat(),
  ]
  if (allRefs.length === 0) return { ok: true, failedSidecars: [] }

  // Dedup by sidecar leaf (the same preserved copy may appear in both stores or
  // multiple subpath entries); restore each once.
  const seen = new Set<string>()
  const failedSidecars: SidecarRestoreFailure[] = []
  const fail = (sidecar: string, reason: SidecarRestoreFailureReason) =>
    failedSidecars.push({ sidecar, reason })
  for (const ref of allRefs) {
    if (seen.has(ref.sidecar)) continue
    seen.add(ref.sidecar)
    // Intrinsic (mount-INDEPENDENT) unroutability FIRST: a ref whose own sidecar
    // path isn't a safe /<mount>/.synapse-conflicts/<flat-leaf> can never be
    // written, so it is PERMANENT regardless of mount state (the payload is now
    // required per variant, so a missing-payload/unknown-kind ref cannot decode in
    // the first place). Checking it up front (via the shared predicate, the same
    // one partitionSidecars uses) keeps the two in exact lockstep AND (P1)
    // guarantees restore can only ever write inside the .synapse-conflicts scratch
    // namespace, never onto a real tree path.
    if (isSidecarPathUnroutable(ref)) {
      log.warn(
        `[sandbox] cannot restore sidecar ${JSON.stringify(ref.sidecar)} ` +
          `(kind=${ref.kind}, non-sidecar/unsafe path); skipping permanently`
      )
      fail(ref.sidecar, "permanent")
      continue
    }
    // Route to the mount: predicate guarantees a well-formed sidecar path, so
    // parseSidecarRoute returns the subpath + the mount-relative scratch leaf.
    const route = parseSidecarRoute(ref.sidecar)!
    const { subpath, leaf } = route
    const dir = dirBySubpath.get(subpath)
    if (!dir) {
      // No live mount for this subpath this provision — can't restore now, but a
      // LATER provision (with this mount active) can; keep it retryable (R12-3
      // fail-closed) rather than treating it as delivered. TRANSIENT.
      fail(ref.sidecar, "transient")
      continue
    }
    try {
      // Narrow on the discriminant: each variant supplies exactly its payload
      // (file→contentSha, symlink→target) to the flat fs-helper restore boundary.
      await restoreSidecar(
        ref.kind === "file"
          ? { dir, sidecarVfs: leaf, kind: "file", contentSha: ref.contentSha }
          : { dir, sidecarVfs: leaf, kind: "symlink", target: ref.target }
      )
    } catch (err) {
      // A write/IO error — the payload exists, so a retry next provision may
      // succeed. TRANSIENT.
      log.error({ err }, `[sandbox] failed to restore sidecar ${ref.sidecar}`)
      fail(ref.sidecar, "transient")
    }
  }
  return { ok: failedSidecars.length === 0, failedSidecars }
}

/**
 * Every pending conflict sidecar VFS path on the session (commit + refresh,
 * deduped). Used to fail-closed (P2): when restorePendingSidecars throws as a
 * whole — so the per-sidecar failure list never populated — provisionSandbox
 * marks ALL of these as transiently unrestored, so the worker never tells the
 * agent to "read" a sidecar whose restore status is actually unknown.
 */
export async function collectAllPendingSidecarPaths(
  sessionId: string
): Promise<string[]> {
  const commit = await peekPendingCommitConflicts(sessionId)
  const refresh = await peekPendingRefreshConflicts(sessionId)
  const seen = new Set<string>()
  for (const c of Object.values(commit))
    for (const s of c.sidecars) seen.add(s.sidecar)
  for (const arr of Object.values(refresh.sidecarsBySubpath))
    for (const s of arr) seen.add(s.sidecar)
  return Array.from(seen)
}

export async function commitOneMount(
  workspaceId: string,
  sessionId: string,
  mount: FileMountRow,
  deps: CommitDeps,
  attempt = 0
): Promise<{
  snapshotId: string | null
  conflicts: string[]
  sidecars: ConflictSidecarRef[]
}> {
  if (attempt > 3) {
    throw new SandboxServiceError(
      `commit for mount ${mount.id} kept losing the head race`,
      409
    )
  }
  // Read current head OUTSIDE the lock as `latest`.
  const space = await getFileSpace(deps.dbh, mount.fileSpaceId)
  const latestSnapshotId = space?.currentSnapshotId ?? null
  const baseManifest = mount.baseSnapshotId
    ? await getSnapshotManifestSha(deps.dbh, mount.baseSnapshotId)
    : null
  const latestManifest = latestSnapshotId
    ? await getSnapshotManifestSha(deps.dbh, latestSnapshotId)
    : null

  // Scan + CAS-ingest the live dir (slow; no DB lock held). The routing ctx lets
  // scanCommitDir push the new blobs to their durable backend BEFORE we commit
  // the snapshot row (plan §9.2); a {workspaceId, fileSpaceId} is enough for the
  // default policy (routes to local_cas — byte-identical to today).
  const scan = await scanCommitDir({
    dir: mount.materializedDir!,
    baseManifestSha256: baseManifest ?? undefined,
    latestManifestSha256: latestManifest ?? undefined,
    routing: { workspaceId, fileSpaceId: mount.fileSpaceId },
    executor: deps.dbh,
  })

  // CRITICAL (round-6 #1): scan_commit only COMPUTES the merged manifest — it
  // does NOT touch the live dir. On a conflict the merged manifest keeps HEAD,
  // but the live dir still holds the agent's local loser L. If we advance base
  // to the committed manifest without reconciling the live dir, next turn's
  // refresh sees head==base and skips, leaving L in place; the following commit
  // then treats L as a fresh edit on the new base and SILENTLY OVERWRITES the
  // concurrent writer. So whenever there were conflicts, sync the live dir to
  // the committed manifest (head-wins) and sidecar the local losers — exactly
  // like refresh — so live == committed and base-advance is safe.
  //
  // deps.reconcile returns { ok, sidecars, deferredConflicts }: `sidecars` =
  // every preserved copy written (mount-subpath-prefixed, so the caller can tell
  // the agent where its pre-conflict copy is — round-7 #C + round-9 #2: surfaced
  // EVEN when ok=false); `deferredConflicts` = the live paths still holding the
  // agent's copy (NOT yet overwritten with head — P1 durable-before-destructive),
  // passed to deps.applyHead AFTER the pending record is persisted; `ok=false` =
  // the reconcile did not fully bring the live dir to committed, so the caller
  // MUST NOT apply head or advance base — leaving head!=base lets next turn's
  // refresh re-run the reconcile and self-heal, whereas advancing base now would
  // re-open the round-6 #1 silent-overwrite bug (round-7 #A).
  const reconcileLiveDir = (committedManifestSha: string) =>
    deps.reconcile(
      mount,
      baseManifest,
      committedManifestSha,
      scan.conflict_paths.length > 0
    )

  // Nothing to commit beyond the current head (no local changes, or all local
  // changes lost to head on conflict): the merged manifest equals latest. Don't
  // bump the version, BUT reconcile the live dir + advance the mount base to
  // latest so the next commit doesn't re-derive the same conflict (and doesn't
  // overwrite head with the stale local copy).
  if (latestManifest && scan.manifest_sha256 === latestManifest) {
    const { ok, sidecars, deferredConflicts } =
      await reconcileLiveDir(latestManifest)
    // P1 durable-before-destructive (mirrors refresh R12-1):
    //   (1) persist the pending notice + sidecar pointers FIRST — whenever there
    //       were conflicts, even if the reconcile did not fully apply (ok=false):
    //       the agent's loser blob is reachable ONLY via this record (a GC root),
    //       and the notice must survive (at-least-once). A persist failure
    //       propagates so teardown fail-closes + preserves the live dir (R12-2).
    //   (2) only if ok: overwrite the deferred conflict live paths with head, then
    //       (3) advance base. While the live path still holds the agent's copy a
    //       persist/apply failure self-heals (working != head → next turn
    //       re-derives the conflict; no silent loss).
    if (scan.conflict_paths.length > 0) {
      await recordPendingCommitConflicts(
        sessionId,
        { [mount.mountSubpath]: { paths: scan.conflict_paths, sidecars } },
        deps.runInTx
      )
    }
    if (!ok) {
      // Reconcile not fully applied → do NOT apply head or advance base. Next
      // turn's refresh (head!=base) re-runs the reconcile and self-heals;
      // advancing now would let the stale local loser silently overwrite head on
      // the following commit (round-7 #A). The pending record (persisted above)
      // keeps the notice + sidecar blob alive for the retry (round-9 #2).
      return { snapshotId: null, conflicts: scan.conflict_paths, sidecars }
    }
    if (deferredConflicts.length > 0) {
      await deps.applyHead(mount, latestManifest, deferredConflicts)
    }
    if (latestSnapshotId && mount.baseSnapshotId !== latestSnapshotId) {
      await updateFileMount(deps.dbh, mount.id, {
        baseSnapshotId: latestSnapshotId,
      })
    }
    return { snapshotId: null, conflicts: scan.conflict_paths, sidecars }
  }

  // Short locked txn: re-check head, ingest blobs, append snapshot. Use the
  // pg-client transaction (a Executor) so space.ts helpers run on one
  // connection inside BEGIN/COMMIT.
  try {
    const snapshot = await deps.runInTx(async (txq) => {
      // Ingest the manifest blob + all new file blobs FIRST (FK target).
      // New sandbox blobs land in the shared local CAS cache (local_cas).
      await ensureContentBlob(txq, {
        sha256: scan.manifest_sha256,
        sizeBytes: 0, // manifest size is not tracked; 0 is a valid placeholder
        backend: "local_cas",
      })
      for (const blobSha of scan.new_blobs) {
        await ensureContentBlob(txq, {
          sha256: blobSha,
          sizeBytes: 0,
          backend: "local_cas",
        })
      }
      return appendSnapshot(txq, {
        workspaceId,
        fileSpaceId: mount.fileSpaceId,
        expectedParentSnapshotId: latestSnapshotId,
        manifestSha256: scan.manifest_sha256,
        entryCount: scan.entry_count,
        totalBytes: scan.total_bytes,
        createdBySessionId: sessionId,
      })
    })
    // Reconcile the live dir to the committed manifest (head-wins + sidecar the
    // losers), DEFERRING the destructive conflict overwrite, BEFORE advancing
    // base — so the next turn never overwrites head with a stale local copy.
    // (No-op → ok with [] when there were no conflicts.)
    const { ok, sidecars, deferredConflicts } = await reconcileLiveDir(
      scan.manifest_sha256
    )
    // The snapshot DID commit (head advanced to snapshot.id) — record it for
    // audit up-front so it's durable regardless of what the reconcile/persist do.
    await updateFileMount(deps.dbh, mount.id, {
      resultSnapshotId: snapshot.id,
    })
    // P1 durable-before-destructive (mirrors refresh R12-1):
    //   (1) persist the pending notice + sidecar pointers FIRST — whenever there
    //       were conflicts, even when the reconcile did not fully apply (ok=false):
    //       the loser blob is reachable ONLY via this record (a GC root) and the
    //       notice must survive (at-least-once). A persist failure propagates so
    //       teardown fail-closes + preserves the live dir (R12-2).
    //   (2) only if ok: overwrite the deferred conflict live paths with the
    //       committed version, then (3) advance base. While the live path holds the
    //       agent's copy a persist/apply failure self-heals next turn.
    if (scan.conflict_paths.length > 0) {
      await recordPendingCommitConflicts(
        sessionId,
        { [mount.mountSubpath]: { paths: scan.conflict_paths, sidecars } },
        deps.runInTx
      )
    }
    if (!ok) {
      // Reconcile not fully applied AFTER the snapshot committed. Do NOT apply
      // head or advance base — next turn's refresh (head=snapshot.id != base=old)
      // re-runs the reconcile and self-heals. Advancing base here would re-open
      // round-6 #1 (the stale local loser would silently overwrite head)
      // (round-7 #A). The partial sidecars are surfaced + persisted above.
      return {
        snapshotId: snapshot.id,
        conflicts: scan.conflict_paths,
        sidecars,
      }
    }
    if (deferredConflicts.length > 0) {
      await deps.applyHead(mount, scan.manifest_sha256, deferredConflicts)
    }
    // Advance the mount base to the snapshot we just produced.
    await updateFileMount(deps.dbh, mount.id, {
      baseSnapshotId: snapshot.id,
      resultSnapshotId: snapshot.id,
    })
    return { snapshotId: snapshot.id, conflicts: scan.conflict_paths, sidecars }
  } catch (err) {
    // Head moved during scan → re-scan against the new head (cheap: blobs are
    // already in CAS). Never merge the already-merged manifest again.
    if (err instanceof Error && /head moved/.test(err.message)) {
      return commitOneMount(workspaceId, sessionId, mount, deps, attempt + 1)
    }
    throw err
  }
}
