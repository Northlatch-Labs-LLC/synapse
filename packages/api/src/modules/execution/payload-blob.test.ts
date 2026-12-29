import assert from "node:assert/strict"
import test, { mock } from "node:test"
import {
  CamelCasePlugin,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type QueryResult,
} from "kysely"
import * as actualKysely from "../../infrastructure/database/kysely.js"

let selectCalls = 0
let insertCalls = 0
const queries: Array<{ sql: string; parameters: readonly unknown[] }> = []

class FakeDriver extends DummyDriver {
  override async acquireConnection(): Promise<DatabaseConnection> {
    return {
      executeQuery: async <R>(
        compiledQuery: CompiledQuery<unknown>
      ): Promise<QueryResult<R>> => {
        queries.push({
          sql: compiledQuery.sql,
          parameters: compiledQuery.parameters,
        })
        if (/^select "id" from "payload_blobs"/i.test(compiledQuery.sql)) {
          selectCalls += 1
          return {
            rows: (selectCalls === 1
              ? []
              : [{ id: "blob-existing-id" }]) as unknown as R[],
          }
        }
        if (/^insert into "payload_blobs"/i.test(compiledQuery.sql)) {
          insertCalls += 1
          return { rows: [] as R[] }
        }
        return { rows: [] as R[] }
      },
      streamQuery: async function* () {
        // unused
      },
    }
  }
}

const fakeDb = new Kysely<any>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new FakeDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
  plugins: [new CamelCasePlugin()],
})

mock.module("../../infrastructure/database/kysely.js", {
  namedExports: {
    ...actualKysely,
    db: fakeDb,
  },
})

test("M-09: insertPayloadBlob uses ON CONFLICT (sha256) DO NOTHING", async () => {
  const { insertPayloadBlob } = await import("./repo.js")
  queries.length = 0

  const inserted = await insertPayloadBlob({
    sha256: "abc123",
    contentType: "json",
    jsonBody: { ok: true },
    textBody: null,
    byteSize: 11,
    retentionClass: "audit",
  })

  assert.equal(inserted, undefined)
  assert.equal(queries.length, 1)
  assert.match(queries[0]!.sql, /on conflict \("sha256"\) do nothing/i)
})

test("M-09: storePayloadBlob re-selects existing blob after ON CONFLICT DO NOTHING", async () => {
  const { storePayloadBlob } = await import("./service.js")
  queries.length = 0
  selectCalls = 0
  insertCalls = 0

  const blobId = await storePayloadBlob({ hello: "world" })

  assert.equal(blobId, "blob-existing-id")
  assert.equal(selectCalls, 2)
  assert.equal(insertCalls, 1)
})
