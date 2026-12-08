// Synthetic test only: the server and database belong to an isolated fixture.
import assert from "node:assert/strict";
import { KeySession } from "../src/key-session.ts";
import { Transport } from "../src/transport.ts";
import { seal,open } from "../src/crypto.ts";

const vault=process.env.JASYNC_LIVE_VAULT,token=process.env.JASYNC_LIVE_TOKEN,url=process.env.JASYNC_LIVE_URL,device="82000000-0000-4000-8000-000000000001";
let mode="offline",writes=0;const bodies=[];
const request=async request=>{
  if(request.method==="PUT"){writes++;bodies.push(request.body);}
  if(request.method==="GET" && request.url.endsWith("/recovery") && mode==="offline")return {status:503,text:"unavailable"};
  const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error"});
  let text=await response.text();
  if(request.method==="GET" && request.url.endsWith("/recovery") && mode==="different"){
    const data=JSON.parse(text);data.ciphertext=(data.ciphertext[0]==="A"?"B":"A")+data.ciphertext.slice(1);text=JSON.stringify(data);
  }
  return {status:response.status,text};
};
const transport=new Transport(url,vault,token,request,true,device),first=new KeySession(),code=await first.prepare(vault);
await assert.rejects(first.publish(code,transport));assert.equal(first.pendingCode,code);assert.equal(first.isUnlocked,false);
mode="valid";const afterRestart=new KeySession();await afterRestart.unlock(code,vault,transport);assert.equal(afterRestart.isUnlocked,true);
mode="different";await assert.rejects(first.publish(code,transport),/readback differs/);assert.equal(first.pendingCode,code);assert.equal(first.isUnlocked,false);
mode="valid";await first.publish(code,transport);assert.equal(first.isUnlocked,true);assert.equal(first.pendingCode,null);
assert.equal(writes,3);assert.equal(new Set(bodies).size,1);
const second=new KeySession();await second.unlock(code,vault,transport);
const context={vaultId:vault,fileId:"83000000-0000-4000-8000-000000000001",operationId:"84000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put"},plain=new TextEncoder().encode("synthetic");
const encrypted=await seal(await first.deviceKey(device,"content"),context,plain);
assert.deepEqual(await open(await second.deviceKey(device,"content"),context,encrypted),plain);
assert.deepEqual(await open(await afterRestart.deviceKey(device,"content"),context,encrypted),plain);
first.lock();second.lock();afterRestart.lock();
