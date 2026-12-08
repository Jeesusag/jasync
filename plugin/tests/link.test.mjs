import test from "node:test";
import assert from "node:assert/strict";
import { LinkCoordinator } from "../src/link.ts";

const vaultId="10000000-0000-4000-8000-000000000001",deviceId="20000000-0000-4000-8000-000000000001",token="A".repeat(43),code="B".repeat(43);
const responder=async()=>({status:200,text:JSON.stringify({vault_id:vaultId,device_id:deviceId,token})});
class Secrets {values=new Map();getSecret(id){return this.values.get(id)??null;}setSecret(id,value){this.values.set(id,value);}}
class Settings {value=null;async get(){return this.value;}async save(value){this.value=value;}}
test("link stores token separately and never saves pairing code in settings",async()=>{
  const secrets=new Secrets(),settings=new Settings();const link=await new LinkCoordinator(secrets,settings,responder).link("https://example.test",code);
  assert.equal(secrets.getSecret(link.secretId),token);assert.equal(link.deviceId,deviceId);
  assert.ok(!JSON.stringify(settings.value).includes(token));assert.ok(!JSON.stringify(settings.value).includes(code));
  await assert.rejects(new LinkCoordinator(secrets,settings,responder).link("https://example.test",code),/already linked/);
});
test("failed settings save retains a pending pairing that resumes without another invitation",async()=>{
  const secrets=new Secrets(),settings=new Settings();let calls=0;settings.save=async()=>{throw new Error("disk");};
  const request=async()=>{calls++;return responder();},first=new LinkCoordinator(secrets,settings,request);
  await assert.rejects(first.link("https://example.test",code),error=>!error.message.includes(token)&&!error.message.includes(code)&&/pending pairing/.test(error.message));
  const expected=first.pendingLink();assert.equal(expected.deviceId,deviceId);assert.ok(!JSON.stringify(expected).includes(token));
  await assert.rejects(first.link("https://example.test",code),/Pending pairing/);assert.equal(calls,1);
  settings.save=async value=>{settings.value=value;};
  const reopened=new LinkCoordinator(secrets,settings,request),linked=await reopened.recoverPending(expected);
  assert.deepEqual(linked,expected);assert.equal(secrets.getSecret(linked.secretId),token);assert.equal(reopened.pendingLink(),null);assert.equal(calls,1);
  assert.ok(!JSON.stringify(settings.value).includes(token));
});
test("parallel links are rejected before an invitation is consumed twice",async()=>{
  const secrets=new Secrets(),settings=new Settings();let release;const gate=new Promise(resolve=>{release=resolve;});let calls=0;
  const coordinator=new LinkCoordinator(secrets,settings,async()=>{calls++;await gate;return responder();});
  const first=coordinator.link("https://example.test",code);await assert.rejects(coordinator.link("https://example.test",code),/already in progress/);
  await assert.rejects(new LinkCoordinator(secrets,new Settings(),responder).link("https://example.test",code),/already in progress/);
  release();await first;assert.equal(calls,1);
});
test("credential write failure and final cleanup failure remain recoverable",async()=>{
  for(const failure of ["credential","cleanup"]){
    const secrets=new Secrets(),settings=new Settings();let fail=true;
    const original=secrets.setSecret.bind(secrets);
    secrets.setSecret=(id,value)=>{if(fail && ((failure==="credential" && id===`jasync-${deviceId.replaceAll("-","")}`) || (failure==="cleanup" && id==="jasync-pairing-pending" && value==="")))throw new Error(token);original(id,value);};
    const first=new LinkCoordinator(secrets,settings,responder);
    await assert.rejects(first.link("https://example.test",code),error=>!error.message.includes(token));
    const pending=first.pendingLink();assert.ok(pending);fail=false;
    const second=new LinkCoordinator(secrets,settings,async()=>{throw new Error("must not redeem again");});
    assert.deepEqual(await second.recoverPending(pending),pending);assert.equal(secrets.getSecret(pending.secretId),token);assert.equal(second.pendingLink(),null);
  }
});
test("pending pairing cannot overwrite another link or credential",async()=>{
  const secrets=new Secrets(),settings=new Settings();settings.save=async()=>{throw new Error("disk");};
  const coordinator=new LinkCoordinator(secrets,settings,responder);await assert.rejects(coordinator.link("https://example.test",code));
  const pending=coordinator.pendingLink();settings.value={...pending,vaultId:"10000000-0000-4000-8000-000000000002"};
  await assert.rejects(coordinator.recoverPending(pending),/another linked device/);assert.ok(coordinator.pendingLink());
  settings.value=null;secrets.setSecret(pending.secretId,"C".repeat(43));await assert.rejects(coordinator.recoverPending(pending),/credential differs/);
  await assert.rejects(coordinator.recoverPending({...pending,serverUrl:"https://other.test"}),/changed/);assert.ok(coordinator.pendingLink());
});
