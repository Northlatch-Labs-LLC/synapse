// Shared runtime helpers, constants, and path utilities for the sandbox service.

import { join, relative, isAbsolute } from "node:path"
import { actorRef, conversationRef } from "@synapse/shared"
import type { Executor } from "../repo.js"
import * as repo from "../repo.js"
import { STORAGE_DIR } from "../../../infrastructure/storage/index.js"
import { config } from "../../../config/index.js"
import { createLogger } from "../../../infrastructure/logger/index.js"
import {
  ensureFileSpace,
  getFileSpace,
  getSnapshotManifestSha,
  type MountSubpath,
  type FileMountRow,
} from "../space.js"
import {
  type SandboxHandle,
  type SandboxLiveness,
  type SandboxRef,
} from "../sandbox-lifecycle.js"
import { type SpawnImpl } from "../docker-sandbox.js"
import {
  adapterForRow,
  isOffBoxAdapter,
  type SandboxAdapter,
} from "../adapter-registry.js"

export const log = createLogger("sandbox.service")

export class SandboxServiceError extends Error {
  constructor(
    message: string,
    public status = 500
  ) {
    super(message)
    this.name = "SandboxServiceError"
  }
}

// In-process registry of live sandbox handles, keyed by sessionId (== the
// SandboxHandle.sandboxId), so teardown can kill the runtime it started.
// The adapter + resource_id (+ host_pid for local) are persisted on the owning
// `sandboxes` row (P3) so a different process / post-restart teardown can rebuild a
// SandboxRef (via the mount's sandbox_id) and kill it without the in-process handle.
export const liveSandboxHandles = new Map<string, SandboxHandle>()

/**
 * R3.P2b: the provision budget written to sandboxes.deadline_at at the post-create
 * back-fill. Deliberately generous — it must exceed the worst-case provision
 * wall-clock (create + catalog wait 30s + tunnel wait 30s + sidecar restore) so
 * the periodic TTL reaper only ever fires on a genuinely-stuck 'provisioning' row,
 * never on a slow-but-healthy in-flight provision. 5 minutes.
 */
export const PROVISION_DEADLINE_MS = 5 * 60_000

/** (R5 #4, review-fix) Hard cap on off-box recovery re-drives for a stuck 'closing'
 *  row. teardown_epoch bumps on every close-gate flip — the initial teardown plus
 *  each closing-retry-reaper re-drive (~every CLOSING_RETRY_GRACE_SECONDS) — so this
 *  bounds how many times a failed-recoverable VM is kept alive before the keepalive
 *  stops (TTL reclaims the VM) and teardown converges terminal (accepts the loss +
 *  alerts). ~20 re-drives keeps provider spend under a bounded window per stuck VM,
 *  rather than the infinite renew an updated_at-only window allowed. */
export const MAX_OFFBOX_RECOVERY_ATTEMPTS = 20

/** (R6 H-2) How long a recovery LEASE ('recovering' status) is honored before a
 *  crashed worker's claim is reclaimable by another sweep. Sized well above a normal
 *  reconnect+pull+commit (which the 600s envd stream timeout already bounds per file)
 *  so a healthy in-flight recovery is never stolen mid-pull. */
export const RECOVERY_LEASE_TTL_SECONDS = 600

export type SessionContext = repo.SessionContext
export const loadSessionContext = repo.loadSessionContext

/**
 * Origin the LOCAL sandbox device-runtime dials back to (passed as `--server=`
 * and to startPairing). Honors SANDBOX_SERVER_ORIGIN — a containerized
 * local deploy sets it to http://127.0.0.1:3001 (loopback) so the same-host
 * child doesn't have to round-trip the public domain (DNS/hairpin-NAT). Falls
 * back to config.app.baseUrl (the prior unconditional value) when unset.
 *
 * NOTE: this is the LOCAL adapter's provision. The docker adapter does NOT read
 * spec.serverOrigin — it builds its own from the same env in
 * dockerSandboxOptionsFromEnv (opts.serverOrigin) — so this never affects it.
 */
export function sandboxLocalServerOrigin(): string {
  return config.sandbox.serverOrigin
}

/**
 * The spec.storageVolumeSubpath value for a given adapter. It is a DOCKER-ONLY
 * field (the docker adapter mounts the session's subpath of the shared storage
 * volume into the container; the local adapter ignores it). Computing it for
 * the local adapter was a latent bug: toSandboxVolumeSubpath REQUIRES STORAGE_DIR
 * to live under the volume mount point (default /app/storage) and throws
 * otherwise — which on a bare-metal API (default STORAGE_DIR=/tmp/synapse-storage)
 * aborts provision before the adapter even starts. So compute it only for docker;
 * local gets undefined.
 *
 * Pure (takes storageDir/mountPoint explicitly rather than reading the module
 * STORAGE_DIR const) so it is deterministically unit-testable.
 */
