import { FILE_ORIGIN_SYSTEMS } from "@synapse/shared/constants"
import type { FileRecordView } from "@synapse/shared/types"
import type {
  FileUploadOriginInput,
  StoredFileRecordView,
} from "@synapse/shared/schemas"
import {
  API_BASE,
  ApiClientBase,
  ApiError,
  parseFileUploadResponseData,
} from "./shared"

export class FilesApiMethods extends ApiClientBase {
  // File Upload
  async uploadFile(
    wsId: string,
    file: File,
    options?: {
      signal?: AbortSignal
      onProgress?: (progress: number) => void
    }
  ): Promise<StoredFileRecordView> {
    const formData = new FormData()
    formData.append("file", file)
    const origin: FileUploadOriginInput = {
      family: "user_upload",
      system: FILE_ORIGIN_SYSTEMS.WORKSPACE_WEB_UPLOAD,
    }
    formData.append("origin", JSON.stringify(origin))

    return new Promise<StoredFileRecordView>((resolve, reject) => {
      const request = new XMLHttpRequest()
      let completed = false

      const cleanup = () => {
        options?.signal?.removeEventListener("abort", handleAbort)
      }

      const finalizeReject = (error: Error) => {
        if (completed) return
        completed = true
        cleanup()
        reject(error)
      }

      const handleAbort = () => {
        request.abort()
        finalizeReject(new ApiError("Upload aborted", 0, "ABORTED"))
      }

      request.open("POST", `${API_BASE}/workspaces/${wsId}/files`)
      request.withCredentials = true
      request.responseType = "json"

      request.upload.addEventListener("progress", (event) => {
        if (!event.lengthComputable) {
          return
        }

        options?.onProgress?.(event.loaded / event.total)
      })

      request.addEventListener("load", () => {
        if (completed) return

        if (request.status >= 200 && request.status < 300) {
          // §5.3 APP route: upload returns the { data } envelope.
          let uploadedFile: StoredFileRecordView
          try {
            uploadedFile = parseFileUploadResponseData(request.response)
          } catch (error) {
            finalizeReject(
              error instanceof Error
                ? error
                : new Error("Malformed upload response")
            )
            return
          }
          completed = true
          cleanup()
          resolve(uploadedFile)
          return
        }

        completed = true
        cleanup()

        const response =
          request.response && typeof request.response === "object"
            ? request.response
            : null
        const message =
          response && "error" in response && typeof response.error === "string"
            ? response.error
            : "Upload failed"

        reject(new ApiError(message, request.status || 500))
      })

      request.addEventListener("error", () => {
        finalizeReject(new Error("Upload failed"))
      })
      request.addEventListener("abort", () => {
        finalizeReject(new ApiError("Upload aborted", 0, "ABORTED"))
      })

      options?.signal?.addEventListener("abort", handleAbort, {
        once: true,
      })

      request.send(formData)
    })
  }

  async getFileInfo(fileId: string): Promise<FileRecordView> {
    // §5.3 APP route: unwrap the { data } envelope, preserve public shape.
    const res = await this.fetch(`/files/${fileId}/info`)
    return res.data
  }
}
