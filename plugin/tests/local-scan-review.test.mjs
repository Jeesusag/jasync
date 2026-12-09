import test from "node:test";
import assert from "node:assert/strict";
import { LocalScanReviewError,localScanReviewMessage } from "../src/local-scan-review.ts";
import { retryableSyncError } from "../src/retry.ts";

test("scan review notices are actionable and do not expose local paths",()=>{
  for(const reason of ["files","attachments"]){
    const error=new LocalScanReviewError(reason),message=localScanReviewMessage(error);
    assert.match(message,/revis|Revisa/);
    assert.match(message,/cola/);
    assert.equal(retryableSyncError(error),false);
  }
  assert.match(localScanReviewMessage(new LocalScanReviewError("attachments")),/adjunto/);
  assert.equal(localScanReviewMessage(new Error("private/path.md")),null);
});