export function sandboxSpecVolumeSubpath(
  provider: string,
  input: { storageDir: string; mountPoint: string; sessionId: string }
): string | undefined {
  return provider === "docker" ? toSandboxVolumeSubpath(input) : undefined
}

/**
 * An adapter usable for `connect()` only (teardown / cross-process kill), built
 * from the persisted SandboxRef kind. `create()` is never called on these.
 *
 * Crucially this must NOT depend on the current provision env: a docker sandbox
 * has to stay reapable even after the API fell back to the local adapter, had
 * sandboxes disabled, or lost its FRP_SHARED_TOKEN — so its connect() is the env-free
 * connectDockerSandbox (docker CLI + persisted container id, no image/network/volume/
 * frp config), never the eager provisionDockerSandbox(dockerSandboxOptionsFromEnv()).
 */
export function adapterForKind(
  ref: SandboxRef,
  dockerSpawnImpl?: SpawnImpl
): SandboxAdapter {
  // Row-driven (adapter + mode), NEVER current config (inv-45). For docker this
  // resolves the ENV-FREE connect path (F-A); create() is never called on a
  // connect-only adapter. adapterForRow keeps that split.
  return adapterForRow(ref.adapter, ref.mode, { dockerSpawnImpl })
}

/**
 * CONTROL-PATH ref resolver (CORRECTION 5 — STATE-AGNOSTIC). Used by
 * teardown / recovery / isSandboxRuntimeAlive: a sandbox reaches recovery
 * precisely because its state is 'failed'/'closing', so this MUST resolve those
 * too, else a live runtime is never killed and a recovery commit snapshots a
 * directory under active write. Resolution order (P3 — the sandboxes row is the sole
 * identity; there is NO file_mounts-column fallback, so this returns null when neither
 * resolves = nothing killable):
 *   1. mount.sandbox_id → getSandboxById (NO state filter),
 *   2. by-session → getSandboxBySessionForControl (only runtimes.deleted_at IS
 *      NULL, ANY state).
 * This is the STATE-AGNOSTIC control-path resolver; the reuse fast path instead
 * gates on state === 'active' at its own call site (R3.5).
 * runtimeServiceId is intentionally omitted — the kill/liveness path (docker rm
 * by resource id / pid signal) never needs it.
 */
export async function buildSandboxRefFromSandboxRow(
  mounts: FileMountRow[],
  run: Executor = repo.defaultDbh(),
  // R3.5(D): an explicit sessionId lets a MOUNT-LESS teardown still resolve its
  // owning sandbox by-session (the mounts-derived sessionId is "" with no mounts).
  explicitSessionId?: string,
  // (R6 #5): when a runtime is PINNED (teardown/recovery by explicit runtimeId),
  // resolve the ref from THAT exact row — never the mounts/createdAt-DESC session
  // resolver — so the reconnect/kill always targets the runtime the caller flipped.
  explicitRuntimeId?: string
): Promise<SandboxRef | null> {
  const sessionId = explicitSessionId ?? mounts[0]?.sessionId ?? ""
  let row: repo.SandboxRow | null = null
  if (explicitRuntimeId) {
    row = await repo.getSandboxById(explicitRuntimeId, run)
    if (!row) return null // the pinned runtime is gone → nothing to target
  } else {
    const mountSandboxId = mounts.find((m) => m.sandboxId)?.sandboxId ?? null
    if (mountSandboxId) {
      row = await repo.getSandboxById(mountSandboxId, run)
    }
    if (!row && sessionId) {
      row = await repo.getSandboxBySessionForControl(sessionId, run)
    }
  }
  if (row) {
    return {
      adapter: row.adapter,
      mode: row.mode,
      sandboxId: sessionId,
      resourceId: row.resourceId ?? "",
      runtimeId: row.id,
      pairingSessionId: row.pairingSessionId ?? undefined,
      hostPid: row.hostPid ?? undefined,
      // R3.6: carry the durable pid-identity token so the cross-process kill path
      // signals host_pid ONLY when the live pid still matches (PID-reuse-safe).
      hostPidIdentity: row.hostPidIdentity,
    }
  }
  // No owning sandbox row resolvable (crash before the sandbox was minted, or a
  // mount with no runtime yet) → nothing killable. The sandboxes row is the sole
  // mount→runtime identity.
  return null
}

