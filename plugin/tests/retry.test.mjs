import test from "node:test";
import assert from "node:assert/strict";
import { NetworkError,retryableSyncError,syncFailureStatus } from "../src/retry.ts";
import { CancellationQuotaError,QuotaError,TransportError } from "../src/transport.ts";
import { LocalConflict } from "../src/apply-markdown.ts";
import { LocalScanReviewError } from "../src/local-scan-review.ts";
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
test("connection status names possible causes without asserting the TLS failure",()=>{
  assert.match(syncFailureStatus(new NetworkError()),/red, TLS o CORS/);
  assert.match(syncFailureStatus(new TransportError(503)),/temporalmente/);
  assert.equal(syncFailureStatus(new LocalConflict("private path")),"Conflicto requiere revisión");
  assert.equal(syncFailureStatus(new LocalConflict("File changed locally")),"Archivo cambió localmente; requiere revisión");
  assert.equal(syncFailureStatus(new LocalConflict("Original path requires review")),"Cambio de ruta remoto requiere revisión");
  assert.equal(syncFailureStatus(new LocalConflict("Move destination requires review")),"Cambio de ruta remoto requiere revisión");
  assert.equal(syncFailureStatus(new LocalScanReviewError("files")),"Archivos requieren revisión");
  assert.equal(syncFailureStatus(new QuotaError()),"Límite del servidor requiere revisión");
  assert.equal(syncFailureStatus(new Error("private details")),"Requiere atención");
});
