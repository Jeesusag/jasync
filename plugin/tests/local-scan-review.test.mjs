import test from "node:test";
import assert from "node:assert/strict";
import { LocalScanReviewError,localScanIssueLabel,localScanReviewMessage } from "../src/local-scan-review.ts";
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
  const issues=Array.from({length:120},(_,i)=>({path:`synthetic-${i}.md`,reason:"missing"})),error=new LocalScanReviewError("files",issues);
  issues[0].path="changed.md";
  assert.equal(error.total,120);assert.equal(error.issues.length,100);assert.equal(error.issues[0].path,"synthetic-0.md");
  assert.doesNotMatch(error.message,/synthetic/);assert.doesNotMatch(localScanReviewMessage(error),/synthetic/);
});

test("review labels distinguish missing files, collisions and unreadable bases",()=>{
  assert.match(localScanIssueLabel("missing"),/no encontrado/);
  assert.match(localScanIssueLabel("path-collision"),/colisión/);
  assert.match(localScanIssueLabel("read-or-index-failure"),/leer/);
  assert.match(localScanIssueLabel("inconsistent-read"),/Lectura incompleta.*revisa.*vuelve a intentar/);
  assert.equal(localScanIssueLabel("constructor"),"Revisión necesaria");
});