/**
 * Source the runtime id from a session's mounts via the back-filled sandbox_id
 * (== runtimeId) — the mount's sole runtime identity. "" when no mount has one yet.
 */
export function runtimeIdFromMounts(mounts: FileMountRow[]): string {
  return mounts.find((m) => m.sandboxId)?.sandboxId ?? ""
}

/**
 * TRISTATE liveness (R3.4) of the runtime behind a session's mounts. Prefers the
 * in-process handle (cheap); otherwise rebuilds a SandboxRef via the STATE-AGNOSTIC
 * control-path resolver and probes via the owning adapter (docker inspect / pid
 * identity). Crucially it NO LONGER collapses a probe failure to "dead": a
 * transport/daemon error or an unverifiable pid returns 'unknown', so callers can
 * SHIELD (preserve tracking + persisted state) instead of destructively reaping a
 * sandbox they merely couldn't reach. Only a STRUCTURAL absence (no killable ref)
 * returns 'dead' here.
 */
export async function isSandboxRuntimeAlive(
  mounts: FileMountRow[],
  opts: { run?: Executor; dockerSpawnImpl?: SpawnImpl } = {}
): Promise<SandboxLiveness> {
  const sessionId = mounts[0]?.sessionId
  if (sessionId) {
    const live = liveSandboxHandles.get(sessionId)
    if (live) {
      try {
        return await live.probeLiveness()
      } catch {
        // The in-process probe itself threw → we could not determine liveness.
        return "unknown"
      }
    }
  }
  const ref = await buildSandboxRefFromSandboxRow(
    mounts,
    opts.run ?? repo.defaultDbh()
  )
  // No killable ref (crash before mint, or a mount with no runtime) → structural
  // absence: there is nothing to keep alive, so 'dead' is safe (not 'unknown').
  if (!ref) return "dead"
  try {
    const handle = await adapterForKind(ref, opts.dockerSpawnImpl).connect(ref)
    return await handle.probeLiveness()
  } catch {
    // Could not even connect/probe (e.g. docker CLI missing) → unknown, NOT dead.
    return "unknown"
  }
}

/** Injectable seam for {@link isSandboxRuntime} / {@link sandboxUnauthorizedDeny}
 *  so the sandbox-vs-device discriminator is unit-testable without a DB. */
export interface SandboxRuntimeLookupDeps {
  getSandboxById?: (
    id: string,
    run?: Executor
  ) => Promise<repo.SandboxRow | null>
}

/**
 * Discriminator: is this runtime a SANDBOX (runtimes.kind='sandbox') rather than
 * a real paired device? The CTI `sandboxes` detail row shares its primary key
 * with the `runtimes` supertype (sandboxes.id = runtimes.id, fk_sandboxes_runtime_root),
 * so a resolvable sandboxes row for `runtimeId` means kind='sandbox'; no row (a
 * device, or an unknown id) means it is not a sandbox.
 */
export async function isSandboxRuntime(
  runtimeId: string,
  deps: SandboxRuntimeLookupDeps = {}
): Promise<boolean> {
  if (!runtimeId) return false
  const getRow = deps.getSandboxById ?? repo.getSandboxById
  return (await getRow(runtimeId)) !== null
}

export interface SandboxUnauthorizedDeny {
  code: "permission_denied"
  message: string
}

/**
 * PRE-AUTHORIZED-ONLY gate (owner decision, P5c/d): ephemeral sandboxes do NOT
 * use async human approval. When a tool call finds no matching grant AND the
 * target runtime is a SANDBOX, dispatch must fail SYNCHRONOUSLY in-turn
 * (permission_denied) instead of minting a runtime-authorization REQUEST — a
 * sandbox request would (i) need a control-plane approval session the bare plane
 * never has and (ii) target a runtime the turn-end teardown soft-deletes before
 * anyone could approve it. Real devices are unaffected: returns null for a
 * device runtime so the caller keeps the existing async approval-request path.
 *
 * CROSS-FILE HOOK (the branch point lives in capability-projection, which this
 * agent does not own): capability-projection/service.ts `requestAuthorizationOrDeny`
 * (invoked from the `claim.kind === "no_match"` branch of dispatchRuntimeTool)
 * must call this FIRST and, when it returns non-null, return
 * `synapseErrorBlock({ code: "permission_denied", message })` INSTEAD of calling
 * `createRuntimeAuthorizationRequest(...)`.
 */
