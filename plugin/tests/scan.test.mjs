import test from "node:test";
import assert from "node:assert/strict";
import { scanMarkdown } from "../src/scan.ts";
import { scanAttachments } from "../src/scan-attachments.ts";
import { LocalScanReviewError,localScanReviewMessage } from "../src/local-scan-review.ts";

test("large scans yield while retaining their captured path lists",async()=>{
  for(const kind of ["markdown","attachment"]){
    const paths=Array.from({length:1200},(_,i)=>`synthetic-${i}.${kind==="markdown"?"md":"bin"}`);
    let yielded=false;setTimeout(()=>{yielded=true;paths.splice(0,paths.length,"replacement.md");},0);
    const source={list:async()=>paths,readText:async()=>{throw new Error("unexpected read");},readBinary:async()=>{throw new Error("unexpected read");}};
    const catalog={list:async()=>[]},index=async()=>({get:async()=>null});
    const result=kind==="markdown"?await scanMarkdown(source,catalog,index,true):await scanAttachments(source,catalog,index);
    assert.equal(yielded,true);assert.equal(result.newPaths.length,1200);assert.equal(result.newPaths[0],`synthetic-0.${kind==="markdown"?"md":"bin"}`);
  }
});

const id="40000000-0000-4000-8000-000000000001",id2="40000000-0000-4000-8000-000000000002";
test("note size metadata rejects oversized new and tracked files before reading",async()=>{
  for(const tracked of [false,true]){
    let reads=0;const path="synthetic.md",source={list:async()=>[path],textSizeHint:async()=>25*1024*1024+1,readText:async()=>{reads++;return "synthetic";}};
    const catalog={list:async()=>tracked?[{fileId:id,path}]:[]},index=async()=>({get:async()=>({fileId:id,path,content:"base",revision:"1"})});
    const result=await scanMarkdown(source,catalog,index,true);
    assert.deepEqual(result.blocked,[{path,reason:"too-large"}]);assert.deepEqual(result.newPaths,[]);assert.equal(reads,0);
  }
});
test("small or absent note size hints do not bypass content size validation",async()=>{
  const path="synthetic.md",catalog={list:async()=>[{fileId:id,path}]},index=async()=>({get:async()=>({fileId:id,path,content:"base",revision:"1"})});
  for(const hint of [undefined,async()=>1]){
    const result=await scanMarkdown({list:async()=>[path],readText:async()=>"x".repeat(25*1024*1024+1),textSizeHint:hint},catalog,index,true);
    assert.deepEqual(result.blocked,[{path,reason:"too-large"}]);
  }
});
test("new oversized names require review while historical tracked names remain readable",async()=>{
  const long="界".repeat(85)+".md",source={list:async()=>[long],readText:async()=>"synthetic"},index=async fileId=>({get:async()=>({fileId,revision:"1",path:long,content:"synthetic"})});
  const fresh=await scanMarkdown(source,{list:async()=>[]},index,true);
  assert.deepEqual(fresh.newPaths,[]);assert.deepEqual(fresh.blocked,[{path:long,reason:"invalid-path"}]);
  const tracked=await scanMarkdown(source,{list:async()=>[{fileId:id,path:long}]},index,true);
  assert.deepEqual(tracked.unchanged,[{fileId:id,path:long}]);assert.deepEqual(tracked.missing,[]);
  const attachment="界".repeat(85)+".bin";
  await assert.rejects(scanAttachments({list:async()=>[attachment]}, {list:async()=>[]},index),error=>{
    assert.ok(error instanceof LocalScanReviewError);assert.deepEqual(error.issues,[{path:attachment,reason:"invalid-path"}]);
    assert.ok(!error.message.includes(attachment));assert.ok(!localScanReviewMessage(error).includes(attachment));return true;
  });
});
test("malformed new names stop scans while a tracked historical name remains readable",async()=>{
  const path="legacy-\ud800.md",source={list:async()=>[path],readText:async()=>"synthetic"};
  const index=async fileId=>({get:async()=>({fileId,revision:"1",path,content:"synthetic"})});
  const fresh=await scanMarkdown(source,{list:async()=>[]},index,true);
  assert.deepEqual(fresh.newPaths,[]);assert.deepEqual(fresh.blocked,[{path,reason:"invalid-path"}]);
  const tracked=await scanMarkdown(source,{list:async()=>[{fileId:id,path}]},index,true);
  assert.deepEqual(tracked.unchanged,[{fileId:id,path}]);
  const binary="legacy-\udc00.bin";
  await assert.rejects(scanAttachments({list:async()=>[binary]},{list:async()=>[]},index),error=>error instanceof LocalScanReviewError && error.issues[0].reason==="invalid-path");
});
test("historical catalog aliases block scanning rather than selecting an identity",async()=>{
  const entries=[{fileId:id,path:"bad\ud800.md"},{fileId:id2,path:"bad\ufffd.md"}],source={list:async()=>["bad\ufffd.md"],readText:async()=>{throw new Error("must not read ambiguous file");}},index=async()=>{throw new Error("must not read ambiguous index");};
  const result=await scanMarkdown(source,{list:async()=>entries},index,true);
  assert.equal(result.blocked.length,2);assert.deepEqual(result.modified,[]);assert.deepEqual(result.newPaths,[]);assert.ok(result.blocked.every(issue=>issue.reason==="path-collision"));
  await assert.rejects(scanAttachments({list:async()=>[]},{list:async()=>entries},index),error=>error instanceof LocalScanReviewError && error.issues.length===2);
});
test("tracked folders are not scanned as notes and block a file with the same portable path",async()=>{
  const catalog={list:async()=>[{fileId:id,path:"Notes.md",kind:"folder"}]},index=async()=>{throw new Error("folder index must not be opened as a file");};
  const empty=await scanMarkdown({list:async()=>[],readText:async()=>""},catalog,index,true);
  assert.deepEqual(empty.missing,[]);assert.deepEqual(empty.blocked,[]);
  const collision=await scanMarkdown({list:async()=>["notes.md"],readText:async()=>{throw new Error("must not read");}},catalog,index,true);
  assert.deepEqual(collision.newPaths,[]);assert.deepEqual(collision.blocked,[{path:"notes.md",reason:"path-collision"}]);
});
test("a note inside a tracked folder uses its file index",async()=>{
  const catalog={list:async()=>[{fileId:id,path:"notes",kind:"folder"},{fileId:id2,path:"notes/a.md"}]};
  const result=await scanMarkdown({list:async()=>["notes/a.md"],readText:async()=>"base"},catalog,async fileId=>({get:async()=>{assert.equal(fileId,id2);return {fileId,revision:"1",path:"notes/a.md",content:"base"};}}),true);
  assert.deepEqual(result.unchanged,[{fileId:id2,path:"notes/a.md"}]);assert.deepEqual(result.missing,[]);assert.deepEqual(result.blocked,[]);
});
test("scan distinguishes changes from missing files without deleting",async()=>{
  const catalog={list:async()=>[{fileId:id,path:"note.md"},{fileId:id2,path:"missing.md"}]};
  const source={list:async()=>["note.md","new.md",".obsidian/private.md",".git/secret.md"],readText:async()=>"local edit"};
  const index=async fileId=>({get:async()=>({fileId,revision:"1",path:fileId===id?"note.md":"missing.md",content:"base"})});
  const result=await scanMarkdown(source,catalog,index,true);
  assert.deepEqual(result.newPaths,["new.md"]);assert.deepEqual(result.modified,[{fileId:id,path:"note.md"}]);assert.deepEqual(result.missing,[{fileId:id2,path:"missing.md"}]);
  assert.equal(result.blocked.length,0);
});
test("partial startup, read errors and case collisions fail conservatively",async()=>{
  const catalog={list:async()=>[{fileId:id,path:"note.md"}]};
  const index=async()=>({get:async()=>({fileId:id,revision:"1",path:"note.md",content:"base"})});
  await assert.rejects(scanMarkdown({list:async()=>[],readText:async()=>""},catalog,index,false));
  const failed=await scanMarkdown({list:async()=>["note.md"],readText:async()=>{throw new Error("permission");}},catalog,index,true);
  assert.equal(failed.missing.length,0);assert.equal(failed.blocked[0].reason,"read-or-index-failure");
  const collision=await scanMarkdown({list:async()=>["note.md","NOTE.md"],readText:async()=>""},catalog,index,true);
  assert.equal(collision.missing.length,0);assert.equal(collision.blocked.length,2);
});
test("tombstones do not infer restoration from a reappearing path",async()=>{
  const catalog={list:async()=>[{fileId:id,path:"note.md"}]};
  const index=async()=>({get:async()=>({fileId:id,revision:"2",path:"note.md",content:"old",deleted:true})});
  const missing=await scanMarkdown({list:async()=>[],readText:async()=>""},catalog,index,true);
  assert.equal(missing.missing.length,0);
  const reappeared=await scanMarkdown({list:async()=>["note.md"],readText:async()=>"new"},catalog,index,true);
  assert.equal(reappeared.blocked[0].reason,"deleted-local-file");assert.equal(reappeared.modified.length,0);
  const inconsistent=await scanMarkdown({list:async()=>[],readText:async()=>""},catalog,async()=>({get:async()=>({fileId:id,revision:"2",path:"other.md",content:"old",deleted:true})}),true);
  assert.equal(inconsistent.blocked[0].reason,"base-unavailable");assert.equal(inconsistent.missing.length,0);
});
