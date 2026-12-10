import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { TransportV2,hasCompatibleRevisionFields,validCompatibleRevision } from "../src/transport-v2.ts";
import { operationDigest } from "../src/transport.ts";
import { OperationJournal } from "../src/queue.ts";
import { Uploader } from "../src/upload.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",token="A".repeat(43);
const op={operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:2,payloadFormat:4,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
const revision={cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:2,payload_format:4,nonce:op.nonce,ciphertext:op.ciphertext};
test("structural revision checks never replace full Base64 validation",()=>{
  assert.equal(hasCompatibleRevisionFields(revision),true);assert.equal(validCompatibleRevision(revision),true);
  const malformed={...revision,ciphertext:"A".repeat(23)+"!"};
  assert.equal(hasCompatibleRevisionFields(malformed),true);assert.equal(validCompatibleRevision(malformed),false);
  assert.equal(hasCompatibleRevisionFields({...revision,extra:true}),false);
});
function digest(operation=op){
  const number=value=>{const bytes=Buffer.alloc(8);bytes.writeBigUInt64BE(BigInt(value));return bytes;};
  const fields=[vault,device,operation.operationId,operation.fileId,operation.kind,number(operation.protocolVersion),number(operation.baseRevision),Buffer.from(operation.nonce,"base64"),Buffer.from(operation.ciphertext,"base64"),"jasync-payload-format-v2",number(operation.payloadFormat)];
  const hash=createHash("sha256");for(const field of fields){const bytes=Buffer.from(field);hash.update(number(bytes.length));hash.update(bytes);}return hash.digest("base64");
}
const storage=()=>({data:null,async read(){return this.data;},async replace(value){this.data=value;}});

test("v2 notification ticket has a bounded request timeout",async()=>{
  let seen;const t=new TransportV2("https://example.test",vault,device,token,async request=>{seen=request;return {status:200,text:JSON.stringify({ticket:"B".repeat(43)})};});
  assert.equal(await t.eventTicket(),"B".repeat(43));assert.equal(seen.timeoutMs,10000);
});

test("v2 capability preflight reads the fence and device declaration without mutating them",async()=>{
  const good={version:1,revision_protocol:0,folder_revision_rest:1,folder_mode_readback:1,device_capability_readback:1,snapshot:1,operation_cancellation:1,cancellation_readback:1};
  let caps=good,mode='{"folder_v4_enabled":true}',self='{"folder_v4":true}',calls=[];
  const t=new TransportV2("https://example.test",vault,device,token,async request=>{
    calls.push(request);
    if(request.url.endsWith("/capabilities"))return {status:200,text:JSON.stringify(caps)};
    if(request.url.endsWith("/folder-mode"))return {status:200,text:mode};
    if(request.url.endsWith("/device-capabilities/self"))return {status:200,text:self};
    throw new Error("unexpected request");
  });
  await t.requireSyncCapabilities();assert.deepEqual(calls.map(call=>call.method),["GET","GET","GET"]);
  assert.ok(calls.every(call=>call.headers.Authorization===`Bearer ${token}`));
  for(const bad of [{...good,revision_protocol:1},{...good,folder_revision_rest:0},{...good,device_capability_readback:0},{...good,cancellation_readback:0}]){
    caps=bad;calls=[];await assert.rejects(t.requireSyncCapabilities(),/compatible/);assert.equal(calls.length,1);
  }
  caps=good;mode='{"folder_v4_enabled":false}';await assert.rejects(t.requireSyncCapabilities(),/not enabled/);
  mode='{"folder_v4_enabled":true,"folder_v4_enabled":true}';await assert.rejects(t.requireSyncCapabilities(),/Invalid server response/);
  mode='{"folder_v4_enabled":true}';self='{"folder_v4":false}';await assert.rejects(t.requireSyncCapabilities(),/not declared/);
  self='{"folder_v4":null}';await assert.rejects(t.requireSyncCapabilities(),/not declared/);
});

test("v2 verifies the stored digest before confirming and retries a lost response",async()=>{
  const disk=storage(),journal=await OperationJournal.load(disk);await journal.enqueue(op);
  let lost=true,posts=0;
  const t=new TransportV2("https://example.test",vault,device,token,async request=>{
    if(request.method==="POST"){posts++;assert.equal(JSON.parse(request.body).payload_format,4);if(lost){lost=false;throw new Error("lost");}return {status:200,text:'{"cursor":"1"}'};}
    return {status:200,text:JSON.stringify({cursor:"1",digest:digest()})};
  });
  await assert.rejects(new Uploader(journal,t).flush());
  const reopened=await OperationJournal.load(disk);assert.deepEqual(await reopened.pending(),[op]);
  assert.deepEqual(await new Uploader(reopened,t).flush(),{sent:1,remaining:0});assert.equal(posts,2);
});

test("v2 rejects ambiguous or mismatched acknowledgements while retaining the operation",async()=>{
  for(const response of [
    {status:201,text:'{"cursor":"1"}'},{status:200,text:'{"cursor":"1","cursor":"1"}'},{status:200,text:'{"cursor":"0"}'},
    {status:200,text:'{"cursor":"1","extra":1}'},
  ]){
    const disk=storage(),q=await OperationJournal.load(disk);await q.enqueue(op);
    const t=new TransportV2("https://example.test",vault,device,token,async()=>response);
    await assert.rejects(new Uploader(q,t).flush());assert.deepEqual(await (await OperationJournal.load(disk)).pending(),[op]);
  }
  const disk=storage(),q=await OperationJournal.load(disk);await q.enqueue(op);
  const t=new TransportV2("https://example.test",vault,device,token,async r=>r.method==="POST"?{status:200,text:'{"cursor":"1"}'}:{status:200,text:JSON.stringify({cursor:"1",digest:digest({...op,payloadFormat:3})})});
  await assert.rejects(new Uploader(q,t).flush(),/does not match/);assert.deepEqual(await (await OperationJournal.load(disk)).pending(),[op]);
});

test("v2 falls back to an exact revision read and accepts historical revisions",async()=>{
  let changed=false;
  const t=new TransportV2("https://example.test",vault,device,token,async request=>{
    if(request.method==="POST")return {status:200,text:'{"cursor":"1"}'};
    if(request.url.endsWith("/digest"))return {status:404,text:""};
    return {status:200,text:JSON.stringify(changed?{...revision,payload_format:3}:revision)};
  });
  assert.equal(await t.submit(op),"1");changed=true;await assert.rejects(t.submit(op),/does not match/);
  const {payload_format:_,...old}=revision;old.protocol_version=1;
  const historical=new TransportV2("https://example.test",vault,device,token,async()=>({status:200,text:JSON.stringify(old)}));
  assert.deepEqual(await historical.revision("1"),old);
});

test("v2 rejects malformed, duplicated and out-of-order revision responses",async()=>{
  let response={status:200,text:""};
  const t=new TransportV2("https://example.test",vault,device,token,async()=>response);
  for(const value of [{...revision,payload_format:5},{...revision,protocol_version:1},{...revision,extra:true},{...revision,cursor:"2"}]){
    response={status:200,text:JSON.stringify([value])};await assert.rejects(t.changes("0"));
  }
  response={status:200,text:`[${JSON.stringify(revision).replace('"payload_format":4','"payload_format":4,"payload_format":4')}]`};
  await assert.rejects(t.changes("0"));
});

test("v2 validates snapshot cuts, ordering and history identity",async()=>{
  let value={cut:"1",items:[revision],next_after:op.fileId};
  const t=new TransportV2("https://example.test",vault,device,token,async()=>({status:200,text:JSON.stringify(value)}));
  assert.deepEqual(await t.snapshot(),{cut:"1",items:[revision],nextAfter:op.fileId});
  value={cut:"0",items:[revision],next_after:op.fileId};await assert.rejects(t.snapshot());
  value={cut:"1",items:[revision],next_after:""};await assert.rejects(t.snapshot());
  value=[{...revision,file_id:"40000000-0000-4000-8000-000000000002"}];await assert.rejects(t.history(op.fileId));
  value=[revision];await assert.rejects(t.history(op.fileId,"1"));
});
test("v2 compact cursor read is strict and falls back only on 404",async()=>{
  let response={status:200,text:'{"cursor":"4"}'},calls=[];
  const t=new TransportV2("https://example.test",vault,device,token,async r=>{calls.push(r.url);return r.url.endsWith("/cursor")?response:{status:200,text:'{"cut":"0","items":[],"next_after":""}'};});
  assert.equal(await t.vaultCursor(),"4");assert.equal(calls.length,1);
  for(const text of ['{"cursor":"01"}','{"cursor":"1","cursor":"1"}','{"cursor":"1","extra":true}']){response={status:200,text};await assert.rejects(t.vaultCursor(),/Invalid server response/);}
  response={status:403,text:""};calls=[];await assert.rejects(t.vaultCursor());assert.equal(calls.length,1);
  response={status:404,text:""};calls=[];assert.equal(await t.vaultCursor(),"0");assert.equal(calls.length,2);
});
test("v2 staged revisions verify a compact digest or exact fallback",async()=>{
  let mode="ok",calls=[];
  const t=new TransportV2("https://example.test",vault,device,token,async r=>{
    calls.push(r.url);
    if(r.url.endsWith("/digest"))return mode==="missing"?{status:404,text:""}:{status:200,text:JSON.stringify({cursor:"1",digest:mode==="changed"?digest({...op,payloadFormat:3}):digest()})};
    return {status:200,text:JSON.stringify(revision)};
  });
  await t.verifyRevision(revision);assert.equal(calls.length,1);assert.ok(calls[0].endsWith("/digest"));
  mode="changed";await assert.rejects(t.verifyRevision(revision),/differs from staged/);
  mode="missing";calls=[];await t.verifyRevision(revision);assert.equal(calls.length,2);
});
test("v2 staged verification accepts a historical version 1 digest",async()=>{
  const {payload_format:_,...historical}=revision;historical.protocol_version=1;
  const {payloadFormat:__,...legacy}=op;legacy.protocolVersion=1;
  const expected=await operationDigest(vault,device,legacy);
  const t=new TransportV2("https://example.test",vault,device,token,async()=>({status:200,text:JSON.stringify({cursor:"1",digest:expected})}));
  await t.verifyRevision(historical);
});

test("v2 cancellation requires advertised support and readback",async()=>{
  const calls=[];let mode="ok";
  const t=new TransportV2("https://example.test",vault,device,token,async request=>{
    calls.push(request);
    if(request.url.endsWith("/capabilities"))return {status:200,text:JSON.stringify({version:1,folder_revision_rest:1,operation_cancellation:1,cancellation_readback:mode==="no-readback"?0:1})};
    if(request.method==="GET" && mode==="lost-readback")return {status:404,text:""};
    return {status:204,text:""};
  });
  await t.cancelOperation(op.operationId);assert.deepEqual(calls.map(call=>call.method),["GET","POST","GET"]);
  mode="no-readback";await assert.rejects(t.cancelOperation(op.operationId),/advertise/);
  mode="lost-readback";await assert.rejects(t.cancelOperation(op.operationId),/404/);
});

test("conditional v2 submission requires advertised support and sends the exact cut",async()=>{
  let capability=1,conflict=false;const calls=[];
  const t=new TransportV2("https://example.test",vault,device,token,async request=>{
    calls.push(request);
    if(request.url.endsWith("/capabilities"))return {status:200,text:JSON.stringify({version:1,vault_cursor_precondition:capability})};
    if(request.method==="POST")return conflict?{status:409,text:"conflict"}:{status:200,text:'{"cursor":"1"}'};
    return {status:200,text:JSON.stringify({cursor:"1",digest:digest()})};
  });
  await assert.rejects(t.submitConditional(op,"01"),/Invalid conditional/);assert.equal(calls.length,0);
  capability=0;await assert.rejects(t.submitConditional(op,"0"),/advertise/);assert.equal(calls.length,1);
  capability=1;calls.length=0;assert.equal(await t.submitConditional(op,"0"),"1");
  assert.deepEqual(calls.map(call=>call.method),["GET","POST","GET"]);assert.equal(calls[1].headers["Jasync-If-Vault-Cursor"],"0");
  conflict=true;await assert.rejects(t.submitConditional(op,"0"),/conflict/i);
});

test("conditional submission captures the operation before capability discovery",async()=>{
  const mutable={...op};let posted;
  const t=new TransportV2("https://example.test",vault,device,token,async request=>{
    if(request.url.endsWith("/capabilities")){mutable.payloadFormat=3;return {status:200,text:'{"version":1,"vault_cursor_precondition":1}'};}
    if(request.method==="POST"){posted=JSON.parse(request.body);return {status:200,text:'{"cursor":"1"}'};}
    return {status:200,text:JSON.stringify({cursor:"1",digest:digest()})};
  });
  assert.equal(await t.submitConditional(mutable,"0"),"1");assert.equal(posted.payload_format,4);
});
