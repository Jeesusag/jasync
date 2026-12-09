import test from "node:test";
import assert from "node:assert/strict";
import { NetworkError,retryableSyncError } from "../src/retry.ts";
import { CancellationQuotaError,QuotaError,TransportError } from "../src/transport.ts";
test("only connectivity and temporary server failures retry automatically",()=>{
  assert.equal(retryableSyncError(new NetworkError()),true);
  assert.equal(retryableSyncError(new TypeError("local error")),false);
  assert.equal(retryableSyncError(new DOMException("local abort","AbortError")),false);
  assert.equal(retryableSyncError(new TransportError(503)),true);
  assert.equal(retryableSyncError(new TransportError(429)),true);
  assert.equal(retryableSyncError(new QuotaError()),false);
  assert.equal(retryableSyncError(new CancellationQuotaError()),false);
  assert.equal(retryableSyncError(new TransportError(409)),false);
  assert.equal(retryableSyncError(new Error("local conflict")),false);
});
