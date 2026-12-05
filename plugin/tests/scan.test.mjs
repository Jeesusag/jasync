import test from "node:test";
import assert from "node:assert/strict";
import { scanMarkdown } from "../src/scan.ts";

const id="40000000-0000-4000-8000-000000000001",id2="40000000-0000-4000-8000-000000000002";
test("scan distinguishes changes from missing files without deleting",async()=>{
  const catalog={list:async()=>[{fileId:id,path:"note.md"},{fileId:id2,path:"missing.md"}]};
  const source={list:async()=>["note.md","new.md",".obsidian/private.md",".git/secret.md"],readText:async()=>"local edit"};
  const index=async()=>({get:async()=>({fileId:id,revision:"1",path:"note.md",content:"base"})});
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
