// Redaction matrix for GET /files/:fileId/info (Finding #48). Pure functions —
// no server, no DB. Pins:
//
//   - workspace file  + allowed viewer  -> full (the workspace predicate is
//     enforced in the controller; visibility here is "full" for members)
//   - workspace-less + uploader         -> full
//   - workspace-less + NON-uploader     -> REDACTED (identity + provenance
//     dropped, render fields kept, uploaderUserId nulled)
//   - workspace-less + no uploader      -> redacted for everyone
//
// Content serving predicates (canUserAccessFileWorkspace / content-access)
// are deliberately NOT touched by this remediation.

import test from "node:test"
import assert from "node:assert/strict"

import type { StoredFileRecord } from "./model.js"
import {
  redactFileRecordForViewer,
  resolveFileMetadataVisibility,
} from "./metadata-visibility.js"

const VIEWER = "11111111-1111-4111-8111-111111111111"
const UPLOADER = "22222222-2222-4222-8222-222222222222"
const OTHER = "33333333-3333-4333-8333-333333333333"

function makeRecord(
  overrides: Partial<StoredFileRecord> = {}
): StoredFileRecord {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    assetId: "44444444-4444-4444-8444-444444444444",
    workspaceId: null,
    uploaderUserId: UPLOADER,
    originalName: "team-avatar.svg",
    url: "/api/v1/files/44444444",
    fullUrl: "https://synappse.work/api/v1/files/44444444",
    mimeType: "image/svg+xml",
    contentKind: "image",
    sizeBytes: 4321,
    sha256: "a".repeat(64),
    storageBackend: "local_cas",
    originSummary: {
      family: "system_generated",
      system: "generated_user_avatar",
      initiatorUserId: UPLOADER,
      initiatorActorId: null,
      details: { source: "dicebear", subjectType: "user" },
    },
    createdAt: "2026-12-05T00:00:00.000Z",
    ...overrides,
  } as StoredFileRecord
}

test("workspace-less file: uploader gets full metadata", () => {
  assert.equal(
    resolveFileMetadataVisibility(
      { workspaceId: null, uploaderUserId: UPLOADER },
      UPLOADER
    ),
    "full"
  )
})

test("workspace-less file: non-uploader gets redacted", () => {
  assert.equal(
    resolveFileMetadataVisibility(
      { workspaceId: null, uploaderUserId: UPLOADER },
      OTHER
    ),
    "redacted"
  )
})

test("workspace-less file with no uploader is redacted for everyone", () => {
  assert.equal(
    resolveFileMetadataVisibility(
      { workspaceId: null, uploaderUserId: null },
      OTHER
    ),
    "redacted"
  )
})

test("workspace files stay full for allowed viewers (predicate unchanged)", () => {
  assert.equal(
    resolveFileMetadataVisibility(
      {
        workspaceId: "55555555-5555-4555-8555-555555555555",
        uploaderUserId: UPLOADER,
      },
      VIEWER
    ),
    "full"
  )
})

test("redacted view keeps render fields and drops identity/provenance", () => {
  const full = makeRecord()
  const view = redactFileRecordForViewer(full)

  // Render fields survive so clients can still draw the avatar/asset.
  assert.equal(view.id, full.id)
  assert.equal(view.url, full.url)
  assert.equal(view.fullUrl, full.fullUrl)
  assert.equal(view.mimeType, full.mimeType)
  assert.equal(view.contentKind, full.contentKind)
  assert.equal(view.sizeBytes, full.sizeBytes)
  assert.equal(view.createdAt, full.createdAt)
  assert.equal(view.workspaceId, null)

  // Identity + provenance are gone: uploaderUserId is explicitly null, and
  // originalName (dicebear subject/name leak), sha256, storageBackend, and
  // originSummary are omitted entirely.
  assert.equal(view.uploaderUserId, null)
  assert.equal("originalName" in view, false)
  assert.equal("sha256" in view, false)
  assert.equal("storageBackend" in view, false)
  assert.equal("originSummary" in view, false)

  // The full record is untouched (pure projection).
  assert.equal(full.uploaderUserId, UPLOADER)
  assert.ok(full.sha256)
})

test("redacted view satisfies the shared schema shape (no schema regression)", async () => {
  const { FileRecordRedactedViewSchema } =
    await import("@synapse/shared/schemas")
  const view = redactFileRecordForViewer(makeRecord())
  const parsed = FileRecordRedactedViewSchema.safeParse(view)
  assert.equal(parsed.success, true)
  // A redacted body must NOT validate as the full view (fields really absent).
  const { FileRecordViewSchema } = await import("@synapse/shared/schemas")
  assert.equal(FileRecordViewSchema.safeParse(view).success, false)
})
