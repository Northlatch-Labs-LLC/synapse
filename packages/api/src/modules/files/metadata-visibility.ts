// Metadata visibility for GET /files/:fileId/info (Finding #48 remediation).
//
// Metadata visibility is DISTINCT from content visibility:
//   - Content serving (GET /files/:fileId, /content/:sha256) keeps its exact
//     existing predicate (canUserAccessFileWorkspace — true for workspace-less
//     files) so every client that renders avatars/system assets keeps working.
//   - /info Metadata: the uploader always sees the full record; workspace-file
//     members see the full record per the existing workspace predicate; a
//     NON-uploader looking at a WORKSPACE-LESS file (avatar / system asset)
//     gets the REDACTED render view (FileRecordRedactedViewSchema — no
//     uploaderUserId, originalName, sha256, storageBackend, or originSummary).
//
// The redacted branch answers 200 with the same shape for every non-uploader
// (and never 403s), so probing /info cannot distinguish "avatar of user X"
// from "no such file" beyond what content serving already exposes.

import type { FileRecordRedactedViewSchemaType } from "@synapse/shared/schemas"
import type { StoredFileRecord } from "./model.js"

export type FileMetadataVisibility = "full" | "redacted"

/**
 * Which /info view `userId` gets for this file record. Pure; the controller
 * still enforces the workspace predicate for workspace-scoped files (403) —
 * this only decides full-vs-redacted AFTER access is allowed.
 */
export function resolveFileMetadataVisibility(
  file: Pick<StoredFileRecord, "workspaceId" | "uploaderUserId">,
  userId: string
): FileMetadataVisibility {
  if (file.workspaceId) {
    // Workspace files: every allowed viewer sees full metadata (membership was
    // already established by canUserAccessFileWorkspace).
    return "full"
  }
  // Workspace-less (avatar / system) file: uploader-only metadata.
  return file.uploaderUserId && file.uploaderUserId === userId
    ? "full"
    : "redacted"
}

/**
 * Project a full file record onto the redacted render view: keep what clients
 * need to render (url/fullUrl, MIME, size, kind, timestamps), drop identity +
 * provenance (uploaderUserId → null; originalName, sha256, storageBackend,
 * originSummary omitted entirely). Pure — unit-tested in
 * metadata-visibility.test.ts.
 */
export function redactFileRecordForViewer(
  record: StoredFileRecord
): FileRecordRedactedViewSchemaType {
  return {
    id: record.id,
    workspaceId: record.workspaceId ?? null,
    uploaderUserId: null,
    url: record.url,
    fullUrl: record.fullUrl,
    mimeType: record.mimeType,
    contentKind: record.contentKind,
    sizeBytes: record.sizeBytes,
    createdAt: record.createdAt,
  }
}