export async function sandboxUnauthorizedDeny(
  runtimeId: string,
  runtimeCapabilityId: string,
  deps: SandboxRuntimeLookupDeps = {}
): Promise<SandboxUnauthorizedDeny | null> {
  if (!(await isSandboxRuntime(runtimeId, deps))) return null
  return {
    code: "permission_denied",
    message:
      `sandbox capability ${runtimeCapabilityId} is not pre-authorized for ` +
      `this call; ephemeral sandboxes require pre-authorization (no async approval)`,
  }
}

/** Per-session sandbox root: <STORAGE_DIR>/sandboxes/<sessionId>. */
export function sandboxRootFor(sessionId: string): string {
  return join(STORAGE_DIR, "sandboxes", sessionId)
}

export function storageVolumeMountPoint(): string {
  return config.sandbox.docker.storageVolumeMount
}

/**
 * Pure layout computation (exported for the compose-layout test): the sandbox
 * root expressed RELATIVE to the storage volume's mount point. With
 * storageDir=/app/storage/files and mountPoint=/app/storage this yields
 * `files/sandboxes/<id>`. Throws if the root is not under the mount point.
 */
export function toSandboxVolumeSubpath(input: {
  storageDir: string
  mountPoint: string
  sessionId: string
}): string {
  const root = join(input.storageDir, "sandboxes", input.sessionId)
  const rel = relative(input.mountPoint, root)
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new SandboxServiceError(
      `STORAGE_DIR (${input.storageDir}) is not under the sandbox storage ` +
        `volume mount point (${input.mountPoint}); set ` +
        `SANDBOX_DOCKER_STORAGE_VOLUME_MOUNT so volume-subpath can be derived. ` +
        `Computed relative path: '${rel}'`,
      500
    )
  }
  // Always POSIX separators — the path is consumed by the Linux container's
  // docker engine (host separator is POSIX here too, but normalize defensively).
  return rel.split(/[\\/]/).join("/")
}

export function brokerDirFor(sessionId: string): string {
  return join(sandboxRootFor(sessionId), ".broker")
}

export function mountDir(sessionId: string, subpath: MountSubpath): string {
  return join(sandboxRootFor(sessionId), subpath)
}

export interface SpaceSpec {
  subpath: MountSubpath
  spaceId: string
  baseSnapshotId: string | null
  baseManifestSha: string | null
}

/** The three runtime spaces for a session (ensured + base snapshot resolved). */
export async function ensureSessionSpaces(
  ctx: SessionContext
): Promise<SpaceSpec[]> {
  const specs: Array<{ subpath: MountSubpath; ensure: () => Promise<string> }> =
    [
      {
        subpath: "conversation",
        ensure: async () =>
          (
            await ensureFileSpace(repo.defaultDbh(), {
              workspaceId: ctx.workspaceId,
              owner: conversationRef(ctx.conversationId),
            })
          ).id,
      },
      {
        subpath: "actor",
        ensure: async () =>
          (
            await ensureFileSpace(repo.defaultDbh(), {
              workspaceId: ctx.workspaceId,
              owner: actorRef(ctx.actorId),
            })
          ).id,
      },
      {
        subpath: "actor-conversation",
        ensure: async () =>
          (
            await ensureFileSpace(repo.defaultDbh(), {
              workspaceId: ctx.workspaceId,
              owner: actorRef(ctx.actorId),
              scope: conversationRef(ctx.conversationId),
            })
          ).id,
      },
    ]

  const out: SpaceSpec[] = []
  for (const s of specs) {
    const spaceId = await s.ensure()
    const space = await getFileSpace(repo.defaultDbh(), spaceId)
    const baseSnapshotId = space?.currentSnapshotId ?? null
    const baseManifestSha = baseSnapshotId
      ? await getSnapshotManifestSha(repo.defaultDbh(), baseSnapshotId)
      : null
    out.push({ subpath: s.subpath, spaceId, baseSnapshotId, baseManifestSha })
  }
  return out
}

/**
 * (R6 #2) Whether the session's CURRENT sandbox is off-box (a remote-VM provider).
 * Resolved from the newest non-deleted sandbox row's adapter; any lookup/resolution
 * failure ⇒ false (treat as host → refresh runs normally, the pre-R6 behavior).
 */
export async function sessionSandboxIsOffBox(
  sessionId: string,
  run: Executor
): Promise<boolean> {
  const sb = await repo
    .getSandboxBySessionForControl(sessionId, run)
    .catch(() => null)
  if (!sb) return false
  try {
    return isOffBoxAdapter(adapterForRow(sb.adapter, sb.mode))
  } catch {
    return false
  }
}

export function killPid(pid: number): void {
  try {
    process.kill(pid, "SIGTERM")
  } catch {
    /* already gone */
  }
  setTimeout(() => {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      /* gone */
    }
  }, 2_000).unref?.()
}
