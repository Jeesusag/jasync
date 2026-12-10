import test from "node:test";
import assert from "node:assert/strict";
import { CancellationConflictError,CancellationQuotaError,QuotaError,RevisionConflictError,Transport, TransportError, operationDigest, redeemPairing, redeemPairingRetryable, cancelPairingRetryable } from "../src/transport.ts";
import { OperationJournal } from "../src/queue.ts";
import { Uploader } from "../src/upload.ts";
import { createHash } from "node:crypto";

const vault="10000000-0000-4000-8000-000000000001", token="A".repeat(43);
const op={operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
const device="20000000-0000-4000-8000-000000000001",confirmed={cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext};
test("sends stable encrypted operations and scopes authentication",async()=>{
  const requests=[]; const t=new Transport("https://example.test",vault,token,async r=>{requests.push(r);return {status:200,text:r.method==="POST"?'{"cursor":"1"}':JSON.stringify(confirmed)};},false,device);
  assert.equal(await t.submit(op),"1"); assert.equal(await t.submit(op),"1");
  assert.equal(requests[0].body,requests[2].body); assert.equal(requests[0].headers.Authorization,`Bearer ${token}`);
  assert.equal(requests[0].url,`https://example.test/v1/vaults/${vault}/operations`);
  assert.equal(requests[1].url,`https://example.test/v1/vaults/${vault}/revisions/1`);
  assert.ok(!requests[0].url.includes(token));
});
test("legacy conditional writes require capability and send the authenticated cut",async()=>{
  let supported=0,conflict=false;const calls=[],mutable={...op};
  const t=new Transport("https://example.test",vault,token,async r=>{
    calls.push(r);
    if(r.url.endsWith("/capabilities")){mutable.fileId=crypto.randomUUID();return {status:200,text:JSON.stringify({version:1,legacy_cursor_precondition:supported})};}
    if(r.method==="POST")return conflict?{status:409,text:"conflict"}:{status:200,text:'{"cursor":"1"}'};
    return {status:200,text:JSON.stringify(confirmed)};
  },false,device);
  await assert.rejects(t.submitConditional(mutable,"01"),/Invalid conditional/);assert.equal(calls.length,0);
  await assert.rejects(t.submitConditional(mutable,"0"),/advertise/);assert.equal(calls.length,1);
  supported=1;mutable.fileId=op.fileId;calls.length=0;
  assert.equal(await t.submitConditional(mutable,"0"),"1");assert.equal(calls[1].headers["Jasync-If-Vault-Cursor"],"0");assert.equal(JSON.parse(calls[1].body).file_id,op.fileId);
  mutable.fileId=op.fileId;conflict=true;await assert.rejects(t.submitConditional(mutable,"0"),RevisionConflictError);
});
test("compact cursor read is strict and only falls back on an absent endpoint",async()=>{
  let response={status:200,text:'{"cursor":"7"}'},calls=[];
  const t=new Transport("https://example.test",vault,token,async r=>{calls.push(r.url);return r.url.endsWith("/cursor")?response:{status:200,text:'{"cut":"0","items":[],"next_after":""}'};},false,device);
  assert.equal(await t.vaultCursor(),"7");assert.equal(calls.length,1);
  for(const text of ['{"cursor":"01"}','{"cursor":"1","cursor":"1"}','{"cursor":"1","other":0}']){response={status:200,text};await assert.rejects(t.vaultCursor(),/Invalid server response/);}
  response={status:401,text:"unauthorized"};calls=[];await assert.rejects(t.vaultCursor(),TransportError);assert.equal(calls.length,1);
  response={status:404,text:"not found"};calls=[];assert.equal(await t.vaultCursor(),"0");assert.equal(calls.length,2);
});
test("legacy staged revisions use a compact digest and reject different history",async()=>{
  let mode="ok",calls=[];const digest=await operationDigest(vault,device,op);
  const t=new Transport("https://example.test",vault,token,async r=>{
    calls.push(r.url);
    if(r.url.endsWith("/capabilities"))return {status:200,text:'{"version":1,"revision_protocol":1,"snapshot":1,"operation_cancellation":1,"revision_digest":1}'};
    if(r.url.endsWith("/digest"))return mode==="missing"?{status:404,text:""}:{status:200,text:JSON.stringify({cursor:"1",digest:mode==="changed"?"A".repeat(43)+"=":digest})};
    return {status:200,text:JSON.stringify(confirmed)};
  },false,device);
  await t.requireSyncCapabilities();calls=[];await t.verifyRevision(confirmed);assert.equal(calls.length,1);assert.ok(calls[0].endsWith("/digest"));
  mode="changed";await assert.rejects(t.verifyRevision(confirmed),/differs from staged/);
  mode="missing";calls=[];await t.verifyRevision(confirmed);assert.equal(calls.length,2);
});
test("stored revision digest uses compact verification and only falls back on 404",async()=>{
  const expected=await operationDigest(vault,device,op);let mode="ok",requests=0;
  const t=new Transport("https://example.test",vault,token,async request=>{requests++;assert.ok(request.url.endsWith("/revisions/1/digest"));
    if(mode==="missing")return {status:404,text:""};if(mode==="error")return {status:503,text:""};
    return {status:200,text:JSON.stringify({cursor:"1",digest:mode==="invalid"?"A".repeat(44):mode==="changed"?"A".repeat(43)+"=":expected})};});
  assert.equal(await t.verifyStoredRevisionDigest("1",expected),true);
  mode="changed";await assert.rejects(t.verifyStoredRevisionDigest("1",expected),/Historical revision changed/);
  mode="invalid";await assert.rejects(t.verifyStoredRevisionDigest("1",expected),/Invalid server response/);
  mode="missing";assert.equal(await t.verifyStoredRevisionDigest("1",expected),false);
  mode="error";await assert.rejects(t.verifyStoredRevisionDigest("1",expected));assert.equal(requests,5);
  await assert.rejects(t.verifyStoredRevisionDigest("1","A".repeat(44)),/Invalid revision digest/);assert.equal(requests,5);
});
test("ambiguous revision acknowledgements never confirm queued operations",async()=>{
  const storage={data:null,async read(){return this.data;},async replace(value){this.data=value;}};
  const journal=await OperationJournal.load(storage);await journal.enqueue(op);
  let response;const transport=new Transport("https://example.test",vault,token,async request=>request.method==="POST"?response:{status:200,text:JSON.stringify(confirmed)},false,device);
  const uploader=new Uploader(journal,transport);
  for(const invalid of [
    {status:202,text:'{"cursor":"1"}'},
    {status:201,text:'{"cursor":"1"}'},
    {status:200,text:'{"cursor":"1","cursor":"2"}'},
    {status:200,text:'{"cursor":"1","\\u0063ursor":"2"}'},
    {status:200,text:'{"cursor":"1","extra":true}'},
    {status:200,text:'{"cursor":"01"}'},
    {status:200,text:'{"cursor":"9223372036854775808"}'},
  ]){
    response=invalid;await assert.rejects(uploader.flush(),/Invalid server response/);
    assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[op]);
  }
  response={status:200,text:' { "cursor" : "1" }\n'};
  assert.equal((await uploader.flush()).sent,1);assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[]);
});
test("compact acknowledgements cannot confirm a cursor at or behind the operation base",async()=>{
  const edited={...op,baseRevision:"2"},storage={data:null,async read(){return this.data;},async replace(value){this.data=value;}};
  const journal=await OperationJournal.load(storage);await journal.advanceBase(edited.fileId,"2");await journal.enqueue(edited);let cursor="1",reads=0;
  const transport=new Transport("https://example.test",vault,token,async request=>{
    if(request.url.endsWith("/capabilities"))return {status:200,text:'{"version":1,"revision_protocol":1,"snapshot":1,"operation_cancellation":1,"revision_digest":1}'};
    if(request.method==="POST")return {status:200,text:JSON.stringify({cursor})};
    reads++;return {status:200,text:JSON.stringify({cursor,digest:"A".repeat(43)+"="})};
  },false,device);
  await transport.requireSyncCapabilities();const uploader=new Uploader(journal,transport);
  for(cursor of ["1","2"]){await assert.rejects(uploader.flush(),/Invalid server response/);assert.equal(reads,0);assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[edited]);}
});
test("readback errors or a different confirmed revision preserve the queued ciphertext",async()=>{
  const storage={data:null,async read(){return this.data;},async replace(value){this.data=value;}};
  const journal=await OperationJournal.load(storage);await journal.enqueue(op);let readback=confirmed,fail=false,posts=[];
  const transport=new Transport("https://example.test",vault,token,async request=>{
    if(request.method==="POST"){posts.push(request.body);return {status:200,text:'{"cursor":"1"}'};}
    return fail?{status:503,text:"unavailable"}:{status:200,text:JSON.stringify(readback)};
  },false,device),uploader=new Uploader(journal,transport);
  for(const changed of [{file_id:crypto.randomUUID()},{operation_id:crypto.randomUUID()},{device_id:crypto.randomUUID()},{nonce:"BBBBBBBBBBBBBBBB"},{ciphertext:"AQAAAAAAAAAAAAAAAAAAAA=="}]){
    readback={...confirmed,...changed};await assert.rejects(uploader.flush(),/does not match/);
    assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[op]);
  }
  fail=true;await assert.rejects(uploader.flush(),TransportError);assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[op]);
  fail=false;readback=confirmed;assert.equal((await uploader.flush()).sent,1);
  assert.equal(new Set(posts).size,1);assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[]);
});
test("ambiguous revision readback never clears a queued operation",async()=>{
  const storage={data:null,async read(){return this.data;},async replace(value){this.data=value;}};
  const journal=await OperationJournal.load(storage);await journal.enqueue(op);
  const response=JSON.stringify(confirmed).replace('"device_id":',`"device_id":"${crypto.randomUUID()}","device_\\u0069d":`);
  const transport=new Transport("https://example.test",vault,token,async request=>request.method==="POST"?{status:200,text:'{"cursor":"1"}'}:{status:200,text:response},false,device);
  await assert.rejects(new Uploader(journal,transport).flush(),/Invalid server response/);
  assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[op]);
});
test("revision, history, changes and snapshot reject ambiguous or unexpected response fields",async()=>{
  let status=200,text="",calls=0;
  const t=new Transport("https://example.test",vault,token,async()=>{calls++;return {status,text};},false,device);
  const duplicate=JSON.stringify(confirmed).replace('"cursor":"1"','"cursor":"2","cur\\u0073or":"1"');
  for(const [body,run] of [
    [duplicate,()=>t.revision("1")],
    [`[${duplicate}]`,()=>t.changes("0")],
    [`[${duplicate}]`,()=>t.history(op.fileId)],
    [`{"cut":"1","items":[${duplicate}],"next_after":"${op.fileId}"}`,()=>t.snapshot()],
    [`{"cut":"0","cut":"1","items":[${JSON.stringify(confirmed)}],"next_after":"${op.fileId}"}`,()=>t.snapshot()],
    [JSON.stringify({...confirmed,unexpected:true}),()=>t.revision("1")],
  ]){text=body;await assert.rejects(run(),/Invalid server response/);}
  text=JSON.stringify(confirmed);status=201;await assert.rejects(t.revision("1"),/Invalid server response/);
  status=200;assert.deepEqual(await t.revision("1"),confirmed);assert.ok(calls>0);
});
test("pairing rejects ambiguous credentials and unexpected success statuses",async()=>{
  const good=JSON.stringify({vault_id:vault,device_id:device,token});
  for(const response of [
    {status:200,text:good.replace('"token":','"token":"'+token+'","to\\u006ben":')},
    {status:200,text:JSON.stringify({vault_id:vault,device_id:device,token,extra:true})},
    {status:201,text:good},
  ])await assert.rejects(redeemPairing("https://example.test",token,async()=>response),/Invalid server response/);
});
test("compact readback checks all framed fields and falls back safely on an older server",async()=>{
  const fields=[vault,device,op.operationId,op.fileId,op.kind].map(value=>Buffer.from(value));
  const integer=value=>{const data=Buffer.alloc(8);data.writeBigUInt64BE(BigInt(value));return data;};
  fields.push(integer(1),integer(0),Buffer.from(op.nonce,"base64"),Buffer.from(op.ciphertext,"base64"));
  const hash=createHash("sha256");for(const field of fields){hash.update(integer(field.length));hash.update(field);}const digest=hash.digest("base64");
  const calls=[];let mode="valid";
  const transport=new Transport("https://example.test",vault,token,async request=>{
    calls.push(request.url);
    if(request.url.endsWith("capabilities"))return {status:200,text:'{"version":1,"revision_protocol":1,"snapshot":1,"operation_cancellation":1,"revision_digest":1}'};
    if(request.method==="POST")return {status:200,text:'{"cursor":"1"}'};
    if(request.url.endsWith("/digest"))return mode==="missing"?{status:404,text:""}:{status:200,text:JSON.stringify({cursor:"1",digest:mode==="different"?"A".repeat(43)+"=":digest})};
    return {status:200,text:JSON.stringify(confirmed)};
  },false,device);
  await transport.requireSyncCapabilities();assert.equal(await transport.submit(op),"1");
  assert.ok(calls.at(-1).endsWith("/revisions/1/digest"));
  mode="different";await assert.rejects(transport.submit(op),/does not match/);
  mode="missing";assert.equal(await transport.submit(op),"1");assert.ok(calls.at(-1).endsWith("/revisions/1"));
});
test("compact verification hashes large ciphertext in chunks and yields",async()=>{
  const large={...op,ciphertext:Buffer.alloc(1024*1024+17,0xa5).toString("base64")};
  const integer=value=>{const data=Buffer.alloc(8);data.writeBigUInt64BE(BigInt(value));return data;};
  const fields=[vault,device,large.operationId,large.fileId,large.kind].map(value=>Buffer.from(value));
  fields.push(integer(1),integer(0),Buffer.from(large.nonce,"base64"),Buffer.from(large.ciphertext,"base64"));
  const hash=createHash("sha256");for(const field of fields){hash.update(integer(field.length));hash.update(field);}const digest=hash.digest("base64");
  const transport=new Transport("https://example.test",vault,token,async request=>{
    if(request.url.endsWith("capabilities"))return {status:200,text:'{"version":1,"revision_protocol":1,"snapshot":1,"operation_cancellation":1,"revision_digest":1}'};
    if(request.method==="POST")return {status:200,text:'{"cursor":"1"}'};
    return {status:200,text:JSON.stringify({cursor:"1",digest})};
  },false,device);
  await transport.requireSyncCapabilities();let yielded=false;setTimeout(()=>{yielded=true;},0);
  assert.equal(await transport.submit(large),"1");assert.equal(yielded,true);
});
test("chunked verification rejects misplaced padding and invalid later blocks",async()=>{
  const transport=new Transport("https://example.test",vault,token,async request=>{
    if(request.url.endsWith("capabilities"))return {status:200,text:'{"version":1,"revision_protocol":1,"snapshot":1,"operation_cancellation":1,"revision_digest":1}'};
    if(request.method==="POST")return {status:200,text:'{"cursor":"1"}'};
    return {status:200,text:JSON.stringify({cursor:"1",digest:"A".repeat(43)+"="})};
  },false,device);
  await transport.requireSyncCapabilities();
  for(const ciphertext of ["A".repeat(32766)+"=="+"AAAA","A".repeat(32768)+"AB==","AAA"]){
    await assert.rejects(transport.submit({...op,ciphertext}),/Invalid (queued ciphertext|base64)/);
  }
  const ciphertext="A".repeat(2*1048576)+"AA!A";let yielded=false;setTimeout(()=>{yielded=true;},0);
  await assert.rejects(transport.submit({...op,ciphertext}),/Invalid base64/);assert.equal(yielded,true);
});
test("cancellation requires an exact acknowledgement and preserves ambiguous outcomes",async()=>{
  const requests=[];let response={status:204,text:""};
  const t=new Transport("https://example.test",vault,token,async r=>{requests.push(r);return r.url.endsWith("/capabilities")?{status:200,text:'{"version":1,"operation_cancellation":1,"cancellation_readback":1}'}:r.method==="GET"?{status:204,text:""}:response;});
  await t.cancelOperation(op.operationId);await t.cancelOperation(op.operationId);
  assert.equal(requests[0].url,`https://example.test/v1/vaults/${vault}/capabilities`);
  assert.equal(requests[1].url,`https://example.test/v1/vaults/${vault}/operations/${op.operationId}/cancel`);
  assert.equal(requests[1].method,"POST");assert.equal(requests[1].headers.Authorization,`Bearer ${token}`);
  assert.equal(requests[1].body,undefined);assert.deepEqual(requests[1],requests[4]);assert.equal(requests[2].method,"GET");
  await assert.rejects(t.cancelOperation("../invalid"));assert.equal(requests.length,6);
  response={status:200,text:"{}"};await assert.rejects(t.cancelOperation(op.operationId),/Invalid server response/);
  response={status:409,text:"conflict"};await assert.rejects(t.cancelOperation(op.operationId),CancellationConflictError);
  response={status:429,text:"cancellation quota exceeded\n"};await assert.rejects(t.cancelOperation(op.operationId),CancellationQuotaError);
  response={status:429,text:"too many requests\n"};await assert.rejects(t.cancelOperation(op.operationId),error=>error instanceof TransportError && !(error instanceof QuotaError));
  response={status:503,text:"unavailable"};await assert.rejects(t.cancelOperation(op.operationId),error=>error instanceof TransportError && error.status===503);
});
test("capability 409 is distinct from a cancellation conflict",async()=>{
  const t=new Transport("https://example.test",vault,token,async()=>({status:409,text:"conflict"}));
  await assert.rejects(t.cancelOperation(op.operationId),error=>error instanceof TransportError && !(error instanceof CancellationConflictError) && error.status===409);
});
test("cancellation never sends to servers without the required capability",async()=>{
  for(const response of [{status:404,text:"not found"},{status:200,text:'{"version":1}'},{status:200,text:'{"version":1,"operation_cancellation":1}'},{status:200,text:'{"version":2,"operation_cancellation":1}'},{status:200,text:"invalid"}]){
    const calls=[],t=new Transport("https://example.test",vault,token,async request=>{calls.push(request);return response;});
    await assert.rejects(t.cancelOperation(op.operationId));assert.equal(calls.length,1);assert.equal(calls[0].method,"GET");
  }
});
test("synchronization requires compatible revision, snapshot and cancellation capabilities",async()=>{
  const valid={version:1,revision_protocol:1,snapshot:1,operation_cancellation:1};let response=valid;
  const t=new Transport("https://example.test",vault,token,async()=>({status:200,text:JSON.stringify(response)}));
  await t.requireSyncCapabilities();
  for(const change of [{version:2},{revision_protocol:2},{snapshot:0},{operation_cancellation:0},{revision_protocol:undefined}]){
    response={...valid,...change};await assert.rejects(t.requireSyncCapabilities(),/compatible synchronization/);
  }
});
test("current client declares and reads back unsupported folder format",async()=>{
  const base={version:1,revision_protocol:1,snapshot:1,operation_cancellation:1},requests=[];let feature,readbackFeature=1,writeStatus=204,readback={status:200,text:'{"folder_v4":false}'};
  const t=new Transport("https://example.test",vault,token,async request=>{requests.push(request);if(request.url.endsWith("/device-capabilities/self"))return readback;if(request.method==="GET")return {status:200,text:JSON.stringify({...base,...(feature===undefined?{}:{device_capabilities:feature,device_capability_readback:readbackFeature})})};return {status:writeStatus,text:""};},false,device);
  await t.requireSyncCapabilities();assert.equal(requests.length,1);
  requests.length=0;feature=0;await t.requireSyncCapabilities();assert.equal(requests.length,1);
  requests.length=0;feature=1;await t.requireSyncCapabilities();assert.equal(requests.length,3);assert.equal(requests[1].method,"PUT");assert.equal(requests[1].body,'{"folder_v4":false}');assert.ok(requests[1].url.endsWith("/device-capabilities"));assert.ok(requests[2].url.endsWith("/device-capabilities/self"));
  requests.length=0;writeStatus=503;await assert.rejects(t.requireSyncCapabilities(),error=>error instanceof TransportError && error.status===503);assert.equal(requests.length,2);
  requests.length=0;feature="1";await assert.rejects(t.requireSyncCapabilities(),/Invalid device capability/);assert.equal(requests.length,1);
  feature=1;readbackFeature=0;requests.length=0;await assert.rejects(t.requireSyncCapabilities(),/does not advertise device capability readback/);assert.equal(requests.length,1);
  readbackFeature=undefined;requests.length=0;await assert.rejects(t.requireSyncCapabilities(),/does not advertise device capability readback/);assert.equal(requests.length,1);
  readbackFeature=1;writeStatus=204;
  for(const invalid of [{status:200,text:'{"folder_v4":true}'},{status:200,text:'{"folder_v4":null}'},{status:200,text:'{"folder_v4":false,"folder_v4":false}'},{status:200,text:'{"folder_v4":false,"extra":0}'},{status:201,text:'{"folder_v4":false}'},{status:404,text:"missing"}]){
    readback=invalid;requests.length=0;await assert.rejects(t.requireSyncCapabilities());assert.equal(requests.length,3);
  }
});
test("folder mode readback requires advertisement and rejects ambiguous responses",async()=>{
  let capability={status:200,text:'{"version":1,"folder_mode_readback":1}'},mode={status:200,text:'{"folder_v4_enabled":false}'},calls=[];
  const t=new Transport("https://example.test",vault,token,async request=>{calls.push(request);return request.url.endsWith("/capabilities")?capability:mode;},false,device);
  assert.equal(await t.folderV4Mode(),false);assert.equal(calls.length,2);assert.equal(calls[1].headers.Authorization,`Bearer ${token}`);
  mode={status:200,text:'{"folder_v4_enabled":true}'};assert.equal(await t.folderV4Mode(),true);
  for(const invalid of [{status:200,text:'{"folder_v4_enabled":null}'},{status:200,text:'{"folder_v4_enabled":true,"folder_v4_enabled":false}'},{status:200,text:'{"folder_v4_enabled":true,"extra":0}'},{status:201,text:'{"folder_v4_enabled":true}'},{status:404,text:"missing"}]){mode=invalid;await assert.rejects(t.folderV4Mode());}
  capability={status:200,text:'{"version":1,"folder_mode_readback":0}'};calls=[];await assert.rejects(t.folderV4Mode(),/does not advertise/);assert.equal(calls.length,1);
});
test("ambiguous capability responses never start declarations or cancellations",async()=>{
  const calls=[],base='"version":1,"revision_protocol":1,"snapshot":1,"operation_cancellation":1,"cancellation_readback":1';let response;
  const t=new Transport("https://example.test",vault,token,async request=>{calls.push(request);return response;},false,device);
  for(const value of [
    {status:200,text:`{${base},"device_capabilities":1,"device_capabilities":0}`},
    {status:200,text:`{${base},"device_capabilities":1,"device_capabilit\\u0069es":0}`},
    {status:200,text:`{${base},"operation_cancellation":0}`},
    {status:200,text:`{${base},"future":{"nested":true}}`},
    {status:201,text:`{${base}}`},
    {status:200,text:" ".repeat(4097)}
  ]){
    response=value;calls.length=0;await assert.rejects(t.requireSyncCapabilities(),/Invalid server capability response/);assert.equal(calls.length,1);
    calls.length=0;await assert.rejects(t.cancelOperation(op.operationId),/Invalid server capability response/);assert.equal(calls.length,1);
  }
});
test("device inventory rejects ambiguous, incomplete and unordered responses",async()=>{
  const other="30000000-0000-4000-8000-000000000001";let response={status:200,text:` { "devices" : [ { "device_id" : "${device}", "folder_v4" : false }, { "device_id" : "${other}", "folder_v4" : null } ] } `};
  const t=new Transport("https://example.test",vault,token,async()=>response,false,device);
  assert.deepEqual(await t.deviceCapabilityInventory(),[{deviceId:device,folderV4:false},{deviceId:other,folderV4:null}]);
  response={status:200,text:`{"devices":[{"folder_v4":true,"device_id":"${device}"}]}`};assert.deepEqual(await t.deviceCapabilityInventory(),[{deviceId:device,folderV4:true}]);
  for(const text of [
    '{"devices":[]}',
    `{"devices":[{"device_id":"${other}","folder_v4":true}]}`,
    `{"devices":[{"device_id":"${device}","folder_v4":true},{"device_id":"${device}","folder_v4":false}]}`,
    `{"devices":[{"device_id":"${other}","folder_v4":true},{"device_id":"${device}","folder_v4":false}]}`,
    `{"devices":[{"device_id":"${device}","folder_v4":true,"folder_v4":false}]}`,
    `{"devices":[{"device_id":"${device}","folder_v4":true}],"devices":[]}`,
    `{"devices":[{"device_id":"${device}","folder_v4":"false"}]}`,
    `{"devices":[{"device_id":"${device}","folder_v4":false}],"extra":1}`,
    `{"devices":[{"device_id":"${device}","folder_v4":false}],}`,
    "x".repeat(100_001)
  ]){response={status:200,text};await assert.rejects(t.deviceCapabilityInventory(),/inventory/);}
  const oversized=Array.from({length:1001},(_,i)=>({device_id:`00000000-0000-4000-8000-${i.toString(16).padStart(12,"0")}`,folder_v4:false}));
  response={status:200,text:JSON.stringify({devices:oversized})};await assert.rejects(t.deviceCapabilityInventory(),/inventory/);
  response={status:201,text:`{"devices":[{"device_id":"${device}","folder_v4":false}]}`};await assert.rejects(t.deviceCapabilityInventory(),/inventory/);
  response={status:404,text:"not found"};await assert.rejects(t.deviceCapabilityInventory(),error=>error instanceof TransportError && error.status===404);
  const withoutDevice=new Transport("https://example.test",vault,token,async()=>{throw new Error("unexpected request");});
  await assert.rejects(withoutDevice.deviceCapabilityInventory(),/Device identity required/);
});
test("requires TLS outside explicit loopback tests and rejects errors",async()=>{
  const request=async()=>({status:409,text:'sensitive server output'});
  assert.throws(()=>new Transport("http://example.test",vault,token,request));
  assert.throws(()=>new Transport("https://user:pass@example.test",vault,token,request));
  const t=new Transport("http://127.0.0.1:8787",vault,token,request,true);
  await assert.rejects(t.submit(op),error=>error instanceof RevisionConflictError && error.status===409 && !error.message.includes("sensitive"));
});
test("distinguishes quota exhaustion from temporary request limits",async()=>{
  const quota=new Transport("https://example.test",vault,token,async()=>({status:429,text:"quota exceeded\n"}));
  await assert.rejects(quota.submit(op),QuotaError);
  const temporary=new Transport("https://example.test",vault,token,async()=>({status:429,text:"too many requests\n"}));
  await assert.rejects(temporary.submit(op),error=>error instanceof TransportError && !(error instanceof QuotaError));
});
test("rejects invalid revision pages and nonmonotonic cursors",async()=>{
  const revision={cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext};
  const t=new Transport("https://example.test",vault,token,async()=>({status:200,text:JSON.stringify([revision])}));
  assert.equal((await t.changes("0"))[0].cursor,"1");
  await assert.rejects(t.changes("1")); await assert.rejects(t.changes("01"));
});
test("redeems a code without placing it in the URL",async()=>{
  let captured; const device="20000000-0000-4000-8000-000000000001";
  const result=await redeemPairing("https://example.test",token,async request=>{captured=request; return {status:200,text:JSON.stringify({vault_id:vault,device_id:device,token})};});
  assert.equal(result.deviceId,device); assert.equal(result.vaultId,vault);
  assert.equal(captured.url,"https://example.test/v1/pair/redeem"); assert.equal(JSON.parse(captured.body).code,token);
  assert.ok(!captured.url.includes(token));
  await assert.rejects(redeemPairing("http://example.test",token,async()=>({status:200,text:"{}"})));
});
test("retryable pairing repeats exact inputs and rejects ambiguous responses",async()=>{
  const code="B".repeat(42)+"A",credential="C".repeat(42)+"A",calls=[];
  const request=async r=>{calls.push(r);return {status:200,text:JSON.stringify({vault_id:vault,device_id:device})};};
  assert.deepEqual(await redeemPairingRetryable("https://example.test",code,device,credential,request),{vaultId:vault,deviceId:device});
  await redeemPairingRetryable("https://example.test",code,device,credential,request);
  assert.equal(calls[0].body,calls[1].body);
  assert.deepEqual(JSON.parse(calls[0].body),{code,device_id:device,token:credential});
  assert.ok(!calls[0].url.includes(code) && !calls[0].url.includes(credential));
  for(const text of ['{}',JSON.stringify({vault_id:vault,device_id:"20000000-0000-4000-8000-000000000002"}),JSON.stringify({vault_id:vault,device_id:device,token:credential}),`{"vault_id":"${vault}","device_id":"${device}","vault_id":"${vault}"}`]){
    await assert.rejects(redeemPairingRetryable("https://example.test",code,device,credential,async()=>({status:200,text})),/Invalid server response/);
  }
  let attempted=false;
  await assert.rejects(redeemPairingRetryable("https://example.test","B".repeat(43),device,credential,async()=>{attempted=true;}),/Invalid pairing request/);
  assert.equal(attempted,false);
  await assert.rejects(redeemPairingRetryable("https://example.test",code,device,credential,async()=>{throw new Error(code+credential);}),error=>!error.message.includes(code) && !error.message.includes(credential) && /unknown/.test(error.message));
  await assert.rejects(redeemPairingRetryable("https://example.test",code,device,credential,async()=>({status:404,text:""})),error=>error instanceof TransportError && error.status===404);
});
test("pairing cancellation accepts only an exact empty acknowledgement",async()=>{
  const code="B".repeat(42)+"A",credential="C".repeat(42)+"A";let sent;
  await cancelPairingRetryable("https://example.test",code,device,credential,async r=>{sent=r;return {status:204,text:""};});
  assert.deepEqual(JSON.parse(sent.body),{code,device_id:device,token:credential});assert.ok(!sent.url.includes(code));
  for(const response of [{status:200,text:""},{status:204,text:"unexpected"}])await assert.rejects(cancelPairingRetryable("https://example.test",code,device,credential,async()=>response),/Invalid server response/);
  await assert.rejects(cancelPairingRetryable("https://example.test",code,device,credential,async()=>({status:409,text:""})),error=>error.status===409);
  await assert.rejects(cancelPairingRetryable("https://example.test",code,device,credential,async()=>{throw new Error(code+credential);}),error=>!error.message.includes(code) && !error.message.includes(credential) && /unknown/.test(error.message));
});
test("pairing rate limits retain only a safe retry interval",async()=>{
  const code="B".repeat(42)+"A",credential="C".repeat(42)+"A";
  for(const action of [redeemPairingRetryable,cancelPairingRetryable])for(const [status,wait,expected] of [[429,60,60],[429,0,undefined],[429,3601,undefined],[429,1.5,undefined],[401,60,undefined]]){
    await assert.rejects(action("https://example.test",code,device,credential,async()=>({status,text:code+credential,retryAfterSeconds:wait})),error=>error instanceof TransportError && error.status===status && error.retryAfterSeconds===expected && !error.message.includes(code) && !error.message.includes(credential));
  }
});
test("stores and fetches only an encrypted recovery envelope",async()=>{
  const envelope={version:1,vaultId:vault,kdf:"argon2id-v19-m65536-t3-p1",salt:"A".repeat(22),nonce:"A".repeat(16),ciphertext:"A".repeat(64)};
  let saved;
  const t=new Transport("https://example.test",vault,token,async request=>{
    if(request.method==="PUT"){saved=JSON.parse(request.body);return {status:204,text:""};}
    return {status:200,text:JSON.stringify(saved)};
  });
  await t.storeRecovery(envelope);assert.equal(saved.vault_id,vault);assert.equal(saved.ciphertext,envelope.ciphertext);
  assert.deepEqual(await t.recovery(),envelope);
  saved.extra=true;await assert.rejects(t.recovery(),/Invalid server response/);delete saved.extra;
  await assert.rejects(t.storeRecovery({...envelope,vaultId:"10000000-0000-4000-8000-000000000002"}));
});
test("WebSocket ticket is authenticated and never included in its URL",async()=>{
  let request;const ticket="B".repeat(43);
  const t=new Transport("https://example.test/base",vault,token,async r=>{request=r;return {status:200,text:JSON.stringify({ticket})};});
  assert.equal(await t.eventTicket(),ticket);assert.equal(request.headers.Authorization,`Bearer ${token}`);assert.equal(request.timeoutMs,10000);
  assert.equal(t.eventURL(),`wss://example.test/base/v1/vaults/${vault}/events`);
  assert.ok(!t.eventURL().includes(ticket));assert.ok(!t.eventURL().includes(token));
  const invalid=new Transport("https://example.test",vault,token,async()=>({status:200,text:'{"ticket":"bad"}'}));
  await assert.rejects(invalid.eventTicket());
});
test("snapshot validates its stable cut, file order and continuation",async()=>{
  const revision={cursor:"2",file_id:op.fileId,operation_id:op.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext};
  let response={cut:"2",items:[revision],next_after:op.fileId};
  const t=new Transport("https://example.test",vault,token,async()=>({status:200,text:JSON.stringify(response)}));
  assert.equal((await t.snapshot()).nextAfter,op.fileId);
  await assert.rejects(t.snapshot(undefined,op.fileId));
  await assert.rejects(t.snapshot("1"));
  response={cut:"2",items:[revision],next_after:""};await assert.rejects(t.snapshot());
  response={cut:"2",items:[revision],next_after:op.fileId};await assert.rejects(t.snapshot("2",op.fileId));
  response={cut:"2",items:[],next_after:""};assert.deepEqual(await t.snapshot("2",op.fileId),{cut:"2",items:[],nextAfter:""});
});
