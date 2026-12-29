import assert from "node:assert/strict"
import test, { mock } from "node:test"
import Fastify from "fastify"
import * as actualAuth from "../../infrastructure/middleware/auth.js"
import * as actualWorkspace from "../../infrastructure/middleware/workspace.js"
import * as actualAccessService from "../access/service.js"
import * as actualRepo from "./repo.js"
import * as actualService from "./service.js"

test("M-09: PUT /:memoryId enforces item-level edit authz on supersedesMemoryId", async () => {
  const targetMemoryId = "00000000-0000-4000-8000-000000000001"
  const supersedesMemoryId = "00000000-0000-4000-8000-000000000002"
  const workspaceId = "00000000-0000-4000-8000-000000000099"

  const checkedResources: Array<{ resourceId: string; permission: string }> = []
  let updateCalled = false
  let allowSupersedes = false

  mock.module("../../infrastructure/middleware/auth.js", {
    namedExports: {
      ...actualAuth,
      authMiddleware: async () => {},
    },
  })
  mock.module("../../infrastructure/middleware/workspace.js", {
    namedExports: {
      ...actualWorkspace,
      workspaceMiddleware: async () => {},
    },
  })
  mock.module("../access/service.js", {
    namedExports: {
      ...actualAccessService,
      getRequestAccessSubject: () =>
        ({
          kind: "user",
          userId: "user-1",
        }) as unknown as actualAccessService.AccessSubject,
    },
  })
  mock.module("./repo.js", {
    namedExports: {
      ...actualRepo,
      authorizePermissionDefault: async (params: {
        resourceId: string
        permission: string
      }) => {
        checkedResources.push({
          resourceId: params.resourceId,
          permission: params.permission,
        })
        if (params.resourceId === supersedesMemoryId) {
          return allowSupersedes
        }
        return true
      },
      buildRuntimePrincipalContextDefault: async () => ({
        runtimeSubjectIds: [],
        runtimeScopeSubjectIds: [],
      }),
      findMemorySpaceConversationAnchor: async () => null,
    },
  })
  mock.module("./service.js", {
    namedExports: {
      ...actualService,
      updateMemory: async () => {
        updateCalled = true
        return {
          id: targetMemoryId,
          workspaceId,
          spaceId: "00000000-0000-4000-8000-000000000010",
          owner: { kind: "workspace" as const, workspaceId },
          namespaceKey: "default",
          category: "fact",
          state: "active",
          status: "active" as const,
          stability: "durable" as const,
          importance: 0.5,
          confidence: 0.8,
          tags: [],
          contentBlocks: [],
          textDigest: "updated",
          searchText: "updated",
          indexStatus: "ready" as const,
          supersedesMemoryId,
          metadata: {},
          createdAt: "2026-12-29T00:00:00.000Z" as any,
          updatedAt: "2026-12-29T00:00:00.000Z" as any,
        }
      },
    },
  })

  const { registerMemoryRoutes } = await import("./controller.js")
  const app = Fastify()
  registerMemoryRoutes(app)

  const deniedRes = await app.inject({
    method: "PUT",
    url: `/api/v1/workspaces/${workspaceId}/memories/${targetMemoryId}`,
    payload: {
      supersedesMemoryId,
    },
  })

  assert.equal(deniedRes.statusCode, 403, `body=${deniedRes.body}`)
  assert.equal(updateCalled, false)
  assert.deepEqual(checkedResources, [
    { resourceId: targetMemoryId, permission: "edit" },
    { resourceId: supersedesMemoryId, permission: "edit" },
  ])

  allowSupersedes = true
  checkedResources.length = 0
  const allowedRes = await app.inject({
    method: "PUT",
    url: `/api/v1/workspaces/${workspaceId}/memories/${targetMemoryId}`,
    payload: {
      supersedesMemoryId,
    },
  })

  assert.equal(allowedRes.statusCode, 200)
  assert.equal(updateCalled, true)
  assert.deepEqual(checkedResources, [
    { resourceId: targetMemoryId, permission: "edit" },
    { resourceId: supersedesMemoryId, permission: "edit" },
  ])

  await app.close()
})
