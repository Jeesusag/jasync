import test from "node:test";
import assert from "node:assert/strict";
import { filterDeferredScanCollisions } from "../src/deferred-scan.ts";

test("only a matching unambiguous observed rename explains a tracked spelling mismatch",()=>{
  const issue={path:"note.md",reason:"path-collision",trackedPath:"Note.md"};
  assert.deepEqual(filterDeferredScanCollisions([issue],[{from:"Note.md",to:"note.md"}]),[]);
  assert.deepEqual(filterDeferredScanCollisions([issue],[{from:"Other.md",to:"note.md"}]),[issue]);
  assert.deepEqual(filterDeferredScanCollisions([issue],[{from:"Note.md",to:"note.md"},{from:"Other.md",to:"note.md"}]),[issue]);
  const alias={path:"note.md",reason:"path-collision"};
  assert.deepEqual(filterDeferredScanCollisions([alias],[{from:"Note.md",to:"note.md"}]),[alias]);
});
