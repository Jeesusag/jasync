import test from "node:test";
import assert from "node:assert/strict";
import { scanAttachments } from "../src/scan-attachments.ts";
import { LocalScanReviewError,localScanReviewMessage } from "../src/local-scan-review.ts";
import { maxAttachmentBytes } from "../src/attachment-payload.ts";

const review=(reason,paths)=>error=>{
  assert.ok(error instanceof LocalScanReviewError);
  assert.deepEqual(error.issues,paths.map(path=>({path,reason})));
  for(const path of paths){assert.ok(!error.message.includes(path));assert.ok(!localScanReviewMessage(error).includes(path));}
  return true;
};

test("tracked folders are not attachments and a same-path file is rejected even when pending",async()=>{
  const catalog={list:async()=>[{fileId:"40000000-0000-4000-8000-000000000001",path:"Assets",kind:"folder"}]},index=async()=>{throw new Error("must not open folder index");};
  assert.deepEqual(await scanAttachments({list:async()=>[],readBinary:async()=>new Uint8Array()},catalog,index),{newPaths:[],modified:[],missing:[]});
  await assert.rejects(scanAttachments({list:async()=>["assets"],readBinary:async()=>{throw new Error("must not read");}},catalog,index,".obsidian",new Set(["assets"])),review("path-collision",["assets"]));
});
test("an attachment inside a tracked folder uses its file index",async()=>{
  const folder="40000000-0000-4000-8000-000000000001",file="40000000-0000-4000-8000-000000000002";
  const catalog={list:async()=>[{fileId:folder,path:"assets",kind:"folder"},{fileId:file,path:"assets/a.bin"}]};
  const result=await scanAttachments({list:async()=>["assets/a.bin"],readBinary:async()=>Uint8Array.of(1)},catalog,async id=>({get:async()=>{assert.equal(id,file);return {fileId:id,revision:"1",path:"assets/a.bin",content:"AQ=="};}}));
  assert.deepEqual(result,{newPaths:[],modified:[],missing:[]});
});

test("a base for a different identity cannot classify an attachment as unchanged or modified",async()=>{
  const file="40000000-0000-4000-8000-000000000002",other="40000000-0000-4000-8000-000000000003";
  const catalog={list:async()=>[{fileId:file,path:"assets/a.bin"}]};let reads=0;
  const source={list:async()=>["assets/a.bin"],readBinary:async()=>{reads++;return Uint8Array.of(1);}};
  const index=async()=>({get:async()=>({fileId:other,revision:"1",path:"assets/a.bin",content:"AQ=="})});
  await assert.rejects(scanAttachments(source,catalog,index),review("base-unavailable",["assets/a.bin"]));
  assert.equal(reads,0);
});

test("tracked attachment state and size problems are available for review",async()=>{
  const file="40000000-0000-4000-8000-000000000002",path="assets/a.bin";
  const catalog={list:async()=>[{fileId:file,path}]};
  let reads=0;const source={list:async()=>[path],readBinary:async()=>{reads++;return new Uint8Array(maxAttachmentBytes+1);}};
  const index=value=>async()=>({get:async()=>value});
  await assert.rejects(scanAttachments(source,catalog,index(null)),review("base-unavailable",[path]));
  await assert.rejects(scanAttachments(source,catalog,index({fileId:file,path,deleted:true})),review("deleted-local-file",[path]));
  assert.equal(reads,0);
  await assert.rejects(scanAttachments(source,catalog,index({fileId:file,path,content:""})),review("too-large",[path]));
  assert.equal(reads,1);
  source.list=async()=>[];
  await assert.rejects(scanAttachments(source,catalog,index({fileId:file,path:"different.bin"})),review("base-unavailable",[path]));
});

test("unexpected attachment index and read errors remain observable",async()=>{
  const file="40000000-0000-4000-8000-000000000002",path="a.bin",catalog={list:async()=>[{fileId:file,path}]};
  const failure=new Error("synthetic failure"),source={list:async()=>[path],readBinary:async()=>{throw failure;}};
  await assert.rejects(scanAttachments(source,catalog,async()=>{throw failure;}),error=>error===failure);
  await assert.rejects(scanAttachments(source,catalog,async()=>({get:async()=>({fileId:file,path,content:""})})),error=>error===failure);
});

