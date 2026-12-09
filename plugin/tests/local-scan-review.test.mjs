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

test("review paths are bounded and never included in error or notice text",()=>{
  const paths=Array.from({length:120},(_,i)=>`synthetic-${i}.md`),error=new LocalScanReviewError("files",paths);
  paths[0]="changed.md";
  assert.equal(error.total,120);assert.equal(error.paths.length,100);assert.equal(error.paths[0],"synthetic-0.md");
  assert.doesNotMatch(error.message,/synthetic/);assert.doesNotMatch(localScanReviewMessage(error),/synthetic/);
});
