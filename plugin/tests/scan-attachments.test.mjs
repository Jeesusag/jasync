import test from "node:test";
import assert from "node:assert/strict";
import { scanAttachments } from "../src/scan-attachments.ts";

test("tracked folders are not attachments and a same-path file is rejected even when pending",async()=>{
  const catalog={list:async()=>[{fileId:"40000000-0000-4000-8000-000000000001",path:"Assets",kind:"folder"}]},index=async()=>{throw new Error("must not open folder index");};
  assert.deepEqual(await scanAttachments({list:async()=>[],readBinary:async()=>new Uint8Array()},catalog,index),{newPaths:[],modified:[],missing:[]});
  await assert.rejects(scanAttachments({list:async()=>["assets"],readBinary:async()=>{throw new Error("must not read");}},catalog,index,".obsidian",new Set(["assets"])),/collision/);
});
test("an attachment inside a tracked folder uses its file index",async()=>{
  const folder="40000000-0000-4000-8000-000000000001",file="40000000-0000-4000-8000-000000000002";
  const catalog={list:async()=>[{fileId:folder,path:"assets",kind:"folder"},{fileId:file,path:"assets/a.bin"}]};
  const result=await scanAttachments({list:async()=>["assets/a.bin"],readBinary:async()=>Uint8Array.of(1)},catalog,async id=>({get:async()=>{assert.equal(id,file);return {fileId:id,revision:"1",path:"assets/a.bin",content:"AQ=="};}}));
  assert.deepEqual(result,{newPaths:[],modified:[],missing:[]});
});

test("a pending move destination does not hide a case collision",async()=>{
  const source={list:async()=>["a.pdf","A.pdf"],readBinary:async()=>new Uint8Array()};
  await assert.rejects(scanAttachments(source,{list:async()=>[]},async()=>({get:async()=>null}),".obsidian",new Set(["a.pdf"])),/collision/);
});
