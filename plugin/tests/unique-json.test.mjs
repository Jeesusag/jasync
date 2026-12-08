import test from "node:test";
import assert from "node:assert/strict";
import { parseUniqueJson } from "../src/unique-json.ts";

test("nested duplicate keys, including escaped aliases, are rejected",()=>{
  for(const text of ['{"a":1,"a":2}','{"a":[{"x":1,"\\u0078":2}]}','{"a":{"b":1,"b":2}}'])assert.throws(()=>parseUniqueJson(text),/Duplicate JSON field/);
  assert.deepEqual(parseUniqueJson(' { "a": [ {"x":1}, {"x":2} ], "b":"escaped \\\" quote", "c":null } '),{a:[{x:1},{x:2}],b:'escaped " quote',c:null});
});
test("nested JSON has a bounded depth",()=>{
  assert.throws(()=>parseUniqueJson("[".repeat(66)+"0"+"]".repeat(66)),/nesting limit/);
});
