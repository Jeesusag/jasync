import test from "node:test";
import assert from "node:assert/strict";
import { LinkCoordinator } from "../src/link.ts";

const vault="10000000-0000-4000-8000-000000000001",code="B".repeat(42)+"A";
class Secrets {values=new Map();getSecret(id){return this.values.get(id)??null;}setSecret(id,value){this.values.set(id,value);}}
class Settings {value=null;async get(){return this.value;}async save(value){this.value=value;}}
function server(){let accepted=null,calls=0,lose=false;return {get calls(){return calls;},loseNext(){lose=true;},async request(r){calls++;const input=JSON.parse(r.body);if(accepted && JSON.stringify(accepted)!==JSON.stringify(input))return {status:401,text:""};accepted=input;if(lose){lose=false;throw new Error("simulated lost response");}return {status:200,text:JSON.stringify({vault_id:vault,device_id:input.device_id})};}};}

test("pairing persists before request and requires destination confirmation",async()=>{
  const secrets=new Secrets(),settings=new Settings(),remote=server();let sent;
  const coordinator=new LinkCoordinator(secrets,settings,async r=>{sent=JSON.parse(r.body);assert.ok(secrets.getSecret("jasync-pairing-pending"));return remote.request(r);});
  const pending=await coordinator.link("https://example.test",code);assert.equal(pending.vaultId,vault);assert.equal(settings.value,null);
  assert.ok(!JSON.stringify(pending).includes(code));assert.ok(!JSON.stringify(pending).includes(sent.token));
  const link=await coordinator.recoverPending(pending);assert.deepEqual(link,pending);assert.equal(secrets.getSecret(link.secretId),sent.token);
  assert.ok(!JSON.stringify(settings.value).includes(sent.token));assert.ok(!JSON.stringify(settings.value).includes(code));
  assert.equal(coordinator.pendingLink(),null);assert.equal(remote.calls,1);
});

test("lost response repeats identical request after restart and shows destination before finishing",async()=>{
  const secrets=new Secrets(),settings=new Settings(),remote=server();remote.loseNext();
  const first=new LinkCoordinator(secrets,settings,r=>remote.request(r));
  await assert.rejects(first.link("https://example.test",code),/result is unknown/);
  const before=first.pendingLink();assert.equal(before.vaultId,null);assert.equal(settings.value,null);
  const reopened=new LinkCoordinator(secrets,settings,r=>remote.request(r));assert.equal(await reopened.recoverPending(before),null);
  const after=reopened.pendingLink();assert.equal(after.vaultId,vault);assert.equal(settings.value,null);
  await assert.rejects(reopened.recoverPending(before),/changed/);
  const link=await reopened.recoverPending(after);assert.deepEqual(link,after);assert.equal(remote.calls,2);
});

test("failed pending write never sends and a rejected request never falls back",async()=>{
  const secrets=new Secrets(),settings=new Settings();let calls=0;
  secrets.setSecret=()=>{throw new Error("storage failure");};
  const coordinator=new LinkCoordinator(secrets,settings,async()=>{calls++;return {status:404,text:""};});
  await assert.rejects(coordinator.link("https://example.test",code),/secure pairing storage/);assert.equal(calls,0);
  const other=new Secrets(),paths=[],retry=new LinkCoordinator(other,settings,async r=>{paths.push(r.url);return {status:404,text:""};});
  await assert.rejects(retry.link("https://example.test",code),error=>error.status===404);
  const pending=retry.pendingLink();assert.equal(pending.vaultId,null);
  await assert.rejects(retry.recoverPending(pending),error=>error.status===404);
  assert.deepEqual(paths,["https://example.test/v1/pair/redeem-retryable","https://example.test/v1/pair/redeem-retryable"]);
  assert.deepEqual(retry.pendingLink(),pending);
});

test("parallel attempts and conflicting local state do not consume or overwrite another link",async()=>{
  const secrets=new Secrets(),settings=new Settings(),remote=server();let release;const gate=new Promise(resolve=>{release=resolve;});
  const coordinator=new LinkCoordinator(secrets,settings,async r=>{await gate;return remote.request(r);});
  const first=coordinator.link("https://example.test",code);await assert.rejects(coordinator.link("https://example.test",code),/already in progress/);
  await assert.rejects(new LinkCoordinator(secrets,new Settings(),r=>remote.request(r)).link("https://example.test",code),/already in progress/);
  release();const pending=await first;settings.value={...pending,vaultId:"10000000-0000-4000-8000-000000000002"};
  await assert.rejects(coordinator.recoverPending(pending),/another linked device/);settings.value=null;
  secrets.setSecret(pending.secretId,"C".repeat(43));await assert.rejects(coordinator.recoverPending(pending),/credential differs/);
  assert.ok(coordinator.pendingLink());assert.equal(remote.calls,1);
});

test("credential, settings and cleanup failures preserve retryable pending state",async()=>{
  for(const failure of ["credential","settings","cleanup"]){
    const secrets=new Secrets(),settings=new Settings(),remote=server(),coordinator=new LinkCoordinator(secrets,settings,r=>remote.request(r));
    const pending=await coordinator.link("https://example.test",code),original=secrets.setSecret.bind(secrets),save=settings.save.bind(settings);let fail=true;
    secrets.setSecret=(id,value)=>{if(fail && ((failure==="credential" && id===pending.secretId) || (failure==="cleanup" && id==="jasync-pairing-pending" && value==="")))throw new Error("sensitive");original(id,value);};
    settings.save=async value=>{if(fail && failure==="settings")throw new Error("sensitive");await save(value);};
    await assert.rejects(coordinator.recoverPending(pending),error=>!error.message.includes("sensitive"));assert.ok(coordinator.pendingLink());
    fail=false;const link=await new LinkCoordinator(secrets,settings,async()=>{throw new Error("unexpected request");}).recoverPending(pending);
    assert.deepEqual(link,pending);assert.equal(coordinator.pendingLink(),null);assert.equal(remote.calls,1);
  }
});

test("legacy pending records remain recoverable without network",async()=>{
  const secrets=new Secrets(),settings=new Settings(),deviceId="20000000-0000-4000-8000-000000000001",token="A".repeat(43);
  const link={serverUrl:"https://example.test",vaultId:vault,deviceId,secretId:`jasync-${deviceId.replaceAll("-","")}`};
  secrets.setSecret("jasync-pairing-pending",JSON.stringify({version:1,...link,token}));
  const coordinator=new LinkCoordinator(secrets,settings,async()=>{throw new Error("unexpected network");});
  assert.deepEqual(coordinator.pendingLink(),link);assert.deepEqual(await coordinator.recoverPending(link),link);assert.equal(secrets.getSecret(link.secretId),token);
});
