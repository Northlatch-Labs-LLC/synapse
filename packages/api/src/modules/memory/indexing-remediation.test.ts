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

const queries: Array<{ sql: string; parameters: readonly unknown[] }> = []
let numUpdatedRows = 0n
let lockedRow: {
  activeIndexVersion: number
  stagedIndexVersion: number | null
} = {
  activeIndexVersion: 1,
  stagedIndexVersion: 2,
}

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
        if (/^update "memory_items"/i.test(compiledQuery.sql)) {
          return {
            rows: [] as R[],
            numAffectedRows: numUpdatedRows,
          }
        }
        if (
          /^select "active_index_version", "staged_index_version"/i.test(
            compiledQuery.sql
          )
        ) {
          return {
            rows: [lockedRow] as unknown as R[],
          }
        }
        return { rows: [] as R[] }
      },
      streamQuery: async function* () {
        // unused
      },
    }
  }
}

const fakeTrx = new Kysely<any>({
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
    withDbTransaction: async <T>(fn: (trx: typeof fakeTrx) => Promise<T>) =>
      fn(fakeTrx),
  },
})

test("H-05: commitMemoryItemIndexOutcome guards stagedIndexVersion and skips chunk delete on 0 updated rows", async () => {
  const { commitMemoryItemIndexOutcome } = await import("./repo.js")

  // Stale worker: 0 rows updated -> must NOT delete active chunks
  queries.length = 0
  numUpdatedRows = 0n
  const staleCommitted = await commitMemoryItemIndexOutcome({
    memoryItemId: "00000000-0000-4000-8000-000000000010",
    targetIndexVersion: 2,
    activeIndexVersion: 1,
    stagedIndexVersion: 2,
    indexStatus: "ready",
    embeddingModel: "test-model",
    embeddingDim: 384,
  })
  assert.equal(staleCommitted, false)
  assert.equal(queries.length, 1)
  assert.match(queries[0]!.sql, /"staged_index_version" = \$\d+/i)
  assert.equal(
    queries.some((q) => /sd_replace_memory_item_chunks/i.test(q.sql)),
    false
  )

  // Current worker: 1 row updated -> MUST delete superseded active chunks
  queries.length = 0
  numUpdatedRows = 1n
  const freshCommitted = await commitMemoryItemIndexOutcome({
    memoryItemId: "00000000-0000-4000-8000-000000000010",
    targetIndexVersion: 2,
    activeIndexVersion: 1,
    stagedIndexVersion: 2,
    indexStatus: "ready",
    embeddingModel: "test-model",
    embeddingDim: 384,
  })
  assert.equal(freshCommitted, true)
  assert.equal(
    queries.some((q) => /sd_replace_memory_item_chunks/i.test(q.sql)),
    true
  )
})

test("H-05: commitMemoryItemLexicalRebuild locks memory_items FOR UPDATE and computes next version", async () => {
  const { commitMemoryItemLexicalRebuild } = await import("./repo.js")

  queries.length = 0
  lockedRow = { activeIndexVersion: 1, stagedIndexVersion: 2 }

  const result = await commitMemoryItemLexicalRebuild({
    memoryItemId: "00000000-0000-4000-8000-000000000010",
    workspaceId: "00000000-0000-4000-8000-000000000020",
    searchText: "hello world",
    textDigest: "hello world",
    state: "active",
    specs: [{ chunkIndex: 0, chunkKind: "digest", searchText: "hello world" }],
  })

  assert.deepEqual(result, { indexVersion: 3 })
  assert.match(queries[0]!.sql, /for update/i)
  assert.ok(queries.some((q) => /sd_replace_memory_item_chunks/i.test(q.sql)))
})
