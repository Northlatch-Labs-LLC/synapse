// Model api-key envelope encryption (Finding #63). No DB: pins the
// encrypt-on-write / decrypt-on-read contract around the model_binding_versions
// api_key column.
//
//   - encryptModelApiKey produces a decryptable enc:v2: envelope and is
//     IDEMPOTENT (updateModelItem re-stores the current version's value when
//     the caller changes config without a new key — never double-encrypt).
//   - toResolvedModelConfig decrypts enc:v2: values (the provider factory
//     needs the plaintext) and passes legacy plaintext rows through unchanged
//     (pre-migration compatibility until the backfill migration runs).

import test from "node:test"
import assert from "node:assert/strict"

import { decrypt, isEncrypted } from "../../infrastructure/crypto/index.js"
import { encryptModelApiKey, type ModelGroupItemRow } from "./repo.js"
import { toResolvedModelConfig } from "./resolver.js"

const SECRET = "sk-gateway-test-key-0123456789abcdef"

function makeRow(apiKey: string): ModelGroupItemRow {
  return {
    groupId: "g-1",
    groupName: "Primary",
    routingStrategy: "priority_failover",
    attemptPolicy: null,
    itemId: "b-1",
    priority: 100,
    weight: 1,
    itemEnabled: true,
    bindingId: "b-1",
    displayName: "Main binding",
    currentVersionId: "v-1",
    providerKind: "anthropic",
    vendor: "anthropic",
    apiKey,
    baseUrl: "https://api.anthropic.com",
    modelName: "claude-sonnet-4-5",
    maxOutputTokens: 8192,
    capabilityTags: null,
    features: null,
    providerOptions: null,
    requestTimeoutMs: null,
    maxRetries: null,
  } as unknown as ModelGroupItemRow
}

test("encryptModelApiKey produces a decryptable enc:v2: envelope", () => {
  const stored = encryptModelApiKey(SECRET)
  assert.equal(isEncrypted(stored), true)
  assert.match(stored, /^enc:v2:/)
  assert.equal(decrypt(stored), SECRET)
  // The plaintext must never appear in the stored value.
  assert.equal(stored.includes(SECRET), false)
})

test("encryptModelApiKey is idempotent (already-encrypted passes through)", () => {
  const stored = encryptModelApiKey(SECRET)
  assert.equal(encryptModelApiKey(stored), stored)
})

test("toResolvedModelConfig decrypts the stored envelope for the provider factory", () => {
  const stored = encryptModelApiKey(SECRET)
  const config = toResolvedModelConfig(makeRow(stored))
  assert.ok(config, "a fully-populated row must resolve")
  assert.equal(config!.apiKey, SECRET)
})

test("toResolvedModelConfig passes legacy plaintext api keys through (pre-migration)", () => {
  const config = toResolvedModelConfig(makeRow(SECRET))
  assert.ok(config)
  assert.equal(config!.apiKey, SECRET)
})

test("toResolvedModelConfig still rejects incomplete rows", () => {
  assert.equal(toResolvedModelConfig(makeRow("")), null)
  const row = makeRow(SECRET)
  const noVersion = { ...row, currentVersionId: null }
  assert.equal(toResolvedModelConfig(noVersion), null)
})
