import test from "node:test";
import assert from "node:assert/strict";
import { plan } from "../src/reconcile.ts";

const original={path:"note.md",digest:"a"}, edit={path:"note.md",digest:"b"}, other={path:"note.md",digest:"c"}, renamed={path:"moved.md",digest:"a"};
test("preserves concurrent edits, deletes and moves as conflicts",()=>{
  for(const [local,remote] of [[edit,other],[null,edit],[renamed,other],[renamed,{path:"other.md",digest:"a"}]]) assert.deepEqual(plan(original,local,remote),{action:"conflict",reason:"concurrent-change"});
  assert.deepEqual(plan(original,original,null),{action:"confirm-remote-delete"});
  assert.deepEqual(plan(original,edit,original),{action:"upload-local"});
  assert.deepEqual(plan(original,original,edit),{action:"apply-remote"});
  assert.deepEqual(plan(original,edit,edit),{action:"unchanged"});
});
test("initial overlap and destination collisions do not overwrite",()=>{
  assert.deepEqual(plan(undefined,edit,other),{action:"conflict",reason:"initial-overlap"});
  assert.deepEqual(plan(undefined,null,edit),{action:"apply-remote"});
  assert.deepEqual(plan(undefined,edit,null),{action:"upload-local"});
  assert.deepEqual(plan(original,original,edit,true),{action:"conflict",reason:"path-collision"});
});
