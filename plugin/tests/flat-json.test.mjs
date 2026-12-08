import test from "node:test";
import assert from "node:assert/strict";
import { parseFlatJson } from "../src/flat-json.ts";

test("flat payloads accept whitespace, reordered keys, escapes and punctuation in strings",()=>{
  assert.deepEqual(parseFlatJson(' { "content" : "a,}\\\"b\\\\c", "pa\\u0074h" : "x.md", "version" : 1 } '),{content:'a,}"b\\c',path:"x.md",version:1});
});
test("flat payloads reject duplicate decoded keys, nesting and invalid JSON",()=>{
  for(const text of ['{"path":"a","pa\\u0074h":"b"}','{"x":{}}','{"x":[1]}','{"x":1,}','{"x":"unterminated}'])assert.throws(()=>parseFlatJson(text));
});
test("escaped quotes and backslash runs do not hide a following duplicate key",()=>{
  for(let count=0;count<40;count++){
    const content="\\".repeat(count)+'"{},'+"\\".repeat(39-count),encoded=JSON.stringify(content);
    assert.deepEqual(parseFlatJson(`{"content":${encoded},"version":1}`),{content,version:1});
    assert.throws(()=>parseFlatJson(`{"content":${encoded},"version":1,"ver\\u0073ion":1}`),/Duplicate/);
  }
  const dense="\\".repeat(5000)+'"end',encoded=JSON.stringify(dense);
  assert.deepEqual(parseFlatJson(`{"content":${encoded},"version":1}`),{content:dense,version:1});
  assert.throws(()=>parseFlatJson(`{"content":${encoded},"version":1,"version":2}`),/Duplicate/);
});
