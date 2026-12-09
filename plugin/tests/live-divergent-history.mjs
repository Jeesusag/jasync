// Isolated integration fixture: two independent PostgreSQL schemas represent
// incompatible histories at the same cursor. No real vault or key is used.
import assert from "node:assert/strict";
import { Transport } from "../src/transport.ts";
import { seal } from "../src/crypto.ts";
import { decryptMarkdownRevision } from "../src/apply-revision.ts";
import { DownloadJournal,Downloader } from "../src/download.ts";
import { OperationJournal } from "../src/queue.ts";
import { bootstrapSnapshot } from "../src/snapshot-bootstrap.ts";

const {JASYNC_LIVE_VAULT:vault,JASYNC_LIVE_DEVICE:device,JASYNC_LIVE_TOKEN:token,JASYNC_LIVE_URL:firstURL,JASYNC_ALTERNATE_URL:secondURL}=process.env;
const request=async r=>{const response=await fetch(r.url,{method:r.method,headers:r.headers,body:r.body,redirect:"error"});return {status:response.status,text:await response.text()};};
const first=new Transport(firstURL,vault,token,request,true,device),second=new Transport(secondURL,vault,token,request,true,device);
await first.requireSyncCapabilities();await second.requireSyncCapabilities();
const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),fileId="db000000-0000-4000-8000-000000000001";
const b64=bytes=>btoa(Array.from(bytes,b=>String.fromCharCode(b)).join(""));
async function operation(id,base,content){
  const context={vaultId:vault,fileId,operationId:id,baseRevision:base,kind:"put"};
  const sealed=await seal(key,context,new TextEncoder().encode(JSON.stringify({version:1,path:"synthetic.md",content})));
  return {operationId:id,fileId,baseRevision:base,kind:"put",protocolVersion:1,nonce:b64(sealed.nonce),ciphertext:b64(sealed.ciphertext)};
}
const common=await operation("db000000-0000-4000-8000-000000000002","0","common"),original=await operation("db000000-0000-4000-8000-000000000003","1","original"),alternate=await operation("db000000-0000-4000-8000-000000000004","1","alternate");
assert.equal(await first.submitConditional(common,"0"),"1");assert.equal(await second.submitConditional(common,"0"),"1");
assert.equal(await first.submitConditional(original,"1"),"2");assert.equal(await second.submitConditional(alternate,"1"),"2");
const revision1=await first.revision("1"),revision2=await first.revision("2");assert.notDeepEqual(await second.revision("2"),revision2);
const memory=()=>({data:null,async read(){return this.data;},async replace(value){this.data=value;}});
let current=first,applied=0;
const source={changes:cursor=>current.changes(cursor),revision:cursor=>current.revision(cursor),verifyRevision:item=>current.verifyRevision(item),snapshot:(...args)=>current.snapshot(...args),vaultCursor:()=>current.vaultCursor()};
const incoming=memory(),journal=await DownloadJournal.load(incoming);await journal.stage(revision1);await journal.commit("1");
await assert.rejects(new Downloader(journal,source,{apply:async item=>{assert.equal((await decryptMarkdownRevision(key,vault,item)).content,"original");applied++;current=second;}}).drain(),/differs from staged/);
let reopened=await DownloadJournal.load(incoming);assert.equal(reopened.snapshot().cursor,"1");assert.deepEqual(reopened.snapshot().inflight,revision2);
current=first;await new Downloader(reopened,source,{apply:async item=>{assert.equal((await decryptMarkdownRevision(key,vault,item)).content,"original");applied++;}}).drain();assert.equal(reopened.snapshot().cursor,"2");assert.equal(applied,2);

const snap=memory(),download=await DownloadJournal.load(memory()),queue=await OperationJournal.load(memory());current=first;applied=0;
await assert.rejects(bootstrapSnapshot(snap,download,queue,source,{apply:async item=>{assert.equal((await decryptMarkdownRevision(key,vault,item)).content,"original");applied++;current=second;}}),/differs from staged/);
assert.equal(download.snapshot().cursor,"0");assert.deepEqual(JSON.parse(snap.data).inflight,revision2);assert.equal(await queue.confirmedBase(fileId),"0");
current=first;await bootstrapSnapshot(snap,download,queue,source,{apply:async item=>{assert.equal((await decryptMarkdownRevision(key,vault,item)).content,"original");applied++;}});assert.equal(download.snapshot().cursor,"2");assert.equal(applied,2);
