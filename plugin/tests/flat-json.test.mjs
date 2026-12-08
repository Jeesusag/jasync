import test from "node:test";
import assert from "node:assert/strict";
import { parseFlatJson } from "../src/flat-json.ts";

test("flat payloads accept whitespace, reordered keys, escapes and punctuation in strings",()=>{
  assert.deepEqual(parseFlatJson(' { "content" : "a,}\\\"b\\\\c", "pa\\u0074h" : "x.md", "version" : 1 } '),{content:'a,}"b\\c',path:"x.md",version:1});
});
test("flat payloads reject duplicate decoded keys, nesting and invalid JSON",()=>{
  for(const text of ['{"path":"a","pa\\u0074h":"b"}','{"x":{}}','{"x":[1]}','{"x":1,}','{"x":"unterminated}'])assert.throws(()=>parseFlatJson(text));
});
