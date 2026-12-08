// Isolated interoperability fixture; never uses a real vault or key.
import assert from "node:assert/strict";
import { sealFolderOperationV2,openFolderOperationV2 } from "../src/folder-operation.ts";
import { TransportV2 } from "../src/transport-v2.ts";
import { OperationJournal } from "../src/queue.ts";
import { Uploader } from "../src/upload.ts";
import { DownloadJournal,Downloader } from "../src/download.ts";

const { JASYNC_LIVE_VAULT:vault, JASYNC_LIVE_DEVICE:device, JASYNC_LIVE_TOKEN:token, JASYNC_LIVE_URL:url } = process.env;
const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
const payload={version:4,type:"folder",action:"create",path:"synthetic-empty"};
const op=await sealFolderOperationV2(key,vault,device,"ea000000-0000-4000-8000-000000000003","0",payload);
const storage={data:null,async read(){return this.data;},async replace(value){this.data=value;}};
const journal=await OperationJournal.load(storage);await journal.enqueue(op);
let lost=true;
const transport=new TransportV2(url,vault,device,token,async request=>{
  const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error"});
  const text=await response.text();
  if(request.method==="POST" && response.ok && lost){lost=false;throw new Error("synthetic lost acknowledgement");}
  return {status:response.status,text};
},true);
await assert.rejects(new Uploader(journal,transport).flush());
const reopened=await OperationJournal.load(storage);assert.deepEqual(await reopened.pending(),[op]);
assert.deepEqual(await new Uploader(reopened,transport).flush(),{sent:1,remaining:0});
const revision=await transport.revision("1");
assert.deepEqual(await transport.changes("0"),[revision]);
const incoming={data:null,writes:0,failAt:3,async read(){return this.data;},async replace(value){if(++this.writes===this.failAt)throw new Error("synthetic disk failure");this.data=value;}};
const journalV2=await DownloadJournal.loadV2(incoming);let applied=0;
const applier={apply:async item=>{assert.deepEqual(await openFolderOperationV2(key,vault,item),payload);applied++;}};
await assert.rejects(new Downloader(journalV2,transport,applier).drain());
incoming.failAt=0;const recovered=await DownloadJournal.loadV2(incoming);
assert.deepEqual(recovered.snapshot().inflight,revision);assert.equal(await new Downloader(recovered,transport,applier).drain(),1);assert.equal(applied,2);
await assert.rejects(DownloadJournal.load(incoming));
assert.deepEqual(await transport.history(op.fileId),[revision]);
assert.deepEqual(await transport.snapshot(),{cut:"1",items:[revision],nextAfter:op.fileId});
assert.deepEqual(await transport.snapshot("1",op.fileId),{cut:"1",items:[],nextAfter:""});
const cancelId="ea000000-0000-4000-8000-000000000006";
await transport.cancelOperation(cancelId);await transport.cancelOperation(cancelId);
const ticket=await transport.eventTicket();assert.match(ticket,/^[A-Za-z0-9_-]{43}$/);assert.ok(!transport.eventURL().includes(ticket));
assert.equal(revision.protocol_version,2);
assert.deepEqual(await openFolderOperationV2(key,vault,revision),payload);
await assert.rejects(openFolderOperationV2(key,vault,{...revision,payload_format:3}));
await assert.rejects(openFolderOperationV2(key,vault,{...revision,device_id:"ea000000-0000-4000-8000-000000000005"}));
