import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

// Bundle the real adapter with a minimal API-shaped Obsidian test double.
const compiled=await build({stdin:{contents:'export {ObsidianMarkdownVault,ObsidianFolderPathSource} from "./src/obsidian-vault.ts"; export {readAttachmentForSync} from "./src/local-attachment.ts"; export {scanAttachments} from "./src/scan-attachments.ts"; export {LocalScanReviewError} from "./src/local-scan-review.ts"; export {TFile,TFolder} from "obsidian";',resolveDir:process.cwd(),loader:"ts"},bundle:true,write:false,platform:"node",format:"esm",plugins:[{name:"fake-obsidian",setup(build){
  build.onResolve({filter:/^obsidian$/},()=>({path:"obsidian",namespace:"fake"}));
  build.onLoad({filter:/.*/,namespace:"fake"},()=>({contents:'export class TFile { constructor(path,size=0){this.path=path;this.stat={size};} } export class TFolder { constructor(path){this.path=path;} }',loader:"js"}));
}}]});
const {ObsidianMarkdownVault,ObsidianFolderPathSource,readAttachmentForSync,scanAttachments,LocalScanReviewError,TFile,TFolder}=await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].contents).toString("base64")}`);

test("Obsidian note size metadata is read without loading its contents",async()=>{
  const file=new TFile("synthetic.md",25*1024*1024+1);let reads=0;
  const vault=new ObsidianMarkdownVault({getAbstractFileByPath:path=>path===file.path?file:null,read:async()=>{reads++;return "";}});
  assert.equal(await vault.textSizeHint(file.path),25*1024*1024+1);assert.equal(reads,0);
  await assert.rejects(vault.textSizeHint("missing.md"),/unavailable/);
});

test("Obsidian adapter creates nested binary files and reads their exact bytes",async()=>{
  const files=new Map(),contents=new Map();
  const api={getAllLoadedFiles:()=>[...files.values()],getFiles:()=>[...files.values()].filter(f=>f instanceof TFile),getMarkdownFiles:()=>[],getAbstractFileByPath:p=>files.get(p)??null,
    createFolder:async p=>{if(files.has(p))throw new Error("exists");files.set(p,new TFolder(p));},
    createBinary:async(p,b)=>{if(files.has(p))throw new Error("exists");const bytes=new Uint8Array(b);files.set(p,new TFile(p,bytes.length));contents.set(p,bytes.slice());},
    readBinary:async file=>contents.get(file.path).slice().buffer};
  const vault=new ObsidianMarkdownVault(api),bytes=Uint8Array.of(0,128,255);
  await vault.createBinary("nested/file.pdf",bytes);
  assert.equal(await vault.binarySizeHint("nested/file.pdf"),bytes.length);
  await assert.rejects(vault.binarySizeHint("missing.pdf"),/unavailable/);
  assert.deepEqual(await vault.listBinary(),["nested/file.pdf"]);
  assert.deepEqual(await vault.readBinary("nested/file.pdf"),bytes);
  await assert.rejects(vault.createBinary("nested/file.pdf",bytes),/exists/);
  assert.deepEqual(await vault.readBinary("nested/file.pdf"),bytes);
  files.get("nested/file.pdf").stat.size=16*1024*1024+1;
  await assert.rejects(vault.readBinary("nested/file.pdf"),/size limit/);
});

test("Obsidian adapter rejects a binary moved while reading",async()=>{
  const file=new TFile("a.pdf",1);
  const api={getAbstractFileByPath:()=>file,readBinary:async()=>{file.path="moved.pdf";return Uint8Array.of(1).buffer;}};
  await assert.rejects(new ObsidianMarkdownVault(api).readBinary("a.pdf"),/moved/);
});
test("Obsidian adapter refuses incomplete or inconsistent binary reads",async()=>{
  for(const [size,actual] of [[4,3],[3,4],[-1,0],[NaN,0]]){
    const file=new TFile("synthetic.pdf",size);let reads=0;
    const api={getAbstractFileByPath:()=>file,readBinary:async()=>{reads++;return new ArrayBuffer(actual);}};
    await assert.rejects(new ObsidianMarkdownVault(api).readBinary(file.path),/read is inconsistent/);
    assert.equal(reads,Number.isSafeInteger(size) && size>=0?1:0);
  }
});
test("inconsistent attachment reads are available for review without exposing paths in notices",async()=>{
  const path="synthetic-private.pdf",file=new TFile(path,3),api={getAbstractFileByPath:()=>file,readBinary:async()=>new ArrayBuffer(2)};
  const vault=new ObsidianMarkdownVault(api),source={list:async()=>[path],readBinary:path=>vault.readBinary(path),sizeHint:path=>vault.binarySizeHint(path)};
  const review=error=>error instanceof LocalScanReviewError && error.issues[0].path===path && error.issues[0].reason==="inconsistent-read" && !error.message.includes(path);
  await assert.rejects(readAttachmentForSync(source,path),review);
  const catalog={list:async()=>[{fileId:"40000000-0000-4000-8000-000000000001",path}]};
  const index=async()=>({get:async()=>({fileId:"40000000-0000-4000-8000-000000000001",path,content:""})});
  await assert.rejects(scanAttachments(source,catalog,index),review);
  file.stat.size=NaN;await assert.rejects(scanAttachments(source,catalog,index),review);
});
test("Obsidian adapter captures binary bytes before preparing parent folders",async()=>{
  let release,entered,saved;const gate=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;}),files=new Map();
  const api={getAbstractFileByPath:path=>files.get(path)??null,createFolder:async path=>{entered();await gate;files.set(path,new TFolder(path));},createBinary:async(_path,bytes)=>{saved=new Uint8Array(bytes);}};
  const input=Uint8Array.of(1,2,3),pending=new ObsidianMarkdownVault(api).createBinary("nested/file.pdf",input);
  await started;input.fill(9);release();await pending;assert.deepEqual(saved,Uint8Array.of(1,2,3));
});
test("Obsidian adapter rejects a replaced parent while preparing nested files",async()=>{
  for(const mode of ["text","binary"]){
    const parent=new TFolder("parent"),files=new Map([["parent",parent]]);let created=false;
    const api={getAbstractFileByPath:p=>files.get(p)??null,
      createFolder:async path=>{files.set(path,new TFolder(path));files.set("parent",new TFolder("parent"));},
      create:async()=>{created=true;},createBinary:async()=>{created=true;}};
    const vault=new ObsidianMarkdownVault(api);
    if(mode==="text")await assert.rejects(vault.createText("parent/child/note.md","synthetic"),/folder changed/);
    else await assert.rejects(vault.createBinary("parent/child/image.bin",Uint8Array.of(1)),/folder changed/);
    assert.equal(created,false);
  }
});
test("Obsidian adapter rejects an attachment that grows beyond the limit during reading",async()=>{
  const file=new TFile("a.pdf",1),api={getAbstractFileByPath:()=>file,readBinary:async()=>new ArrayBuffer(16*1024*1024+1)};
  await assert.rejects(new ObsidianMarkdownVault(api).readBinary("a.pdf"),/size limit/);
});
test("Obsidian size guards reach sync review without losing other source errors",async()=>{
  const path="synthetic.pdf",id="40000000-0000-4000-8000-000000000001",file=new TFile(path,16*1024*1024+1);
  let reads=0;const api={getAbstractFileByPath:()=>file,readBinary:async()=>{reads++;return new ArrayBuffer(16*1024*1024+1);}};
  const vault=new ObsidianMarkdownVault(api),source={list:async()=>[path],readBinary:path=>vault.readBinary(path)};
  const review=error=>error instanceof LocalScanReviewError && error.issues[0].path===path && error.issues[0].reason==="too-large" && !error.message.includes(path);
  await assert.rejects(readAttachmentForSync(source,path),review);assert.equal(reads,0);
  const catalog={list:async()=>[{fileId:id,path}]},index=async()=>({get:async()=>({fileId:id,path,content:""})});
  await assert.rejects(scanAttachments(source,catalog,index),review);assert.equal(reads,0);
  file.stat.size=1;
  await assert.rejects(readAttachmentForSync(source,path),review);assert.equal(reads,1);
  const failure=new Error("synthetic read failure");api.readBinary=async()=>{throw failure;};
  await assert.rejects(readAttachmentForSync(source,path),error=>error===failure);
});
test("Obsidian adapter rejects a replacement at the same path during reads and updates",async()=>{
  for(const mode of ["text","binary","process"]){
    let current=new TFile("a.md",1),applied=false;
    const api={getAbstractFileByPath:()=>current,
      read:async()=>{current=new TFile("a.md",1);return "old";},
      readBinary:async()=>{current=new TFile("a.md",1);return Uint8Array.of(1).buffer;},
      process:async(_file,callback)=>{current=new TFile("a.md",1);callback("old");applied=true;}};
    const vault=new ObsidianMarkdownVault(api);
    if(mode==="text")await assert.rejects(vault.readText("a.md"),/replaced/);
    else if(mode==="binary")await assert.rejects(vault.readBinary("a.md"),/replaced/);
    else await assert.rejects(vault.processText("a.md",()=>"new"),/replaced/);
    assert.equal(applied,false);
  }
});
test("Obsidian adapter rejects detected changes to a file during reading",async()=>{
  for(const mode of ["text","binary"])for(const field of ["mtime","size"]){
    const file=new TFile("synthetic.md",1);file.stat.mtime=100;
    const change=()=>{file.stat[field]++;};
    const api={getAbstractFileByPath:()=>file,read:async()=>{change();return "a";},readBinary:async()=>{change();return Uint8Array.of(1).buffer;}};
    const vault=new ObsidianMarkdownVault(api);
    if(mode==="text")await assert.rejects(vault.readText(file.path),/changed during reading/);
    else await assert.rejects(vault.readBinary(file.path),/changed during reading/);
  }
});
test("folder path adapter includes files and folders and rejects unknown entries",async()=>{
  let items=[new TFolder("/"),new TFolder("empty"),new TFile("empty/file.md")];
  const source=new ObsidianFolderPathSource({getAllLoadedFiles:()=>items});
  assert.deepEqual(await source.listEntries(),[{path:"/",kind:"folder"},{path:"empty",kind:"folder"},{path:"empty/file.md",kind:"file"}]);
  items=[{path:"unknown"}];await assert.rejects(source.listEntries(),/Unsupported vault entry/);
  items=Array.from({length:10001},()=>new TFile("x"));await assert.rejects(source.listEntries(),/scan limit/);
});
