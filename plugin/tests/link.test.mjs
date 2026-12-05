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
test("failed settings save reports reference without revealing token or code",async()=>{
  const secrets=new Secrets(),settings=new Settings();settings.save=async()=>{throw new Error("disk");};
  await assert.rejects(new LinkCoordinator(secrets,settings,responder).link("https://example.test",code),error=>!error.message.includes(token)&&!error.message.includes(code)&&error.message.includes("jasync-"));
  assert.equal([...secrets.values.values()][0],token);
});
test("parallel links are rejected before an invitation is consumed twice",async()=>{
  const secrets=new Secrets(),settings=new Settings();let release;const gate=new Promise(resolve=>{release=resolve;});let calls=0;
  const coordinator=new LinkCoordinator(secrets,settings,async()=>{calls++;await gate;return responder();});
  const first=coordinator.link("https://example.test",code);await assert.rejects(coordinator.link("https://example.test",code),/already in progress/);
  release();await first;assert.equal(calls,1);
});