test("size hints reject oversized new files before reading, and do not trust small or invalid metadata",async()=>{
  const path="synthetic.bin",catalog={list:async()=>[]},index=async()=>({get:async()=>null});
  let reads=0,size=maxAttachmentBytes+1;
  const source={list:async()=>[path],sizeHint:async()=>size,readBinary:async()=>{reads++;return new Uint8Array(maxAttachmentBytes+1);}};
  await assert.rejects(scanAttachments(source,catalog,index),review("too-large",[path]));assert.equal(reads,0);
  size=NaN;await assert.rejects(scanAttachments(source,catalog,index),error=>error instanceof LocalScanReviewError && error.issues[0].reason==="inconsistent-read");assert.equal(reads,0);
  size=1;assert.deepEqual((await scanAttachments(source,catalog,index)).newPaths,[path]);assert.equal(reads,0);
});

test("a pending move destination does not hide a case collision",async()=>{
  const source={list:async()=>["a.pdf","A.pdf"],readBinary:async()=>new Uint8Array()};
  await assert.rejects(scanAttachments(source,{list:async()=>[]},async()=>({get:async()=>null}),".obsidian",new Set(["a.pdf"])),review("path-collision",["a.pdf","A.pdf"]));
});

test("a pending destination cannot hide a different tracked spelling",async()=>{
  const path="a.pdf",source={list:async()=>[path],readBinary:async()=>{throw new Error("must not read");}};
  const catalog={list:async()=>[{fileId:"40000000-0000-4000-8000-000000000001",path:"A.pdf"}]};
  await assert.rejects(scanAttachments(source,catalog,async()=>{throw new Error("must not read index");},".obsidian",new Set([path])),review("path-collision",["A.pdf",path]));
});

test("a deferred attachment rename protects the destination and rejects extra aliases or conflicting moves",async()=>{
  const file="40000000-0000-4000-8000-000000000002",catalog={list:async()=>[{fileId:file,path:"Photo.bin"}]};
  const index=async()=>{throw new Error("pending file must not be read");},pending=new Set(["Photo.bin","photo.bin"]),move={from:"Photo.bin",to:"photo.bin"};
  const source=paths=>({list:async()=>paths,readBinary:async()=>{throw new Error("pending file must not be read");}});
  assert.deepEqual(await scanAttachments(source(["photo.bin"]),catalog,index,".obsidian",pending,[move]),{newPaths:[],modified:[],missing:[]});
  await assert.rejects(scanAttachments(source(["photo.bin","PHOTO.bin"]),catalog,index,".obsidian",pending,[move]),review("path-collision",["photo.bin","PHOTO.bin"]));
  await assert.rejects(scanAttachments(source(["photo.bin"]),catalog,index,".obsidian",pending,[move,{from:"Other.bin",to:"photo.bin"}]),review("path-collision",["Photo.bin","photo.bin"]));
  await assert.rejects(scanAttachments(source(["Photo.bin"]),catalog,index,".obsidian",pending,[move]),review("path-collision",["photo.bin","Photo.bin"]));
});

test("attachment scan reports invalid names and aliases for explicit review without reading bytes",async()=>{
  let reads=0,indexReads=0;
  const index=async()=>{indexReads++;throw new Error("unexpected index");};
  const check=async(paths,entries,expected,pending=new Set())=>{
    const source={list:async()=>paths,readBinary:async()=>{reads++;throw new Error("unexpected read");}};
    await assert.rejects(scanAttachments(source,{list:async()=>entries},index,".obsidian",pending),review(expected.reason,expected.paths));
  };
  await check(["invalid?.bin"],[],{reason:"invalid-path",paths:["invalid?.bin"]});
  await check(["a.bin","A.bin"],[],{reason:"path-collision",paths:["a.bin","A.bin"]});
  await check(["A.bin"],[{fileId:"40000000-0000-4000-8000-000000000001",path:"a.bin"}],{reason:"path-collision",paths:["a.bin","A.bin"]});
  await check([],[],{reason:"path-collision",paths:["a.bin","A.bin"]},new Set(["a.bin","A.bin"]));
  assert.equal(reads,0);assert.equal(indexReads,0);
});
